import { spawn } from 'node:child_process';

export interface RunGitOptions {
	cwd?: string;
	deadlineAt?: number;
	signal?: AbortSignal;
	/** When false, disable host credential helpers. */
	mayUseHostCredentials?: boolean;
	envExtra?: Record<string, string>;
	/**
	 * Disable git hooks (default true). Always required for host-side clone/finalize
	 * so agent-planted hooks cannot execute on the daemon host.
	 */
	disableHooks?: boolean;
	/** Default timeout when deadlineAt is unset (ms). */
	defaultTimeoutMs?: number;
}

export interface RunGitResult {
	stdout: string;
	stderr: string;
	code: number;
}

/**
 * Privileged host git invocation. Always disables hooks by default so
 * clone/checkout/commit/push cannot execute repository hook scripts on the host.
 */
export function runGit(args: string[], opts: RunGitOptions = {}): Promise<RunGitResult> {
	const disableHooks = opts.disableHooks !== false;
	const mayUseHostCredentials = opts.mayUseHostCredentials === true;
	const prefix: string[] = [];
	if (disableHooks) {
		// Empty hooks path: git refuses to run any hooks from the repo.
		prefix.push('-c', 'core.hooksPath=/dev/null');
	}
	if (!mayUseHostCredentials) {
		prefix.push('-c', 'credential.helper=');
	}
	const gitArgs = [...prefix, ...args];
	// Prefer --no-verify on commit when present
	const finalArgs = rewriteCommitNoVerify(gitArgs);

	return new Promise((resolve, reject) => {
		if (opts.signal?.aborted) {
			reject(new Error('Git operation cancelled'));
			return;
		}
		const child = spawn('git', finalArgs, {
			cwd: opts.cwd,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: '0',
				GCM_INTERACTIVE: 'Never',
				...opts.envExtra,
			},
		});
		let stdout = '';
		let stderr = '';
		let settled = false;
		const finish = (err?: Error, result?: RunGitResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			if (err) reject(err);
			else resolve(result!);
		};
		const onAbort = () => {
			child.kill('SIGTERM');
			setTimeout(() => { if (!settled) child.kill('SIGKILL'); }, 1000).unref();
			finish(new Error('Git operation cancelled'));
		};
		child.stdout.on('data', (d) => { stdout += d.toString(); });
		child.stderr.on('data', (d) => { stderr += d.toString(); });
		const remainingMs = opts.deadlineAt === undefined
			? (opts.defaultTimeoutMs ?? 10 * 60_000)
			: Math.max(1, opts.deadlineAt - Date.now());
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish(new Error(`git timed out`));
		}, remainingMs);
		child.on('error', err => finish(err));
		opts.signal?.addEventListener('abort', onAbort, { once: true });
		child.on('close', (code) => {
			finish(undefined, { stdout, stderr, code: code ?? 1 });
		});
	});
}

/** Like runGit but throws when exit code !== 0. */
export async function runGitOk(args: string[], opts: RunGitOptions = {}): Promise<RunGitResult> {
	const result = await runGit(args, opts);
	if (result.code !== 0) {
		throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr || result.stdout}`);
	}
	return result;
}

function rewriteCommitNoVerify(args: string[]): string[] {
	const commitIdx = args.indexOf('commit');
	if (commitIdx < 0) return args;
	if (args.includes('--no-verify') || args.includes('-n')) return args;
	return [...args.slice(0, commitIdx + 1), '--no-verify', ...args.slice(commitIdx + 1)];
}
