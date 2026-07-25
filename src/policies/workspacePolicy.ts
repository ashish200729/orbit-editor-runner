import { relative, sep } from 'node:path';

/** Max bytes for a single Read or Write tool call. */
export const MAX_TOOL_FILE_BYTES = 2 * 1024 * 1024;

/** Soft timeout for host-side Grep regex evaluation (ms). */
export const GREP_REGEX_TIMEOUT_MS = 2_000;

/**
 * Protected path segments — Cursor-style. Agent tools must not read/write these
 * (host git clone/finalize is a privileged path that bypasses this policy).
 */
const PROTECTED_SEGMENTS = new Set([
	'.git',
	'.orbit',
]);

const PROTECTED_SUFFIXES = [
	'.master-key',
	'id_rsa',
	'id_ed25519',
	'.pem',
];

export type ToolPathOp = 'read' | 'write' | 'list' | 'shell';

/**
 * True when a workspace-relative path touches a protected segment
 * (e.g. `.git/hooks/pre-commit`, `.orbit/runner.yaml`).
 */
export function isProtectedPath(relPath: string): boolean {
	const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
	if (!normalized || normalized === '.') return false;
	const parts = normalized.split('/').filter(Boolean);
	for (const part of parts) {
		if (PROTECTED_SEGMENTS.has(part.toLowerCase())) {
			return true;
		}
		const lower = part.toLowerCase();
		for (const suffix of PROTECTED_SUFFIXES) {
			if (lower === suffix || lower.endsWith(suffix)) {
				return true;
			}
		}
	}
	// Also block explicit .git/hooks style even if oddly encoded
	if (/(^|\/)\.git(\/|$)/i.test(normalized)) return true;
	if (/(^|\/)\.orbit(\/|$)/i.test(normalized)) return true;
	return false;
}

/**
 * Assert a relative or absolute-within-workspace path is allowed for agent tools.
 * @throws Error when path is protected
 */
export function assertToolPathAllowed(
	workspaceRoot: string,
	absOrRelPath: string,
	op: ToolPathOp,
): void {
	const root = workspaceRoot.replace(/\/$/, '');
	let rel: string;
	if (absOrRelPath.startsWith(root + sep) || absOrRelPath.startsWith(root + '/')) {
		rel = relative(root, absOrRelPath);
	} else if (absOrRelPath === root) {
		rel = '.';
	} else {
		rel = absOrRelPath;
	}
	if (isProtectedPath(rel)) {
		throw new Error(
			`Path is protected and cannot be ${op === 'read' ? 'read' : op === 'write' ? 'written' : 'accessed'} by agent tools: ${rel}`,
		);
	}
}

/**
 * Scan a shell command string for obvious attempts to touch protected paths.
 * Conservative — false positives go to ASK/DENY via policy; this is hard DENY.
 */
export function shellTouchesProtectedPath(command: string): boolean {
	const c = command.toLowerCase();
	// Common patterns targeting .git or hooks
	if (/\.git\b/.test(c) && /(hooks|config|objects|refs|head|commit-msg|pre-commit|post-checkout)/.test(c)) {
		return true;
	}
	if (/(\.|\/)\.orbit\b/.test(c)) {
		return true;
	}
	return false;
}

/**
 * Create a RegExp with a soft wall-clock budget. On timeout, throws.
 * Node does not interrupt running regex; we use a length guard + try/catch
 * and rely on callers to avoid huge inputs.
 */
export function compileGrepPattern(pattern: string): RegExp {
	if (pattern.length > 500) {
		throw new Error('Grep pattern too long (max 500 characters)');
	}
	// Reject nested quantifiers that commonly cause ReDoS: (a+)+, (a*)*, (a+){2,}
	if (/\([^)]*[+*]\)[+*{]/.test(pattern) || /(\.\*){3,}/.test(pattern)) {
		throw new Error('Grep pattern rejected as potentially catastrophic (ReDoS)');
	}
	try {
		return new RegExp(pattern, 'g');
	} catch (err) {
		throw new Error(`Invalid Grep pattern: ${err instanceof Error ? err.message : String(err)}`);
	}
}
