import { resolve } from 'node:path';
import type { ExecOutputChunk, Isolator } from '../isolation/index.js';
import { evaluatePermission, type AutoApproveSettings } from '../policies/index.js';
import { matchGlob } from './glob.js';
import {
	extractToolPathArg,
	globWorkspaceFiles,
	grepWorkspaceFiles,
	readWorkspaceFile,
	strReplaceWorkspaceFile,
	writeWorkspaceFile,
} from './fileTools.js';
import { assertInWorkspace, containerPath, resolveToolHostPath } from './paths.js';

export interface ToolContext {
	taskId: string;
	workspaceRoot: string;
	workspaceContainerRoot: string;
	containerId: string;
	isolator: Isolator;
	signal: AbortSignal;
	deadlineAt: number;
	/** Mirrors Orbit Editor autoApprove for this task. */
	autoApprove?: AutoApproveSettings;
	/**
	 * When true, the agent loop already evaluated permission / collected approval
	 * before emitting `tool.start` — skip a second ASK inside execute.
	 */
	permissionAlreadyResolved?: boolean;
	/** Called when policy returns ASK — resolve with allow/deny */
	requestApproval: (
		toolName: string,
		args: Record<string, unknown>,
		reason: string,
	) => Promise<boolean>;
	onEvent?: (kind: string, data: unknown) => void;
}

export interface ToolResult {
	ok: boolean;
	output: string;
	error?: string;
}

export interface ToolDefinition {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

function hostPath(ctx: ToolContext, targetPath: string): string {
	return resolveToolHostPath(ctx.workspaceRoot, ctx.workspaceContainerRoot, targetPath);
}

function toContainer(ctx: ToolContext, absHostPath: string): string {
	return containerPath(ctx.workspaceRoot, ctx.workspaceContainerRoot, absHostPath);
}

/** Normalize model arg aliases so policy path checks see a real `path`. */
export function normalizeToolArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
	const next = { ...args };
	if (toolName === 'Read' || toolName === 'Write' || toolName === 'StrReplace' || toolName === 'Grep') {
		try {
			if (typeof next.path !== 'string' || !String(next.path).trim()) {
				next.path = extractToolPathArg(args);
			}
		} catch {
			// leave as-is; execute will surface a clear error
		}
	}
	return next;
}

async function withPolicy(
	toolName: string,
	args: Record<string, unknown>,
	ctx: ToolContext,
	run: () => Promise<ToolResult>,
): Promise<ToolResult> {
	const normalizedArgs = normalizeToolArgs(toolName, args);
	if (ctx.permissionAlreadyResolved) {
		return run();
	}
	const decision = evaluatePermission({
		toolName,
		args: normalizedArgs,
		workspaceRoot: ctx.workspaceRoot,
		workspaceContainerRoot: ctx.workspaceContainerRoot,
		autoApprove: ctx.autoApprove,
	});
	if (decision.decision === 'DENY') {
		return { ok: false, output: '', error: `Denied: ${decision.reason}` };
	}
	if (decision.decision === 'ASK') {
		const allowed = await ctx.requestApproval(toolName, normalizedArgs, decision.reason);
		if (!allowed) {
			return { ok: false, output: '', error: `User denied: ${decision.reason}` };
		}
	}
	return run();
}

const ReadTool: ToolDefinition = {
	name: 'Read',
	description: `Reads a file from the workspace filesystem.
Prefer relative paths from the workspace root (e.g. README.md, src/index.ts). Absolute paths under /workspace are also accepted.
Optional offset/limit read a line range. Output uses LINE_NUMBER|LINE_CONTENT format like the local Orbit agent.
Do not use Shell (cat/sed/head) to read files — use this tool.`,
	parameters: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path to the file, relative to the workspace root or under /workspace.' },
			uri: { type: 'string', description: 'Alias for path (accepted for compatibility).' },
			offset: { type: 'integer', description: 'Optional 1-indexed start line. Negative counts from end.' },
			limit: { type: 'integer', description: 'Optional number of lines to read.' },
		},
		required: ['path'],
	},
	async execute(args, ctx) {
		return withPolicy('Read', args, ctx, async () => {
			try {
				const pathArg = extractToolPathArg(args);
				return readWorkspaceFile({
					workspaceRoot: ctx.workspaceRoot,
					workspaceContainerRoot: ctx.workspaceContainerRoot,
					pathArg,
					offset: typeof args.offset === 'number' ? args.offset : Number(args.offset),
					limit: typeof args.limit === 'number' ? args.limit : Number(args.limit),
				});
			} catch (err) {
				return {
					ok: false,
					output: '',
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	},
};

const WriteTool: ToolDefinition = {
	name: 'Write',
	description: 'Write a file in the workspace. Prefer paths relative to the workspace root. Do not use Shell redirection to create files.',
	parameters: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path to the file, relative to the workspace root or under /workspace.' },
			contents: { type: 'string', description: 'Full file contents to write.' },
		},
		required: ['path', 'contents'],
	},
	async execute(args, ctx) {
		return withPolicy('Write', args, ctx, async () => {
			try {
				return writeWorkspaceFile({
					workspaceRoot: ctx.workspaceRoot,
					workspaceContainerRoot: ctx.workspaceContainerRoot,
					pathArg: extractToolPathArg(args),
					contents: String(args.contents ?? ''),
				});
			} catch (err) {
				return {
					ok: false,
					output: '',
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	},
};

const StrReplaceTool: ToolDefinition = {
	name: 'StrReplace',
	description: 'Replace a unique string in a file. Prefer paths relative to the workspace root. Do not use sed/awk via Shell for edits.',
	parameters: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path to the file, relative to the workspace root or under /workspace.' },
			old_string: { type: 'string' },
			new_string: { type: 'string' },
			replace_all: { type: 'boolean' },
		},
		required: ['path', 'old_string', 'new_string'],
	},
	async execute(args, ctx) {
		return withPolicy('StrReplace', args, ctx, async () => {
			try {
				return strReplaceWorkspaceFile({
					workspaceRoot: ctx.workspaceRoot,
					workspaceContainerRoot: ctx.workspaceContainerRoot,
					pathArg: extractToolPathArg(args),
					oldString: String(args.old_string ?? args.oldString ?? ''),
					newString: String(args.new_string ?? args.newString ?? ''),
					replaceAll: args.replace_all === true || args.replaceAll === true,
				});
			} catch (err) {
				return {
					ok: false,
					output: '',
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	},
};

const GlobTool: ToolDefinition = {
	name: 'Glob',
	description: 'Find files by glob pattern under the workspace. Patterns without a slash (e.g. *.ts) search recursively. Prefer this over Shell find/ls for discovery.',
	parameters: {
		type: 'object',
		properties: {
			glob_pattern: { type: 'string' },
			target_directory: { type: 'string' },
		},
		required: ['glob_pattern'],
	},
	async execute(args, ctx) {
		return withPolicy('Glob', args, ctx, async () => {
			try {
				return globWorkspaceFiles({
					workspaceRoot: ctx.workspaceRoot,
					workspaceContainerRoot: ctx.workspaceContainerRoot,
					globPattern: String(args.glob_pattern ?? args.globPattern ?? ''),
					targetDirectory: args.target_directory != null || args.targetDirectory != null
						? String(args.target_directory ?? args.targetDirectory)
						: undefined,
				});
			} catch (err) {
				return {
					ok: false,
					output: '',
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	},
};

const GrepTool: ToolDefinition = {
	name: 'Grep',
	description: 'Search file contents with regex. Prefer this over Shell grep. Optional glob filters results (e.g. *.ts).',
	parameters: {
		type: 'object',
		properties: {
			pattern: { type: 'string' },
			path: { type: 'string' },
			glob: { type: 'string' },
		},
		required: ['pattern'],
	},
	async execute(args, ctx) {
		return withPolicy('Grep', args, ctx, async () => {
			try {
				return grepWorkspaceFiles({
					workspaceRoot: ctx.workspaceRoot,
					workspaceContainerRoot: ctx.workspaceContainerRoot,
					pattern: String(args.pattern ?? ''),
					path: args.path != null ? extractToolPathArg(args) : undefined,
					glob: typeof args.glob === 'string' ? args.glob : undefined,
				});
			} catch (err) {
				return {
					ok: false,
					output: '',
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	},
};

/** Coalescing window for live shell output, in milliseconds. */
const SHELL_OUTPUT_FLUSH_MS = 250;
/** Bytes of buffered output that force an early flush. */
const SHELL_OUTPUT_FLUSH_BYTES = 8 * 1024;
/** Upper bound on live chunks per command, so a chatty build cannot flood clients. */
const SHELL_OUTPUT_MAX_CHUNKS = 400;

/**
 * Batches container output into periodic events.
 *
 * Raw Docker chunks arrive far too often to forward one-for-one, but waiting
 * for the command to exit is what made long-running commands render as an empty
 * box in the editor. Coalescing gives live feedback at a sane event rate.
 */
function createOutputRelay(emit: (chunk: ExecOutputChunk) => void): {
	push: (chunk: ExecOutputChunk) => void;
	end: () => void;
} {
	const pending: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
	let timer: ReturnType<typeof setTimeout> | null = null;
	let emitted = 0;
	let truncated = false;

	const flush = (): void => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		for (const stream of ['stdout', 'stderr'] as const) {
			const text = pending[stream];
			if (!text) continue;
			pending[stream] = '';
			if (emitted >= SHELL_OUTPUT_MAX_CHUNKS) {
				if (!truncated) {
					truncated = true;
					emit({ stream, text: '\n[live output truncated — full output follows on completion]\n' });
				}
				continue;
			}
			emitted++;
			emit({ stream, text });
		}
	};

	return {
		push(chunk: ExecOutputChunk): void {
			pending[chunk.stream] += chunk.text;
			if (pending.stdout.length + pending.stderr.length >= SHELL_OUTPUT_FLUSH_BYTES) {
				flush();
				return;
			}
			if (!timer) {
				timer = setTimeout(flush, SHELL_OUTPUT_FLUSH_MS);
				timer.unref?.();
			}
		},
		end(): void {
			flush();
		},
	};
}

const ShellTool: ToolDefinition = {
	name: 'Shell',
	description: `Run a shell command inside the isolated task container.
Prefer Read/Write/StrReplace/Glob/Grep for file operations — reserve Shell for builds, tests, git, and system commands.
cwd defaults to the workspace root unless working_directory is set (prefer relative paths).`,
	parameters: {
		type: 'object',
		properties: {
			command: { type: 'string' },
			working_directory: { type: 'string' },
			block_until_ms: { type: 'number' },
		},
		required: ['command'],
	},
	async execute(args, ctx) {
		return withPolicy('Shell', args, ctx, async () => {
			const cwdHost = args.working_directory
				? hostPath(ctx, String(args.working_directory))
				: resolve(ctx.workspaceRoot);
			const cwd = toContainer(ctx, cwdHost);
			const command = String(args.command);
			const requestedTimeout = Number(args.block_until_ms) || 30_000;
			const timeoutMs = Math.max(1, Math.min(requestedTimeout, 120_000, ctx.deadlineAt - Date.now()));
			ctx.onEvent?.('shell.start', { command, timeoutMs });
			const flushOutput = createOutputRelay((chunk) => ctx.onEvent?.('shell.output', chunk));
			const result = await ctx.isolator.exec(
				ctx.containerId,
				['bash', '-lc', command],
				{ cwd, timeoutMs, onOutput: flushOutput.push },
			);
			flushOutput.end();
			ctx.onEvent?.('shell.end', {
				exitCode: result.exitCode,
				timedOut: result.timedOut === true,
			});
			return {
				ok: result.exitCode === 0,
				output: [result.stdout, result.stderr].filter(Boolean).join('\n'),
				error: result.timedOut
					? `Command timed out after ${Math.round(timeoutMs / 1000)}s. Re-run with a larger block_until_ms, or run it in the background.`
					: result.exitCode !== 0 ? `exit ${result.exitCode}` : undefined,
			};
		});
	},
};

const AwaitShellTool: ToolDefinition = {
	name: 'AwaitShell',
	description: 'Wait for a short duration (safe subset — no process polling)',
	parameters: {
		type: 'object',
		properties: {
			block_until_ms: { type: 'number' },
		},
	},
	async execute(args, ctx) {
		return withPolicy('AwaitShell', args, ctx, async () => {
			const ms = Math.min(Math.max(Number(args.block_until_ms) || 1000, 0), 60_000);
			await new Promise<void>((resolveWait, rejectWait) => {
				const timer = setTimeout(resolveWait, ms);
				ctx.signal.addEventListener('abort', () => {
					clearTimeout(timer);
					rejectWait(new Error('Task cancelled'));
				}, { once: true });
			});
			return { ok: true, output: `waited ${ms}ms` };
		});
	},
};

const todos = new Map<string, Array<{ id: string; content: string; status: string }>>();

const TodoWriteTool: ToolDefinition = {
	name: 'TodoWrite',
	description: 'Update the task todo list',
	parameters: {
		type: 'object',
		properties: {
			todos: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						id: { type: 'string' },
						content: { type: 'string' },
						status: { type: 'string' },
					},
				},
			},
			merge: { type: 'boolean' },
		},
		required: ['todos'],
	},
	async execute(args, ctx) {
		return withPolicy('TodoWrite', args, ctx, async () => {
			const incoming = (args.todos as Array<{ id: string; content: string; status: string }>) ?? [];
			if (args.merge) {
				const existing = todos.get(ctx.taskId) ?? [];
				const map = new Map(existing.map((t) => [t.id, t]));
				for (const t of incoming) map.set(t.id, t);
				todos.set(ctx.taskId, [...map.values()]);
			} else {
				todos.set(ctx.taskId, incoming);
			}
			ctx.onEvent?.('todos', { todos: todos.get(ctx.taskId) });
			return { ok: true, output: JSON.stringify(todos.get(ctx.taskId), null, 2) };
		});
	},
};

export const TOOLS: ToolDefinition[] = [
	ReadTool,
	WriteTool,
	StrReplaceTool,
	GlobTool,
	GrepTool,
	ShellTool,
	AwaitShellTool,
	TodoWriteTool,
];

export function getTool(name: string): ToolDefinition | undefined {
	return TOOLS.find((t) => t.name === name);
}

export function clearTaskTodos(taskId: string): void {
	todos.delete(taskId);
}

export function toolsAsOpenAIFunctions(allowedNames?: ReadonlySet<string>): Array<{
	type: 'function';
	function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
	return TOOLS.filter(tool => !allowedNames || allowedNames.has(tool.name)).map((t) => ({
		type: 'function' as const,
		function: {
			name: t.name,
			description: t.description,
			parameters: t.parameters,
		},
	}));
}

export { assertInWorkspace, matchGlob };
