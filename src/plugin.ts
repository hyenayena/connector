import type {Credentials, Logger, ModulePlugin} from '../../../src/api.js';
import type {ModelAdapter, SignIn} from './adapter.js';
import {createModelCommand, type CommandParts} from './commands.js';
import {registerChatProvider, type ChatProvider} from './deps/chat.js';
import {noopLog} from './deps/host.js';
import {modelPaths, type ModelPaths} from './paths.js';
import {createHub, createModelProvider, openSessions, type Hub} from './provider.js';
import {Store} from './store.js';

/** What a model's module gets to build its adapter from. */
export type ModelEnv = {
	paths: ModelPaths;
	store: Store;
	log: Logger;
	env: NodeJS.ProcessEnv;
	credentials?: Credentials;
	/** Whether a chat, an ask or a start of one is going on. */
	busy(): boolean;
};

export type ModelModule<S extends SignIn> = {adapter: ModelAdapter<S>; command: CommandParts};

/**
 * Puts a provider into chat for as long as its module is loaded. `stop` ends everything the provider runs: when yena
 * exits, and when the module is replaced or removed while yena runs. Returns what takes the provider out again.
 */
export function attachProvider(host: Pick<Parameters<ModulePlugin>[0], 'log' | 'onDispose'>, provider: ChatProvider, stop: () => void): () => void {
	const unregister = registerChatProvider(provider);
	if (!unregister) (host.log ?? noopLog).warn('chat provider not registered');
	process.once('exit', stop);
	const detach = (): void => {
		unregister?.();
		process.off('exit', stop);
	};
	host.onDispose?.(() => {
		detach();
		stop();
	});
	return detach;
}

const busyWith = (hub: Hub) => (): boolean => hub.asking !== undefined || hub.opening.size > 0 || openSessions(hub).length > 0;

/** The whole entry of a model's module: `export default modelPlugin(moduleDir, env => ({adapter, command}))`. */
export function modelPlugin<S extends SignIn>(moduleDir: string, make: (env: ModelEnv) => ModelModule<S>): ModulePlugin {
	return host => {
		const paths = modelPaths(host.dataDir, moduleDir);
		const log = host.log ?? noopLog;
		const store = new Store(paths.stateFile, paths.historyDir, log);
		const hub = createHub();
		const {adapter, command} = make({paths, store, log, env: process.env, ...(host.credentials && {credentials: host.credentials}), busy: busyWith(hub)});
		const provider = createModelProvider(adapter, {store, log, modules: () => host.build?.modules}, hub);
		attachProvider(host, provider, () => {
			hub.asking?.abort();
			for (const session of hub.open.keys()) session.close();
		});
		return [createModelCommand(adapter, {store, hub, log}, command)];
	};
}
