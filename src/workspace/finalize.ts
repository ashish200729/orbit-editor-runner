import { normalizeRepoUrl } from './index.js';
import { runGit } from './git.js';
import type { GitRemoteProvider, GitSpec } from '../protocol/index.js';

export interface FinalizeInput {
	workspacePath: string;
	taskId: string;
	/** When continuing a parent task, pass the root task id so the branch name stays stable. */
	branchTaskId: string;
	git: GitSpec;
	credentialedRepositories: readonly string[];
	/** Optional timeout deadline (epoch ms). */
	deadlineAt?: number;
	/** When false, skip push and PR creation even if credentials are available. */
	allowGitPush?: boolean;
}

export interface FinalizeResult {
	hasChanges: boolean;
	branchName: string;
	baseCommit: string;
	headCommit: string | null;
	baseBranch: string | null;
	pushed: boolean;
	pushReason?: string;
	pr?: {
		url: string;
		kind: 'compare' | 'pull_request';
		baseBranch: string;
		headBranch: string;
	};
	patch: {
		patch: string;
		truncated: boolean;
		exitCode: number;
	};
}

const MAX_PATCH_CHARS = 1024 * 1024;

/** Stable auto branch: orbit/<first8 hex/alnum of task id>. */
export function orbitBranchName(taskId: string): string {
	const compact = taskId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
	const short = (compact.slice(0, 8) || 'task').padEnd(Math.min(8, Math.max(compact.length, 4)), '0');
	return `orbit/${short.slice(0, 8)}`;
}

async function git(
	cwd: string,
	args: string[],
	mayUseHostCredentials: boolean,
	deadlineAt?: number,
	envExtra?: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number }> {
	return runGit(args, {
		cwd,
		deadlineAt,
		mayUseHostCredentials,
		disableHooks: true,
		envExtra,
		defaultTimeoutMs: 5 * 60_000,
	});
}

function buildCompareUrl(
	provider: GitRemoteProvider,
	repoUrl: string,
	baseBranch: string,
	headBranch: string,
): string {
	const normalized = normalizeRepoUrl(repoUrl);
	const base = encodeURIComponent(baseBranch);
	const head = encodeURIComponent(headBranch);
	if (provider === 'gitlab') {
		return `${normalized}/-/compare/${base}...${head}`;
	}
	return `${normalized}/compare/${base}...${head}?expand=1`;
}

async function tryCreatePullRequest(
	workspacePath: string,
	baseBranch: string,
	headBranch: string,
	taskId: string,
	deadlineAt?: number,
): Promise<string | null> {
	try {
		const { spawn } = await import('node:child_process');
		const result = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
			const child = spawn(
				'gh',
				[
					'pr', 'create',
					'--draft',
					'--base', baseBranch,
					'--head', headBranch,
					'--title', `orbit-runner: task ${taskId}`,
					'--body', `Automated changes from Orbit Self-hosted Runner task \`${taskId}\`.`,
				],
				{
					cwd: workspacePath,
					env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
				},
			);
			let stdout = '';
			let stderr = '';
			const remainingMs = deadlineAt === undefined ? 5 * 60_000 : Math.max(1, deadlineAt - Date.now());
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				reject(new Error('gh timed out'));
			}, remainingMs);
			child.stdout.on('data', (d) => { stdout += d.toString(); });
			child.stderr.on('data', (d) => { stderr += d.toString(); });
			child.on('error', reject);
			child.on('close', (code) => {
				clearTimeout(timer);
				resolve({ stdout, stderr, code: code ?? 1 });
			});
		});
		if (result.code !== 0) return null;
		const url = result.stdout.trim().split('\n').map(l => l.trim()).find(l => /^https?:\/\//i.test(l));
		return url ?? null;
	} catch {
		return null;
	}
}

/**
 * Host-side handoff after a successful agent run:
 * branch → commit (if dirty) → optional push → patch artifact.
 * Push uses host credentials only when the repo is on the credential allowlist
 * and allowGitPush is not false. Host git hooks are always disabled.
 */
export async function finalizeTaskWorkspace(input: FinalizeInput): Promise<FinalizeResult> {
	const {
		workspacePath,
		taskId,
		branchTaskId,
		git: gitSpec,
		credentialedRepositories,
		deadlineAt,
		allowGitPush = true,
	} = input;

	const baseCommit = gitSpec.commit;
	const baseBranch = gitSpec.branch?.trim() || null;
	const branchName = orbitBranchName(branchTaskId);
	const normalizedRepo = normalizeRepoUrl(gitSpec.repoUrl);
	const allowlist = new Set(credentialedRepositories.map(repo => normalizeRepoUrl(repo)));
	const mayUseHostCredentials = allowlist.has(normalizedRepo);

	await git(workspacePath, ['add', '-N', '.'], true, deadlineAt).catch(() => undefined);

	const diffCheck = await git(
		workspacePath,
		['diff', '--binary', '--no-ext-diff', '--no-color', baseCommit],
		true,
		deadlineAt,
	);
	const rawPatch = diffCheck.stdout;
	const hasChanges = rawPatch.trim().length > 0 || (await git(
		workspacePath,
		['status', '--porcelain'],
		true,
		deadlineAt,
	)).stdout.trim().length > 0;

	const patch = {
		patch: rawPatch.slice(0, MAX_PATCH_CHARS),
		truncated: rawPatch.length > MAX_PATCH_CHARS,
		exitCode: diffCheck.code,
	};

	if (!hasChanges) {
		return {
			hasChanges: false,
			branchName,
			baseCommit,
			headCommit: null,
			baseBranch,
			pushed: false,
			pushReason: 'No code changes',
			patch,
		};
	}

	const checkout = await git(workspacePath, ['checkout', '-B', branchName], true, deadlineAt);
	if (checkout.code !== 0) {
		return {
			hasChanges: true,
			branchName,
			baseCommit,
			headCommit: null,
			baseBranch,
			pushed: false,
			pushReason: `Could not create branch ${branchName}: ${checkout.stderr || checkout.stdout}`.trim(),
			patch,
		};
	}

	await git(workspacePath, ['add', '-A'], true, deadlineAt);
	const commitEnv = {
		GIT_AUTHOR_NAME: 'Orbit Runner',
		GIT_AUTHOR_EMAIL: 'runner@orbit.local',
		GIT_COMMITTER_NAME: 'Orbit Runner',
		GIT_COMMITTER_EMAIL: 'runner@orbit.local',
	};
	const commit = await git(
		workspacePath,
		['commit', '-m', `orbit-runner: task ${taskId}`],
		true,
		deadlineAt,
		commitEnv,
	);
	if (commit.code !== 0) {
		const detail = (commit.stderr || commit.stdout).trim();
		if (/nothing to commit/i.test(detail)) {
			return {
				hasChanges: false,
				branchName,
				baseCommit,
				headCommit: null,
				baseBranch,
				pushed: false,
				pushReason: 'No code changes',
				patch,
			};
		}
		return {
			hasChanges: true,
			branchName,
			baseCommit,
			headCommit: null,
			baseBranch,
			pushed: false,
			pushReason: `Commit failed: ${detail}`,
			patch,
		};
	}

	const headResult = await git(workspacePath, ['rev-parse', 'HEAD'], true, deadlineAt);
	const headCommit = headResult.code === 0 ? headResult.stdout.trim() : null;

	const finalDiff = await git(
		workspacePath,
		['diff', '--binary', '--no-ext-diff', '--no-color', baseCommit, 'HEAD'],
		true,
		deadlineAt,
	);
	const finalPatch = {
		patch: finalDiff.stdout.slice(0, MAX_PATCH_CHARS),
		truncated: finalDiff.stdout.length > MAX_PATCH_CHARS,
		exitCode: finalDiff.code,
	};

	if (!allowGitPush) {
		return {
			hasChanges: true,
			branchName,
			baseCommit,
			headCommit,
			baseBranch,
			pushed: false,
			pushReason: 'Push skipped: git_push capability disabled for this task',
			patch: finalPatch,
		};
	}

	if (!mayUseHostCredentials) {
		return {
			hasChanges: true,
			branchName,
			baseCommit,
			headCommit,
			baseBranch,
			pushed: false,
			pushReason: `Push skipped: add ${normalizedRepo} to ORBIT_RUNNER_CREDENTIALED_REPOSITORIES and configure host git credentials.`,
			patch: finalPatch,
		};
	}

	const push = await git(
		workspacePath,
		['push', '-u', 'origin', 'HEAD'],
		true,
		deadlineAt,
	);
	if (push.code !== 0) {
		return {
			hasChanges: true,
			branchName,
			baseCommit,
			headCommit,
			baseBranch,
			pushed: false,
			pushReason: `Push failed: ${(push.stderr || push.stdout).trim()}`,
			patch: finalPatch,
		};
	}

	const compareBase = baseBranch || baseCommit;
	let pr: FinalizeResult['pr'] = {
		url: buildCompareUrl(gitSpec.provider, gitSpec.repoUrl, compareBase, branchName),
		kind: 'compare',
		baseBranch: compareBase,
		headBranch: branchName,
	};

	const ghUrl = await tryCreatePullRequest(workspacePath, compareBase, branchName, taskId, deadlineAt);
	if (ghUrl) {
		pr = {
			url: ghUrl,
			kind: 'pull_request',
			baseBranch: compareBase,
			headBranch: branchName,
		};
	}

	return {
		hasChanges: true,
		branchName,
		baseCommit,
		headCommit,
		baseBranch,
		pushed: true,
		pr,
		patch: finalPatch,
	};
}
