import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {Logger} from '../../../src/api.js';
import {AcpConnection, AcpError, isRecord, methodNotFound} from './acp.js';
import type {ModelAdapter, Rec, SignIn, Tier} from './adapter.js';
import type {HistoryMessage} from './deps/chat.js';
import type {Keys} from './keys.js';
import {contentText} from './map.js';
import type {ModelPaths} from './paths.js';
import type {AgentProcess} from './process.js';

// A model that only writes text: an HTTP API, a local server, anything that turns messages into text. It becomes a
// provider like any other because yena itself plays its CLI: an agent that speaks ACP over two pipes in this process.

export type TextMessage = {role: 'user' | 'assistant'; text: string; images?: {mediaType: string; data: string}[]};

export type TextRequest = {
	model?: string;
	system?: string;
	/** The conversation so far, oldest first; the last one is what it answers. */
	messages: readonly TextMessage[];
	/** Undefined for a model without a key. */
	key?: string;
	signal: AbortSignal;
	/** Tell what the answer took, when the service says; else it is reckoned from the length of the texts. */
	used(tokens: {input: number; output: number}): void;
};

/** Answers in pieces, as they come. Throws when it could not. */
export type Complete = (req: TextRequest) => AsyncIterable<string>;

type AgentOptions = {
	complete: Complete;
	/** The model when the chat names none. */
	model: string;
	images: boolean;
	system: () => string | undefined;
	key?: string;
	/** What was said in a session this process has not seen. */
	history: (sessionId: string) => readonly HistoryMessage[];
	log: Logger;
};

type Conversation = {messages: TextMessage[]; model: string; answering?: AbortController};

// Rough, for a service that does not count: about right for English, too low for other scripts.
const CHARS_PER_TOKEN = 4;

const readPrompt = (blocks: unknown): TextMessage => {
	const list = Array.isArray(blocks) ? blocks.filter(isRecord) : [];
	const images = list.flatMap(b => (b['type'] === 'image' && typeof b['data'] === 'string' && typeof b['mimeType'] === 'string' ? [{mediaType: b['mimeType'], data: b['data']}] : []));
	const text = list.flatMap(b => contentText(b) ?? []).join('\n\n');
	return {role: 'user', text, ...(images.length > 0 && {images})};
};

/** The stand-in for a CLI: what a chat or a second model beside it starts. */
export function textAgent(o: AgentOptions): AgentProcess {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const events = new EventEmitter();
	const open = new Map<string, Conversation>();
	let gone = false;

	const exit = (signal: NodeJS.Signals | null): void => {
		if (gone) return;
		gone = true;
		for (const c of open.values()) c.answering?.abort();
		stdout.end();
		stderr.end();
		setImmediate(() => events.emit('exit', signal === null ? 0 : null, signal));
	};

	const conversation = (params: Rec): Conversation => {
		const c = open.get(String(params['sessionId']));
		if (!c) throw new AcpError('There is no such session');
		return c;
	};

	const answer = async (sessionId: string, c: Conversation, prompt: TextMessage): Promise<Rec> => {
		const controller = new AbortController();
		c.answering = controller;
		const system = o.system();
		let text = '';
		let used: {input: number; output: number} | undefined;
		try {
			for await (const piece of o.complete({
				model: c.model,
				...(system !== undefined && {system}),
				messages: [...c.messages, prompt],
				...(o.key !== undefined && {key: o.key}),
				signal: controller.signal,
				used: t => void (used = t),
			})) {
				if (controller.signal.aborted) break;
				text += piece;
				conn.notify('session/update', {sessionId, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: piece}}});
			}
		} catch (err) {
			if (!controller.signal.aborted) {
				o.log.warn('text model failed', {err});
				throw err;
			}
		} finally {
			delete c.answering;
		}
		// What it managed to say before a stop is part of the conversation, as in the record.
		if (text !== '') c.messages.push(prompt, {role: 'assistant', text});
		const read = [system ?? '', ...[...c.messages, ...(text === '' ? [prompt] : [])].map(m => m.text)].join('').length - text.length;
		const tokens = used ?? {input: Math.ceil(read / CHARS_PER_TOKEN), output: Math.ceil(text.length / CHARS_PER_TOKEN)};
		return {stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn', usage: {inputTokens: tokens.input, outputTokens: tokens.output}, ...(!used && {_meta: {about: true}})};
	};

	const described = (c: Conversation): Rec => ({models: {currentModelId: c.model, availableModels: []}});

	const request = async (method: string, raw: unknown): Promise<unknown> => {
		const params = isRecord(raw) ? raw : {};
		switch (method) {
			case 'initialize':
				return {protocolVersion: 1, agentCapabilities: {loadSession: true, promptCapabilities: {image: o.images}}, authMethods: []};
			case 'authenticate':
				return {};
			case 'session/new': {
				const id = randomUUID();
				const c: Conversation = {messages: [], model: o.model};
				open.set(id, c);
				return {sessionId: id, ...described(c)};
			}
			case 'session/load': {
				const id = String(params['sessionId']);
				const c: Conversation = open.get(id) ?? {messages: o.history(id).map(m => ({role: m.role, text: m.text})), model: o.model};
				open.set(id, c);
				return described(c);
			}
			case 'session/set_model':
				conversation(params).model = String(params['modelId']);
				return {};
			case 'session/prompt': {
				const c = conversation(params);
				if (c.answering) throw new AcpError('It is still answering');
				return answer(String(params['sessionId']), c, readPrompt(params['prompt']));
			}
			default:
				throw methodNotFound(method);
		}
	};

	const conn = new AcpConnection(stdin, stdout, {
		request,
		notification: (method, params) => {
			if (method === 'session/cancel' && isRecord(params)) open.get(String(params['sessionId']))?.answering?.abort();
		},
		closed: () => exit(null),
	});

	return {
		stdin,
		stdout,
		stderr,
		kill: signal => exit(signal ?? 'SIGTERM'),
		once: (event: 'exit' | 'error', cb: Parameters<EventEmitter['once']>[1]) => void events.once(event, cb),
	};
}

export type TextModel = {
	id: string;
	name: string;
	label?: string;
	paths: ModelPaths;
	complete: Complete;
	/** The model of a new chat, and the ones for each strength when there are several. */
	model: string;
	tiers?: Readonly<Record<Tier, string>>;
	/** It takes pictures. */
	images?: boolean;
	/** Where its key is; none for a model that needs no key (a local one). */
	keys?: Keys;
	history: (sessionId: string) => readonly HistoryMessage[];
	log: Logger;
};

type TextSignIn = SignIn & {key?: string};

/** The adapter of a model that only writes text. It does the work that needs no tools, in any chat or as a second model. */
export function textModel(m: TextModel): ModelAdapter<TextSignIn> {
	const key = async (): Promise<{account: string; value?: string}> => {
		if (!m.keys) return {account: 'no key needed'};
		const found = await m.keys.find();
		if (!found) throw new Error(`${m.name} needs an API key, and none is stored. Add one: account add <name> --kind ${m.keys.kind}, then account secret <name> key, then account grant ${m.id}`);
		return found;
	};
	const start = (signIn: TextSignIn, system: () => string | undefined, model: string | undefined): AgentProcess =>
		textAgent({
			complete: m.complete,
			model: model ?? m.model,
			images: m.images === true,
			system,
			...(signIn.key !== undefined && {key: signIn.key}),
			history: m.history,
			log: m.log,
		});
	return {
		id: m.id,
		name: m.name,
		label: m.label ?? m.name,
		abilities: {tools: false, images: m.images === true},
		paths: m.paths,
		...(m.tiers && {tiers: m.tiers}),
		redact: text => m.keys?.redact(text) ?? text,
		admit: async () => void (await key()),
		signIn: async unattended => {
			const {account, value} = await key();
			return {
				auth: {methodId: 'none'},
				account,
				followUps: true,
				...(value !== undefined && {key: value}),
				...(unattended && {notKept: 'A chat of yours cannot be resumed by an unattended run'}),
			};
		},
		prepare: async (signIn, plan) => ({
			sandboxed: true,
			start: launch => start(signIn, plan.instructions, launch.model),
			second: ({system, model}) => ({spawn: () => start(signIn, () => system, model), session: {cwd: plan.cwd, mcpServers: []}}),
		}),
		describe: () => [{label: 'Abilities', value: 'text only: no files, commands or console'}],
	};
}
