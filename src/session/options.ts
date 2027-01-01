import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {Dialect, ImageStore, Rec} from '../adapter.js';
import type {Judge} from '../auto.js';
import type {ToolResult} from '../console.js';
import type {ChatMode, ModelTool, ToolRequest, TurnOutcome} from '../deps/chat.js';
import type {InstructionsFile} from '../instructions.js';
import type {AgentProcess, Launch} from '../process.js';
import type {Skills} from '../skills.js';
import type {Table} from '../table.js';

export type SessionHooks = {
	// The chat went on under a new id, as a copy of the one it was forked from.
	forked?(sessionId: string): void;
	// The chat goes on in a new session of the model, told what is left of it.
	renewed?(from: string, sessionId: string): void;
	session?(sessionId: string, model: string | undefined): void;
	/** `carry`: the chat before in short, when it went with the message. */
	user?(sessionId: string, text: string, carry?: string): void;
	assistant?(sessionId: string, text: string): void;
	// The chat has these instructions now (their mark).
	instructions?(sessionId: string, mark: string): void;
	turnEnd?(sessionId: string, outcome: TurnOutcome, used: number | undefined): void;
};

export type AcpSessionOptions = {
	// The model's id (`gemini`) and the name it has in a sentence (`Gemini`).
	id: string;
	name: string;
	dialect?: Dialect;
	takesImages?: boolean;
	// The name the model knows the user's instructions by.
	alias?: string;
	spawn: (launch: Launch) => AgentProcess;
	cwd: string;
	// What `authenticate` takes; a key goes here and never into the environment of the CLI, which commands inherit.
	auth: Rec;
	// Sees what each finished tool call gave back.
	toolText?: (text: string) => void;
	resume?: string;
	mode?: ChatMode;
	model?: string;
	// Yena's console: with it the chat gets the console tools.
	commandBridge?: CommandBridge;
	// The user's instructions, when the chat may change them (through a tool of the console).
	instructionsFile?: InstructionsFile;
	skills?: Skills;
	// Throws when no more chats may work now.
	admitTurn?: () => void;
	// Opens a copy of this chat instead; `keep`: only its first prompts, of `total`. For a CLI that copies chats itself.
	fork?: {source: string; keep?: number; total: number};
	// The chat this one continues, as text, for one that does not: it goes before the first message of a new session.
	seed?: string;
	// The segments of the chat: the tool, and what a new session is told when the changes are to be taken over now.
	segments?: {
		call(sessionId: string, args: Rec): ToolResult;
		renew(sessionId: string, context: {used: number; limit?: number} | undefined): string | undefined;
	};
	// The chat gets a tool to keep its plan with.
	planTool?: boolean;
	// Where a prompt of the chat stands in yena's record.
	promptAt?: (sessionId: string, uuid: string) => {index: number; total: number} | undefined;
	// Auto mode: what looks at an action first, and what it may not decide.
	auto?: {judge: Judge; userDecides: (request: ToolRequest) => boolean};
	// A module chat: its tools instead of the console's.
	table?: Table;
	redact: (text: string) => string;
	log: Logger;
	// An edit the user need not confirm in acceptEdits mode: inside a writable root (the sandbox holds the rest).
	editable?: (path: string) => boolean;
	// Every request is refused at once (an ask, a module session that shows no prompts).
	denyAll?: boolean;
	// Kinds of tools the chat was not given: a request for one is refused, whatever the CLI itself does about them.
	without?: readonly ModelTool[];
	hooks?: SessionHooks;
	// The user's standing instructions, read at every start, for a CLI that takes them in the protocol.
	instructions?: () => string | undefined;
	// The mark of the ones a recorded chat has.
	instructionsOf?: (sessionId: string) => string | undefined;
	// What session/new and session/load take besides the folder and the servers (a system prompt of its own).
	meta?: Rec;
	// Keeps the pictures the model makes.
	images?: ImageStore;
	now?: () => number;
	silenceMs?: number;
	cancelGraceMs?: number;
	startLimitMs?: number;
	toolsWaitMs?: number;
};
