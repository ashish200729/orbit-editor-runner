import { resolveToolHostPath } from '../tools/paths.js';
import { isProtectedPath, shellTouchesProtectedPath } from './workspacePolicy.js';
import type { PermissionDecision } from '../protocol/index.js';

export type AutoApproveSettings = {
	edits?: boolean;
	terminal?: boolean;
};

export type ApprovalClass = 'edits' | 'terminal';

export interface PermissionRequest {
	toolName: string;
	args: Record<string, unknown>;
	cwd?: string;
	workspaceRoot?: string;
	workspaceContainerRoot?: string;
	/** Mirrors Orbit Editor globalSettings.autoApprove for this task. */
	autoApprove?: AutoApproveSettings;
}

export interface PermissionRule {
	tool?: string | RegExp;
	/** Match against serialized args / command string */
	pattern?: RegExp;
	decision: PermissionDecision;
	reason?: string;
}

export interface PermissionResult {
	decision: PermissionDecision;
	reason: string;
	approvalClass?: ApprovalClass;
}

/** Same categories as Orbit Editor `approvalTypeOfBuiltinToolName`. */
export function approvalClassOf(toolName: string): ApprovalClass | undefined {
	if (toolName === 'Write' || toolName === 'StrReplace') {
		return 'edits';
	}
	if (toolName === 'Shell' || toolName === 'AwaitShell') {
		return 'terminal';
	}
	return undefined;
}

const DEFAULT_DENY_PATTERNS: PermissionRule[] = [
	{
		tool: 'Shell',
		pattern: /\bdocker\b/i,
		decision: 'DENY',
		reason: 'Docker CLI is not allowed inside task containers',
	},
	{
		tool: 'Shell',
		pattern: /\bsudo\b|\bsu\b/i,
		decision: 'DENY',
		reason: 'Privilege escalation is denied',
	},
	{
		tool: 'Shell',
		pattern: /\/var\/run\/docker\.sock|docker\.sock/i,
		decision: 'DENY',
		reason: 'Docker socket access is denied',
	},
	{
		tool: 'Shell',
		pattern: /\.git[\\/]|\/\.git\b/i,
		decision: 'DENY',
		reason: '.git paths are protected from agent shell commands',
	},
	{
		tool: 'Shell',
		pattern: /\bcurl\b.*\|\s*(sh|bash)|wget\b.*\|\s*(sh|bash)/i,
		decision: 'ASK',
		reason: 'Piping remote content to a shell requires approval',
	},
	{
		tool: 'Shell',
		pattern: /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?\/(?!\s)/i,
		decision: 'ASK',
		reason: 'Destructive filesystem command requires approval',
	},
	{
		tool: /Write|StrReplace|Read/,
		pattern: /\.git[\\/]|\/\.git\b|\.orbit[\\/]/i,
		decision: 'DENY',
		reason: 'Protected paths (.git / .orbit) cannot be accessed by agent tools',
	},
	{
		tool: /Write|StrReplace/,
		pattern: /\.env(?:["']?\s*[,}]|$)|\.master-key|credentials|id_rsa|\.pem/i,
		decision: 'ASK',
		reason: 'Writing secrets/credentials requires approval',
	},
];

/** Read-only / bookkeeping tools — same as local agent (no approvalType). */
const ALWAYS_ALLOW = new Set([
	'Read',
	'Glob',
	'Grep',
	'TodoWrite',
]);

export function approvalFingerprint(toolName: string, args: Record<string, unknown>): string {
	const keys = Object.keys(args).sort();
	const normalized: Record<string, unknown> = {};
	for (const key of keys) {
		normalized[key] = args[key];
	}
	return `${toolName}:${JSON.stringify(normalized)}`;
}

/**
 * Evaluate tool permission using the same categories as the local Orbit agent:
 * - Read/Glob/Grep/TodoWrite → ALLOW (unless path escape)
 * - Shell/AwaitShell → ASK unless autoApprove.terminal
 * - Write/StrReplace → ASK unless autoApprove.edits
 * - Dangerous patterns still DENY/ASK regardless of auto-approve
 */
export function evaluatePermission(
	request: PermissionRequest,
	extraRules: PermissionRule[] = [],
): PermissionResult {
	const tool = request.toolName;
	const blob = JSON.stringify(request.args);
	const approvalClass = approvalClassOf(tool);

	if (looksLikePathEscape(request)) {
		return {
			decision: 'DENY',
			reason: 'Path escapes workspace root',
			approvalClass,
		};
	}

	if (touchesProtectedPath(request)) {
		return {
			decision: 'DENY',
			reason: 'Path is protected (.git / .orbit) and cannot be accessed by agent tools',
			approvalClass,
		};
	}

	if (tool === 'Shell' || tool === 'AwaitShell') {
		const command = commandOf(request);
		if (command && shellTouchesProtectedPath(command)) {
			return {
				decision: 'DENY',
				reason: 'Shell command targets protected paths (.git / .orbit)',
				approvalClass,
			};
		}
	}

	if (ALWAYS_ALLOW.has(tool)) {
		return { decision: 'ALLOW', reason: 'Safe read-only / bookkeeping tool', approvalClass };
	}

	const rules = [...extraRules, ...DEFAULT_DENY_PATTERNS];
	for (const rule of rules) {
		if (rule.tool) {
			if (typeof rule.tool === 'string' && rule.tool !== tool) continue;
			if (rule.tool instanceof RegExp && !rule.tool.test(tool)) continue;
		}
		if (rule.pattern && !rule.pattern.test(blob) && !rule.pattern.test(commandOf(request))) {
			continue;
		}
		// Hard DENY always wins; ASK from deny-patterns still respects auto-approve only for non-secret soft asks.
		if (rule.decision === 'DENY') {
			return {
				decision: 'DENY',
				reason: rule.reason ?? `Matched policy rule (${rule.decision})`,
				approvalClass,
			};
		}
		// Secrets / destructive soft-asks still require interactive approval even when auto-approve is on.
		return {
			decision: 'ASK',
			reason: rule.reason ?? `Matched policy rule (${rule.decision})`,
			approvalClass,
		};
	}

	if (approvalClass === 'terminal') {
		if (request.autoApprove?.terminal) {
			return { decision: 'ALLOW', reason: 'Auto-approved terminal (Orbit Editor setting)', approvalClass };
		}
		return {
			decision: 'ASK',
			reason: tool === 'AwaitShell'
				? 'AwaitShell requires approval by default'
				: 'Shell commands require approval by default',
			approvalClass,
		};
	}

	if (approvalClass === 'edits') {
		if (request.autoApprove?.edits) {
			return { decision: 'ALLOW', reason: 'Auto-approved edits (Orbit Editor setting)', approvalClass };
		}
		return {
			decision: 'ASK',
			reason: 'File edits require approval by default',
			approvalClass,
		};
	}

	return { decision: 'ASK', reason: 'Unknown tool — require approval', approvalClass };
}

function commandOf(request: PermissionRequest): string {
	const args = request.args;
	if (typeof args.command === 'string') return args.command;
	return '';
}

/**
 * Path escape check that understands container `/workspace/...` paths and
 * mistaken host absolutes via the same resolver as file tools.
 */
function looksLikePathEscape(request: PermissionRequest): boolean {
	const root = request.workspaceRoot;
	if (!root) return false;
	const containerRoot = request.workspaceContainerRoot ?? '/workspace';
	const paths = [request.args.path, request.args.target_directory, request.args.working_directory]
		.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
	for (const p of paths) {
		try {
			resolveToolHostPath(root, containerRoot, p, 'read');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// Protected paths are handled separately — not a path-escape.
			if (message.includes('protected')) continue;
			return true;
		}
	}
	return false;
}

function touchesProtectedPath(request: PermissionRequest): boolean {
	const paths = [request.args.path, request.args.target_directory, request.args.working_directory]
		.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
	for (const p of paths) {
		if (isProtectedPath(p)) return true;
	}
	return false;
}
