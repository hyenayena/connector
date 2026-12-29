import {BASH_REVIEW_MAX, clampChars, diffLines, previewNewFile, type ToolRequest} from '../deps/chat.js';
import {sanitizeText} from '../deps/core.js';
import {canonicalTool, type ToolCall} from '../map.js';

const TOOL_NAMES: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Write', 'Read', 'Grep', 'WebFetch']);

// Shown with a question that auto mode left to the user.
export const whyAsked = (reason: string | undefined): ToolRequest['highlights'] => (reason === undefined ? [] : [{level: 'info', text: `Auto mode asks: ${reason}`}]);

/** The question a CLI asks about a call of its model. */
export function toolRequest(call: ToolCall, {seq, id, cwd, alwaysLabel}: {seq: number; id: string; cwd: string; alwaysLabel: string | undefined}): ToolRequest {
	const {name, input} = canonicalTool(call);
	const known = TOOL_NAMES.has(name);
	const toolName = (known ? name : 'Mcp') as ToolRequest['toolName'];
	const path = typeof input['file_path'] === 'string' ? input['file_path'] : undefined;
	let preview: ToolRequest['preview'];
	if (name === 'Edit') preview = diffLines(String(input['old_string'] ?? ''), String(input['new_string'] ?? ''));
	else if (name === 'Write') preview = previewNewFile(String(input['content'] ?? ''));
	const command = typeof input['command'] === 'string' ? input['command'] : '';
	return {
		kind: 'tool',
		id: `p${seq}-${call.id}`.slice(0, 120),
		seq,
		toolName,
		input: known ? input : {__mcpTool: `${id}: ${call.title}`, ...input},
		cwd,
		...(path !== undefined && {path}),
		...(preview && {preview}),
		highlights: [],
		defaultToNo: false,
		always: alwaysLabel !== undefined ? {label: clampChars(alwaysLabel, 200)} : false,
		oversize: command.length > BASH_REVIEW_MAX,
	};
}

/** A change of the user's instructions. */
export const editRequest = ({seq, file, from, to, cwd}: {seq: number; file: string; from: string; to: string; cwd: string}): ToolRequest => ({
	kind: 'tool',
	id: `p${seq}-instructions`,
	seq,
	toolName: 'Edit',
	input: {file_path: file, old_string: from, new_string: to},
	cwd,
	path: file,
	preview: diffLines(from, to),
	highlights: [],
	defaultToNo: false,
	always: false,
	oversize: false,
});

/** A command of yena's console; `always`: what an answer for good would allow. */
export const commandRequest = ({seq, line, question, cwd, unsure, always}: {seq: number; line: string; question: string | undefined; cwd: string; unsure: string | undefined; always: string | undefined}): ToolRequest => ({
	kind: 'tool',
	id: `p${seq}-command`,
	seq,
	toolName: 'Command',
	input: {command: line, ...(question !== undefined && {question})},
	cwd,
	highlights: whyAsked(unsure),
	defaultToNo: false,
	always: always === undefined ? false : {label: `Yes, always for "${sanitizeText(always, 120)}"`},
	oversize: false,
});
