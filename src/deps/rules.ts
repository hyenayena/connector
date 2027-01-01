import type * as Public from '../../../rules/src/public.js';
import type {PathPolicy, PolicyRequest} from '../../../rules/src/public.js';

export type {PathPolicy, PolicyRequest};
export type {Verdict} from '../../../rules/src/public.js';

const ENTRY = new URL('../../../rules/src/public.ts', import.meta.url);

// By the failed import and not by a look at the disk: rules is in the image and this module beside the data, where only
// the host's resolver finds it.
const notInstalled = (err: unknown): boolean => {
	const {code, url} = err as {code?: unknown; url?: unknown};
	return code === 'ERR_MODULE_NOT_FOUND' && typeof url === 'string' && url.split('?')[0] === ENTRY.href;
};

const load = async (): Promise<Partial<typeof Public> | undefined> => {
	try {
		return (await import(ENTRY.href)) as typeof Public;
	} catch (err) {
		if (notInstalled(err)) return undefined;
		throw err;
	}
};

export type RulesPolicy = {resolvePolicy(req: PolicyRequest): Promise<PathPolicy>; /** Missing in a rules module older than 0.2.7. */ reachOf?: typeof Public.reachOf};

// The rules module decides what a chat may touch. Not installed: undefined, and the chat runs with no tools at all.
// Installed but unable to say (too old, broken): an error, so no chat runs on a guess.
export async function loadRulesPolicy(): Promise<RulesPolicy | undefined> {
	const mod = (await load()) as {resolvePolicy?: unknown; reachOf?: typeof Public.reachOf} | undefined;
	if (mod === undefined) return undefined;
	if (typeof mod.resolvePolicy !== 'function') throw new Error('The rules module cannot say what the chat may touch (update it: mod install rules)');
	const resolve = mod.resolvePolicy as RulesPolicy['resolvePolicy'];
	return {resolvePolicy: req => resolve(req), ...(mod.reachOf && {reachOf: mod.reachOf})};
}

/** The whole rules module, for the tests that run its conformance kit against this provider's enforcement. */
export async function loadRulesKit(): Promise<typeof Public> {
	const mod = await load();
	if (mod === undefined) throw new Error('The rules module is not installed: its conformance kit cannot run');
	return mod as typeof Public;
}

export const NO_RULES_NOTICE = 'The rules module is not installed, so this chat has no tools: it only talks (install it: mod install rules).';
