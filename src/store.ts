import {appendFileSync, mkdirSync, readFileSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import type {DetailLine, HistoryMessage, PromptEntry, SessionSummary} from './deps/chat.js';
import {noopLog, writeFileAtomicSync} from './deps/host.js';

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
	| {t: number; role: 'user'; text: string; uuid: string}
	| {t: number; role: 'assistant'; text: string}
	| {t: number; role: 'title'; text: string}
	| {t: number; role: 'end'; outcome: string}
	// Which instructions the chat has.
	| {t: number; role: 'instructions'; mark: string}
	// The messages above come from the chat this one was forked from; the model has not been told them yet.
	| {t: number; role: 'fork'};

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export class Store {
	constructor(
		private readonly stateFile: string,
		private readonly historyDir: string,
		private readonly log: Logger = noopLog,
	) {}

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

	user(id: string, text: string, uuid: string): void {
		this.append(id, {t: Date.now(), role: 'user', text: text.slice(0, MAX_LINE_TEXT), uuid});
	}

	assistant(id: string, text: string): void {
		this.append(id, {t: Date.now(), role: 'assistant', text: text.slice(0, MAX_LINE_TEXT)});
	}

	end(id: string, outcome: string): void {
		this.append(id, {t: Date.now(), role: 'end', outcome});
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
		let end = all.length;
		if (until !== undefined) {
			const at = all.findIndex(e => e.role === 'user' && e.uuid === until);
			if (at < 0) throw new Error(NOT_IN_RECORD);
			const next = all.findIndex((e, i) => i > at && e.role === 'user');
			if (next >= 0) end = next;
		}
		const named = all.slice(end).filter(e => e.role === 'title').at(-1);
		const kept: Entry[] = [...all.slice(0, end).filter(e => e.role !== 'fork'), ...(named ? [named] : []), ...(told ? [] : [{t: Date.now(), role: 'fork' as const}])];
		writeFileAtomicSync(this.file(id), kept.map(e => `${JSON.stringify(e)}\n`).join(''));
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
		return first && first.role === 'user' ? first.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : undefined;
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
