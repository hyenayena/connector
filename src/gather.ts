import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import type {ChatKind, ChatPolicy, ModelAdapter, SignIn} from './adapter.js';
import {narrowReader, withoutTools, type ToolScope, type Workspace} from './deps/chat.js';
import {HUB_SHARED} from './deps/md.js';
import {loadProjectAccess, type ProjectAccessReader} from './deps/project.js';
import type {RulesPolicy} from './deps/rules.js';

/** No rules module, or a model without tools: no tool runs, so nothing is listed. */
export const TOOLS_OFF: ChatPolicy = {writable: [], readOnly: [], deny: [], askRead: [], askWrite: [], readOnlyChat: true, toolsOff: true};

/** What a chat may touch, as the rules module decides it; the adapter only turns it into the settings of its CLI. */
export async function gatherPolicy<S extends SignIn>(
	{id, paths, own}: Pick<ModelAdapter<S>, 'id' | 'paths' | 'own'>,
	o: {kind: ChatKind; log: Logger; rules?: RulesPolicy; workspace?: Workspace; tools?: ToolScope; projects?: ProjectAccessReader},
): Promise<ChatPolicy> {
	if (!o.rules) return TOOLS_OFF;
	const wide = o.projects ?? (await loadProjectAccess(paths.dataDir, paths.hubDir));
	const projects = wide && narrowReader(wide, o.workspace);
	const read = o.workspace?.read;
	// A chat that was given only a part must not get all because something here is too old to close the rest.
	if (read && !o.rules.reachOf) throw new Error('The rules module cannot keep a chat to the folders it was given (update it: mod install rules)');
	const roots = read && ((await wide?.read())?.roots ?? []);
	const reach = read && roots && o.rules.reachOf!([...read, paths.projectDir, ...HUB_SHARED.map(n => path.join(paths.hubDir, n))], [...roots, paths.hubDir]);
	const p = await o.rules.resolvePolicy({
		provider: id,
		dataDir: paths.dataDir,
		projectDir: paths.projectDir,
		...(projects && {projects}),
		...(reach && {reach}),
		ownDenied: [paths.stateFile, ...(own?.denied ?? [])],
		...(own?.readOnly && {ownReadOnly: own.readOnly}),
		...(o.kind === 'ask' && own?.asksReadOnly && {readOnly: true}),
	});
	if (p.truncated) o.log.warn('rules expansion truncated');
	const without = withoutTools(o.tools);
	// Commands write too: without the tool to write, nothing is writable for them either.
	return {writable: without.includes('write') ? [] : p.writable, readOnly: p.readOnly, deny: p.deny, askRead: p.askRead, askWrite: p.askWrite, ...(read && {given: read}), ...(p.readOnlyChat && {readOnlyChat: true}), ...(without.length > 0 && {without})};
}
