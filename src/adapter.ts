import type {Abilities, ChatProfile, ChatFile, ChatImage, DescribeRow, ModelTool, RewindResult} from './deps/chat.js';
import {CONSOLE_TOOLS} from './console.js';
import type {ToolCall} from './map.js';
import type {ModelPaths} from './paths.js';
import type {AgentProcess, Launch} from './process.js';
import type {Skills} from './skills.js';
import {TABLE_TOOLS} from './table.js';

/**
 * The contract between yena and one model. The connector does everything models share (chats, history, permissions,
 * yena's console, auto mode, module chats, logs); an adapter says only what is different about its model. A model that
 * only writes text needs less still: `textModel` (text.ts) makes its adapter from one function.
 */

export type Rec = Record<string, unknown>;

/** One request to the CLI. */
export type Call = (method: string, params: unknown) => Promise<unknown>;

/** A call of a tool of yena's own MCP server; no `args` when the CLI does not tell them with the call. */
export type ServerCall = {tool: string; args?: Rec};

/** An error about signing in: shown as it is, not as "did not start". */
export class SignInError extends Error {}

/** What a CLI does its own way within ACP. All of it is optional: the plain protocol needs none. */
export type Dialect = {
	/** Looks at the answer to `initialize`; throws SignInError when signing in would not work. */
	checkHello?(hello: unknown, auth: Rec): void;
	/** What to say when `authenticate` is refused, without the reason. */
	refused?(auth: Rec): string;
	serverCall?(call: ToolCall, server: string): ServerCall | undefined;
	/** A mode change told as a piece of the answer; the first group is the mode. */
	modeText?: RegExp;
	/** What is sent in place of a message, for a command only the CLI's own terminal knows. */
	prompt?(text: string): string | undefined;
	/** Where a finished call left a picture it made. */
	madeImage?(call: ToolCall): string | undefined;
	/** For a CLI that copies chats itself. Without it a copy is a new chat that is told the conversation so far. */
	copy?: {
		open(call: Call, source: string, cwd: string): Promise<string>;
		/** Cuts the copy to its first `keep` prompts, of `total`. */
		cut(call: Call, sessionId: string, keep: number, total: number): Promise<void>;
	};
	/** Puts back the files changed since prompt `at.index`. */
	rewindFiles?(call: Call, sessionId: string, at: {index: number; total: number}): Promise<RewindResult>;
	/** What to say for a stop reason of a turn. */
	stopErrors?: Record<string, string>;
};

/** How plain ACP clients name an MCP tool: `<server>__<tool>` as the title of the call. */
export function plainServerCall(call: ToolCall, server: string): ServerCall | undefined {
	const tool = [...CONSOLE_TOOLS, ...TABLE_TOOLS].find(t => call.title === `${server}__${t}` || call.title === `mcp__${server}__${t}`);
	return tool === undefined ? undefined : {tool, ...(typeof call.rawInput === 'object' && call.rawInput !== null && {args: call.rawInput as Rec})};
}

export type Tier = 'light' | 'standard' | 'strong' | 'max';

/** How one run signs in. An adapter adds fields of its own and gets them back in `prepare`. */
export type SignIn = {
	/** What `authenticate` takes. A key goes here, never into the environment that commands of the model inherit. */
	auth: Rec;
	/** Shown to the user: which account it is. */
	account: string;
	/** Why the chat is not kept in the record, as the answer to someone who wants to open an old one; undefined: it is kept. */
	notKept?: string;
	/** Whether reports and events of work the user started may be sent into the user's chat. */
	followUps: boolean;
	close?(): void;
};

/** What a chat may touch, as the rules module decided it. */
export type ChatPolicy = {
	/** Folders it may write: the isolated projects, their docs and stages. */
	writable: string[];
	/** Readable but never writable, even inside a writable folder: rules files, deny-write paths. */
	readOnly: string[];
	/** Never readable: secrets of other modules, deny-read paths. */
	deny: string[];
	askRead: string[];
	askWrite: string[];
	/** The only projects and knowledge it sees; the rest of them is in `deny`. Undefined: it sees all. */
	given?: readonly string[];
	readOnlyChat?: boolean;
	/** Kinds of its tools this chat was not given; close them where the model does not even see them, if the CLI can. */
	without?: readonly ModelTool[];
	/** No rules module: every tool is refused. */
	toolsOff?: boolean;
};

/** `chat`: the user works in it; `ask`: one question, nothing is changed; `table`: a module chat with a profile. */
export type ChatKind = 'chat' | 'ask' | 'table';

export type Plan = {
	kind: ChatKind;
	cwd: string;
	policy: ChatPolicy;
	/** With kind `table`. */
	profile?: ChatProfile;
	/** Tells the user something about this chat. */
	notice(text: string): void;
	/** The user's standing instructions; read them at every start. */
	instructions(): string | undefined;
	skills?: Skills;
};

export interface ImageStore {
	/** Copies the picture at `source` and describes it; undefined when it is not one the model made. */
	keep(source: string): ChatFile | undefined;
	read(id: string): ChatImage | undefined;
}

/** A second process of the model beside a chat, with no tools: a character of a module chat or the check of auto mode. */
export type Second = {
	spawn(): AgentProcess;
	/** What session/new and session/load take: the folder, and what makes the system prompt. */
	session: Rec;
};

export type Prepared = {
	/** Whether shell commands are held in a sandbox. */
	sandboxed: boolean;
	start(launch: Launch): AgentProcess;
	second(o: {system: string; model?: string}): Second;
	/** What session/new and session/load take besides the folder and the servers. */
	meta?: Rec;
	/** The standing instructions, for a CLI that takes them in the protocol; one that reads a file gets them in `start`. */
	instructions?(): string | undefined;
	/** Sees what each finished tool call gave back. */
	toolText?(text: string): void;
	images?: ImageStore;
	close?(): void;
};

export interface ModelAdapter<S extends SignIn = SignIn> {
	/** The id of the provider and of its module: `gemini`. */
	readonly id: string;
	/** Its name in a sentence: `Gemini`. */
	readonly name: string;
	/** Its name in lists: `Gemini CLI`. */
	readonly label: string;
	readonly abilities: Abilities;
	readonly paths: ModelPaths;
	readonly dialect?: Dialect;
	/** The model for each strength a module chat asks for. Without it all work is done by the chat's own model. */
	readonly tiers?: Readonly<Record<Tier, string>>;
	/** The name it knows a file of standing instructions by; AGENTS.md without it. */
	readonly alias?: string;
	/** Files of its own that are closed to its chats, or only readable; `asksReadOnly`: an ask gets a policy that writes nothing. */
	readonly own?: {denied?: string[]; readOnly?: string[]; asksReadOnly?: boolean};
	/** Its CLI tells no plan over ACP, so its chats get a tool of yena's to keep one with. */
	readonly planTool?: boolean;
	/** Hides the keys of this model in a text. */
	redact(text: string): string;
	/** Throws when a run could not sign in. `unattended`: nobody is there (a schedule, another module). */
	admit(unattended: boolean): Promise<void>;
	signIn(unattended: boolean): Promise<S>;
	prepare(signIn: S, plan: Plan): Promise<Prepared>;
	/** Called before the first chat opens while none is open: the place to throw old files away. */
	idle?(): void;
	describe(): DescribeRow[];
}
