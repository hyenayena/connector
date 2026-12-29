import type {Logger} from '../../../../src/api.js';
import {clampChars, type AuditEntry, type ChatEvent, type PermissionDecision, type ToolRequest} from '../deps/chat.js';

/** What the answer comes to. */
export type Settle = (d: PermissionDecision) => AuditEntry['outcome'];

export type QuestionsDeps = {emit(e: ChatEvent): void; traced<T>(run: () => T): T; interrupt(): Promise<void>; log: Logger};

/** The questions of a chat that wait for the user. */
export class Questions {
	readonly #d: QuestionsDeps;
	readonly #pending = new Map<string, {request: ToolRequest; settle: Settle}>();
	#seq = 0;

	constructor(deps: QuestionsDeps) {
		this.#d = deps;
	}

	get waiting(): readonly ToolRequest[] {
		return [...this.#pending.values()].map(p => p.request);
	}

	/** Numbers the questions of the chat. */
	next(): number {
		return ++this.#seq;
	}

	ask(request: ToolRequest, settle: Settle): void {
		this.#d.log.info('user asked', {tool: request.toolName, question: request.id});
		this.#pending.set(request.id, {request, settle});
		this.#d.emit({type: 'permission-requested', request, pending: this.#pending.size});
	}

	/** Asks for a yes to an action of yena's own; a call that ends takes the question back. */
	confirm(request: ToolRequest, signal: AbortSignal, always?: () => void): Promise<boolean> {
		return new Promise(resolve => {
			const onAbort = (): void => void this.answer(request.id, {kind: 'cancel', cause: 'aborted'});
			signal.addEventListener('abort', onAbort, {once: true});
			this.ask(request, d => {
				signal.removeEventListener('abort', onAbort);
				resolve(d.kind === 'allow');
				if (d.kind !== 'allow') return d.kind === 'deny' ? 'denied' : 'cancelled';
				if (d.always !== true || !always) return 'allowed';
				always();
				return 'always-allowed';
			});
		});
	}

	cancel(cause: 'interrupted' | 'closed'): void {
		for (const [id, p] of [...this.#pending]) {
			this.#pending.delete(id);
			p.settle({kind: 'cancel', cause});
			this.#d.emit({type: 'permission-resolved', id, pending: this.#pending.size});
		}
	}

	answer(id: string, decision: PermissionDecision): boolean {
		const p = this.#pending.get(id);
		if (!p) return false;
		this.#pending.delete(id);
		const summary = clampChars(String(p.request.input['command'] ?? p.request.path ?? p.request.input['file_path'] ?? ''), 200);
		const outcome = p.settle(decision);
		this.#d.traced(() => this.#d.log.info('user answered', {tool: p.request.toolName, question: id, outcome}));
		this.#d.emit({type: 'audit', entry: {outcome, toolName: p.request.toolName, summary}});
		if (decision.kind === 'deny' && decision.stop) void this.#d.interrupt();
		this.#d.emit({type: 'permission-resolved', id, pending: this.#pending.size});
		return true;
	}
}
