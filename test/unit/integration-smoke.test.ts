/**
 * Lightweight integration-style checks that don't require Docker.
 * Full Compose/Docker E2E remains a manual checklist (see RELEASE_READINESS.md).
 */
import { describe, expect, it } from 'vitest';
import { assertAllowedRemote } from '../../src/workspace/index.js';
import { assertProviderEndpointAllowed } from '../../src/providers/originPolicy.js';
import { isProtectedPath } from '../../src/policies/workspacePolicy.js';
import { createRateLimiter } from '../../src/util/rateLimit.js';

describe('integration smoke (no Docker)', () => {
	it('rejects SSH-style and non-allowlisted git remotes at create time', () => {
		expect(() => assertAllowedRemote({
			provider: 'github',
			repoUrl: 'git@github.com:org/repo.git',
			commit: 'a'.repeat(40),
			shallow: true,
		})).toThrow(/HTTPS|Invalid/i);

		expect(() => assertAllowedRemote({
			provider: 'github',
			repoUrl: 'https://github.enterprise.example/org/repo',
			commit: 'a'.repeat(40),
			shallow: true,
		})).toThrow(/allows remotes/i);
	});

	it('blocks SSRF probe targets via origin policy', () => {
		expect(() => assertProviderEndpointAllowed({
			providerId: 'ollama',
			baseUrl: 'http://169.254.169.254/latest',
			allowedOrigins: new Set(),
			policy: 'trusted',
		})).toThrow(/blocked|SSRF|metadata/i);

		expect(() => assertProviderEndpointAllowed({
			providerId: 'openAICompatible',
			baseUrl: 'http://[fe80::1]/',
			allowedOrigins: new Set(),
			policy: 'trusted',
		})).toThrow(/blocked|SSRF|metadata/i);
	});

	it('protects .git hooks path from agent tools', () => {
		expect(isProtectedPath('.git/hooks/pre-commit')).toBe(true);
	});

	it('rate-limits pairing redeem attempts', () => {
		const limiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 5 });
		for (let i = 0; i < 5; i++) expect(limiter.allow('pair:10.0.0.1')).toBe(true);
		expect(limiter.allow('pair:10.0.0.1')).toBe(false);
	});
});
