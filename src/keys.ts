import type {Credentials, Logger} from '../../../src/api.js';
import {maskKeys} from './deps/host.js';

export type ApiKey = {account: string; value: string};

/** The stored keys are closed to the module until the user grants them. */
export class NoGrant extends Error {
	constructor(id: string) {
		super(`${id} may not use stored credentials yet. Allow it (only you can): account grant ${id}`);
	}
}

export type Keys = {
	/** The kind of the stored accounts, as `account add --kind` takes it. */
	kind: string;
	/** The first usable key of the account module, else the one in yena's environment. */
	find(): Promise<ApiKey | undefined>;
	/** Hides every key found so far, and whatever looks like a key. */
	redact(text: string): string;
};

const isAccessError = (err: unknown): boolean => (err as {code?: unknown} | null)?.code === 'CREDENTIAL_ACCESS';

/** `kind`: the kind of the stored accounts; `variable`: the name of the environment variable. */
export function createKeys(o: {id: string; kind: string; variable: string; credentials?: Credentials; env: NodeJS.ProcessEnv; log: Logger}): Keys {
	const values = new Set<string>();
	const mark = `[${o.kind.replace(/-key$/, '')} key]`;
	const hide = (text: string): string => [...values].reduce((t, v) => t.split(v).join(mark), text);
	const found = (account: string, value: string): ApiKey => {
		if (values.size === 0) o.log.addRedactor(hide);
		values.add(value);
		return {account, value};
	};
	const stored = async (): Promise<ApiKey | undefined> => {
		if (!o.credentials?.available()) return undefined;
		try {
			for (const a of await o.credentials.list(o.kind)) {
				if (a.disabled || a.missing.length > 0) continue;
				const value = await o.credentials.read(a.name, 'key');
				if (value !== undefined && value !== '') return found(a.name, value);
			}
		} catch (err) {
			if (isAccessError(err)) throw new NoGrant(o.id);
			throw err;
		}
		return undefined;
	};
	return {
		kind: o.kind,
		find: async () => {
			const key = await stored();
			if (key) return key;
			const value = o.env[o.variable];
			return value === undefined || value === '' ? undefined : found(o.variable, value);
		},
		redact: text => maskKeys(hide(text), mark),
	};
}
