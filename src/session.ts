import {AsyncLocalStorage} from 'node:async_hooks';
import type {CommandConfirmRequest} from '../../../src/api.js';
import {AcpConnection, AcpError, CLIENT_HELLO, methodNotFound, sessionIdOf} from './acp.js';
import {plainServerCall, SignInError, type Dialect, type ServerCall} from './adapter.js';
import {NOT_CHECKED} from './auto.js';
import {
	callSkill,
	commandKey,
	consoleServerName,
	consoleToolSpecs,
	createConsoleTools,
	EDIT_TOOL,
	isConsoleTool,
	neverAlways,
	startConsoleServer,
	type ConsoleServer,
	type ConsoleTools,
	type ToolResult,
} from './console.js';
import {
	isCarry,
	checkImages,
	clampChars,
	TurnStats,
	type ChatEvent,
	type ChatImage,
	type ChatMode,
	type ChatSession,
	type ChatState,
	type ModelTool,
	type PermissionDecision,
	type PermissionRequest,
	type PlanItem,
	type RewindResult,
	type SendOptions,
	type TurnOutcome,
	type TurnUsage,
	type UiEvent,
} from './deps/chat.js';
import {changedInstructions, DEFAULT_ALIAS, markOf} from './instructions.js';
import {contentText, isRecord, readCommands, readModel, readModes, readOptions, readPlan, readToolCall, str, type Command, type ToolCall} from './map.js';
import {TurnMeter} from './usage.js';
import {stopProcess, type AgentProcess} from './process.js';
import {Answer} from './session/answer.js';
import type {AcpSessionOptions} from './session/options.js';
import {promptBlocks, type PromptBlock} from './session/prompt.js';
import {Questions} from './session/questions.js';
import {commandRequest, editRequest, toolRequest, whyAsked} from './session/requests.js';
import {PLAN_TOOL, stepsOf} from './plan.js';
import {SEGMENTS_TOOL} from './segments.js';
import {SKILL_TOOL} from './skills.js';
import {TABLE_SERVER, type Table} from './table.js';

export type {AcpSessionOptions, SessionHooks} from './session/options.js';

const SILENCE_MS = 10 * 60 * 1000;
const CANCEL_GRACE_MS = 8000;
// The CLI connects to the console in its own time; a message sent before that finds no commands.
const TOOLS_WAIT_MS = 5000;
// The longest one request of a start may take; a start that hangs would leave the CLI running with no chat to close.
const START_LIMIT_MS = 90_000;
const SAID_KEEP = 6;
const STDERR_KEEP = 4096;

const STOP_OUTCOME: Record<string, TurnOutcome> = {
	end_turn: 'ok',
	cancelled: 'interrupted',
	max_turn_requests: 'max-turns',
	max_tokens: 'error',
	refusal: 'error',
};

const STOP_ERROR: Record<string, string> = {
	max_tokens: 'The answer hit the output limit',
	refusal: 'The model refused to answer',
};

const cancelled = {outcome: {outcome: 'cancelled'}};
const selected = (optionId: string) => ({outcome: {outcome: 'selected', optionId}});

// The kinds the protocol tells of a call; one it does not name is taken for the widest.
const TOOL_KINDS: Readonly<Record<string, ModelTool>> = {read: 'read', search: 'read', edit: 'write', delete: 'write', move: 'write', execute: 'bash', fetch: 'web', think: 'read'};

export class AcpSession implements ChatSession {
	state: ChatState = 'idle';
	sessionId: string | undefined;
	model: string | undefined;
	readonly needsNewSession = false;
	readonly takesImages: boolean;
	readonly rewindFiles?: (uuid: string) => Promise<RewindResult>;
	readonly file?: (id: string) => Promise<ChatImage | undefined>;
	mode: ChatMode;
	title: string | undefined;
	plan: readonly PlanItem[] = [];
	context: {used: number; limit?: number} | undefined;
	commands: readonly Command[] = [];

	private readonly subs = new Set<(e: ChatEvent) => void>();
	private readonly questions: Questions;
	private proc: AgentProcess | undefined;
	private conn: AcpConnection | undefined;
	private starting: Promise<void> | undefined;
	private modes: string[] = [];
	private stderr = '';
	private fork: AcpSessionOptions['fork'];
	private wantedModel: string | undefined;
	private modelChanged = false;
	private console: ConsoleServer | undefined;
	private readonly consoleTools: ConsoleTools | undefined;
	// Console commands, agents and checks of auto mode that run now: the CLI is silent because of them.
	private busy = 0;
	// What the user wrote last, for auto mode.
	private said: string[] = [];
	private autoFailed = false;
	// Calls of agents that have no answer yet.
	private readonly calling = new Set<string>();
	// Console commands the user allowed for the rest of the chat.
	private readonly approved = new Set<string>();
	private seed: string | undefined;
	// The session whose chat goes on in a new one.
	private renewing: string | undefined;
	// The standing instructions as read at the last start, and the marks of those the chat has and its record names.
	private rules: string | undefined;
	private given: string | undefined;
	private recorded: string | undefined;

	private turn:
		| {
				startedAt: number;
				stats: TurnStats;
				interrupted: boolean;
				timedOut: boolean;
				ended: AbortController;
				seeded: boolean;
				// Runs work that comes from the CLI (an event, a request) under the trace of this turn.
				traced: <T>(run: () => T) => T;
				silence?: ReturnType<typeof setTimeout>;
				grace?: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	private readonly meter = new TurnMeter();
	private readonly answer: Answer;

	constructor(private readonly opts: AcpSessionOptions) {
		this.mode = opts.table || opts.mode === undefined || (opts.mode === 'auto' && !opts.auto) ? 'default' : opts.mode;
		if (opts.resume !== undefined) this.sessionId = opts.resume;
		this.fork = opts.fork;
		this.seed = opts.seed;
		this.takesImages = opts.takesImages !== false;
		const {dialect, images} = opts;
		if (dialect?.rewindFiles) this.rewindFiles = uuid => this.rewind(uuid, dialect.rewindFiles!);
		if (images) this.file = async id => images.read(id);
		this.wantedModel = opts.model;
		this.answer = new Answer({
			ui: event => this.ui(event),
			now: () => this.now(),
			said: text => {
				if (this.sessionId) opts.hooks?.assistant?.(this.sessionId, text);
			},
			serverCall: call => this.serverCall(call),
			...(opts.toolText && {toolText: opts.toolText}),
			...(dialect?.madeImage && {madeImage: call => dialect.madeImage!(call)}),
			...(images && {images}),
			log: opts.log,
		});
		this.questions = new Questions({emit: e => this.emit(e), traced: run => this.traced(run), interrupt: () => this.interrupt(), log: opts.log});
		if (opts.commandBridge && !opts.denyAll && !opts.table) {
			this.consoleTools = createConsoleTools({
				bridge: opts.commandBridge,
				redact: opts.redact,
				log: opts.log,
				line: (_line, signal) => ({confirm: req => this.confirmCommand(req, signal)}),
			});
		}
	}

	get pendingPermissions(): readonly PermissionRequest[] {
		return this.questions.waiting;
	}

	private get alias(): string {
		return this.opts.alias ?? DEFAULT_ALIAS;
	}

	private now(): number {
		return (this.opts.now ?? Date.now)();
	}

	subscribe(cb: (e: ChatEvent) => void): () => void {
		this.subs.add(cb);
		return () => this.subs.delete(cb);
	}

	private emit(e: ChatEvent): void {
		for (const cb of [...this.subs]) {
			try {
				cb(e);
			} catch (err) {
				this.opts.log.warn('chat subscriber failed', {err});
			}
		}
	}

	private ui(event: UiEvent): void {
		this.emit({type: 'ui', event});
	}

	private setState(state: ChatState): void {
		if (this.state === state) return;
		this.state = state;
		this.emit({type: 'state', state});
	}

	// Starts the CLI, signs in and opens (or loads) the session; a later call after the CLI died starts it again.
	start(): Promise<void> {
		if (this.state === 'closed') return Promise.reject(new Error('The chat is closed'));
		if (this.conn && !this.conn.closed && !this.starting) return this.modelChanged ? this.syncModel().catch(/* quiet: logged there; the chat goes on with the model it has */ () => undefined) : Promise.resolve();
		this.starting ??= this.launch().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async launch(): Promise<void> {
		const {table, dialect, name} = this.opts;
		const server = table
			? await startConsoleServer({name: TABLE_SERVER, tools: table.tools, call: (name, args, signal) => this.traced(() => this.tableCall(table, name, args, signal)), log: this.opts.log})
			: this.consoleTools
				? await startConsoleServer({name: consoleServerName(), tools: consoleToolSpecs(this.opts.instructionsFile && this.alias, this.opts.skills?.list(), this.opts.segments !== undefined, this.opts.planTool), call: (name, args, signal) => this.traced(() => this.consoleCall(name, args, signal)), log: this.opts.log})
				: undefined;
		if (this.isClosed()) {
			server?.close();
			throw new Error('The chat is closed');
		}
		const startedAt = this.now();
		let proc: AgentProcess;
		try {
			proc = this.opts.spawn({...(server && {server: server.entry.name}), ...(this.wantedModel !== undefined && {model: this.wantedModel})});
		} catch (err) {
			server?.close();
			throw this.startError(err);
		}
		this.console = server;
		this.proc = proc;
		this.stderr = '';
		proc.stderr.setEncoding('utf8');
		proc.stderr.on('data', (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP);
		});
		const spawnError = new Promise<never>((_, reject) => proc.once('error', reject));
		// quiet: it is raced below, or its exit is logged
		spawnError.catch(() => undefined);
		this.opts.log.info('model process started', {provider: this.opts.id, pid: proc.pid, resumed: this.sessionId !== undefined});
		const conn = new AcpConnection(proc.stdout, proc.stdin, {
			notification: (method, params) => this.traced(() => this.onNotification(method, params)),
			request: (method, params) => this.traced(() => this.onRequest(method, params)),
			closed: err => {
				server?.close();
				this.traced(() => this.onClosed(conn, err));
			},
			unreadable: bytes => this.traced(() => this.opts.log.debug('model sent a line that is no message', {bytes})),
		});
		this.conn = conn;
		proc.once('exit', (code, signal) => {
			const crashed = code !== 0 && signal === null && this.stderr.trim() !== '';
			this.traced(() =>
				this.opts.log.info('model process exited', {
					provider: this.opts.id,
					code,
					signal,
					ms: this.now() - startedAt,
					...(this.sessionId !== undefined && {session: this.sessionId}),
					...(crashed && {stderr: this.opts.redact(this.stderr.trim())}),
				}),
			);
			conn.end(new AcpError(this.exitMessage(code, signal)));
		});
		const call = async (method: string, params: unknown): Promise<unknown> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`it did not answer ${method} in time`)), this.opts.startLimitMs ?? START_LIMIT_MS);
			});
			try {
				return await Promise.race([conn.request(method, params), spawnError, late]);
			} finally {
				clearTimeout(timer);
			}
		};
		try {
			const rules = this.opts.instructions?.();
			const source = this.sessionId ?? this.fork?.source;
			const hello = await call('initialize', {
				...(rules !== undefined && {_meta: {rules}}),
				...CLIENT_HELLO,
			});
			dialect?.checkHello?.(hello, this.opts.auth);
			await call('authenticate', this.opts.auth);
			const base = {cwd: this.opts.cwd, mcpServers: server ? [server.entry] : [], ...(this.opts.meta && {_meta: this.opts.meta})};
			let result: unknown;
			// A chat whose seed has not gone out yet has nothing in the CLI's session to load.
			if (this.sessionId !== undefined && this.seed === undefined) {
				result = await this.load(call, base, this.sessionId);
			} else if (this.fork) {
				if (!dialect?.copy) throw new Error(`${name} cannot copy a chat`);
				const {source, keep, total} = this.fork;
				const id = await dialect.copy.open(call, source, this.opts.cwd);
				result = await this.load(call, base, id);
				if (keep !== undefined && keep < total) await dialect.copy.cut(call, id, keep, total);
				this.sessionId = id;
				this.fork = undefined;
				this.opts.hooks?.forked?.(id);
			} else {
				result = await call('session/new', base);
				const id = sessionIdOf(result, name);
				this.sessionId = id;
				if (this.renewing !== undefined) {
					this.opts.hooks?.renewed?.(this.renewing, id);
					this.renewing = undefined;
					// A new session starts with the instructions as they are now.
					this.given = markOf(rules);
					this.recorded = undefined;
				} else if (this.seed !== undefined) this.opts.hooks?.forked?.(id);
			}
			if (server) await Promise.race([server.listed, new Promise<void>(r => setTimeout(r, this.opts.toolsWaitMs ?? TOOLS_WAIT_MS).unref())]);
			this.rules = rules;
			if (source === undefined) this.given = markOf(rules);
			else this.given ??= this.recorded = this.opts.instructionsOf?.(source) ?? '';
			this.model = readModel(result) ?? this.model;
			this.modes = readModes(result);
			this.modelChanged = false;
			// A loaded chat comes back with the model it had. quiet: a refusal is logged there
			if (this.wantedModel !== undefined && this.wantedModel !== this.model) await this.syncModel().catch(() => undefined);
			this.ui({kind: 'session', sessionId: this.sessionId, ...(this.model !== undefined && {model: this.model})});
			this.opts.hooks?.session?.(this.sessionId, this.model);
			if (this.mode === 'plan') await this.applyMode('plan');
		} catch (err) {
			server?.close();
			this.stop(proc);
			throw this.startError(err);
		}
	}

	private loading = false;

	private async load(call: (method: string, params: unknown) => Promise<unknown>, base: Record<string, unknown>, sessionId: string): Promise<unknown> {
		this.loading = true;
		try {
			return await call('session/load', {...base, sessionId});
		} finally {
			this.loading = false;
		}
	}

	// Puts the files the model changed since a message back, for a CLI that can.
	private async rewind(uuid: string, rewindFiles: NonNullable<Dialect['rewindFiles']>): Promise<RewindResult> {
		if (this.state === 'running') return {canRewind: false, error: 'yena is still answering'};
		const at = this.sessionId === undefined ? undefined : this.opts.promptAt?.(this.sessionId, uuid);
		if (!at) return {canRewind: false, error: 'the message is not in the record of this chat'};
		try {
			await this.start();
			return await rewindFiles((method, params) => this.conn!.request(method, params), this.sessionId!, at);
		} catch (err) {
			this.opts.log.warn('files not put back', {err});
			return {canRewind: false, error: this.opts.redact(err instanceof Error ? err.message : String(err))};
		}
	}

	// Work that comes from the CLI (an event, a request, its exit) runs under the trace of the turn it belongs to.
	private traced<T>(run: () => T): T {
		return this.turn ? this.turn.traced(run) : run();
	}

	private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
		const tail = this.opts.redact(this.stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
		const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
		return tail ? `${this.opts.name} ${how}: ${tail}` : `${this.opts.name} ${how}`;
	}

	private startError(err: unknown): Error {
		const {id, name, dialect, redact, log} = this.opts;
		log.warn('model did not start', {err});
		if (err instanceof SignInError) return err;
		const message = err instanceof Error ? err.message : String(err);
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return new Error(`${name} did not start: its program or bubblewrap is not installed. Run modules/${id}/bin/install.`);
		if (err instanceof AcpError && /auth|api key/i.test(message)) return new Error(`${dialect?.refused?.(this.opts.auth) ?? `The API key of ${name} was refused`}: ${redact(message)}`);
		return new Error(`${name} did not start: ${redact(message)}`);
	}

	private onClosed(conn: AcpConnection, err?: Error): void {
		if (this.conn !== conn) return;
		this.conn = undefined;
		this.proc = undefined;
		this.console = undefined;
		this.questions.cancel('closed');
		if (err && this.state !== 'closed') this.opts.log.warn('model connection closed', {err});
	}

	send(text: string, opts: SendOptions = {}): void {
		if (this.state === 'closed') throw new Error('The chat is closed');
		if (this.state === 'running') throw new Error('yena is still answering');
		this.opts.admitTurn?.();
		const images = opts.images ?? [];
		checkImages(images);
		const plain = opts.command === true || text.startsWith('/');
		const blocks = promptBlocks(this.opts.dialect?.prompt?.(text) ?? text, images, plain ? {} : opts);
		if (!plain) this.renew();
		const seeded = !plain && this.seed !== undefined;
		if (seeded) blocks.unshift({type: 'text', text: this.seed!});
		this.title ??= clampChars(text.replace(/\s+/g, ' ').trim(), 60) || undefined;
		this.turn = {startedAt: this.now(), stats: new TurnStats(), interrupted: false, timedOut: false, seeded, ended: new AbortController(), traced: run => run()};
		this.said = [...this.said, text].slice(-SAID_KEEP);
		this.opts.table?.sent(text, opts.context);
		this.answer.begin(this.turn.stats);
		this.setState('running');
		this.emit({type: 'sent', text});
		const turn = this.turn;
		const begin = (): void => {
			turn.traced = AsyncLocalStorage.snapshot();
			void this.runTurn(blocks, text, plain, plain || !opts.context || !isCarry(opts.context) ? undefined : opts.context);
		};
		// Every record of the turn has one trace id, so that a failure is found by it.
		if (this.opts.log.trace) this.opts.log.trace(begin, 'new');
		else begin();
	}

	// Segments that were folded, unfolded or deleted: a CLI cannot take anything out of its session, so the chat goes on in a
	// new one that is told the rest.
	private renew(): void {
		const id = this.sessionId;
		if (id === undefined || this.starting || this.seed !== undefined || this.fork) return;
		let seed: string | undefined;
		try {
			seed = this.opts.segments?.renew(id, this.context);
		} catch (err) {
			this.opts.log.warn('segments not taken over', {err});
		}
		if (seed === undefined) return;
		this.opts.log.info('chat goes on in a new session', {session: id, chars: seed.length});
		this.seed = seed;
		this.renewing = id;
		this.context = undefined;
		const {proc, conn} = this;
		this.conn = undefined;
		this.proc = undefined;
		this.console?.close();
		this.console = undefined;
		if (proc) this.stop(proc);
		conn?.end();
	}

	private async runTurn(prompt: PromptBlock[], text: string, plain: boolean, carry: string | undefined): Promise<void> {
		let outcome: TurnOutcome = 'error';
		let error: string | undefined;
		let usage: TurnUsage | undefined;
		this.armSilence();
		try {
			await this.start();
			const sessionId = this.sessionId!;
			this.opts.hooks?.user?.(sessionId, text, carry);
			this.opts.log.info('turn started', {session: sessionId, ...(this.model !== undefined && {model: this.model}), mode: this.mode, blocks: prompt.length, chars: text.length});
			const mark = markOf(this.rules);
			const changed = this.opts.instructions !== undefined && !plain && mark !== this.given;
			this.meter.begin();
			const result = await this.conn!.request('session/prompt', {sessionId, prompt: changed ? [{type: 'text', text: changedInstructions(this.rules, this.alias)}, ...prompt] : prompt});
			usage = this.meter.end(result);
			if (changed) this.given = mark;
			if (this.opts.instructions && this.given !== undefined && this.given !== this.recorded) this.opts.hooks?.instructions?.(sessionId, (this.recorded = this.given));
			const reason = isRecord(result) ? str(result['stopReason']) : undefined;
			outcome = (reason !== undefined ? STOP_OUTCOME[reason] : undefined) ?? 'ok';
			if (reason !== undefined) error = this.opts.dialect?.stopErrors?.[reason] ?? STOP_ERROR[reason];
		} catch (err) {
			usage = this.meter.end(undefined);
			this.opts.log.warn('turn failed', {err});
			error = this.opts.redact(err instanceof Error ? err.message : String(err));
		}
		this.endTurn(outcome, error, usage);
	}

	private endTurn(outcome: TurnOutcome, error: string | undefined, usage?: TurnUsage): void {
		const turn = this.turn;
		if (!turn) return;
		this.turn = undefined;
		turn.ended.abort();
		clearTimeout(turn.silence);
		clearTimeout(turn.grace);
		if (turn.timedOut) {
			outcome = 'timeout';
			error = `${this.opts.name} was silent for ${Math.round((this.opts.silenceMs ?? SILENCE_MS) / 60000)} minutes`;
		} else if (turn.interrupted) {
			outcome = 'interrupted';
			error = undefined;
		}
		this.answer.end(outcome !== 'ok');
		for (const id of this.calling) this.ui({kind: 'tool-result', toolUseId: id, isError: true, text: 'Interrupted'});
		this.calling.clear();
		this.console?.abort();
		this.questions.cancel('interrupted');
		if (outcome !== 'error' && turn.seeded) this.seed = undefined;
		this.ui({kind: 'result', ok: outcome === 'ok', subtype: outcome, ...(error !== undefined && {errors: [error]}), ...(this.sessionId && {sessionId: this.sessionId})});
		const summary = turn.stats.finish(this.now() - turn.startedAt, 0);
		this.opts.log.info('turn ended', {outcome, ms: summary.durationMs, tools: summary.tools});
		if (this.sessionId) this.opts.hooks?.turnEnd?.(this.sessionId, outcome, this.context?.used);
		this.emit({type: 'turn-end', outcome, ...(error !== undefined && {error}), summary: {...summary, outputTokens: usage?.output ?? 0}, ...(usage && {usage})});
		if (this.state !== 'closed') this.setState('idle');
	}

	private armSilence(): void {
		const turn = this.turn;
		if (!turn) return;
		clearTimeout(turn.silence);
		turn.silence = setTimeout(() => {
			// It is the user, a console command or an agent that takes long, not the model.
			if (this.questions.waiting.length > 0 || this.busy > 0) return this.armSilence();
			turn.timedOut = true;
			this.opts.log.warn('turn timed out');
			void this.interrupt();
		}, this.opts.silenceMs ?? SILENCE_MS);
		turn.silence.unref?.();
	}

	async interrupt(): Promise<void> {
		const turn = this.turn;
		if (!turn || turn.grace) return;
		turn.interrupted = true;
		turn.ended.abort();
		this.console?.abort();
		this.questions.cancel('interrupted');
		if (this.sessionId && this.conn) this.conn.notify('session/cancel', {sessionId: this.sessionId});
		// The CLI answers a cancel by ending the prompt; when it does not, it is stopped and the next message loads the session again.
		turn.grace = setTimeout(() => {
			if (this.turn !== turn) return;
			this.opts.log.warn('cancel not answered, stopping the model');
			if (this.proc) this.stop(this.proc);
			this.conn?.end(new AcpError(`${this.opts.name} did not stop`));
		}, this.opts.cancelGraceMs ?? CANCEL_GRACE_MS);
		turn.grace.unref?.();
	}

	setMode(mode: ChatMode): void {
		const refused = this.opts.table ? 'A module chat has no modes' : mode === 'auto' && !this.opts.auto ? 'Auto mode is not available in this chat' : mode === 'sandbox' ? 'Sandbox mode is for Claude only' : undefined;
		if (refused !== undefined) {
			this.emit({type: 'mode', mode: this.mode, error: refused});
			return;
		}
		const previous = this.mode;
		this.mode = mode;
		this.emit({type: 'mode', mode});
		if ((mode === 'plan') !== (previous === 'plan') && this.conn && this.sessionId) {
			this.applyMode(mode === 'plan' ? 'plan' : 'default').catch(err => {
				this.mode = previous;
				this.emit({type: 'mode', mode: previous, error: this.opts.redact(err instanceof Error ? err.message : String(err))});
			});
		}
	}

	private async applyMode(modeId: string): Promise<void> {
		if (this.modes.length > 0 && !this.modes.includes(modeId)) throw new Error(`${this.opts.name} has no ${modeId} mode`);
		await this.conn!.request('session/set_mode', {sessionId: this.sessionId, modeId});
	}

	// A new model for this chat: at once, or with the next message while it answers or is not running.
	async setModel(model: string): Promise<void> {
		this.wantedModel = model;
		this.modelChanged = true;
		if (this.state === 'idle' && this.conn && !this.conn.closed && !this.starting && this.sessionId !== undefined) await this.syncModel();
	}

	private async syncModel(): Promise<void> {
		const model = this.wantedModel;
		this.modelChanged = false;
		if (model === undefined || model === this.model || !this.conn) return;
		try {
			await this.conn.request('session/set_model', {sessionId: this.sessionId, modelId: model});
		} catch (err) {
			this.wantedModel = this.model;
			this.opts.log.warn('model not taken', {err});
			throw new Error(`${this.opts.name} did not take the model ${model}: ${this.opts.redact(err instanceof Error ? err.message : String(err))}`);
		}
		this.model = model;
		this.ui({kind: 'session', sessionId: this.sessionId!, model});
	}

	private isClosed(): boolean {
		return this.state === 'closed';
	}

	// --- yena's console

	private async consoleCall(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const turn = this.turn;
		if (!turn || turn.interrupted || !this.consoleTools || !isConsoleTool(name)) return {content: [{type: 'text', text: 'The chat is not answering now.'}], isError: true};
		this.answer.showConsoleCall(name, args);
		this.busy++;
		try {
			if (name === SKILL_TOOL) return callSkill(this.opts.skills, args);
			if (name === PLAN_TOOL) return this.updatePlan(args);
			if (name === SEGMENTS_TOOL) return this.opts.segments!.call(this.sessionId!, args);
			return name === EDIT_TOOL ? await this.editInstructions(args, signal) : await this.consoleTools.call(name, args, signal);
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	private updatePlan(args: Record<string, unknown>): ToolResult {
		const steps = stepsOf(args);
		if (!steps) return {content: [{type: 'text', text: 'Give steps: a list of {content, status}.'}], isError: true};
		this.showPlan(steps);
		const left = steps.filter(s => s.status !== 'completed').length;
		return {content: [{type: 'text', text: steps.length === 0 ? 'There is no plan now.' : left === 0 ? 'The plan is done.' : `The user sees the plan: ${steps.length - left} of ${steps.length} done.`}]};
	}

	private showPlan(items: PlanItem[]): void {
		this.plan = items;
		this.ui({kind: 'plan', items: [...items]});
	}

	// The instructions hold for every model, so the user confirms each change; only acceptEdits stands for that, as it does
	// for other edits. The check of auto mode never decides here.
	private async editInstructions(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const file = this.opts.instructionsFile;
		const reply = (text: string, isError: boolean): ToolResult => ({content: [{type: 'text', text}], ...(isError && {isError: true})});
		const {old_string: from, new_string: to} = args;
		if (!file) return reply(`${this.alias} cannot be changed in this chat.`, true);
		if (typeof from !== 'string' || typeof to !== 'string') return reply('Give old_string and new_string.', true);
		if (this.mode === 'plan') return reply('Plan mode changes no files.', true);
		const problem = file.edit(from, to, true);
		if (problem !== undefined) return reply(problem, true);
		if (this.mode === 'acceptEdits') this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: 'Edit', summary: clampChars(file.path, 200)}});
		else if (!(await this.confirmEdit(file.path, from, to, signal))) return reply('The user did not allow the change.', true);
		// The file may have changed while the user read the question.
		const failed = file.edit(from, to, false);
		return failed === undefined ? reply(`${this.alias} is changed. The change holds for every assistant, in new chats.`, false) : reply(failed, true);
	}

	private async confirmEdit(file: string, from: string, to: string, signal: AbortSignal): Promise<boolean> {
		if (signal.aborted || !this.turn || this.turn.interrupted) return false;
		return this.questions.confirm(editRequest({seq: this.questions.next(), file, from, to, cwd: this.opts.cwd}), signal);
	}

	// --- the agents of a module chat

	private async tableCall(table: Table, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const turn = this.turn;
		if (!turn || turn.interrupted) return {content: [{type: 'text', text: 'The chat is not answering now.'}], isError: true};
		this.answer.flushThought();
		this.answer.flushText(false);
		this.busy++;
		try {
			return await table.call(name, args, AbortSignal.any([signal, turn.ended.signal]), event => {
				// An ended turn has closed its calls already.
				if (this.turn !== turn) return;
				if (event.kind === 'tool-use') {
					this.calling.add(event.toolUseId);
					turn.stats.use(event.toolUseId, event.name, isRecord(event.input) ? event.input : {});
				} else if (event.kind === 'tool-result') {
					this.calling.delete(event.toolUseId);
					turn.stats.result(event.toolUseId, event.isError);
				}
				this.ui(event);
			});
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	// --- auto mode

	// Undefined when the action may run; otherwise why the user is asked.
	private async autoAsks(action: {tool: string; input: Record<string, unknown>}): Promise<string | undefined> {
		const turn = this.turn;
		const auto = this.opts.auto;
		if (!turn || !auto) return NOT_CHECKED;
		this.busy++;
		try {
			const verdict = await auto.judge.judge({...action, cwd: this.opts.cwd}, this.said, turn.ended.signal);
			// The mode can change while the check runs.
			if (verdict.allow && this.mode === 'auto' && this.turn === turn && !turn.interrupted) return undefined;
			if (verdict.reason === NOT_CHECKED && !this.autoFailed && this.turn === turn && !turn.interrupted) {
				this.autoFailed = true;
				this.emit({type: 'mode', mode: this.mode, note: 'Auto mode could not check this action, so yena asks you; the mode stays on'});
			}
			return verdict.reason || 'auto mode was not sure';
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	private async confirmCommand(req: CommandConfirmRequest, signal: AbortSignal): Promise<boolean> {
		const stopped = (): boolean => signal.aborted || !this.turn || this.turn.interrupted;
		if (stopped()) return false;
		const key = commandKey(req);
		// A question from a running command is always put to the user.
		const question = req.question;
		const alwaysOk = question === undefined && this.mode !== 'plan' && !neverAlways(key);
		if (alwaysOk && this.approved.has(key)) {
			this.emit({type: 'audit', entry: {outcome: 'always-allowed', toolName: 'Command', summary: clampChars(req.line, 200)}});
			return true;
		}
		let unsure: string | undefined;
		if (this.mode === 'auto' && question === undefined && !neverAlways(key)) {
			unsure = await this.autoAsks({tool: 'yena console command', input: {command: req.line}});
			if (stopped()) return false;
			if (unsure === undefined) {
				this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: 'Command', summary: clampChars(req.line, 200)}});
				return true;
			}
		}
		const request = commandRequest({seq: this.questions.next(), line: req.line, question, cwd: this.opts.cwd, unsure, always: alwaysOk ? key : undefined});
		return this.questions.confirm(request, signal, alwaysOk ? () => this.approved.add(key) : undefined);
	}

	answerPermission(id: string, decision: PermissionDecision): boolean {
		return this.questions.answer(id, decision);
	}

	reset(): void {
		if (this.state === 'running') throw new Error('yena is still answering');
		if (this.proc) this.stop(this.proc);
		this.conn?.end();
		this.sessionId = undefined;
		this.given = undefined;
		this.recorded = undefined;
		this.approved.clear();
		this.said = [];
		this.fork = undefined;
		this.seed = undefined;
		this.renewing = undefined;
		this.model = undefined;
		this.title = undefined;
		this.plan = [];
		this.context = undefined;
	}

	close(): void {
		if (this.state === 'closed') return;
		if (this.turn) this.endTurn('interrupted', undefined);
		this.setState('closed');
		this.opts.table?.close();
		this.opts.auto?.judge.close();
		if (this.proc) this.stop(this.proc);
		this.conn?.end();
	}

	end(): void {
		this.close();
	}

	setTitle(title: string): void {
		this.title = title;
		this.emit({type: 'title', title});
	}

	private stop(proc: AgentProcess): void {
		stopProcess(proc);
	}

	// --- agent to client

	private onNotification(method: string, params: unknown): void {
		if (method !== 'session/update' || !isRecord(params) || this.loading) return;
		if (params['sessionId'] !== this.sessionId) return;
		const update = params['update'];
		if (!isRecord(update)) return;
		if (this.turn) this.armSilence();
		switch (update['sessionUpdate']) {
			case 'agent_message_chunk': {
				const text = contentText(update['content']);
				if (text === undefined || !this.turn) return;
				const modeText = this.opts.dialect?.modeText?.exec(text)?.[1];
				if (modeText !== undefined) return this.onModeUpdate(modeText);
				this.answer.addText(text, isRecord(update['_meta']) && update['_meta']['reset'] === true);
				return;
			}
			case 'agent_thought_chunk': {
				const text = contentText(update['content']);
				if (text === undefined || !this.turn) return;
				this.answer.addThought(text);
				return;
			}
			case 'tool_call':
			case 'tool_call_update':
				// The calls of a module chat are shown by its table, as calls of agents.
				if (this.turn && !this.opts.table) this.answer.onToolCall(update, this.turn.stats);
				return;
			case 'plan':
				return this.showPlan(readPlan(update['entries']));
			case 'available_commands_update':
				this.commands = readCommands(update['availableCommands']);
				return;
			case 'current_mode_update': {
				const id = str(update['currentModeId']);
				if (id !== undefined) this.onModeUpdate(id);
				return;
			}
			case 'token_usage':
				this.meter.update(update);
				return;
			case 'usage_update': {
				this.meter.update(update);
				const used = update['used'];
				const size = update['size'];
				if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return;
				this.context = {used, ...(typeof size === 'number' && size > 0 && {limit: size})};
				this.ui({kind: 'context', ...this.context});
				return;
			}
			default:
				return;
		}
	}

	private onModeUpdate(id: string): void {
		const mode: ChatMode = id === 'plan' ? 'plan' : this.mode === 'plan' ? 'default' : this.mode;
		if (mode === this.mode) return;
		this.mode = mode;
		this.emit({type: 'mode', mode});
	}

	// The call of a tool of yena's own server for this chat, as its CLI names such calls.
	private serverCall(call: ToolCall): ServerCall | undefined {
		const server = this.console?.entry.name;
		return server === undefined ? undefined : (this.opts.dialect?.serverCall ?? plainServerCall)(call, server);
	}

	private async onRequest(method: string, params: unknown): Promise<unknown> {
		if (method !== 'session/request_permission') throw methodNotFound(method);
		if (!isRecord(params) || params['sessionId'] !== this.sessionId || !this.turn || this.turn.interrupted) return cancelled;
		const options = readOptions(params['options']);
		const known = isRecord(params['toolCall']) ? this.answer.call(str(params['toolCall']['toolCallId']) ?? '') : undefined;
		const call = readToolCall(params['toolCall'], known);
		if (!call) return cancelled;
		const allowOnce = options.find(o => o.kind === 'allow_once')?.optionId;
		const allowAlways = options.find(o => o.kind === 'allow_always');
		const reject = options.find(o => o.kind === 'reject_once')?.optionId ?? options.find(o => o.kind === 'reject_always')?.optionId;
		const request = toolRequest(call, {seq: this.questions.next(), id: this.opts.id, cwd: this.opts.cwd, alwaysLabel: allowAlways?.name});
		// Yena's own console asks for itself, per command. The name is new at every start, so no other server has it.
		const own = this.serverCall(call)?.tool;
		if (allowOnce && own !== undefined && isConsoleTool(own)) return selected(allowOnce);
		if (this.opts.table) return allowOnce && own !== undefined ? selected(allowOnce) : reject ? selected(reject) : cancelled;
		const summary = clampChars(String(request.input['command'] ?? request.path ?? request.input['__mcpTool'] ?? ''), 200);
		if (this.opts.denyAll || (this.opts.without?.length && this.opts.without.includes(TOOL_KINDS[call.kind ?? ''] ?? 'bash'))) {
			this.emit({type: 'audit', entry: {outcome: 'denied-by-policy', toolName: request.toolName, summary}});
			return reject ? selected(reject) : cancelled;
		}
		if (
			this.mode === 'acceptEdits' &&
			allowOnce &&
			(request.toolName === 'Edit' || request.toolName === 'Write') &&
			request.path !== undefined &&
			this.opts.editable?.(request.path) === true
		) {
			this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: request.toolName, summary}});
			return selected(allowOnce);
		}
		if (this.mode === 'auto' && allowOnce && this.opts.auto?.userDecides(request) === false) {
			const turn = this.turn;
			const edit = (request.toolName === 'Edit' || request.toolName === 'Write') && request.path !== undefined && this.opts.editable?.(request.path) === true;
			const unsure = edit ? undefined : await this.autoAsks({tool: request.toolName, input: request.input});
			if (this.turn !== turn || turn.interrupted) return cancelled;
			if (unsure === undefined) {
				this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: request.toolName, summary}});
				return selected(allowOnce);
			}
			request.highlights = whyAsked(unsure);
		}
		return new Promise(resolve => {
			this.questions.ask(request, d => {
				if (d.kind === 'allow') {
					const always = d.always === true && allowAlways !== undefined;
					const option = always ? allowAlways.optionId : allowOnce;
					if (option !== undefined) {
						resolve(selected(option));
						return always ? 'always-allowed' : 'allowed';
					}
				}
				resolve(d.kind === 'deny' && reject ? selected(reject) : cancelled);
				return d.kind === 'deny' ? 'denied' : 'cancelled';
			});
		});
	}
}
