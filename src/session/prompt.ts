import {isShellContext, isTimeContext, SHELL_LIMITS, type ChatImage, type SendOptions} from '../deps/chat.js';

export type PromptBlock = {type: 'text'; text: string} | {type: 'image'; mimeType: string; data: string};

/** A message as the protocol takes it: the time and the shell lines first, then pictures, then the text. */
export function promptBlocks(text: string, images: readonly ChatImage[], {time, context}: Pick<SendOptions, 'time' | 'context'>): PromptBlock[] {
	const blocks: PromptBlock[] = [];
	if (time !== undefined) {
		if (!isTimeContext(time)) throw new Error('The time context is invalid');
		blocks.push({type: 'text', text: time});
	}
	if (context !== undefined) {
		if (context.length > SHELL_LIMITS.contextChars || !isShellContext(context)) throw new Error('The shell context is too long');
		blocks.push({type: 'text', text: context});
	}
	for (const i of images) blocks.push({type: 'image', mimeType: i.mediaType, data: i.data});
	blocks.push({type: 'text', text});
	return blocks;
}
