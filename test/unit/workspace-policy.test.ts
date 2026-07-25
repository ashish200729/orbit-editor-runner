import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isProtectedPath, compileGrepPattern, assertToolPathAllowed } from '../../src/policies/workspacePolicy.js';
import { createRateLimiter } from '../../src/util/rateLimit.js';
import { runGitOk } from '../../src/workspace/git.js';

describe('WorkspacePolicy', () => {
	it('blocks .git and .orbit paths', () => {
		expect(isProtectedPath('.git/hooks/pre-commit')).toBe(true);
		expect(isProtectedPath('.orbit/runner.yaml')).toBe(true);
		expect(isProtectedPath('src/index.ts')).toBe(false);
	});

	it('assertToolPathAllowed throws for protected paths', () => {
		expect(() => assertToolPathAllowed('/tmp/ws', '.git/HEAD', 'write')).toThrow(/protected/i);
	});

	it('rejects catastrophic grep patterns', () => {
		expect(() => compileGrepPattern('(a+)+$')).toThrow(/ReDoS|catastrophic|Invalid/i);
	});
});

describe('rate limiter', () => {
	it('locks out after max attempts', () => {
		const limiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 3 });
		expect(limiter.allow('ip1')).toBe(true);
		expect(limiter.allow('ip1')).toBe(true);
		expect(limiter.allow('ip1')).toBe(true);
		expect(limiter.allow('ip1')).toBe(false);
		limiter.reset('ip1');
		expect(limiter.allow('ip1')).toBe(true);
	});
});

describe('host git hook suppression', () => {
	it('does not execute pre-commit hooks during commit', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-git-hooks-'));
		try {
			spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
			spawnSync('git', ['config', 'user.email', 'test@orbit.local'], { cwd: dir });
			spawnSync('git', ['config', 'user.name', 'Orbit Test'], { cwd: dir });
			const hooks = join(dir, '.git', 'hooks');
			mkdirSync(hooks, { recursive: true });
			const marker = join(dir, 'HOOK_RAN');
			writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
			chmodSync(join(hooks, 'pre-commit'), 0o755);
			writeFileSync(join(dir, 'file.txt'), 'hello');
			const envExtra = {
				GIT_AUTHOR_NAME: 'Orbit Test',
				GIT_AUTHOR_EMAIL: 'test@orbit.local',
				GIT_COMMITTER_NAME: 'Orbit Test',
				GIT_COMMITTER_EMAIL: 'test@orbit.local',
			};
			await runGitOk(['add', 'file.txt'], {
				cwd: dir,
				mayUseHostCredentials: true,
				disableHooks: true,
				envExtra,
			});
			await runGitOk(['commit', '-m', 'test'], {
				cwd: dir,
				mayUseHostCredentials: true,
				disableHooks: true,
				envExtra,
			});
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
