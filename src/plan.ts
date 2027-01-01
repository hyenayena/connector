import type {PlanItem} from './deps/chat.js';
import {readPlan} from './map.js';

// The plan of a chat as a tool of yena's console, for a CLI that tells none of its own over ACP.
export const PLAN_TOOL = 'update_plan';

/** What every model is told about its plan; the user sees the steps while it works. */
export const PLAN_RULE =
	'Keep a plan for work of 3 steps or more: write the steps down before you begin, have exactly one in progress, mark a step completed as soon as it is done, and change the steps when the work turns out otherwise. Name each in a few words, in the language of the user. Smaller work and plain answers need none.';

export const planSpec = {
	name: PLAN_TOOL,
	description: `Writes the plan of your work, which the user sees as a list with boxes. ${PLAN_RULE} Each call gives the whole list and takes the place of the one before.`,
	inputSchema: {
		type: 'object',
		properties: {
			steps: {
				type: 'array',
				description: 'Every step, in order, also those that are done.',
				items: {
					type: 'object',
					properties: {
						content: {type: 'string', description: 'The step in a few words.'},
						status: {type: 'string', enum: ['pending', 'in_progress', 'completed']},
					},
					required: ['content', 'status'],
					additionalProperties: false,
				},
			},
		},
		required: ['steps'],
		additionalProperties: false,
	},
	annotations: {readOnlyHint: true},
};

/** The steps of a call; undefined when it has none that can be read. An empty list takes the plan away. */
export function stepsOf(args: Record<string, unknown>): PlanItem[] | undefined {
	const {steps} = args;
	if (!Array.isArray(steps)) return undefined;
	const items = readPlan(steps);
	return items.length === 0 && steps.length > 0 ? undefined : items;
}
