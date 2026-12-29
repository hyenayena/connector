import {chmodSync, existsSync, lstatSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import type {ChatPolicy} from './adapter.js';
import {hubDirFor} from './deps/md.js';

/** The folders and files every model module has. */
export type ModelPaths = {
	dataDir: string;
	moduleDir: string;
	/** The folder chats start in (yena's checkout, as for Claude Code). */
	projectDir: string;
	hubDir: string;
	/** HOME of the CLI. */
	home: string;
	stateFile: string;
	historyDir: string;
	/** The folder of module chats: empty, so no project instructions or config reach them. */
	tableDir: string;
	/** The folder of the second processes beside a chat; their conversations are thrown away. */
	asideDir: string;
};

export const modelPaths = (dataDir: string, moduleDir: string): ModelPaths => ({
	dataDir,
	moduleDir,
	projectDir: path.resolve(moduleDir, '..', '..'),
	hubDir: hubDirFor(dataDir),
	home: path.join(dataDir, 'home'),
	stateFile: path.join(dataDir, 'state.json'),
	historyDir: path.join(dataDir, 'history'),
	tableDir: path.join(dataDir, 'table'),
	asideDir: path.join(dataDir, 'aside'),
});

export function ensurePrivateDir(dir: string): void {
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Not your folder: ${dir}`);
	chmodSync(dir, 0o700);
}

/** The version `bin/install` wrote beside the CLI it unpacked. */
export function runtimeVersion(moduleDir: string): string | undefined {
	try {
		const v = readFileSync(path.join(moduleDir, '.runtime', 'version'), 'utf8').trim();
		return /^\d+\.\d+\.\d+([-.\w]*)$/.test(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

/** What a CLI gets of yena's environment: no keys, tokens or secrets. */
export function cleanEnv(base: NodeJS.ProcessEnv, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
	// The console's MCP server is on the loopback interface, which no proxy reaches.
	if (env['HTTPS_PROXY'] !== undefined || env['HTTP_PROXY'] !== undefined) {
		const list = (env['NO_PROXY'] ?? '').split(',').filter(Boolean);
		if (!list.includes('127.0.0.1')) env['NO_PROXY'] = [...list, '127.0.0.1'].join(',');
	}
	return {...env, ...own};
}

// --- paths of a policy

const GLOB = /[*?[\]]/;

const exists = (p: string): boolean => {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
};

/** The nearest folder above whose name has no glob characters. */
export function cleanParent(p: string): string {
	let q = path.normalize(p);
	while (GLOB.test(q) && q !== '/') q = path.dirname(q);
	return q;
}

/**
 * A literal path for a mount: absolute, normal, no glob characters, existing. A path with glob characters is covered by
 * its nearest clean parent.
 */
export function literal(p: string): string | undefined {
	if (!path.isAbsolute(p) || p.includes('\0') || p.includes('\n')) return undefined;
	const q = cleanParent(p);
	return q === '/' || !exists(q) ? undefined : q;
}

export const uniq = (list: (string | undefined)[]): string[] => [...new Set(list.filter((p): p is string => p !== undefined))].sort();

export function isInside(p: string, dirs: readonly string[]): boolean {
	const n = path.normalize(p);
	return dirs.some(d => n === d || n.startsWith(d.endsWith('/') ? d : `${d}/`));
}

export const presentDirs = (dirs: readonly string[]): string[] => dirs.filter(d => existsSync(d));

/** Inside a writable folder, unless a rules file asks before that path is written. */
export const editableIn = (roots: readonly string[], ask: readonly string[] = []) => (p: string): boolean => isInside(p, roots) && !isInside(p, ask);

/**
 * Whether a rules file keeps this action for the user, so that auto mode has no say. A command or another tool is
 * matched by its text, by the last part of the path too: one question too many is better than one too few.
 */
export const userDecides = (input: Pick<ChatPolicy, 'askRead' | 'askWrite'>, cwd: string) => (r: {toolName: string; path?: string; input: Record<string, unknown>}): boolean => {
	const asked = [...input.askRead, ...input.askWrite].map(cleanParent);
	if (asked.length === 0) return false;
	if (r.path !== undefined && isInside(path.resolve(cwd, r.path), asked)) return true;
	if (r.toolName === 'Edit' || r.toolName === 'Write') return false;
	const text = JSON.stringify(r.input);
	return asked.some(p => p === '/' || text.includes(path.basename(p)));
};
