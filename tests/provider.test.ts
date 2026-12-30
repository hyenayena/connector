import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Credentials, LogFields, Logger} from '../../../src/api.js';
import type {ModelAdapter, SignIn} from '../src/adapter.js';
import {chatProvider, formatCarry, type ChatEvent, type ChatProfile, type ChatProvider, type ChatSession, type OpenEnv} from '../src/deps/chat.js';
import {createKeys} from '../src/keys.js';
import {modelPaths} from '../src/paths.js';
import {modelPlugin} from '../src/plugin.js';
import {createHub, createModelProvider, MAX_OPEN} from '../src/provider.js';
import {Store} from '../src/store.js';
import {FakeAgent, fakeBridge, mcp, noopLog} from '../src/testing.js';
import {textModel, type Complete, type TextRequest} from '../src/text.js';

// Models that no module of yena knows: one whose CLI speaks plain ACP, one that only writes text. Nothing in the
// connector or in chat may need more than their adapters say.

const io: OpenEnv = {print: () => undefined, notice: () => undefined, wait: async () => true};

const place = (id: string) => {
	const root = mkdtempSync(path.join(tmpdir(), `connector-${id}-`));
	const dataDir = path.join(root, 'data', id);
	mkdirSync(dataDir, {recursive: true});
	const paths = modelPaths(dataDir, path.join(root, 'modules', id));
	return {root, dataDir, paths, store: new Store(paths.stateFile, paths.historyDir)};
};

type Line = {level: string; message: string; fields?: LogFields; trace?: string};

const recorder = () => {
	const lines: Line[] = [];
	const traces = new AsyncLocalStorage<string>();
	let n = 0;
	const at = (level: string) => (message: string, fields?: LogFields) => void lines.push({level, message, ...(fields && {fields}), ...(traces.getStore() !== undefined && {trace: traces.getStore()!})});
	const log: Logger = {
		error: at('error'),
		warn: at('warn'),
		info: at('info'),
		debug: at('debug'),
		child: () => log,
		addRedactor: () => undefined,
		trace: run => traces.run(`t${++n}`, run),
	};
	return {log, lines};
};

const plainModel = (log: Logger = noopLog) => {
	const at = place('plain');
	const agents: FakeAgent[] = [];
	const asked: string[] = [];
	const start = (system?: string) => {
		const agent = new FakeAgent(`s-${agents.length + 1}`);
		agent.handlers['session/prompt'] = (p, msg) => {
			const text: string = p.prompt.at(-1).text;
			asked.push(text);
			agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: system === undefined ? `did ${text}` : `{"verdict":"allow"}`}});
			setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 1);
			return undefined;
		};
		agents.push(agent);
		return agent.process();
	};
	const adapter: ModelAdapter = {
		id: 'plain',
		name: 'Plain',
		label: 'Plain CLI',
		abilities: {tools: true, images: false},
		paths: at.paths,
		redact: t => t,
		admit: async () => undefined,
		signIn: async () => ({auth: {methodId: 'key'}, account: 'none', followUps: true}),
		prepare: async () => ({sandboxed: false, start: () => start(), second: ({system}) => ({spawn: () => start(system), session: {cwd: at.paths.asideDir, mcpServers: []}})}),
		describe: () => [],
	};
	const hub = createHub();
	const provider = createModelProvider(adapter, {store: at.store, log, rules: async () => ({resolvePolicy: async () => ({writable: [], readOnly: [], deny: [], askRead: [], askWrite: [], truncated: false}) as never})}, hub);
	return {...at, provider, agents, asked, hub};
};

const say = (session: ChatSession, text: string): Promise<{answer: string; outcome: string; error?: string}> =>
	new Promise(resolve => {
		const parts: string[] = [];
		const off = session.subscribe((e: ChatEvent) => {
			if (e.type === 'ui' && e.event.kind === 'text') parts.push(e.event.text);
			if (e.type !== 'turn-end') return;
			off();
			resolve({answer: parts.join(''), outcome: e.outcome, ...(e.error !== undefined && {error: e.error})});
		});
		session.send(text);
	});

const open = async (provider: ChatProvider, req: Partial<Parameters<ChatProvider['open']>[0]> = {}, env: OpenEnv = io) => (await provider.open({origin: 'user', fresh: true, ...req}, env))!;

const textual = (complete: Complete, extra: {keys?: boolean; log?: Logger} = {}) => {
	const at = place('words');
	const log = extra.log ?? noopLog;
	const adapter = textModel({
		id: 'words',
		name: 'Words',
		paths: at.paths,
		complete,
		model: 'words-1',
		tiers: {light: 'words-s', standard: 'words-1', strong: 'words-1', max: 'words-1'},
		...(extra.keys && {keys: createKeys({id: 'words', kind: 'words-key', variable: 'WORDS_API_KEY', env: {WORDS_API_KEY: 'k-123456789'}, log})}),
		history: id => at.store.history(id),
		log,
	});
	return {...at, adapter, provider: createModelProvider(adapter, {store: at.store, log}, createHub())};
};

const echo = (seen: TextRequest[] = []): Complete =>
	async function* (req) {
		seen.push(req);
		yield 'you said ';
		yield req.messages.at(-1)!.text;
	};

test('a model with a CLI that speaks plain ACP is a whole provider: chat, record, resume, copy, console, ask', async () => {
	const m = plainModel();
	assert.deepEqual(m.provider.abilities, {tools: true, images: false});
	const chat = await open(m.provider, {}, {...io, commandBridge: fakeBridge(req => ({status: 'ok', output: `ran ${req.line}`}))});
	assert.deepEqual(await say(chat.session, 'one'), {answer: 'did one', outcome: 'ok'});
	const server = m.agents[0]!.received.find(r => r.method === 'session/new')!.params.mcpServers[0];
	const tools = await mcp(server, 'tools/list', {});
	assert.ok(tools.result.tools.some((t: {name: string}) => t.name === 'run_command'));
	chat.close();
	await chat.flush();
	assert.deepEqual(await m.provider.history('s-1'), [{role: 'user', text: 'one'}, {role: 'assistant', text: 'did one'}]);

	const again = await open(m.provider, {fresh: false});
	assert.equal(again.resume, 's-1');
	assert.ok(m.agents[1]!.received.some(r => r.method === 'session/load'));
	// It cannot copy a chat itself: the copy is a new session told what was said.
	const copy = await open(m.provider, {resume: 's-1', fork: true});
	await say(copy.session, 'two');
	assert.match(JSON.stringify(m.agents.at(-1)!.received.find(r => r.method === 'session/prompt')!.params), /did one/);
	again.close();
	copy.close();
	await Promise.all([again.flush(), copy.flush()]);

	const printed: string[] = [];
	await m.provider.ask({origin: 'user', text: 'three', fresh: true}, {print: t => void printed.push(t)});
	assert.ok(printed.includes('did three'));
});

test('a model with tools leads a module chat; one that only writes text is told it cannot', async () => {
	const profile: ChatProfile = {
		id: 'pair',
		owner: 'pair',
		banner: '',
		noun: 'pair',
		args: [],
		appendSystemPrompt: 'You lead.',
		mainTools: ['Agent', 'SendMessage'],
		agents: {critic: {description: 'doubts', prompt: 'You doubt.', label: 'Critic'}},
	} as unknown as ChatProfile;
	const m = plainModel();
	const chat = await open(m.provider, {profile});
	const [server] = m.agents[0]!.received.find(r => r.method === 'session/new')!.params.mcpServers;
	assert.deepEqual((await mcp(server, 'tools/list', {})).result.tools.map((t: {name: string}) => t.name), ['Agent', 'SendMessage']);
	chat.close();
	await chat.flush();
	await assert.rejects(open(textual(echo()).provider, {profile}), /Words only writes text, so it cannot lead a module chat/);
});

test('a model that only writes text is a provider made from one function: chat, resume from the record, ask', async () => {
	const seen: TextRequest[] = [];
	const m = textual(echo(seen), {keys: true});
	assert.deepEqual(m.provider.abilities, {tools: false, images: false});
	assert.deepEqual(m.provider.modes, ['default']);
	const chat = await open(m.provider, {}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	assert.equal(chat.model, 'words-1');
	assert.equal(chat.account, 'WORDS_API_KEY');
	assert.deepEqual(await say(chat.session, 'hi'), {answer: 'you said hi', outcome: 'ok'});
	await say(chat.session, 'more');
	assert.equal(seen[0]!.key, 'k-123456789');
	assert.deepEqual(seen[1]!.messages.map(x => `${x.role}: ${x.text}`), ['user: hi', 'assistant: you said hi', 'user: more']);
	chat.close();
	await chat.flush();

	const again = await open(m.provider, {fresh: false, model: 'words-2'});
	await say(again.session, 'back');
	assert.deepEqual(seen[2]!.messages.map(x => x.text), ['hi', 'you said hi', 'more', 'you said more', 'back'], 'a new process knows the chat from the record');
	assert.equal(seen[2]!.model, 'words-2');
	again.close();
	await again.flush();
	assert.equal(m.provider.redact('it is k-123456789'), 'it is [words key]');
});

test('a text model tells what a turn took: its own count, or one reckoned from the texts', async () => {
	const turn = async (complete: Complete): Promise<unknown> => {
		const chat = await open(textual(complete).provider);
		let usage: unknown;
		chat.session.subscribe(e => void (e.type === 'turn-end' && (usage = e.usage)));
		await say(chat.session, 'hi');
		chat.close();
		await chat.flush();
		return usage;
	};
	const zero = {calls: 1, cacheRead: 0, cacheWrite: 0};
	assert.deepEqual(await turn(async function* (req) {
		req.used({input: 70, output: 8});
		yield 'ok';
	}), {...zero, input: 70, output: 8});
	const {about, input, output} = (await turn(echo())) as {about?: boolean; input: number; output: number};
	assert.equal(about, true);
	assert.equal(output, 3);
	assert.ok(input > 0);
});

test('the second model of a text model has its own prompt and no memory of the chat', async () => {
	const seen: TextRequest[] = [];
	const m = textual(echo(seen));
	const signIn = await m.adapter.signIn(false);
	const prepared = await m.adapter.prepare(signIn, {kind: 'chat', cwd: m.root, policy: {writable: [], readOnly: [], deny: [], askRead: [], askWrite: []}, notice: () => undefined, instructions: () => 'be brief'});
	const {Aside} = await import('../src/aside.js');
	const aside = new Aside({name: 'Words', open: () => prepared.second({system: 'You judge.', model: 'words-s'}), auth: signIn.auth, remembers: false, idleMs: 1000, timeoutMs: 1000, redact: t => t, log: noopLog});
	assert.equal(await aside.ask('fine?'), 'you said fine?');
	aside.close();
	assert.equal(seen[0]!.system, 'You judge.');
	assert.equal(seen[0]!.model, 'words-s');
});

test('a text model is stopped by an interrupt, and an error of its API ends the turn with the reason and without the key', async () => {
	const waits = textual(async function* (req) {
		yield 'begun';
		await new Promise(resolve => req.signal.addEventListener('abort', resolve, {once: true}));
	});
	const chat = await open(waits.provider);
	const turn = say(chat.session, 'long');
	while (chat.session.state !== 'running') await new Promise(r => setTimeout(r, 1));
	await new Promise(r => setTimeout(r, 10));
	await chat.session.interrupt();
	assert.equal((await turn).outcome, 'interrupted');
	chat.close();
	await chat.flush();

	const {log, lines} = recorder();
	const broken = textual(async function* () {
		throw new Error('401: k-123456789 is out of credit');
	}, {keys: true, log});
	const failing = await open(broken.provider);
	const ended = await say(failing.session, 'a private question');
	assert.equal(ended.outcome, 'error');
	assert.match(ended.error!, /401: \[words key\] is out of credit/);
	failing.close();
	await failing.flush();
	assert.ok(lines.some(l => l.message === 'turn failed'));
	assert.ok(!JSON.stringify(lines).includes('private question'), 'the log has no words of the chat');
});

test('every step of a turn is in the log, and the records of one turn share a trace', async () => {
	const {log, lines} = recorder();
	const m = plainModel(log);
	const chat = await open(m.provider);
	await say(chat.session, 'a private question');
	await say(chat.session, 'another');
	chat.close();
	await chat.flush();
	const messages = lines.map(l => l.message);
	for (const wanted of ['model process started', 'chat opened', 'turn started', 'turn ended', 'chat closed']) assert.ok(messages.includes(wanted), wanted);
	const traceOf = (message: string) => lines.filter(l => l.message === message).map(l => l.trace);
	assert.equal(new Set(traceOf('turn started')).size, 2, 'each turn has a trace of its own');
	assert.deepEqual(traceOf('turn ended'), traceOf('turn started'));
	assert.ok(!JSON.stringify(lines).includes('private question'));
});

test('the chats of one provider are bounded, and a chat opens once', async () => {
	const m = plainModel();
	const chats = [];
	for (let i = 0; i < MAX_OPEN; i++) chats.push(await open(m.provider));
	await assert.rejects(open(m.provider), /chats are open here, the most at once/);
	for (const c of chats) {
		c.close();
		await c.flush();
	}
	assert.equal((await m.provider.running()).sessions.length, 0);
});

test('stored keys: the first usable one, never without a grant, and hidden everywhere once found', async () => {
	const denied = Object.assign(new Error('no'), {code: 'CREDENTIAL_ACCESS'});
	const credentials = (list: () => Promise<unknown>): Credentials => ({available: () => true, list, read: async (name: string) => (name === 'empty' ? '' : `key-of-${name}`)}) as unknown as Credentials;
	const redactors: ((t: string) => string)[] = [];
	const log = {...noopLog, addRedactor: (r: (t: string) => string) => void redactors.push(r)};
	const make = (list: () => Promise<unknown>, env: NodeJS.ProcessEnv = {}) => createKeys({id: 'words', kind: 'words-key', variable: 'WORDS_API_KEY', credentials: credentials(list), env, log});
	const some = [
		{name: 'off', disabled: true, missing: []},
		{name: 'half', disabled: false, missing: ['key']},
		{name: 'empty', disabled: false, missing: []},
		{name: 'good', disabled: false, missing: []},
	];
	const keys = make(async () => some);
	assert.deepEqual(await keys.find(), {account: 'good', value: 'key-of-good'});
	assert.equal(keys.redact('x key-of-good y'), 'x [words key] y');
	assert.equal(redactors[0]!('key-of-good'), '[words key]', 'the log hides it too');
	assert.deepEqual(await make(async () => [], {WORDS_API_KEY: 'from-env'}).find(), {account: 'WORDS_API_KEY', value: 'from-env'});
	assert.equal(await make(async () => []).find(), undefined);
	await assert.rejects(make(() => Promise.reject(denied), {WORDS_API_KEY: 'from-env'}).find(), /account grant words/);
});

test('a module of a model is its adapter; when it is replaced its provider leaves chat and its chats end', async () => {
	const at = place('swap');
	writeFileSync(path.join(at.dataDir, 'x'), '');
	const dispose: (() => void)[] = [];
	const listeners = process.listenerCount('exit');
	const agents: FakeAgent[] = [];
	const plugin = modelPlugin(at.paths.moduleDir, ({paths}) => ({
		adapter: {
			id: 'swap',
			name: 'Swap',
			label: 'Swap',
			abilities: {tools: true, images: false},
			paths,
			redact: t => t,
			admit: async () => undefined,
			signIn: async (): Promise<SignIn> => ({auth: {methodId: 'key'}, account: 'none', followUps: true}),
			prepare: async () => ({
				sandboxed: false,
				start: () => {
					agents.push(new FakeAgent());
					return agents.at(-1)!.process();
				},
				second: () => assert.fail('no second model is asked'),
			}),
			describe: () => [],
		},
		command: {description: 'Swap', modelHint: 'swap-1', status: () => ['Swap: ready']},
	}));
	const [command] = await plugin({dataDir: at.dataDir, events: {emit: () => undefined, on: () => () => undefined}, onDispose: (fn: () => void) => void dispose.push(fn)} as never);
	const printed: string[] = [];
	await command!.run(['status'], {print: (t: string) => void printed.push(t)} as never);
	assert.match(printed[0]!, /^Swap: ready\nChat model: default/);
	const chat = await open(chatProvider('swap')!);
	for (const fn of dispose) fn();
	assert.equal(chatProvider('swap'), undefined);
	assert.equal(chat.session.state, 'closed');
	assert.ok(agents[0]!.killed.length > 0);
	assert.equal(process.listenerCount('exit'), listeners);
});

test('segments: a folded part of the chat is left out of a new session of the model, and only then', async () => {
	const m = plainModel();
	const chat = await open(m.provider, {}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	const call = async (args: Record<string, unknown>): Promise<string> => {
		const agent = m.agents.at(-1)!;
		const server = agent.received.find(r => r.method === 'session/new')!.params.mcpServers[0];
		const own = agent.handlers['session/prompt']!;
		let text = '';
		agent.handlers['session/prompt'] = (p, msg) => {
			agent.handlers['session/prompt'] = own;
			void mcp(server, 'tools/call', {name: 'segments', arguments: args}).then(r => {
				text = r.result.content[0].text;
				own(p, msg);
			});
			return undefined;
		};
		await say(chat.session, 'tidy up');
		return text;
	};
	await say(chat.session, 'the red door');
	await say(chat.session, 'the blue window');
	const first = chat.session.sessionId!;
	assert.match(await call({action: 'split', parts: [{from: 1, title: 'Door'}, {from: 2, title: 'Window'}]}), /1 · "Door"/);
	assert.match(await call({action: 'fold', parts: [{from: 1, summary: 'It is red.'}]}), /Folded: 1/);
	const prompts = await m.provider.prompts(first);
	await say(chat.session, 'still warm');
	assert.equal(m.agents.length, 1);

	const later = Date.now() + 60 * 60_000;
	const {now} = Date;
	Date.now = () => later;
	try {
		await say(chat.session, 'after a pause');
	} finally {
		Date.now = now;
	}
	assert.equal(m.agents.length, 2);
	const next = chat.session.sessionId!;
	assert.notEqual(next, first);
	const told = m.agents[1]!.received.find(r => r.method === 'session/prompt')!.params.prompt[0].text as string;
	assert.match(told, /\[Folded segment of this chat, messages 1 "Door"\. It is red\./);
	assert.match(told, /the blue window/);
	assert.doesNotMatch(told, /the red door/);
	// The user has the whole chat still, under its new id.
	assert.deepEqual((await m.provider.prompts(next)).slice(0, prompts.length), prompts);
	assert.deepEqual(await m.provider.prompts(first), []);
	assert.equal(await m.provider.lastSession(), next);

	assert.match(await call({action: 'unfold', parts: [{from: 1}]}), /^\[Unfolded segment 1 "Door"\]\nUser: the red door\n\nYou: did the red door$/);
	assert.equal(m.agents.length, 2);
	chat.close();
	await chat.flush();

	const copy = await open(m.provider, {resume: next, fork: true});
	await say(copy.session, 'in the copy');
	const seed = m.agents[2]!.received.find(r => r.method === 'session/prompt')!.params.prompt[0].text as string;
	assert.match(seed, /the red door/);
	copy.close();
	await copy.flush();
});

test('a chat in short: what the model holds of it, asked of a process of its own; the chat it went on from stays known', async () => {
	const m = plainModel();
	const chat = await open(m.provider);
	const carry = formatCarry('Old', 'the door is red');
	await new Promise<void>(resolve => {
		chat.session.subscribe((e: ChatEvent) => e.type === 'turn-end' && resolve());
		chat.session.send('one', {context: carry});
	});
	const id = chat.session.sessionId!;
	assert.equal(await m.provider.summarize!(id, {origin: 'user'}), '{"verdict":"allow"}');
	assert.match(m.asked.at(-1)!, /the door is red\n\nUser: one\n\nAssistant: did one\n<\/earlier-chat>/);
	assert.equal(m.agents.length, 2);
	assert.deepEqual(await m.provider.history(id), [{role: 'user', text: 'one'}, {role: 'assistant', text: 'did one'}]);
	await say(chat.session, 'two');
	const [first, second] = (await m.provider.prompts(id)).map(p => p.uuid);
	m.store.segments.write(id, {marks: [{at: first!, title: 'A', state: 'deleted'}, {at: second!, title: 'B', state: 'open'}]});
	await m.provider.summarize!(id, {origin: 'user'});
	assert.match(m.asked.at(-1)!, /^<earlier-chat>\nUser: two\n\nAssistant: did two\n<\/earlier-chat>/);
	chat.close();
	await chat.flush();
});

test('a deleted segment is erased from the record when the chat goes on without it', async () => {
	const m = plainModel();
	const chat = await open(m.provider, {}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	for (const text of ['the red door', 'the blue window', 'the green wall']) await say(chat.session, text);
	const id = chat.session.sessionId!;
	const uuids = (await m.provider.prompts(id)).map(p => p.uuid);
	m.store.segments.write(id, {marks: [{at: uuids[0]!, title: 'Door', state: 'deleted'}, {at: uuids[1]!, title: 'Window', state: 'folded'}, {at: uuids[2]!, title: 'Wall', state: 'open'}], force: true});
	await say(chat.session, 'go on');
	const next = chat.session.sessionId!;
	assert.notEqual(next, id);
	const told = m.agents[1]!.received.find(r => r.method === 'session/prompt')!.params.prompt[0].text as string;
	assert.doesNotMatch(told, /red door/);
	assert.match(told, /messages 1 "Window"/);
	assert.deepEqual((await m.provider.history(next)).map(h => h.text), ['the blue window', 'did the blue window', 'the green wall', 'did the green wall', 'go on', 'did go on']);
	assert.deepEqual(m.store.segments.read(next), {marks: [{at: uuids[1]!, title: 'Window', state: 'folded'}, {at: uuids[2]!, title: 'Wall', state: 'open'}]});
	assert.equal(await m.provider.title(next), 'the red door');
	const text = readdirSync(m.dataDir, {recursive: true, withFileTypes: true}).filter(f => f.isFile()).map(f => readFileSync(path.join(f.parentPath, f.name), 'utf8')).join('');
	assert.doesNotMatch(text, /did the red door/);
	chat.close();
	await chat.flush();
});
