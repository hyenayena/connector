import {copyFileSync, mkdirSync, readFileSync, renameSync, rmSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import type {ToolResult, ToolSpec} from './console.js';
import {clampChars} from './deps/chat.js';
import {writeFileAtomicSync} from './deps/host.js';

// The segments of a chat: the model divides the conversation into parts by topic, gives each a short name and folds the ones it
// does not need now, unfolds them or deletes them. Here is what they are and the tool; how a folded segment leaves the
// model's context is up to the module of the model (claude: its transcript, the others: a new session with a new record).

export const SEGMENTS_TOOL = 'segments';

/** One message of the user with all that followed it, up to the next. */
export type SegmentTurn = {
	uuid: string;
	/** What the user wrote. */
	text: string;
	/** About how much of the context it takes when it is there. */
	tokens: number;
	/** It is not in the context now. */
	out: boolean;
};

/** The chat as it stands. */
export type SegmentSource = {
	turns(): readonly SegmentTurn[];
	/** The conversation of these turns as text. */
	text(uuids: readonly string[]): string;
};

type MarkState = 'open' | 'folded' | 'deleted';
type Mark = {at: string; title?: string; summary?: string; state: MarkState};
/** `force`: the next message takes the changes over, whatever that costs. */
export type SegmentState = {marks: Mark[]; force?: boolean};

export type Segment = {
	/** The numbers of its first and last message; the first one names it. */
	from: number;
	to: number;
	at: string;
	turns: readonly SegmentTurn[];
	title?: string;
	summary?: string;
	state: MarkState;
	/** The chat goes on in it. */
	last: boolean;
};

const MAX_TITLE = 120;
const MAX_SUMMARY = 2000;
const MAX_PARTS = 100;
const MAX_LIST = 200;
const MAX_LISTED_TEXT = 100;
// What an unfolded segment gives back at once; a longer one is whole again with the next message.
export const MAX_UNFOLDED = 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const STATES: readonly unknown[] = ['open', 'folded', 'deleted'];

const readMark = (v: unknown): Mark[] => {
	if (!isRecord(v) || typeof v['at'] !== 'string' || !STATES.includes(v['state'])) return [];
	return [{at: v['at'], state: v['state'] as MarkState, ...(typeof v['title'] === 'string' && {title: v['title']}), ...(typeof v['summary'] === 'string' && {summary: v['summary']})}];
};

const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Keeps the segments of each chat, one small file for a chat that has any. */
export class SegmentStore {
	constructor(
		private readonly dir: string,
		private readonly log: Logger,
	) {}

	private file(id: string): string {
		if (!FILE_ID.test(id)) throw new Error('Invalid session id');
		return path.join(this.dir, `${id}.json`);
	}

	/** Undefined: the chat was never divided. */
	read(id: string): SegmentState | undefined {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.file(id), 'utf8'));
			if (!isRecord(raw) || raw['v'] !== 1 || !Array.isArray(raw['marks'])) return undefined;
			return {marks: raw['marks'].flatMap(readMark), ...(raw['force'] === true && {force: true})};
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') this.log.warn('segments of a chat not read', {err});
			return undefined;
		}
	}

	write(id: string, state: SegmentState): void {
		mkdirSync(this.dir, {recursive: true, mode: 0o700});
		writeFileAtomicSync(this.file(id), `${JSON.stringify({v: 1, ...state})}\n`);
	}

	/** The chat goes on under another id, or (`keep`) a copy of it does. */
	carry(from: string, to: string, keep: boolean): void {
		if (from === to) return;
		try {
			if (keep) copyFileSync(this.file(from), this.file(to));
			else renameSync(this.file(from), this.file(to));
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') this.log.warn('segments of a chat not carried over', {err});
		}
	}

	forget(id: string): void {
		rmSync(this.file(id), {force: true});
	}
}

/** The chat divided by its marks. What stands before the first mark is a segment without a name. */
export function segmentsOf(turns: readonly SegmentTurn[], marks: readonly Mark[]): Segment[] {
	const byStart = new Map(marks.map(m => [m.at, m]));
	const starts = turns.flatMap((t, i) => (i === 0 || byStart.has(t.uuid) ? [i] : []));
	return starts.map((start, i) => {
		const end = starts[i + 1] ?? turns.length;
		const {at: _, ...mark} = byStart.get(turns[start]!.uuid) ?? {at: '', state: 'open' as const};
		return {...mark, from: start + 1, to: end, at: turns[start]!.uuid, turns: turns.slice(start, end), last: end === turns.length};
	});
}

const tokensOf = (turns: readonly SegmentTurn[]): number => turns.reduce((n, t) => n + t.tokens, 0);
const about = (tokens: number): string => (tokens >= 1000 ? `~${Math.round(tokens / 1000)}k tokens` : `~${Math.round(tokens)} tokens`);
const range = (s: Pick<Segment, 'from' | 'to'>): string => (s.from === s.to ? `${s.from}` : `${s.from}-${s.to}`);
const oneLine = (s: string, max: number): string => clampChars(s.replace(/\s+/g, ' ').trim(), max);
const named = (s: Segment): string => `${range(s)}${s.title === undefined ? '' : ` "${s.title}"`}`;

/** The state once the changes were taken over: deleted segments are erased, so nothing is left to know of them. */
export const settled = ({marks}: SegmentState, gone: ReadonlySet<string>): SegmentState => ({marks: marks.filter(m => !gone.has(m.at))});

/** Text that a stretch of the chat begins with when the tool gave it back: a copy, once the segment is in its place again. */
export const UNFOLDED_MARK = '[Unfolded segment ';
export const UNFOLDED_AGAIN = '[This text is not kept here: the segment has its own place in the chat]';

export const foldedNote = (s: Segment): string =>
	`[Folded segment of this chat, messages ${named(s)}.${s.summary === undefined ? '' : ` ${s.summary}`} The ${SEGMENTS_TOOL} tool brings back its text: unfold from ${s.from}.]`;

/** What the model is to see: the messages that are out, those of them to be erased, and the lines that stand for folded segments. */
export function viewOf(segments: readonly Segment[]): {hidden: Set<string>; gone: Set<string>; stubs: {at: string; text: string}[]} {
	const out = segments.filter(s => s.state !== 'open' && !s.last);
	const erased = (before: number): number => out.reduce((n, s) => n + (s.state === 'deleted' && s.to < before ? s.turns.length : 0), 0);
	// The lines are read once the deleted messages are gone, so they have the numbers of then.
	const later = (s: Segment): Segment => ({...s, from: s.from - erased(s.from), to: s.to - erased(s.from)});
	return {
		hidden: new Set(out.flatMap(s => s.turns.map(t => t.uuid))),
		gone: new Set(out.flatMap(s => (s.state === 'deleted' ? s.turns.map(t => t.uuid) : []))),
		stubs: out.filter(s => s.state === 'folded').map(s => ({at: s.at, text: foldedNote(later(s))})),
	};
}

/** What would leave the context and what would come back if the changes were taken over now. */
export function pendingOf(turns: readonly SegmentTurn[], hidden: ReadonlySet<string>): {leaves: number; returns: number} {
	return {leaves: tokensOf(turns.filter(t => !t.out && hidden.has(t.uuid))), returns: tokensOf(turns.filter(t => t.out && !hidden.has(t.uuid)))};
}

/**
 * Whether the changes are taken over with this message. Models cache a chat by its beginning, so a change makes all after it be
 * paid for anew, at 2 where reading it costs 0.05 to 0.1. That is free when the cache is gone anyway (`cold`). While it is warm the
 * change waits, unless at least half of the context leaves (it pays off within some 40 calls) or there is little room left.
 */
export function takesOver(p: {force: boolean; cold: boolean; leaves: number; context?: number; limit?: number}): boolean {
	if (p.force || p.cold) return true;
	if (p.leaves <= 0 || p.context === undefined) return false;
	return p.leaves * 2 >= p.context || (p.limit !== undefined && p.context > p.limit * 0.8);
}

const DESCRIPTION = [
	'Divides this chat into segments by topic and keeps the ones you do not need out of your context.',
	'A segment is a run of messages of the user with your answers; it has the numbers of its messages, in order, and a short name. The number of its first message (from) names it.',
	'Actions: list shows the segments and the messages of those without a name. split starts a segment at each part\'s from and gives it its title; it reaches to the next one. fold puts a segment away: a line with its title and summary stays. unfold brings a folded one back with all its text. delete erases a segment for good, for the user too; give its title with it.',
	'Use it on your own when a chat has grown long and moves to another topic: name what is finished and fold it, several at once, with a summary of what matters later (decisions, names, paths, what is left to do). Unfold a segment instead of guessing what was in it. Delete only what nobody will need again; when in doubt, fold. The segment that the chat is in now cannot be folded or deleted.',
	'A change frees the context with a later message, when that costs least; do not repeat it. Once deleted messages have left, the rest are numbered anew: list before you name segments by old numbers. The user still sees what is folded.',
].join(' ');

export const segmentsSpec: ToolSpec = {
	name: SEGMENTS_TOOL,
	description: DESCRIPTION,
	inputSchema: {
		type: 'object',
		properties: {
			action: {type: 'string', enum: ['list', 'split', 'fold', 'unfold', 'delete']},
			parts: {
				type: 'array',
				maxItems: MAX_PARTS,
				description: 'The segments the action is for. For list: the ones whose messages to show.',
				items: {
					type: 'object',
					properties: {
						from: {type: 'integer', minimum: 1, description: 'The number of the first message.'},
						title: {type: 'string', description: 'A few words on what is in it (split; fold when it has none). For delete: the title it has.'},
						summary: {type: 'string', description: 'What stays known while it is folded (fold).'},
					},
					required: ['from'],
					additionalProperties: false,
				},
			},
		},
		required: ['action'],
		additionalProperties: false,
	},
};

type Part = {from: number; title?: string; summary?: string};

class Refused extends Error {}

const readParts = (v: unknown): Part[] => {
	if (v === undefined) return [];
	if (!Array.isArray(v) || v.length > MAX_PARTS) throw new Refused(`parts is a list of up to ${MAX_PARTS} segments.`);
	return v.map(p => {
		if (!isRecord(p) || !Number.isInteger(p['from'])) throw new Refused('Every part needs from, the number of its first message.');
		const {title, summary} = p;
		if ((title !== undefined && typeof title !== 'string') || (summary !== undefined && typeof summary !== 'string')) throw new Refused('title and summary are text.');
		const name = title === undefined ? '' : oneLine(title, MAX_TITLE).replaceAll('"', "'");
		const kept = summary === undefined ? '' : clampChars(summary.trim(), MAX_SUMMARY);
		return {from: p['from'] as number, ...(name !== '' && {title: name}), ...(kept !== '' && {summary: kept})};
	});
};

// The messages of the segments that were asked for, and (`unnamed`) of the ones still to be divided.
const listed = (segments: readonly Segment[], asked: readonly Part[], unnamed: boolean): string => {
	const wanted = new Set(asked.map(p => p.from));
	const rows = segments.flatMap(s => {
		const where = s.state === 'open' || s.turns.every(t => t.out) ? '' : ', leaves the context with a later message';
		const head = `${range(s)} · ${s.title === undefined ? '(no name)' : `"${s.title}"`} · ${s.state}${where} · ${about(tokensOf(s.turns))}${s.last ? ' · the chat is here' : ''}`;
		const messages = s.state !== 'deleted' && (wanted.has(s.from) || (unnamed && s.title === undefined && s.state === 'open'));
		return [head, ...(messages ? s.turns.map((t, i) => `    ${s.from + i}. ${oneLine(t.text, MAX_LISTED_TEXT)}`) : [])];
	});
	const left = rows.length - MAX_LIST;
	return [...(left > 0 ? [`(${left} lines at the beginning are left out; split the chat to see less)`] : []), ...rows.slice(-MAX_LIST)].join('\n');
};

const at = (segments: readonly Segment[], from: number): Segment => {
	const found = segments.find(s => s.from === from);
	if (!found) throw new Refused(`No segment starts at message ${from}. They start at: ${segments.map(s => s.from).join(', ')}. Use split to start one there.`);
	return found;
};

/** Runs the tool. `state` and `save` are of the chat it is called in. */
export function callSegments(args: Record<string, unknown>, deps: {source: SegmentSource; state: SegmentState | undefined; save: (state: SegmentState) => void}): ToolResult {
	const reply = (text: string, isError = false): ToolResult => ({content: [{type: 'text', text}], ...(isError && {isError: true})});
	try {
		const {source} = deps;
		const parts = readParts(args['parts']);
		const turns = source.turns();
		if (turns.length === 0) return reply('The chat has no messages yet.', true);
		const state = deps.state ?? {marks: []};
		const segments = segmentsOf(turns, state.marks);
		const action = args['action'];
		if (action === 'list') return reply(listed(segments, parts, true));
		if (parts.length === 0) return reply('Name the segments in parts.', true);

		const marks = new Map(state.marks.map(m => [m.at, m]));
		let force = state.force === true;
		const set = (uuid: string, mark: Omit<Mark, 'at'>): void => void marks.set(uuid, {at: uuid, ...mark});
		const save = (): void => {
			// Marks of messages that are gone (the chat was compacted or cut) go with them.
			const known = new Set(turns.map(t => t.uuid));
			deps.save({marks: [...marks.values()].filter(m => known.has(m.at)), ...(force && {force: true})});
		};

		if (action === 'split') {
			for (const p of parts) {
				const turn = turns[p.from - 1];
				if (!turn) throw new Refused(`There is no message ${p.from}; the chat has ${turns.length}.`);
				if (p.title === undefined) throw new Refused(`Give the segment from ${p.from} a title.`);
				const inside = segments.find(s => s.from <= p.from && p.from <= s.to)!;
				if (inside.state === 'deleted' || (inside.state === 'folded' && inside.from !== p.from)) throw new Refused(`Message ${p.from} is in the ${inside.state} segment ${named(inside)}${inside.state === 'folded' ? '; unfold it first' : ''}.`);
				const was = marks.get(turn.uuid);
				set(turn.uuid, {state: was?.state ?? 'open', title: p.title, ...(was?.summary !== undefined && {summary: was.summary})});
			}
			save();
			return reply(listed(segmentsOf(turns, [...marks.values()]), [], false));
		}

		const chosen = parts.map(p => ({part: p, segment: at(segments, p.from)}));
		for (const {segment: s} of chosen) if (s.state === 'deleted') throw new Refused(`The segment ${range(s)} is deleted.`);

		if (action === 'fold' || action === 'delete') {
			for (const {part, segment: s} of chosen) {
				if (s.last) throw new Refused(`The chat is in the segment ${named(s)} now, so it stays. Split it where the new topic starts first.`);
				const title = part.title ?? s.title;
				const summary = part.summary ?? s.summary;
				if (action === 'fold' && title === undefined) throw new Refused(`The segment ${range(s)} has no name; give it a title.`);
				// The numbers may have changed since the model read them, and this cannot be undone.
				if (action === 'delete' && (s.title === undefined || part.title !== s.title)) throw new Refused(s.title === undefined ? `The segment ${range(s)} has no name; give it one with split first.` : `The segment from ${s.from} is ${named(s)}; give that title to delete it.`);
				set(s.at, action === 'fold' ? {state: 'folded', title: title!, ...(summary !== undefined && {summary})} : {state: 'deleted'});
			}
			save();
			const size = about(tokensOf(chosen.flatMap(c => c.segment.turns)));
			return reply(`${action === 'fold' ? 'Folded' : 'Deleted'}: ${chosen.map(c => range(c.segment)).join(', ')} (${size}). It leaves your context with a later message, when that costs least.`);
		}

		if (action === 'unfold') {
			const texts: string[] = [];
			let room = MAX_UNFOLDED;
			for (const {segment: s} of chosen) {
				if (s.state === 'open') {
					texts.push(`The segment ${named(s)} is not folded.`);
					continue;
				}
				set(s.at, {state: 'open', ...(s.title !== undefined && {title: s.title}), ...(s.summary !== undefined && {summary: s.summary})});
				if (!s.turns.some(t => t.out)) {
					texts.push(`The segment ${named(s)} is open again; it had not left your context yet.`);
					continue;
				}
				const text = source.text(s.turns.map(t => t.uuid));
				const shown = text.slice(0, room);
				room -= shown.length;
				if (shown.length < text.length) force = true;
				texts.push(`${UNFOLDED_MARK}${named(s)}]\n${shown}${shown.length < text.length ? '\n[cut here; all of it is back in its place from the next message of the user on]' : ''}`);
			}
			save();
			return reply(texts.join('\n\n'));
		}
		return reply('action is list, split, fold, unfold or delete.', true);
	} catch (err) {
		if (err instanceof Refused) return reply(err.message, true);
		throw err;
	}
}
