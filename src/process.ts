import type {Readable, Writable} from 'node:stream';

/** A model's program, or what stands in for one (text.ts): it speaks ACP on stdin and stdout. */
export type AgentProcess = {
	readonly pid?: number | undefined;
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
	kill(signal?: NodeJS.Signals): void;
	once(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	once(event: 'error', cb: (err: Error) => void): void;
};

/** What a start depends on: the name of the chat's MCP server of yena (when it has one) and the model. */
export type Launch = {server?: string; model?: string};

const KILL_GRACE_MS = 3000;

export function stopProcess(proc: AgentProcess): void {
	try {
		proc.stdin.end();
		proc.kill('SIGTERM');
	} catch {
		// quiet: it is gone already
		return;
	}
	const killer = setTimeout(() => {
		try {
			proc.kill('SIGKILL');
		} catch {
			// quiet: it is gone already
		}
	}, KILL_GRACE_MS);
	killer.unref?.();
	proc.once('exit', () => clearTimeout(killer));
}
