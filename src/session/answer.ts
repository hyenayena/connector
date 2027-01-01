import type {Logger} from '../../../../src/api.js';
import type {Dialect, ImageStore, Rec, ServerCall} from '../adapter.js';
import {isConsoleTool, type ConsoleTool} from '../console.js';
import {CONSOLE_SERVER_NAME, type TurnStats, type UiEvent} from '../deps/chat.js';
import {PLAN_TOOL} from '../plan.js';
import {canonicalTool, readToolCall, str, toolResultText, type Canonical, type ToolCall} from '../map.js';

const MAX_TOOLS = 512;

// A plan goes by the name of Claude's own tool for it: the chat shows the steps, not the call.
const consoleCanonical = (tool: ConsoleTool, input: Rec): Canonical => (tool === PLAN_TOOL ? {name: 'TodoWrite', input: {todos: input['steps'] ?? []}} : {name: `mcp__${CONSOLE_SERVER_NAME}__${tool}`, input});

export type AnswerDeps = {
	ui(event: UiEvent): void;
	now(): number;
	/** A whole text of the answer. */
	said(text: string): void;
	/** The call of a tool of yena's own server for this chat, as its CLI names such calls. */
	serverCall(call: ToolCall): ServerCall | undefined;
	toolText?: (text: string) => void;
	madeImage?: Dialect['madeImage'];
	images?: ImageStore;
	log: Logger;
};

/** The answer as it streams in: text, thoughts and tool calls, put together into what a chat shows. */
export class Answer {
	readonly #d: AnswerDeps;
	#stats: TurnStats | undefined;
	#text = '';
	#thought: {text: string; startedAt: number} | undefined;
	#msgSeq = 0;
	readonly #tools = new Map<string, {call: ToolCall; shown: boolean; done: boolean; startedAt: number}>();
	// Arguments of console calls whose tool call the CLI has not told yet.
	readonly #consoleArgs: {tool: ConsoleTool; args: Rec}[] = [];

	constructor(deps: AnswerDeps) {
		this.#d = deps;
	}

	begin(stats: TurnStats): void {
		this.#stats = stats;
		this.#text = '';
		this.#thought = undefined;
		this.#tools.clear();
	}

	/** Shows what is left; calls that did not end are told as cut off. */
	end(aborted: boolean): void {
		this.flushThought();
		this.flushText(aborted);
		for (const [id, t] of this.#tools) {
			if (t.shown && !t.done) this.#d.ui({kind: 'tool-result', toolUseId: id, isError: true, text: 'Interrupted'});
		}
		this.#tools.clear();
		this.#consoleArgs.length = 0;
		this.#stats = undefined;
	}

	call(id: string): ToolCall | undefined {
		return this.#tools.get(id)?.call;
	}

	/** `reset`: a retried answer starts over, and the text streamed before the retry is dropped. */
	addText(text: string, reset: boolean): void {
		if (reset) this.#text = '';
		this.flushThought();
		this.#text += text;
		this.#d.ui({kind: 'text-delta', text});
	}

	addThought(text: string): void {
		this.flushText(false);
		if (!this.#thought) {
			this.#thought = {text: '', startedAt: this.#d.now()};
			this.#d.ui({kind: 'thinking'});
		}
		this.#thought.text += text;
	}

	onToolCall(update: Record<string, unknown>, stats: TurnStats): void {
		const id = str(update['toolCallId']);
		if (id === undefined) return;
		const known = this.#tools.get(id);
		const call = readToolCall(update, known?.call);
		if (!call) return;
		if (!known && this.#tools.size >= MAX_TOOLS) return;
		const entry = known ?? {call, shown: false, done: false, startedAt: this.#d.now()};
		entry.call = call;
		this.#tools.set(id, entry);
		const over = call.status === 'completed' || call.status === 'failed';
		if (!entry.shown) {
			const tool = this.#consoleToolOf(call);
			if (tool !== undefined) {
				// A CLI that tells a console call without its arguments: they come with the call itself, a moment later or before.
				const at = this.#consoleArgs.findIndex(c => c.tool === tool);
				const args = this.#d.serverCall(call)?.args ?? (at < 0 ? undefined : this.#consoleArgs.splice(at, 1)[0]!.args);
				if (args !== undefined || over) this.#showTool(id, entry, consoleCanonical(tool, args ?? (tool === 'run_command' ? {command: call.title} : {})));
				// Some name the kind of a call only in the update that follows at once.
			} else if (call.kind !== undefined || over) this.#showTool(id, entry, canonicalTool(call));
		}
		if (!entry.done && over) {
			entry.done = true;
			const isError = call.status === 'failed';
			const text = toolResultText(call);
			this.#d.toolText?.(text);
			const ms = Math.max(0, this.#d.now() - entry.startedAt);
			this.#d.log[isError ? 'warn' : 'info']('tool ended', {tool: canonicalTool(call).name.slice(0, 40), call: id, ok: !isError, ms, chars: text.length});
			stats.result(id, isError);
			this.#d.ui({kind: 'tool-result', toolUseId: id, isError, text, durationMs: ms});
			this.#keepImage(call);
		}
	}

	#keepImage(call: ToolCall): void {
		const source = this.#d.madeImage?.(call);
		if (source === undefined || !this.#d.images) return;
		try {
			const file = this.#d.images.keep(source);
			if (file) this.#d.ui({kind: 'file', file});
			else this.#d.log.warn('made image refused');
		} catch (err) {
			this.#d.log.warn('made image not kept', {err});
		}
	}

	#showTool(id: string, entry: {shown: boolean; startedAt: number}, {name, input}: Canonical): void {
		this.flushThought();
		this.flushText(false);
		entry.shown = true;
		this.#stats?.use(id, name, input);
		this.#d.log.info('tool started', {tool: name.slice(0, 40), call: id});
		this.#d.ui({kind: 'tool-use', toolUseId: id, name, input, at: entry.startedAt});
	}

	// A console call arrived: it belongs to the first such tool call that is not shown yet.
	showConsoleCall(tool: ConsoleTool, args: Rec): void {
		for (const [id, entry] of this.#tools) {
			if (!entry.shown && this.#consoleToolOf(entry.call) === tool) return this.#showTool(id, entry, consoleCanonical(tool, args));
		}
		this.#consoleArgs.push({tool, args});
	}

	flushText(aborted: boolean): void {
		const text = this.#text;
		this.#text = '';
		if (text.trim() === '') return;
		this.#d.ui({kind: 'text', messageId: `m${++this.#msgSeq}`, text, ...(aborted && {aborted: true})});
		this.#d.said(text);
	}

	flushThought(): void {
		const t = this.#thought;
		this.#thought = undefined;
		if (!t || t.text.trim() === '') return;
		this.#d.ui({kind: 'thinking-text', text: t.text, durationMs: Math.max(0, this.#d.now() - t.startedAt)});
	}

	#consoleToolOf(call: ToolCall): ConsoleTool | undefined {
		const tool = this.#d.serverCall(call)?.tool;
		return tool !== undefined && isConsoleTool(tool) ? tool : undefined;
	}
}
