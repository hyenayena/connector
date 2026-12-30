import {randomUUID} from 'node:crypto';
import type {CommandBridge, Logger} from '../../../src/api.js';
import type {ChatKind, ChatPolicy, ModelAdapter, Prepared, SignIn, Tier} from './adapter.js';
import {Aside} from './aside.js';
import {createJudge, JUDGE_TIMEOUT_MS, judgePrompt} from './auto.js';
import {
	carryRequest,
	isFollowUp,
	isInteractive,
	makeReveal,
	makeScrub,
	type AskEnv,
	type ChatEvent,
	type ChatProfile,
	type ChatProvider,
	type OpenedChat,
	type OpenEnv,
	type OpenRequest,
	type TableEntry,
	noteUsage,
	usageRefusal,
	type ExtraCall,
	type ToolScope,
	type Workspace,
} from './deps/chat.js';
import {loadRulesPolicy, NO_RULES_NOTICE, type RulesPolicy} from './deps/rules.js';
import {gatherPolicy, TOOLS_OFF} from './gather.js';
import {instructionsToEdit, readInstructions} from './instructions.js';
import {editableIn, ensurePrivateDir, userDecides} from './paths.js';
import {seedText} from './seed.js';
import {AcpSession, type AcpSessionOptions} from './session.js';
import {callSegments, pendingOf, segmentsOf, takesOver, viewOf} from './segments.js';
import {createSkills, type SkillSources} from './skills.js';
import {isModelId, NOT_IN_RECORD, type Store} from './store.js';
import {checkTools, createTable} from './table.js';

export type ProviderDeps = {
	store: Store;
	log: Logger;
	/** The installed modules, for their skills; asked at every start, for a module may be installed while yena runs. */
	modules?: () => SkillSources['modules'];
	/** Tests replace the rules module (undefined: not installed). */
	rules?: () => Promise<RulesPolicy | undefined>;
	askTimeoutMs?: number;
};

export type Hub = {
	open: Map<AcpSession, {startedAt: number}>;
	/** Chats that are starting: they count as open, and their session cannot be opened twice. */
	opening: Set<{resume?: string}>;
	asking: AbortController | undefined;
};

const skillSources = (modules: SkillSources['modules']): Pick<SkillSources, 'modules'> => (modules ? {modules} : {});

export const createHub = (): Hub => ({open: new Map(), opening: new Set(), asking: undefined});

/** The same for every model: chats of one provider open at once, and working at once. */
export const MAX_OPEN = 8;
export const MAX_WORKING = 4;
export const TOO_MANY_OPEN = `${MAX_OPEN} chats are open here, the most at once; end one first`;
export const TOO_MANY_WORKING = `${MAX_WORKING} chats are working right now, the most at once. Your message stays in the input; send it when one of them is done.`;

export const openSessions = (hub: Hub): AcpSession[] => [...hub.open.keys()].filter(s => s.state !== 'closed');

const ASK_THERE = 'That chat is open; ask there, or start a new one';
const ASK_TIMEOUT_MS = 5 * 60 * 1000;
const ASIDE_IDLE_MS = 10 * 60 * 1000;
const SUMMARY_TIMEOUT_MS = 2 * 60 * 1000;
const AGENT_TIMEOUT_MS = 3 * 60 * 1000;
// Vendors keep a chat in their cache for minutes and do not promise how many.
const COLD_MS = 30 * 60 * 1000;

/** The chat a new one copies: all of it, or up to and with prompt `until`. */
type ForkFrom = {source: string; until?: string; seed: string} | {source: string; until?: string; fork: {source: string; keep?: number; total: number}};

type SessionRequest = {
	kind: ChatKind;
	record: boolean;
	notice: (text: string) => void;
	resume?: string;
	from?: ForkFrom;
	model?: string;
	mode?: OpenRequest['mode'];
	bridge?: CommandBridge;
	profile?: ChatProfile;
	table?: readonly TableEntry[];
	workspace?: Workspace;
	tools?: ToolScope;
};

export function createModelProvider<S extends SignIn>(adapter: ModelAdapter<S>, deps: ProviderDeps, hub: Hub): ChatProvider {
	const {paths, name, abilities, dialect} = adapter;
	const {store, log} = deps;
	const redact = (text: string) => adapter.redact(text);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);

	const isOpen = (id: string | undefined): boolean =>
		id !== undefined && (openSessions(hub).some(s => s.sessionId === id) || [...hub.opening].some(o => o.resume === id));

	const admitTurn = (): void => {
		if (openSessions(hub).filter(s => s.state === 'running').length >= MAX_WORKING) {
			throw new Error(TOO_MANY_WORKING);
		}
	};

	// The CLI copies the chat when it can; otherwise the copy is a new session that is told the conversation so far.
	const forkFrom = (source: string, until: string | undefined): ForkFrom => {
		const prompts = store.prompts(source);
		const last = until ?? prompts.at(-1)?.uuid;
		if (until !== undefined && !prompts.some(p => p.uuid === until)) throw new Error(NOT_IN_RECORD);
		const base = {source, ...(until !== undefined && {until})};
		// The CLI has only what was said since its session began, and nothing of a chat that was not told to it yet.
		const at = last === undefined ? undefined : store.promptAt(source, last);
		if (dialect?.copy && (at || last === undefined)) return {...base, fork: {source, total: at?.total ?? 0, ...(at && until !== undefined && {keep: at.index + 1})}};
		return {...base, seed: seedText(store.said(source, until))};
	};

	const segments: AcpSessionOptions['segments'] = {
		call: (id, args) => {
			const result = callSegments(args, {source: store.source(id), state: store.segments.read(id), save: state => store.segments.write(id, state)});
			log.info('segments', {action: String(args['action']).slice(0, 10), ok: result.isError !== true});
			return result;
		},
		renew: (id, context) => {
			const state = store.segments.read(id);
			if (!state) return undefined;
			const turns = store.source(id).turns();
			const {hidden, gone} = viewOf(segmentsOf(turns, state.marks));
			const {leaves, returns} = pendingOf(turns, hidden);
			if (leaves === 0 && returns === 0 && gone.size === 0) return undefined;
			const answered = store.answeredAt(id);
			const cold = answered === undefined || Date.now() - answered > COLD_MS;
			if (!takesOver({force: state.force === true, cold, leaves, ...(context && {context: context.used, ...(context.limit !== undefined && {limit: context.limit})})})) return undefined;
			return seedText(store.said(id));
		},
	};

	const policyFor = async (req: SessionRequest): Promise<ChatPolicy> => {
		if (!abilities.tools) return TOOLS_OFF;
		const rules = await (deps.rules ?? loadRulesPolicy)();
		if (!rules) {
			log.warn('rules module missing: tools off');
			req.notice(NO_RULES_NOTICE);
		}
		return gatherPolicy(adapter, {kind: req.kind, log, ...(rules && {rules}), ...(req.workspace && {workspace: req.workspace}), ...(req.tools && {tools: req.tools})});
	};

	const makeSession = async (signIn: S, req: SessionRequest): Promise<{session: AcpSession; sandboxed: boolean; cleanup: () => void}> => {
		const {kind, profile, notice} = req;
		const policy = await policyFor(req);
		const cwd = profile ? paths.tableDir : paths.projectDir;
		if (profile) ensurePrivateDir(paths.tableDir);
		// What the user works in, as opposed to one question or a module chat.
		const works = kind === 'chat' && !policy.toolsOff;
		const skills = works && req.bridge ? createSkills({hub: paths.hubDir, deny: policy.deny, ...skillSources(deps.modules?.())}) : undefined;
		const toEdit = works && !req.workspace && !policy.readOnlyChat ? instructionsToEdit(paths.hubDir, [...policy.deny, ...policy.readOnly]) : undefined;
		const prepared: Prepared = await adapter.prepare(signIn, {
			kind,
			cwd,
			policy,
			notice,
			...(profile && {profile}),
			...(skills && {skills}),
			instructions: () => (profile?.loadInstructions === false ? undefined : readInstructions(paths.hubDir, policy.deny, notice, adapter.alias)),
		});
		// It runs without tools and with the model for that strength, or the chat's own.
		const aside = (system: string, tier: Tier, o: {remembers: boolean; idleMs: number; timeoutMs: number; purpose: ExtraCall}): Aside =>
			new Aside({
				...o,
				refusal: () => usageRefusal(o.purpose, adapter.id),
				used: usage => {
					const model = adapter.tiers?.[tier] ?? session.model;
					noteUsage({...usage, provider: adapter.id, purpose: o.purpose, ...(model !== undefined && {model}), ...(session.sessionId !== undefined && {session: session.sessionId})});
				},
				name,
				open: () => {
					ensurePrivateDir(paths.asideDir);
					const model = adapter.tiers?.[tier] ?? session.model;
					return prepared.second({system, ...(model !== undefined && {model})});
				},
				...(dialect?.checkHello && {checkHello: dialect.checkHello}),
				auth: signIn.auth,
				redact,
				log,
			});
		const table = profile && {
			table: createTable({
				profile,
				voice: agent => aside(profile.agents[agent]!.prompt, profile.agents[agent]!.tier ?? 'light', {remembers: true, idleMs: profile.keepAliveMs ?? ASIDE_IDLE_MS, timeoutMs: AGENT_TIMEOUT_MS, purpose: 'character'}),
				redact,
				log,
				...(req.table && {earlier: req.table}),
			}),
		};
		const auto = works && {
			auto: {
				judge: createJudge({
					voice: aside(
						judgePrompt({projectDir: cwd, writable: policy.readOnlyChat ? [] : policy.writable, ask: [...policy.askRead, ...policy.askWrite], sandboxed: prepared.sandboxed}),
						'standard',
						{remembers: false, idleMs: ASIDE_IDLE_MS, timeoutMs: JUDGE_TIMEOUT_MS, purpose: 'auto'},
					),
					log,
				}),
				userDecides: userDecides(policy, cwd),
			},
		};
		// `chat continue` goes back to the last ordinary chat the user wrote in, not to an empty one.
		const goBackTo = (id: string): void => {
			if (store.read().lastSessionId !== id) store.update({lastSessionId: id});
		};
		const {record, from} = req;
		const session: AcpSession = new AcpSession({
			id: adapter.id,
			name,
			...(dialect && {dialect}),
			...(adapter.alias !== undefined && {alias: adapter.alias}),
			takesImages: abilities.images,
			spawn: launch => prepared.start(launch),
			cwd,
			auth: signIn.auth,
			...(prepared.meta && {meta: prepared.meta}),
			...(prepared.instructions && {instructions: prepared.instructions, instructionsOf: id => store.instructions(id)}),
			...(prepared.toolText && {toolText: prepared.toolText}),
			...(prepared.images && {images: prepared.images}),
			...table,
			...auto,
			...(req.resume && {resume: req.resume}),
			...(from && ('seed' in from ? {seed: from.seed} : {fork: from.fork})),
			...(req.mode && {mode: req.mode}),
			...(req.model && {model: req.model}),
			redact,
			log,
			editable: editableIn(kind === 'ask' || policy.readOnlyChat ? [] : policy.writable, policy.askWrite),
			...((kind === 'ask' || policy.toolsOff) && {denyAll: true}),
			...(policy.without && {without: policy.without}),
			...(req.bridge && {commandBridge: req.bridge}),
			...(toEdit && {instructionsFile: toEdit}),
			...(skills && {skills}),
			...(kind !== 'ask' && {admitTurn}),
			promptAt: (id, uuid) => store.promptAt(id, uuid),
			...(works && record && {segments}),
			hooks: {
				renewed: (old, id) => store.renew(old, id),
				forked: id => from && store.fork(from.source, id, from.until, 'fork' in from),
				session: (id, model) => {
					if (!record || profile) return;
					if (req.resume || from) goBackTo(id);
					if (model && isModelId(model)) store.update({lastModel: model});
				},
				user: (id, text, carry) => {
					if (!record) return;
					store.user(id, text, randomUUID(), carry);
					if (!profile) goBackTo(id);
				},
				assistant: (id, text) => record && store.assistant(id, text),
				instructions: (id, mark) => record && store.setInstructions(id, mark),
				turnEnd: (id, outcome, used) => record && store.end(id, outcome, used),
			},
		});
		return {session, sandboxed: prepared.sandboxed, cleanup: () => prepared.close?.()};
	};

	const runAsk = async (text: string, fresh: boolean, unattended: boolean, io: AskEnv): Promise<void> => {
		const signIn = await adapter.signIn(unattended);
		let made: Awaited<ReturnType<typeof makeSession>> | undefined;
		const controller = hub.asking ?? new AbortController();
		const timer = setTimeout(() => controller.abort(), deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
		timer.unref?.();
		const onAbort = () => controller.abort();
		io.signal?.addEventListener('abort', onAbort, {once: true});
		const parts: string[] = [];
		try {
			const state = store.read();
			const record = signIn.notKept === undefined;
			const resume = fresh || !record ? undefined : state.lastSessionId;
			if (isOpen(resume)) throw new Error(ASK_THERE);
			made = await makeSession(signIn, {
				kind: 'ask',
				...(resume && (store.unsent(resume) ? {from: forkFrom(resume, undefined)} : {resume})),
				...(state.chatModel && {model: state.chatModel}),
				record,
				notice: io.print,
			});
			const {session} = made;
			io.print(`Asking yena (${name})…`);
			const outcome = await new Promise<{outcome: string; error?: string}>((resolve, reject) => {
				const off = session.subscribe((e: ChatEvent) => {
					if (e.type === 'ui' && e.event.kind === 'text') parts.push(e.event.text);
					if (e.type === 'turn-end') {
						off();
						resolve({outcome: e.outcome, ...(e.error !== undefined && {error: e.error})});
					}
				});
				controller.signal.addEventListener('abort', () => void session.interrupt(), {once: true});
				session
					.start()
					.then(() => {
						if (controller.signal.aborted) throw new Error('The ask was stopped or timed out');
						session.send(text);
					})
					.catch((err: unknown) => {
						off();
						reject(err as Error);
					});
			});
			if (outcome.outcome !== 'ok') throw new Error(controller.signal.aborted ? 'The ask was stopped or timed out' : (outcome.error ?? `The ask ended: ${outcome.outcome}`));
			io.print(scrub(parts.join('\n\n')));
			io.print(scrub(`[session ${(session.sessionId ?? '').slice(0, 8)} · model ${session.model ?? 'unknown'} · ${signIn.account}]`));
		} finally {
			clearTimeout(timer);
			io.signal?.removeEventListener('abort', onAbort);
			made?.session.close();
			made?.cleanup();
			signIn.close?.();
		}
	};

	/** The chat in short, by the light model in a process without tools. */
	const summarize: NonNullable<ChatProvider['summarize']> = async (id, {origin, signal}) => {
		const ask = carryRequest(store.said(id));
		if (!ask) return undefined;
		const signIn = await adapter.signIn(!isInteractive(origin));
		let prepared: Prepared | undefined;
		let aside: Aside | undefined;
		try {
			const {chatModel, lastModel} = store.read();
			const model = adapter.tiers?.light ?? chatModel ?? lastModel;
			prepared = await adapter.prepare(signIn, {kind: 'ask', cwd: paths.projectDir, policy: TOOLS_OFF, notice: () => undefined, instructions: () => undefined});
			const second = prepared;
			aside = new Aside({
				name,
				open: () => {
					ensurePrivateDir(paths.asideDir);
					return second.second({system: ask.system, ...(model !== undefined && {model})});
				},
				...(dialect?.checkHello && {checkHello: dialect.checkHello}),
				auth: signIn.auth,
				remembers: false,
				idleMs: ASIDE_IDLE_MS,
				timeoutMs: SUMMARY_TIMEOUT_MS,
				redact,
				log,
				used: usage => noteUsage({...usage, provider: adapter.id, purpose: 'carry', session: id, ...(model !== undefined && {model})}),
			});
			return scrub(await aside.ask(ask.prompt, signal));
		} finally {
			aside?.close();
			prepared?.close?.();
			signIn.close?.();
		}
	};

	const provider: ChatProvider = {
		id: adapter.id,
		label: adapter.label,
		abilities,
		modes: abilities.tools ? ['default', 'acceptEdits', 'plan', 'auto'] : ['default'],
		...(abilities.tools && {profiles: true as const}),
		workspaces: true,
		redact,

		admit: async origin => {
			if (hub.asking) throw new Error('An ask is already running');
			await adapter.admit(!isInteractive(origin));
		},

		openingModel: async req => {
			const state = store.read();
			return req.model ?? state.chatModel ?? (req.fresh ? undefined : state.lastModel);
		},

		open: async (req: OpenRequest, io: OpenEnv): Promise<OpenedChat | undefined> => {
			if (hub.asking) throw new Error('An ask is already running');
			const {profile} = req;
			if (profile) {
				if (!abilities.tools) throw new Error(`${name} only writes text, so it cannot lead a module chat`);
				checkTools(profile, name);
			}
			const unattended = !isInteractive(req.origin);
			const signIn = await adapter.signIn(unattended);
			const opening: {resume?: string} = {};
			let made: Awaited<ReturnType<typeof makeSession>> | undefined;
			let resume: string | undefined;
			let forking = false;
			try {
				if (req.resume && signIn.notKept !== undefined) throw new Error(signIn.notKept);
				const state = store.read();
				const record = signIn.notKept === undefined;
				// A run that is not recorded starts fresh: the session list is the user's.
				resume = record ? (req.resume ?? (req.fresh || profile ? undefined : state.lastSessionId)) : undefined;
				forking = resume !== undefined && (req.fork === true || store.unsent(resume));
				const model = req.model ?? (profile?.mainTier ? adapter.tiers?.[profile.mainTier] : undefined) ?? state.chatModel;
				const busy = openSessions(hub).length + hub.opening.size;
				if (busy >= MAX_OPEN) throw new Error(TOO_MANY_OPEN);
				if (!forking && isOpen(resume)) throw new Error('This chat is already open');
				if (busy === 0) adapter.idle?.();
				if (resume !== undefined && !forking) opening.resume = resume;
				hub.opening.add(opening);
				made = await makeSession(signIn, {
					kind: profile ? 'table' : 'chat',
					...(profile && {profile, ...(req.table && {table: req.table})}),
					...(resume !== undefined && (forking ? {from: forkFrom(resume, req.fork ? req.resumeAt : undefined)} : {resume})),
					...(model && {model}),
					...(req.mode && {mode: req.mode}),
					record,
					notice: io.notice,
					...(io.commandBridge && {bridge: io.commandBridge}),
					...(req.workspace && {workspace: req.workspace}),
					...(req.tools && {tools: req.tools}),
				});
				await made.session.start();
			} catch (err) {
				log.warn('chat not opened', {provider: adapter.id, err});
				made?.session.close();
				made?.cleanup();
				signIn.close?.();
				throw err;
			} finally {
				hub.opening.delete(opening);
			}
			const {session, sandboxed, cleanup} = made;
			const startedAt = Date.now();
			if (resume) session.title = store.title(session.sessionId ?? resume);
			hub.open.set(session, {startedAt});
			log.info('chat opened', {provider: adapter.id, session: session.sessionId, ...(profile && {profile: profile.id}), resumed: resume !== undefined, forked: forking, unattended, sandboxed});
			return {
				session,
				scrub,
				reveal,
				projectDir: paths.projectDir,
				...(session.model !== undefined && {model: session.model}),
				account: signIn.account,
				...(resume && {resume}),
				detachedWhileRunning: () => false,
				admitSend: origin => {
					// A follow-up is the outcome of work the user started from this chat; the chat module bounds what it may start.
					if (isInteractive(origin) || unattended || (isFollowUp(origin) && signIn.followUps)) return;
					throw new Error('The open chat does not take messages from unattended runs');
				},
				close: () => session.close(),
				flush: async () => {
					hub.open.delete(session);
					cleanup();
					signIn.close?.();
					log.info('chat closed', {provider: adapter.id, session: session.sessionId, ms: Date.now() - startedAt});
				},
			};
		},

		lastSession: async () => store.read().lastSessionId,
		sessions: async limit => store.sessions(limit),
		history: async (id, opts) => store.history(id, opts?.limit, opts?.until),
		prompts: async id => store.prompts(id),
		detail: async id => store.detail(id),
		title: async id => store.title(id),
		rename: async (id, name) => {
			store.rename(id, name);
			for (const s of openSessions(hub)) if (s.sessionId === id) s.setTitle(name);
		},
		projectDir: () => paths.projectDir,

		running: async () => {
			const sessions = openSessions(hub).map(s => ({
				kind: 'chat' as const,
				where: 'local' as const,
				state: s.pendingPermissions.length > 0 ? ('waiting-permission' as const) : s.state === 'running' ? ('running' as const) : ('idle' as const),
				...(s.title && {title: scrub(s.title).slice(0, 80)}),
				...(s.sessionId && {session8: s.sessionId.slice(0, 8)}),
				startedAt: hub.open.get(s)!.startedAt,
				pid: process.pid,
				pending: s.pendingPermissions.length,
				queued: 0,
			}));
			return {sessions, starting: hub.opening.size > 0};
		},

		stop: async id => {
			const open = openSessions(hub);
			if (id === undefined) {
				if (hub.asking) {
					hub.asking.abort();
					return {kind: 'ask', via: 'signal'};
				}
				if (open.length === 0) return undefined;
				await Promise.all(open.map(s => s.interrupt()));
				return {kind: 'chat', via: 'signal'};
			}
			const found = open.filter(s => (s.sessionId ?? '').startsWith(id.toLowerCase()));
			if (found.length === 0) throw new Error(`No running session matches "${scrub(id).slice(0, 40)}". Usage: chat stop [session]`);
			if (found.length > 1) throw new Error(`Several running sessions match "${scrub(id).slice(0, 40)}"; give more of the id`);
			await found[0]!.interrupt();
			return {kind: 'chat', via: 'signal'};
		},

		commandHints: () => [...(openSessions(hub).at(-1)?.commands ?? [])],

		describe: async () => {
			const state = store.read();
			return [
				{label: 'Session', value: scrub(state.lastSessionId ?? '(none)')},
				{label: 'Model', value: scrub(state.lastModel ?? '(unknown)')},
				{label: 'Chat model', value: scrub(state.chatModel ?? 'default')},
				...adapter.describe(),
			];
		},

		ask: async (req, io) => {
			if (hub.asking) throw new Error('An ask is already running');
			// Taken before the first wait, so a second ask cannot start beside it.
			hub.asking = new AbortController();
			const startedAt = Date.now();
			try {
				await runAsk(req.text, req.fresh, !isInteractive(req.origin), io);
				log.info('ask ended', {provider: adapter.id, ms: Date.now() - startedAt});
			} catch (err) {
				log.warn('ask failed', {provider: adapter.id, ms: Date.now() - startedAt, err});
				throw err;
			} finally {
				hub.asking = undefined;
			}
		},

		summarize,

		validModel: isModelId,
	};
	return provider;
}
