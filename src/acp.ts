import type {Readable, Writable} from 'node:stream';

// JSON-RPC 2.0 over newline-delimited JSON, as the Agent Client Protocol (ACP) has it.

export const MAX_LINE = 16 * 1024 * 1024;

export class AcpError extends Error {
	constructor(
		message: string,
		readonly code?: number,
		readonly data?: unknown,
	) {
		super(message);
		this.name = 'AcpError';
	}
}

export type AcpHandlers = {
	notification(method: string, params: unknown): void;
	// Throws AcpError to answer with an error; any other throw answers with an internal error.
	request(method: string, params: unknown): Promise<unknown>;
	// The stream ended or broke; every pending request is rejected before this runs.
	closed(err?: Error): void;
	// A line that is no message (a log line on stdout): the protocol goes on.
	unreadable?(bytes: number): void;
};

type Pending = {resolve: (v: unknown) => void; reject: (e: Error) => void; method: string};

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What yena says of itself in `initialize`: the CLI uses its own files and terminal. */
export const CLIENT_HELLO = {
	protocolVersion: 1,
	clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
	clientInfo: {name: 'yena', version: '1'},
};

/** The id in the answer to `session/new`. */
export function sessionIdOf(result: unknown, name: string): string {
	const id = isRecord(result) ? result['sessionId'] : undefined;
	if (typeof id !== 'string' || id === '' || id.length > 200) throw new Error(`${name} did not open a session`);
	return id;
}

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

const errorDetail = (data: unknown): string | undefined => {
	if (typeof data === 'string') return data;
	if (isRecord(data) && typeof data['message'] === 'string') return data['message'];
	return undefined;
};

export class AcpConnection {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private buffer = '';
	private ended = false;

	constructor(
		input: Readable,
		private readonly output: Writable,
		private readonly handlers: AcpHandlers,
	) {
		input.setEncoding('utf8');
		input.on('data', (chunk: string) => this.onData(chunk));
		input.on('end', () => this.end());
		input.on('error', err => this.end(err));
		output.on('error', err => this.end(err));
	}

	get closed(): boolean {
		return this.ended;
	}

	request(method: string, params: unknown): Promise<unknown> {
		if (this.ended) return Promise.reject(new AcpError('The model is not running'));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {resolve, reject, method});
			this.write({jsonrpc: '2.0', id, method, params});
		});
	}

	notify(method: string, params: unknown): void {
		if (!this.ended) this.write({jsonrpc: '2.0', method, params});
	}

	end(err?: Error): void {
		if (this.ended) return;
		this.ended = true;
		const reason = err ?? new AcpError('The model stopped');
		for (const p of this.pending.values()) p.reject(reason);
		this.pending.clear();
		this.handlers.closed(err);
	}

	private write(msg: unknown): void {
		this.output.write(`${JSON.stringify(msg)}\n`);
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		let nl: number;
		while ((nl = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (line !== '') this.onLine(line);
			if (this.ended) return;
		}
		if (this.buffer.length > MAX_LINE) this.end(new AcpError('The model sent a message over 16 MiB'));
	}

	private onLine(line: string): void {
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			this.handlers.unreadable?.(line.length);
			return;
		}
		if (!isRecord(msg)) return;
		const id = msg['id'];
		const method = msg['method'];
		if (typeof method === 'string') {
			if (id === undefined || id === null) {
				this.handlers.notification(method, msg['params']);
				return;
			}
			if (typeof id !== 'number' && typeof id !== 'string') return;
			void this.answer(id, method, msg['params']);
			return;
		}
		if (typeof id !== 'number') return;
		const p = this.pending.get(id);
		if (!p) return;
		this.pending.delete(id);
		if (isRecord(msg['error'])) {
			const e = msg['error'];
			const message = typeof e['message'] === 'string' ? e['message'] : `${p.method} failed`;
			const detail = errorDetail(e['data']);
			p.reject(new AcpError(detail && detail !== message ? `${message}: ${detail}` : message, typeof e['code'] === 'number' ? e['code'] : undefined, e['data']));
		} else {
			p.resolve(msg['result']);
		}
	}

	private async answer(id: number | string, method: string, params: unknown): Promise<void> {
		try {
			const result = await this.handlers.request(method, params);
			if (!this.ended) this.write({jsonrpc: '2.0', id, result: result ?? null});
		} catch (err) {
			if (this.ended) return;
			const code = err instanceof AcpError && err.code !== undefined ? err.code : INTERNAL_ERROR;
			const message = err instanceof Error ? err.message : String(err);
			this.write({jsonrpc: '2.0', id, error: {code, message}});
		}
	}
}

export const methodNotFound = (method: string): AcpError => new AcpError(`Method not found: ${method}`, METHOD_NOT_FOUND);
