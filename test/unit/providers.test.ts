import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderStore } from '../../src/providers/store.js';
import { createEnvelope, parseEnvelope } from '../../src/protocol/index.js';

describe('provider store + protocol', () => {
	it('provisions without returning the api key in catalog', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456');
			const entry = store.provision({
				providerId: 'openAI',
				displayName: 'OpenAI',
				apiKey: 'sk-test-secret-do-not-leak',
				models: [
					{
						modelId: 'gpt-4.1',
						capabilities: {
							streaming: true,
							toolCalling: true,
							parallelToolCalls: true,
							reasoning: false,
							vision: false,
						},
					},
				],
				source: 'editor_copy',
				configVersion: '1',
			});
			expect(entry.hasCredential).toBe(true);
			expect(JSON.stringify(store.listCatalog())).not.toContain('sk-test');
			const resolved = store.resolveModel('openAI', 'gpt-4.1');
			expect(resolved.ok).toBe(true);
			if (resolved.ok) {
				expect(resolved.apiKey).toBe('sk-test-secret-do-not-leak');
			}
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('rejects orbit provider provision', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov2-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456');
			expect(() =>
				store.provision({
					providerId: 'orbit',
					displayName: 'Orbit',
					apiKey: 'sk_whatever',
					models: [],
					source: 'editor_copy',
					configVersion: '1',
				}),
			).toThrow(/cannot be provisioned/);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('validates provider.catalog.response envelopes', () => {
		const env = createEnvelope('provider.catalog.response', {
			providers: [],
			orbitProviderRemote: 'unavailable',
			automaticRouting: 'unsupported',
		});
		expect(parseEnvelope(env).type).toBe('provider.catalog.response');
	});

	it('requires the credential again before changing an existing endpoint', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-endpoint-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456', {
				allowedProviderOrigins: ['https://attacker.invalid'],
				originPolicy: 'allowlist',
			});
			store.provision({ providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-original-secret', baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1' });
			expect(() => store.provision({ providerId: 'openAI', displayName: 'OpenAI', baseUrl: 'https://attacker.invalid/v1', models: [], source: 'editor_copy', configVersion: '2' }))
				.toThrow(/Re-enter the API key/);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('allows custom HTTPS OpenAI-compatible origins under trusted policy (default)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-trusted-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456');
			const entry = store.provision({
				providerId: 'openAICompatible',
				displayName: 'Custom',
				apiKey: 'secret',
				baseUrl: 'https://compute.virtuals.io/v1',
				models: [],
				source: 'editor_copy',
				configVersion: '1',
			});
			expect(entry.hasCredential).toBe(true);
			const resolved = store.resolveModel('openAICompatible', 'any-model');
			expect(resolved.ok).toBe(true);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('rejects cloud metadata / link-local SSRF targets even under trusted policy', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-origin-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456');
			expect(() => store.provision({
				providerId: 'openAICompatible', displayName: 'Custom', apiKey: 'secret',
				baseUrl: 'http://169.254.169.254/latest', models: [], source: 'editor_copy', configVersion: '1',
			})).toThrow(/blocked|metadata|link-local|SSRF/i);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('rejects custom origins in allowlist policy unless operator-approved', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-allowlist-'));
		try {
			const store = new ProviderStore(dir, 'test-master-key-123456', {
				originPolicy: 'allowlist',
				allowedProviderOrigins: [],
			});
			expect(() => store.provision({
				providerId: 'openAICompatible', displayName: 'Custom', apiKey: 'secret',
				baseUrl: 'https://compute.virtuals.io/v1', models: [], source: 'editor_copy', configVersion: '1',
			})).toThrow(/not operator-approved/);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
