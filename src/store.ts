import {appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import type {DetailLine, HistoryMessage, PromptEntry, SessionSummary} from './deps/chat.js';
import {noopLog, writeFileAtomicSync} from './deps/host.js';
import {saidText, type SeedMessage} from './seed.js';
import {segmentsOf, SegmentStore, settled, viewOf, type SegmentSource, type SegmentTurn} from './segments.js';

// yena's own record of a model's chats: each CLI keeps its sessions in a shape of its own, so the list, history and
// titles the chat shows come from here.

export type State = {lastSessionId?: string; chatModel?: string; lastModel?: string; sandbox?: 'off'};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID.test(v);

// With the forms of all vendors: vendor/model, model:tag, model[1m].
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
export const isModelId = (v: unknown): v is string => typeof v === 'string' && MODEL_ID.test(v);

const MAX_LINE_TEXT = 200_000;
const MAX_TITLE = 80;
export const NOT_IN_RECORD = 'That message is not in the record of the chat';

type Entry =
	// `carry`: the chat before in short, which went with the message unseen (`chat new --carry`).
	| {t: number; role: 'user'; text: string; uuid: string; carry?: string}
	| {t: number; role: 'assistant'; text: string}
	| {t: number; role: 'title'; text: string}
	// `used`: how large the context was then.
	| {t: number; role: 'end'; outcome: string; used?: number}
	// Which instructions the chat has.
	| {t: number; role: 'instructions'; mark: string}
	// The messages above come from the chat this one was forked from; the model has not been told them yet.
	| {t: number; role: 'fork'}
	// The messages the model's session does not have: segments that were folded or deleted when it began.
	| {t: number; role: 'out'; uuids: string[]};

type Turn = SegmentTurn & {said: SeedMessage[]};

const lines = (all: readonly Entry[]): string => all.map(e => `${JSON.stringify(e)}\n`).join('');

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export class Store {
	readonly segments: SegmentStore;

	constructor(
		private readonly stateFile: string,
		private readonly historyDir: string,
		private readonly log: Logger = noopLog,
	) {
		this.segments = new SegmentStore(path.join(path.dirname(historyDir), 'segments'), log);
	}

	// Nothing there yet is the usual start; anything else would look to the user like a chat that vanished.
	private unread(what: string, err: unknown): void {
		if (!missing(err)) this.log.warn(`${what} not read`, {err});
	}

	read(): State {
		try {
			const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Record<string, unknown>;
			if (raw['v'] !== 1) return {};
			return {
				...(isSessionId(raw['lastSessionId']) && {lastSessionId: raw['lastSessionId']}),
				...(isModelId(raw['chatModel']) && {chatModel: raw['chatModel']}),
				...(isModelId(raw['lastModel']) && {lastModel: raw['lastModel']}),
				...(raw['sandbox'] === 'off' && {sandbox: 'off' as const}),
			};
		} catch (err) {
			this.unread('state of the chats', err);
			return {};
		}
	}

	update(patch: Partial<Record<keyof State, string | undefined>>): void {
		const next: Record<string, unknown> = {...this.read()};
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) delete next[k];
			else next[k] = v;
		}
		writeFileAtomicSync(this.stateFile, `${JSON.stringify({v: 1, ...next})}\n`);
	}

	private file(id: string): string {
		if (!isSessionId(id)) throw new Error('Invalid session id');
		return path.join(this.historyDir, `${id}.jsonl`);
	}

	private append(id: string, entry: Entry): void {
		mkdirSync(this.historyDir, {recursive: true, mode: 0o700});
		appendFileSync(this.file(id), `${JSON.stringify(entry)}\n`, {mode: 0o600});
	}

	user(id: string, text: string, uuid: string, carry?: string): void {
		this.append(id, {t: Date.now(), role: 'user', text: text.slice(0, MAX_LINE_TEXT), uuid, ...(carry !== undefined && {carry})});
	}

	assistant(id: string, text: string): void {
		this.append(id, {t: Date.now(), role: 'assistant', text: text.slice(0, MAX_LINE_TEXT)});
	}

	end(id: string, outcome: string, used?: number): void {
		this.append(id, {t: Date.now(), role: 'end', outcome, ...(used !== undefined && {used})});
	}

	rename(id: string, title: string): void {
		this.append(id, {t: Date.now(), role: 'title', text: title.slice(0, MAX_TITLE)});
	}

	setInstructions(id: string, mark: string): void {
		this.append(id, {t: Date.now(), role: 'instructions', mark});
	}

	/** The mark of the instructions the chat has. */
	instructions(id: string): string | undefined {
		const last = this.entries(id).filter(e => e.role === 'instructions').at(-1);
		return last && last.role === 'instructions' && typeof last.mark === 'string' ? last.mark : undefined;
	}

	// The record of a copy of a chat: all of it, or up to the end of the turn that prompt `until` began. `told`: the model
	// has the conversation already (its CLI copied it).
	fork(source: string, id: string, until?: string, told = false): void {
		const all = this.entries(source);
		const end = this.endOf(all, until);
		const named = all.slice(end).filter(e => e.role === 'title').at(-1);
		const kept: Entry[] = [...all.slice(0, end), ...(named ? [named] : [])];
		this.segments.carry(source, id, true);
		writeFileAtomicSync(this.file(id), lines(told ? kept : this.begun(kept, id)));
	}

	/** The chat goes on in a new session of the model, which is told what `seed` gives. */
	renew(id: string, next: string): void {
		const all = this.entries(id);
		this.segments.carry(id, next, false);
		writeFileAtomicSync(this.file(next), lines(this.begun(all, next)));
		if (next !== id) rmSync(this.file(id), {force: true});
		if (this.read().lastSessionId === id) this.update({lastSessionId: next});
	}

	private endOf(all: readonly Entry[], until: string | undefined): number {
		if (until === undefined) return all.length;
		const at = all.findIndex(e => e.role === 'user' && e.uuid === until);
		if (at < 0) throw new Error(NOT_IN_RECORD);
		const next = all.findIndex((e, i) => i > at && e.role === 'user');
		return next < 0 ? all.length : next;
	}

	// What was said, without the marks of the sessions it was said in.
	private untold(all: readonly Entry[]): Entry[] {
		return all.filter(e => e.role !== 'fork' && e.role !== 'out');
	}

	// The record of a session that begins with what `said` gives. What was deleted is not in it any more.
	private begun(entries: readonly Entry[], id: string): Entry[] {
		const all = this.untold(entries);
		const state = this.segments.read(id);
		const {hidden, gone} = viewOf(segmentsOf(this.turnsOf(all), state?.marks ?? []));
		if (state) this.segments.write(id, settled(state, gone));
		for (const uuid of gone) hidden.delete(uuid);
		return [...this.without(all, gone), {t: Date.now(), role: 'fork'}, ...(hidden.size > 0 ? [{t: Date.now(), role: 'out' as const, uuids: [...hidden]}] : [])];
	}

	private without(all: readonly Entry[], gone: ReadonlySet<string>): Entry[] {
		if (gone.size === 0) return [...all];
		const first = all.find(e => e.role === 'user');
		// A chat without a name is called by its first message.
		const name: Entry[] = first?.role === 'user' && gone.has(first.uuid) && !all.some(e => e.role === 'title') ? [{t: first.t, role: 'title', text: this.nameOf(first.text)}] : [];
		let out = false;
		let cut = false;
		return [
			...name,
			...all.flatMap((e): Entry[] => {
				if (e.role === 'user') out = gone.has(e.uuid);
				if (out && e.role !== 'title' && e.role !== 'instructions') return ((cut = true), []);
				if (e.role !== 'end' || !cut) return [e];
				// The size of the context counts from the turn before, which is gone.
				cut = false;
				return [{t: e.t, role: 'end', outcome: e.outcome}];
			}),
		];
	}

	private nameOf(text: string): string {
		return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
	}

	private turnsOf(all: readonly Entry[]): Turn[] {
		const last = all.filter(e => e.role === 'out').at(-1);
		const out = new Set(last?.role === 'out' && Array.isArray(last.uuids) ? last.uuids : []);
		const turns: Turn[] = [];
		let used: number | undefined;
		for (const e of all) {
			const turn = turns.at(-1);
			if (e.role === 'user') turns.push({uuid: e.uuid, text: e.text, tokens: (e.text.length + (e.carry?.length ?? 0)) / 4, out: out.has(e.uuid), said: [...(e.carry === undefined ? [] : [{role: 'note' as const, text: e.carry}]), {role: 'user', text: e.text}]});
			else if (e.role === 'assistant' && turn) {
				turn.tokens += e.text.length / 4;
				turn.said.push({role: 'assistant', text: e.text});
			} else if (e.role === 'fork') used = undefined;
			else if (e.role === 'end') {
				// What its tools gave back is not in the record, but it is in the context.
				if (turn && used !== undefined && e.used !== undefined) turn.tokens = Math.max(turn.tokens, e.used - used);
				used = e.used;
			}
		}
		return turns;
	}

	/** The chat for its segments. */
	source(id: string): SegmentSource {
		return {
			turns: () => this.turnsOf(this.entries(id)),
			text: uuids => saidText(this.turnsOf(this.entries(id)).filter(t => uuids.includes(t.uuid)).flatMap(t => t.said)),
		};
	}

	/** The chat for a model that has not seen it: all of it, or up to the end of the turn that prompt `until` began. */
	said(id: string, until?: string): SeedMessage[] {
		const all = this.entries(id);
		const turns = this.turnsOf(all.slice(0, this.endOf(all, until)));
		const {hidden, stubs} = viewOf(segmentsOf(turns, this.segments.read(id)?.marks ?? []));
		const notes = new Map(stubs.map(s => [s.at, s.text]));
		return turns.flatMap(t => [...(notes.has(t.uuid) ? [{role: 'note' as const, text: notes.get(t.uuid)!}] : []), ...(hidden.has(t.uuid) ? [] : t.said)]);
	}

	/** Where a prompt stands in the model's session, which may have begun in the middle of the chat. */
	promptAt(id: string, uuid: string): {index: number; total: number} | undefined {
		const all = this.entries(id);
		const own = all.slice(all.map(e => e.role).lastIndexOf('fork') + 1).filter(e => e.role === 'user');
		const index = own.findIndex(e => e.role === 'user' && e.uuid === uuid);
		return index < 0 ? undefined : {index, total: own.length};
	}

	/** When the model last answered. */
	answeredAt(id: string): number | undefined {
		return this.entries(id).filter(e => e.role === 'end').at(-1)?.t;
	}

	// A fork nobody has written in yet: the model's own session of it is empty.
	unsent(id: string): boolean {
		const all = this.entries(id);
		const mark = all.map(e => e.role).lastIndexOf('fork');
		return mark >= 0 && !all.slice(mark).some(e => e.role === 'user');
	}

	private entries(id: string): Entry[] {
		let text: string;
		try {
			text = readFileSync(this.file(id), 'utf8');
		} catch (err) {
			this.unread('record of a chat', err);
			return [];
		}
		const out: Entry[] = [];
		let cut = 0;
		for (const line of text.split('\n')) {
			if (line === '') continue;
			try {
				const e = JSON.parse(line) as Entry;
				if (typeof e === 'object' && e !== null && typeof e.role === 'string') out.push(e);
			} catch {
				// A line cut by a crash.
				cut++;
			}
		}
		if (cut > 0) this.log.warn('record of a chat has lines that cannot be read', {session: id, lines: cut});
		return out;
	}

	title(id: string): string | undefined {
		const all = this.entries(id);
		const named = all.filter(e => e.role === 'title').at(-1);
		if (named && named.role === 'title') return named.text;
		const first = all.find(e => e.role === 'user');
		return first && first.role === 'user' ? this.nameOf(first.text) : undefined;
	}

	history(id: string, limit?: number, until?: string): HistoryMessage[] {
		const out: HistoryMessage[] = [];
		for (const e of this.entries(id)) {
			if (e.role === 'user') {
				if (until !== undefined && e.uuid === until) break;
				out.push({role: 'user', text: e.text});
			} else if (e.role === 'assistant') {
				out.push({role: 'assistant', text: e.text});
			}
		}
		return limit !== undefined && limit > 0 ? out.slice(-limit) : out;
	}

	prompts(id: string): PromptEntry[] {
		let parent: string | null = null;
		const out: PromptEntry[] = [];
		for (const e of this.entries(id)) {
			if (e.role !== 'user') continue;
			out.push({uuid: e.uuid, parentUuid: parent, text: e.text});
			parent = e.uuid;
		}
		return out;
	}

	detail(id: string): DetailLine[] {
		return this.entries(id).flatMap((e): DetailLine[] => {
			if (e.role === 'user') return [`> ${e.text}`];
			if (e.role === 'assistant') return [{kind: 'text', text: e.text}];
			return [];
		});
	}

	sessions(limit = 20): SessionSummary[] {
		let names: string[];
		try {
			names = readdirSync(this.historyDir).filter(n => n.endsWith('.jsonl'));
		} catch (err) {
			this.unread('records of the chats', err);
			return [];
		}
		const rows: SessionSummary[] = [];
		for (const n of names) {
			const id = n.slice(0, -'.jsonl'.length);
			if (!isSessionId(id) || this.unsent(id)) continue;
			let modified: number;
			try {
				modified = statSync(path.join(this.historyDir, n)).mtimeMs;
			} catch (err) {
				this.unread('record of a chat', err);
				continue;
			}
			rows.push({sessionId: id, title: this.title(id) ?? '(untitled)', modified, prompts: 0});
		}
		rows.sort((a, b) => b.modified - a.modified);
		const shown = rows.slice(0, limit);
		for (const r of shown) r.prompts = this.prompts(r.sessionId).length;
		return shown;
	}
}
