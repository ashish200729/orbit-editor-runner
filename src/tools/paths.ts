import { dirname, relative, resolve, sep } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { assertToolPathAllowed, type ToolPathOp } from '../policies/workspacePolicy.js';

export function assertInWorkspace(workspaceRoot: string, targetPath: string): string {
	const root = realpathSync(resolve(workspaceRoot));
	const abs = resolve(root, targetPath);
	if (abs !== root && !abs.startsWith(root + sep)) {
		throw new Error(`Path escapes workspace: ${targetPath}`);
	}
	let existing = abs;
	while (!existsSync(existing) && existing !== root) existing = dirname(existing);
	const canonicalExisting = realpathSync(existing);
	if (canonicalExisting !== root && !canonicalExisting.startsWith(root + sep)) {
		throw new Error(`Path resolves outside workspace: ${targetPath}`);
	}
	if (existsSync(abs)) {
		const canonicalTarget = realpathSync(abs);
		if (canonicalTarget !== root && !canonicalTarget.startsWith(root + sep)) {
			throw new Error(`Path resolves outside workspace: ${targetPath}`);
		}
	}
	return abs;
}

export function containerPath(
	workspaceRoot: string,
	workspaceContainerRoot: string,
	hostPath: string,
): string {
	const rel = relative(resolve(workspaceRoot), hostPath);
	if (rel === '') return workspaceContainerRoot;
	return `${workspaceContainerRoot.replace(/\/$/, '')}/${rel.split(sep).join('/')}`;
}

/**
 * Resolve model-supplied paths into a host path inside the workspace.
 * Accepts relative paths and `/workspace/...` container paths.
 * Bare host absolute paths outside the workspace are rejected (no suffix fallback).
 */
export function resolveToolHostPath(
	workspaceRoot: string,
	workspaceContainerRoot: string,
	targetPath: string,
	op: ToolPathOp = 'read',
): string {
	const raw = String(targetPath ?? '').trim();
	if (!raw) {
		throw new Error('Empty path');
	}

	const containerRoot = workspaceContainerRoot.replace(/\/$/, '');
	if (raw === containerRoot || raw.startsWith(`${containerRoot}/`)) {
		const rel = raw.slice(containerRoot.length).replace(/^\//, '') || '.';
		const abs = assertInWorkspace(workspaceRoot, rel);
		assertToolPathAllowed(workspaceRoot, abs, op);
		return abs;
	}

	const isAbsolute = raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw);
	if (!isAbsolute) {
		const abs = assertInWorkspace(workspaceRoot, raw);
		assertToolPathAllowed(workspaceRoot, abs, op);
		return abs;
	}

	// Absolute path: only accept if it is already inside the workspace.
	// Do NOT suffix-match foreign host paths (ambiguous / unintended writes).
	try {
		const abs = assertInWorkspace(workspaceRoot, raw);
		assertToolPathAllowed(workspaceRoot, abs, op);
		return abs;
	} catch {
		throw new Error(
			`Absolute host paths outside the workspace are not allowed. Use a relative path or ${containerRoot}/... (got: ${targetPath})`,
		);
	}
}
