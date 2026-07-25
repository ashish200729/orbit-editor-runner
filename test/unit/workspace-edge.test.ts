import { describe, expect, it } from 'vitest';
import { assertAllowedRemote, normalizeRepoUrl } from '../../src/workspace/index.js';
import { orbitBranchName } from '../../src/workspace/finalize.js';
import type { GitSpec } from '../../src/protocol/index.js';

const base = (over: Partial<GitSpec>): GitSpec => ({
	provider: 'github',
	repoUrl: 'https://github.com/example/repo.git',
	commit: 'a'.repeat(40),
	shallow: true,
	...over,
});

describe('normalizeRepoUrl', () => {
	it('lowercases host, strips www, trailing slash and .git', () => {
		expect(normalizeRepoUrl('https://WWW.GitHub.com/Org/Repo.git/')).toBe('https://github.com/Org/Repo');
	});

	it('is idempotent', () => {
		const once = normalizeRepoUrl('https://github.com/a/b.git');
		expect(normalizeRepoUrl(once)).toBe(once);
	});

	it('keeps path casing (repos are case-sensitive)', () => {
		expect(normalizeRepoUrl('https://github.com/MyOrg/MyRepo')).toBe('https://github.com/MyOrg/MyRepo');
	});

	it('falls back gracefully on an unparseable url', () => {
		expect(normalizeRepoUrl('not a url.git')).toBe('not a url');
	});
});

describe('assertAllowedRemote', () => {
	it('accepts an https github remote', () => {
		expect(() => assertAllowedRemote(base({}))).not.toThrow();
	});

	it('accepts an https gitlab remote', () => {
		expect(() => assertAllowedRemote(base({ provider: 'gitlab', repoUrl: 'https://gitlab.com/o/r.git' }))).not.toThrow();
	});

	it('rejects non-https schemes', () => {
		expect(() => assertAllowedRemote(base({ repoUrl: 'http://github.com/o/r.git' }))).toThrow(/HTTPS/i);
		expect(() => assertAllowedRemote(base({ repoUrl: 'git@github.com:o/r.git' }))).toThrow(/HTTPS|Invalid/i);
	});

	it('rejects embedded credentials, query, or fragment', () => {
		expect(() => assertAllowedRemote(base({ repoUrl: 'https://user:pass@github.com/o/r.git' }))).toThrow(/credentials|query|fragment/i);
		expect(() => assertAllowedRemote(base({ repoUrl: 'https://github.com/o/r.git?x=1' }))).toThrow(/credentials|query|fragment/i);
		expect(() => assertAllowedRemote(base({ repoUrl: 'https://github.com/o/r.git#frag' }))).toThrow(/credentials|query|fragment/i);
	});

	it('rejects a host not on the provider allowlist', () => {
		expect(() => assertAllowedRemote(base({ repoUrl: 'https://github.enterprise.example/o/r' }))).toThrow(/allows remotes/i);
		// provider/host mismatch: gitlab url declared as github
		expect(() => assertAllowedRemote(base({ provider: 'github', repoUrl: 'https://gitlab.com/o/r' }))).toThrow(/allows remotes/i);
	});

	it('rejects a completely invalid url', () => {
		expect(() => assertAllowedRemote(base({ repoUrl: 'ht!tp://%%%' }))).toThrow(/Invalid repo URL/i);
	});
});

describe('orbitBranchName', () => {
	it('derives a stable orbit/<8> branch from a uuid task id', () => {
		const name = orbitBranchName('e6f97058-f735-470c-ad35-ce30ec132f47');
		expect(name).toBe('orbit/e6f97058');
		// stable across calls
		expect(orbitBranchName('e6f97058-f735-470c-ad35-ce30ec132f47')).toBe(name);
	});

	it('strips non-alphanumerics and lowercases', () => {
		expect(orbitBranchName('ABC-123!@#')).toBe('orbit/abc123');
	});

	it('produces a valid ref (no spaces or leading dash)', () => {
		const name = orbitBranchName('  weird id  ');
		expect(name.startsWith('orbit/')).toBe(true);
		expect(name).not.toMatch(/\s/);
		expect(name.slice('orbit/'.length)).not.toMatch(/^-/);
	});

	it('handles an all-symbol id with a safe fallback', () => {
		const name = orbitBranchName('!!!!');
		expect(name.startsWith('orbit/')).toBe(true);
		expect(name.length).toBeGreaterThan('orbit/'.length);
	});
});
