import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { matchGlob } from './glob.js';
import { assertInWorkspace, resolveToolHostPath } from './paths.js';
import {
	compileGrepPattern,
	MAX_TOOL_FILE_BYTES,
} from '../policies/workspacePolicy.js';

/** Accept local Orbit / Cursor-style path field aliases from models. */
export function extractToolPathArg(args: Record<string, unknown>): string {
	for (const key of ['path', 'uri', 'file_path', 'target_file', 'filePath', 'targetFile']) {
		const value = args[key];
		if (typeof value === 'string' && value.trim()) {
			return value.trim();
		}
		if (value && typeof value === 'object') {
			const record = value as Record<string, unknown>;
			if (typeof record.path === 'string' && record.path.trim()) {
				return record.path.trim();
			}
			if (typeof record.fsPath === 'string' && record.fsPath.trim()) {
				return record.fsPath.trim();
			}
		}
	}
	throw new Error('Missing file path (expected path or uri)');
}

/**
 * If the exact path is missing — or the filesystem is case-insensitive —
 * resolve to the real on-disk casing via the parent directory listing.
 * Models often pass readme.md when the file is README.md.
 */
export function resolveExistingFile(workspaceRoot: string, absPath: string): string {
	const parent = dirname(absPath);
	const base = basename(absPath);
	if (existsSync(parent) && statSync(parent).isDirectory()) {
		try {
			const entries = readdirSync(parent);
			const match = entries.find((entry) => entry.toLowerCase() === base.toLowerCase());
			if (match) {
				const resolved = join(parent, match);
				const rel = relative(workspaceRoot, resolved);
				if (!rel.startsWith('..') && !rel.includes(`..${sep}`)) {
					return assertInWorkspace(workspaceRoot, rel || '.');
				}
			}
		} catch {
			// fall through
		}
	}
	return absPath;
}

export function resolveWorkspaceToolPath(
	workspaceRoot: string,
	workspaceContainerRoot: string,
	pathArg: string,
	opts?: { mustExist?: boolean; op?: 'read' | 'write' | 'list' },
): string {
	let abs = resolveToolHostPath(
		workspaceRoot,
		workspaceContainerRoot,
		pathArg,
		opts?.op ?? (opts?.mustExist === false ? 'write' : 'read'),
	);
	if (opts?.mustExist !== false) {
		abs = resolveExistingFile(workspaceRoot, abs);
	}
	return abs;
}

function formatNumberedLines(lines: string[], firstLineNumber: number): string {
	return lines
		.map((line, index) => `${String(firstLineNumber + index).padStart(6, ' ')}|${line}`)
		.join('\n');
}

export function readWorkspaceFile(opts: {
	workspaceRoot: string;
	workspaceContainerRoot: string;
	pathArg: string;
	offset?: number;
	limit?: number;
}): { ok: true; output: string } | { ok: false; output: string; error: string } {
	const abs = resolveWorkspaceToolPath(
		opts.workspaceRoot,
		opts.workspaceContainerRoot,
		opts.pathArg,
		{ mustExist: true },
	);
	if (!existsSync(abs) || !statSync(abs).isFile()) {
		return {
			ok: false,
			output: '',
			error: `File not found: ${opts.pathArg}. Prefer paths relative to the workspace root (e.g. README.md, src/index.ts).`,
		};
	}

	const maxBytes = MAX_TOOL_FILE_BYTES;
	const size = statSync(abs).size;
	if (size > maxBytes && !opts.offset && !opts.limit) {
		return {
			ok: false,
			output: '',
			error: `Read: file is too large (${size} bytes). Pass offset and limit to read a slice.`,
		};
	}

	let text: string;
	try {
		text = readFileSync(abs, 'utf8');
	} catch (err) {
		return {
			ok: false,
			output: '',
			error: err instanceof Error ? err.message : String(err),
		};
	}

	if (text.includes('\0')) {
		return {
			ok: false,
			output: '',
			error: `Read: file appears to be binary: ${opts.pathArg}`,
		};
	}

	if (text.length === 0) {
		return { ok: true, output: 'File is empty.' };
	}

	const lines = text.split(/\r?\n/);
	let offset = Number(opts.offset);
	if (!Number.isFinite(offset) || offset === 0) {
		offset = 1;
	}
	if (offset < 0) {
		offset = Math.max(1, lines.length + offset + 1);
	}
	const limit = Math.max(1, Number(opts.limit) || 2000);
	const start = Math.max(1, Math.floor(offset));
	const slice = lines.slice(start - 1, start - 1 + limit);
	const numbered = formatNumberedLines(slice, start);
	const rel = relative(opts.workspaceRoot, abs).split(sep).join('/') || basename(abs);
	let out = `${rel}\n\`\`\`\n${numbered}\n\`\`\``;
	if (start + slice.length - 1 < lines.length) {
		out += `\n[Showing lines ${start}-${start + slice.length - 1} of ${lines.length}. Use offset to read more.]`;
	}
	return { ok: true, output: out };
}

export function writeWorkspaceFile(opts: {
	workspaceRoot: string;
	workspaceContainerRoot: string;
	pathArg: string;
	contents: string;
}): { ok: true; output: string } | { ok: false; output: string; error: string } {
	const byteLength = Buffer.byteLength(opts.contents, 'utf8');
	if (byteLength > MAX_TOOL_FILE_BYTES) {
		return {
			ok: false,
			output: '',
			error: `Write: contents too large (${byteLength} bytes; max ${MAX_TOOL_FILE_BYTES})`,
		};
	}
	const abs = resolveWorkspaceToolPath(
		opts.workspaceRoot,
		opts.workspaceContainerRoot,
		opts.pathArg,
		{ mustExist: false, op: 'write' },
	);
	try {
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, opts.contents, 'utf8');
		return { ok: true, output: `Wrote ${opts.pathArg}` };
	} catch (err) {
		return {
			ok: false,
			output: '',
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function strReplaceWorkspaceFile(opts: {
	workspaceRoot: string;
	workspaceContainerRoot: string;
	pathArg: string;
	oldString: string;
	newString: string;
	replaceAll?: boolean;
}): { ok: true; output: string } | { ok: false; output: string; error: string } {
	const abs = resolveWorkspaceToolPath(
		opts.workspaceRoot,
		opts.workspaceContainerRoot,
		opts.pathArg,
		{ mustExist: true },
	);
	if (!existsSync(abs)) {
		return { ok: false, output: '', error: `File not found: ${opts.pathArg}` };
	}
	const text = readFileSync(abs, 'utf8');
	const count = text.split(opts.oldString).length - 1;
	if (count === 0) {
		return { ok: false, output: '', error: 'old_string not found' };
	}
	if (count > 1 && !opts.replaceAll) {
		return {
			ok: false,
			output: '',
			error: `old_string found ${count} times; set replace_all or provide a unique string`,
		};
	}
	const next = opts.replaceAll
		? text.split(opts.oldString).join(opts.newString)
		: text.replace(opts.oldString, opts.newString);
	writeFileSync(abs, next, 'utf8');
	return { ok: true, output: `Updated ${opts.pathArg}` };
}

function walkFiles(root: string, maxFiles: number): string[] {
	const out: string[] = [];
	const stack = [root];
	while (stack.length > 0 && out.length < maxFiles) {
		const current = stack.pop()!;
		let entries: string[];
		try {
			entries = readdirSync(current);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry === '.git' || entry === 'node_modules' || entry === '.orbit') {
				continue;
			}
			const full = join(current, entry);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				stack.push(full);
			} else if (st.isFile()) {
				out.push(full);
				if (out.length >= maxFiles) {
					return out;
				}
			}
		}
	}
	return out;
}

export function globWorkspaceFiles(opts: {
	workspaceRoot: string;
	workspaceContainerRoot: string;
	globPattern: string;
	targetDirectory?: string;
}): { ok: true; output: string } {
	const targetHost = opts.targetDirectory
		? resolveWorkspaceToolPath(
			opts.workspaceRoot,
			opts.workspaceContainerRoot,
			opts.targetDirectory,
			{ mustExist: true },
		)
		: opts.workspaceRoot;
	const files = walkFiles(targetHost, 5000);
	const matches = files
		.filter((file) => matchGlob(file, opts.globPattern) || matchGlob(relative(opts.workspaceRoot, file).split(sep).join('/'), opts.globPattern))
		.slice(0, 200)
		.map((file) => relative(opts.workspaceRoot, file).split(sep).join('/') || basename(file));
	return { ok: true, output: matches.join('\n') || '(no matches)' };
}

export function grepWorkspaceFiles(opts: {
	workspaceRoot: string;
	workspaceContainerRoot: string;
	pattern: string;
	path?: string;
	glob?: string;
}): { ok: true; output: string } | { ok: false; output: string; error: string } {
	let regex: RegExp;
	try {
		regex = compileGrepPattern(opts.pattern);
	} catch (err) {
		return {
			ok: false,
			output: '',
			error: err instanceof Error ? err.message : 'Invalid regex',
		};
	}

	const searchRoot = opts.path
		? resolveWorkspaceToolPath(
			opts.workspaceRoot,
			opts.workspaceContainerRoot,
			opts.path,
			{ mustExist: true },
		)
		: opts.workspaceRoot;

	const files = existsSync(searchRoot) && statSync(searchRoot).isFile()
		? [searchRoot]
		: walkFiles(searchRoot, 2000);

	const lines: string[] = [];
	for (const file of files) {
		if (opts.glob && !matchGlob(file, opts.glob) && !matchGlob(relative(opts.workspaceRoot, file).split(sep).join('/'), opts.glob)) {
			continue;
		}
		let text: string;
		try {
			const st = statSync(file);
			if (st.size > 1024 * 1024) continue;
			text = readFileSync(file, 'utf8');
		} catch {
			continue;
		}
		if (text.includes('\0')) continue;
		const rel = relative(opts.workspaceRoot, file).split(sep).join('/') || basename(file);
		const fileLines = text.split(/\r?\n/);
		for (let i = 0; i < fileLines.length; i++) {
			regex.lastIndex = 0;
			if (regex.test(fileLines[i]!)) {
				lines.push(`${rel}:${i + 1}:${fileLines[i]}`);
				if (lines.length >= 200) {
					return { ok: true, output: lines.join('\n') };
				}
			}
		}
	}
	return { ok: true, output: lines.join('\n') || '(no matches)' };
}
