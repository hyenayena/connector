import {isRecord} from './acp.js';
import type {TurnUsage} from './deps/chat.js';

type Counts = Pick<TurnUsage, 'calls' | 'input' | 'cacheWrite' | 'cacheRead' | 'output'>;

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const none = (): Counts => ({calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0});

/** Counts in the protocol's words: its input includes what came from the cache. */
function readCounts(v: unknown): Counts | undefined {
	if (!isRecord(v)) return undefined;
	const cacheRead = n(v['cachedReadTokens']);
	const cacheWrite = n(v['cachedWriteTokens']);
	const input = Math.max(0, n(v['inputTokens']) - cacheRead - cacheWrite);
	const output = n(v['outputTokens']);
	return input + output + cacheRead + cacheWrite === 0 ? undefined : {calls: 1, input, cacheWrite, cacheRead, output};
}

const KEYS = ['calls', 'input', 'cacheWrite', 'cacheRead', 'output'] as const;
const sum = (a: Counts, b: Counts): Counts => Object.fromEntries(KEYS.map(k => [k, a[k] + b[k]])) as Counts;
// A total that went down was counted anew.
const since = (now: Counts, before: Counts | undefined): Counts => {
	const old = before && KEYS.every(k => now[k] >= before[k]) ? before : none();
	return {...(Object.fromEntries(KEYS.map(k => [k, now[k] - old[k]])) as Counts), calls: 1};
};

/** What the answer to `session/prompt` itself says: the protocol's older field, or gemini's own. */
export function resultUsage(result: unknown): TurnUsage | undefined {
	if (!isRecord(result)) return undefined;
	const meta = isRecord(result['_meta']) ? result['_meta'] : {};
	const said = readCounts(result['usage']);
	if (said) return {...said, ...(meta['about'] === true && {about: true as const})};
	const quota = isRecord(meta['quota']) ? meta['quota'] : {};
	const tokens = isRecord(quota['token_count']) ? quota['token_count'] : {};
	const input = n(tokens['input_tokens']);
	const output = n(tokens['output_tokens']);
	return input + output === 0 ? undefined : {...none(), calls: 1, input, output};
}

/**
 * What a turn of a CLI took. The protocol has had several ways to tell, and a CLI may tell none: then it is about what
 * the context grew by. One way is used for a turn, never two together.
 */
export class TurnMeter {
	#calls: Counts | undefined;
	#total: Counts | undefined;
	#before: Counts | undefined;
	#context = 0;
	#grew = 0;

	begin(): void {
		this.#calls = undefined;
		this.#before = this.#total;
		this.#grew = 0;
	}

	/** An update of the session: `token_usage` (one call) or `usage_update` (the context, and all so far). */
	update(u: Record<string, unknown>): void {
		if (u['sessionUpdate'] === 'token_usage') {
			const c = readCounts(u['usage']);
			if (c) this.#calls = sum(this.#calls ?? none(), c);
			return;
		}
		this.#total = readCounts(u['cumulativeUsage']) ?? this.#total;
		const used = n(u['used']);
		if (used === 0) return;
		// A context that shrank was summed up: all of it was read anew.
		this.#grew += used >= this.#context ? used - this.#context : used;
		this.#context = used;
	}

	end(result: unknown): TurnUsage | undefined {
		if (this.#calls) return this.#calls;
		if (this.#total && this.#total !== this.#before) return since(this.#total, this.#before);
		const said = resultUsage(result);
		if (said) return said;
		return this.#grew === 0 ? undefined : {...none(), calls: 1, input: this.#grew, about: true};
	}
}
