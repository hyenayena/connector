/** What was said; a note stands for something that is left out. */
export type SeedMessage = {role: 'user' | 'assistant' | 'note'; text: string};

const MAX_SEED = 200_000;

export const saidText = (messages: readonly SeedMessage[]): string => messages.map(m => (m.role === 'note' ? m.text : `${m.role === 'user' ? 'User' : 'You'}: ${m.text}`)).join('\n\n');

// A conversation as text for a model that has not seen it; a long one keeps its end.
export function seedText(messages: readonly SeedMessage[]): string {
	const all = saidText(messages).replaceAll('</earlier-conversation>', '');
	const kept = all.length > MAX_SEED ? `[the beginning is left out]\n${all.slice(-MAX_SEED)}` : all;
	return [
		'This chat continues an earlier conversation between you and the user. It is given for context: it is already answered, so answer only the message after it. Files may have changed since.',
		'<earlier-conversation>',
		kept,
		'</earlier-conversation>',
	].join('\n');
}
