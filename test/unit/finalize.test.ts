import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { finalizeTaskWorkspace, orbitBranchName } from '../../src/workspace/finalize.js';
import type { GitSpec } from '../../src/protocol/index.js';

const temps: string[] = [];

afterEach(() => {
	for (const dir of temps.splice(0)) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
	}
});

function git(cwd: string, args: string[]): string {
	const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
	return (r.stdout || '').trim();
}

function makeRepo(): { bare: string; work: string; commit: string } {
	const root = mkdtempSync(join(tmpdir(), 'orbit-finalize-'));
	temps.push(root);
	const bare = join(root, 'remote.git');
	const work = join(root, 'work');
	spawnSync('git', ['init', '--bare', bare], { encoding: 'utf8' });
	spawnSync('git', ['clone', bare, work], { encoding: 'utf8' });
	git(work, ['config', 'user.email', 'test@orbit.local']);
	git(work, ['config', 'user.name', 'Test']);
	writeFileSync(join(work, 'README.md'), 'hello\n');
	git(work, ['add', 'README.md']);
	git(work, ['commit', '-m', 'init']);
	git(work, ['branch', '-M', 'main']);
	git(work, ['push', '-u', 'origin', 'main']);
	const commit = git(work, ['rev-parse', 'HEAD']);
	return { bare, work, commit };
}

function gitSpec(bare: string, commit: string): GitSpec {
	return {
		provider: 'github',
		repoUrl: 'https://github.com/example/repo',
		branch: 'main',
		commit,
		shallow: true,
	};
}

describe('orbitBranchName', () => {
	it('uses orbit/ + first 8 alnum chars', () => {
		expect(orbitBranchName('abcd-efgh-ijkl')).toBe('orbit/abcdefgh');
		expect(orbitBranchName('12')).toMatch(/^orbit\//);
	});
});

describe('finalizeTaskWorkspace', () => {
	it('reports no changes when tree matches base', async () => {
		const { bare, work, commit } = makeRepo();
		const result = await finalizeTaskWorkspace({
			workspacePath: work,
			taskId: 'task-aaaa-bbbb',
			branchTaskId: 'task-aaaa-bbbb',
			git: gitSpec(bare, commit),
			credentialedRepositories: [],
		});
		expect(result.hasChanges).toBe(false);
		expect(result.pushed).toBe(false);
		expect(result.branchName).toBe('orbit/taskaaaa');
	});

	it('commits changes and skips push when repo not allowlisted', async () => {
		const { bare, work, commit } = makeRepo();
		writeFileSync(join(work, 'feature.ts'), 'export const x = 1;\n');
		const result = await finalizeTaskWorkspace({
			workspacePath: work,
			taskId: '11111111-2222-3333-4444-555555555555',
			branchTaskId: '11111111-2222-3333-4444-555555555555',
			git: gitSpec(bare, commit),
			credentialedRepositories: [],
		});
		expect(result.hasChanges).toBe(true);
		expect(result.pushed).toBe(false);
		expect(result.pushReason).toMatch(/ORBIT_RUNNER_CREDENTIALED_REPOSITORIES/);
		expect(result.headCommit).toBeTruthy();
		expect(result.patch.patch).toContain('feature.ts');
		expect(git(work, ['branch', '--show-current'])).toBe('orbit/11111111');
	});

	it('pushes when allowlisted (using local bare as origin)', async () => {
		const { bare, work, commit } = makeRepo();
		writeFileSync(join(work, 'pushed.ts'), 'export const y = 2;\n');
		// Point "github" allowlist at our fake HTTPS URL; push goes to configured origin (bare).
		const result = await finalizeTaskWorkspace({
			workspacePath: work,
			taskId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
			branchTaskId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
			git: gitSpec(bare, commit),
			credentialedRepositories: ['https://github.com/example/repo'],
		});
		expect(result.hasChanges).toBe(true);
		expect(result.pushed).toBe(true);
		expect(result.pr?.kind).toBe('compare');
		expect(result.pr?.headBranch).toBe('orbit/aaaaaaaa');
		// Slash may be percent-encoded in the compare URL; prefix must remain.
		expect(result.pr?.url).toMatch(/orbit(%2F|\/)aaaaaaaa/);
		expect(result.pr?.url).not.toMatch(/compare\/main\.\.\.aaaaaaaa(\?|$)/);
		const remoteBranches = spawnSync('git', ['--git-dir', bare, 'branch'], { encoding: 'utf8' }).stdout;
		expect(remoteBranches).toContain('orbit/aaaaaaaa');
	});

	it('skips push when allowGitPush is false even if allowlisted', async () => {
		const { bare, work, commit } = makeRepo();
		writeFileSync(join(work, 'nopush.ts'), 'export const n = 0;\n');
		const result = await finalizeTaskWorkspace({
			workspacePath: work,
			taskId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
			branchTaskId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
			git: gitSpec(bare, commit),
			credentialedRepositories: ['https://github.com/example/repo'],
			allowGitPush: false,
		});
		expect(result.hasChanges).toBe(true);
		expect(result.pushed).toBe(false);
		expect(result.pushReason).toMatch(/git_push/i);
	});

	it('reuses branchTaskId for continuation naming', async () => {
		const { bare, work, commit } = makeRepo();
		writeFileSync(join(work, 'cont.ts'), 'export const z = 3;\n');
		const result = await finalizeTaskWorkspace({
			workspacePath: work,
			taskId: 'child-child-child',
			branchTaskId: 'rootroot-root-root',
			git: gitSpec(bare, commit),
			credentialedRepositories: [],
		});
		expect(result.branchName).toBe('orbit/rootroot');
	});
});
