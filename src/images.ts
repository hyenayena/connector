import {randomBytes} from 'node:crypto';
import {closeSync, constants, fstatSync, openSync, readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import type {ImageStore} from './adapter.js';
import {IMAGE_LIMITS, imageTypeOf} from './deps/chat.js';
import {writeFileAtomicSync} from './deps/host.js';
import {ensurePrivateDir, isInside} from './paths.js';

// Pictures a model makes stay in its own folders, which may last one run. Each one is copied into the module's folder
// and given to the chat as a file.

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_KEPT = 256;
const EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp'} as const;

function readRegular(file: string): Buffer | undefined {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		return st.isFile() && st.size <= MAX_BYTES ? readFileSync(fd) : undefined;
	} finally {
		closeSync(fd);
	}
}

/** `from`: the only folder a picture is taken from; `name`: how the files begin. */
export function createImageStore(o: {dir: string; from: string; name: string; now?: () => Date}): ImageStore {
	const now = o.now ?? (() => new Date());
	const kept = new Map<string, string>();
	return {
		keep(source) {
			const real = realpathSync(source);
			if (!isInside(real, [realpathSync(o.from)])) return undefined;
			const bytes = readRegular(real);
			const mediaType = bytes && imageTypeOf(bytes);
			if (!bytes || !mediaType) return undefined;
			ensurePrivateDir(o.dir);
			const id = randomBytes(4).toString('hex');
			const name = `${o.name}-${now().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}.${EXT[mediaType]}`;
			const file = path.join(o.dir, name);
			writeFileAtomicSync(file, bytes);
			kept.set(id, file);
			if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
			return {id, name, path: file, mediaType, size: bytes.length};
		},
		read(id) {
			const file = kept.get(id);
			const bytes = file === undefined ? undefined : readRegular(file);
			const mediaType = bytes && imageTypeOf(bytes);
			if (!bytes || !mediaType) return undefined;
			if (bytes.length > IMAGE_LIMITS.fileBytes) throw new Error('The file is too large to send here');
			return {mediaType, data: bytes.toString('base64')};
		},
	};
}
