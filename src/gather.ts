import type {Logger} from '../../../src/api.js';
import type {ChatKind, ChatPolicy, ModelAdapter, SignIn} from './adapter.js';
import {narrowReader, withoutTools, type ToolScope, type Workspace} from './deps/chat.js';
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
	const p = await o.rules.resolvePolicy({
		provider: id,
		dataDir: paths.dataDir,
		projectDir: paths.projectDir,
		...(projects && {projects}),
		ownDenied: [paths.stateFile, ...(own?.denied ?? [])],
		...(own?.readOnly && {ownReadOnly: own.readOnly}),
		...(o.kind === 'ask' && own?.asksReadOnly && {readOnly: true}),
	});
	if (p.truncated) o.log.warn('rules expansion truncated');
	const without = withoutTools(o.tools);
	// Commands write too: without the tool to write, nothing is writable for them either.
	return {writable: without.includes('write') ? [] : p.writable, readOnly: p.readOnly, deny: p.deny, askRead: p.askRead, askWrite: p.askWrite, ...(p.readOnlyChat && {readOnlyChat: true}), ...(without.length > 0 && {without})};
}
