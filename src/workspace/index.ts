import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { GitSpec } from '../protocol/index.js';
import { runGitOk } from './git.js';
import { parseRunnerYaml, type RunnerYaml, validateRunnerYaml } from './runner-yaml.js';

const ALLOWED_HOSTS: Record<string, string[]> = {
	github: ['github.com', 'www.github.com'],
	gitlab: ['gitlab.com', 'www.gitlab.com'],
};

export function assertAllowedRemote(git: GitSpec): void {
	let url: URL;
	try {
		url = new URL(git.repoUrl);
	} catch {
		throw new Error(`Invalid repo URL: ${git.repoUrl}`);
	}
	if (url.protocol !== 'https:') {
		throw new Error('Only HTTPS git remotes are allowed in v1');
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error('Git remote URLs must not contain credentials, query parameters, or fragments');
	}
	const allowed = ALLOWED_HOSTS[git.provider] ?? [];
	if (!allowed.includes(url.hostname.toLowerCase())) {
		throw new Error(
			`Provider ${git.provider} only allows remotes on: ${allowed.join(', ')}`,
		);
	}
}

export function inspectPreparedWorkspace(path: string, loadRunnerConfig = false): PreparedWorkspace {
	const yamlPath = join(path, '.orbit', 'runner.yaml');
	const hasRunnerConfig = existsSync(yamlPath);
	let runnerConfig: RunnerYaml | null = null;
	if (hasRunnerConfig && loadRunnerConfig) {
		const raw = readFileSync(yamlPath, 'utf8');
		const result = validateRunnerYaml(raw);
		if (!result.ok) throw new Error(`Invalid .orbit/runner.yaml: ${result.error}`);
		runnerConfig = result.config ?? parseRunnerYaml(raw);
	}
	return { path, runnerConfig, hasRunnerConfig };
}

/** Canonical HTTPS repo URL for allowlist matching (host casing, optional www, trailing .git). */
export function normalizeRepoUrl(url: string): string {
	try {
		const parsed = new URL(url.trim());
		const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
		let pathname = parsed.pathname.replace(/\/$/, '');
		if (pathname.toLowerCase().endsWith('.git')) {
			pathname = pathname.slice(0, -4);
		}
		return `https://${host}${pathname}`;
	} catch {
		return url.replace(/\/$/, '').replace(/\.git$/i, '');
	}
}

function enhanceGitError(message: string, git: GitSpec, mayUseHostCredentials: boolean): string {
	if (!/authentication failed|invalid username or token|could not read from remote repository|terminal prompts disabled|http 401|http 403|repository not found|support for password authentication was removed/i.test(message)) {
		return message;
	}
	const repo = normalizeRepoUrl(git.repoUrl);
	if (mayUseHostCredentials) {
		return `${message}\n\nGit authentication failed on the runner host. Configure non-interactive credentials there (for example: gh auth setup-git, or a credential helper with a GitHub PAT).`;
	}
	return `${message}\n\nPrivate repositories require the runner operator to set ORBIT_RUNNER_CREDENTIALED_REPOSITORIES=${repo} and configure git credentials on the runner host.`;
}

async function runGitStep(
	git: GitSpec,
	mayUseHostCredentials: boolean,
	args: string[],
	cwd?: string,
	deadlineAt?: number,
	signal?: AbortSignal,
): Promise<void> {
	try {
		await runGitOk(args, {
			cwd,
			deadlineAt,
			signal,
			mayUseHostCredentials,
			disableHooks: true,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(enhanceGitError(message, git, mayUseHostCredentials));
	}
}

export interface PreparedWorkspace {
	path: string;
	runnerConfig: RunnerYaml | null;
	hasRunnerConfig: boolean;
}

/**
 * Pre-flight: verify the remote is reachable and (when set) that commit exists.
 */
export async function preflightRemote(
	git: GitSpec,
	mayUseHostCredentials: boolean,
	deadlineAt?: number,
	signal?: AbortSignal,
): Promise<void> {
	assertAllowedRemote(git);
	try {
		if (git.commit) {
			await runGitOk(['ls-remote', git.repoUrl, git.commit], {
				mayUseHostCredentials,
				disableHooks: true,
				deadlineAt,
				signal,
				defaultTimeoutMs: 60_000,
			});
		} else {
			const ref = git.branch ? `refs/heads/${git.branch}` : 'HEAD';
			await runGitOk(['ls-remote', git.repoUrl, ref], {
				mayUseHostCredentials,
				disableHooks: true,
				deadlineAt,
				signal,
				defaultTimeoutMs: 60_000,
			});
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(enhanceGitError(
			`Remote preflight failed: ${message}`,
			git,
			mayUseHostCredentials,
		));
	}
}

/**
 * Coarse stages of workspace preparation, reported so the editor can show what
 * the runner is doing. Cloning a large repository over a slow link is the
 * single longest step before an agent produces any output.
 */
export type WorkspacePrepareStage =
	| { phase: 'clone'; repoUrl: string; branch?: string }
	| { phase: 'fetch'; commit: string }
	| { phase: 'checkout'; ref: string }
	| { phase: 'ready' };

/**
 * Clone exact GitHub/GitLab repo (branch and/or commit).
 * Runs on the runner host into workspacesDir; container bind-mounts the result.
 * Host git hooks are always disabled.
 */
export async function prepareWorkspace(
	workspacesDir: string,
	taskId: string,
	git: GitSpec,
	loadRunnerConfig = false,
	deadlineAt?: number,
	signal?: AbortSignal,
	credentialedRepositories: readonly string[] = [],
	onProgress?: (stage: WorkspacePrepareStage) => void,
): Promise<PreparedWorkspace> {
	assertAllowedRemote(git);
	const normalizedRepo = normalizeRepoUrl(git.repoUrl);
	const allowlist = new Set(credentialedRepositories.map(repo => normalizeRepoUrl(repo)));
	const mayUseHostCredentials = allowlist.has(normalizedRepo);
	const dest = join(workspacesDir, taskId);
	mkdirSync(dest, { recursive: true });

	const cloneArgs = ['clone', '--no-checkout'];
	if (git.shallow) {
		cloneArgs.push('--depth', '1');
	}
	if (git.branch) {
		cloneArgs.push('--branch', git.branch);
	}
	cloneArgs.push(git.repoUrl, dest);

	if (!existsSync(join(dest, '.git'))) {
		onProgress?.({ phase: 'clone', repoUrl: git.repoUrl, branch: git.branch });
		try {
			await runGitStep(git, mayUseHostCredentials, cloneArgs, undefined, deadlineAt, signal);
		} catch (err) {
			try {
				rmSync(dest, { recursive: true, force: true });
			} catch { /* ignore */ }
			throw err;
		}
	}

	if (git.commit) {
		const commit = git.commit;
		onProgress?.({ phase: 'fetch', commit });
		try {
			await runGitStep(git, mayUseHostCredentials, ['fetch', '--depth', '1', 'origin', commit], dest, deadlineAt, signal);
		} catch {
			if (signal?.aborted) throw new Error('Workspace preparation cancelled');
			await runGitStep(git, mayUseHostCredentials, ['fetch', 'origin', commit], dest, deadlineAt, signal);
		}
		onProgress?.({ phase: 'checkout', ref: commit });
		await runGitStep(git, mayUseHostCredentials, ['checkout', '--force', commit], dest, deadlineAt, signal);
	} else if (git.branch) {
		onProgress?.({ phase: 'checkout', ref: git.branch });
		await runGitStep(git, mayUseHostCredentials, ['checkout', git.branch], dest, deadlineAt, signal);
	} else {
		onProgress?.({ phase: 'checkout', ref: 'default branch' });
		await runGitStep(git, mayUseHostCredentials, ['checkout'], dest, deadlineAt, signal);
	}

	onProgress?.({ phase: 'ready' });
	return inspectPreparedWorkspace(dest, loadRunnerConfig);
}

export { parseRunnerYaml, validateRunnerYaml, RunnerYamlSchema } from './runner-yaml.js';
export type { RunnerYaml } from './runner-yaml.js';
