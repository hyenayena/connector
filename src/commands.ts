import type {Command, CommandContext, Logger, SettingsTab} from '../../../src/api.js';
import type {ModelAdapter, SignIn} from './adapter.js';
import {openSessions, type Hub} from './provider.js';
import {isModelId, type Store} from './store.js';

/** One subcommand of a model's own command, with what it does. */
export type Subcommand = NonNullable<Command['subcommands']>[number] & {run(args: string[], ctx: CommandContext): Promise<void> | void};

export type CommandParts = {
	description: string;
	/** An example of a model id, for the help. */
	modelHint: string;
	/** Lines of `status` before the model: the install, the key. */
	status(): Promise<string[]> | string[];
	subcommands?: readonly Subcommand[];
	settings?: SettingsTab;
};

/** The command every model has: `status`, `model`, and what its adapter adds. */
export function createModelCommand<S extends SignIn>(adapter: ModelAdapter<S>, deps: {store: Store; hub: Hub; log: Logger}, parts: CommandParts): Command {
	const {id, name} = adapter;
	const {store, hub, log} = deps;

	const status = async (ctx: CommandContext): Promise<void> => {
		const state = store.read();
		ctx.print([...(await parts.status()), `Chat model: ${state.chatModel ?? 'default'}`, `Last session: ${state.lastSessionId ?? '(none)'}`].join('\n'));
	};

	const switchOpen = async (model: string, ctx: CommandContext): Promise<void> => {
		const open = openSessions(hub);
		const failed: string[] = [];
		for (const session of open) {
			await session.setModel(model).catch((err: unknown) => failed.push(err instanceof Error ? err.message : String(err)));
		}
		const done = open.length - failed.length;
		if (done > 0) ctx.print(done === 1 ? 'The open chat uses it too.' : `The ${done} open chats use it too.`);
		if (failed.length > 0) throw new Error([...new Set(failed)].join('\n'));
	};

	const model = async (args: string[], ctx: CommandContext): Promise<void> => {
		const [value] = args;
		if (value === undefined) return ctx.print(`Chat model: ${store.read().chatModel ?? 'default'}`);
		if (args.length > 1) throw new Error(`Usage: ${id} model [model | default]`);
		if (value === 'default') store.update({chatModel: undefined});
		else if (isModelId(value)) store.update({chatModel: value});
		else throw new Error(`Not a model id: "${String(value).slice(0, 64)}"`);
		log.info('chat model set', {provider: id, model: value});
		ctx.print(`New chats use ${value === 'default' ? `${name}'s default model` : value}.`);
		// The default model has no name to switch to, so open chats keep theirs.
		if (value !== 'default') await switchOpen(value, ctx);
	};

	const subcommands: Subcommand[] = [
		{name: 'status', usage: `${id} status`, description: 'Show the install, sign-in and model', agent: 'safe', run: (_args, ctx) => status(ctx)},
		{
			name: 'model',
			usage: `${id} model [model]`,
			description: 'Show or set the model of the chats, open ones included',
			agent: 'confirm',
			args: [{name: 'model', description: `A ${name} model id (${parts.modelHint}), or default`, optional: true}],
			run: model,
		},
		...(parts.subcommands ?? []),
	];

	return {
		name: id,
		description: parts.description,
		usage: `${id} <subcommand>`,
		args: [{name: 'subcommand', description: 'One of the subcommands below'}],
		agent: 'safe',
		...(parts.settings && {settings: parts.settings}),
		subcommands: subcommands.map(({run: _run, ...spec}) => spec),
		run: async ([sub, ...rest], ctx) => {
			if (sub === undefined) return ctx.showHelp?.([id]);
			const found = subcommands.find(s => s.name === sub);
			if (!found) throw new Error(`Unknown subcommand "${sub.slice(0, 40)}". See "${id} help"`);
			await found.run(rest, ctx);
		},
	};
}
