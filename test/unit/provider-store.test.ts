import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderStore } from '../../src/providers/store.js';

const MASTER = 'provider-store-master-key-123456';

describe('ProviderStore edge cases', () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function store(opts?: ConstructorParameters<typeof ProviderStore>[2]): ProviderStore {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-edge-'));
		dirs.push(dir);
		return new ProviderStore(dir, MASTER, opts);
	}

	it('persists an encrypted key across store re-open (data survives restart)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-persist-'));
		dirs.push(dir);
		const s1 = new ProviderStore(dir, MASTER);
		s1.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-persist-secret-123',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		});
		s1.close();
		const s2 = new ProviderStore(dir, MASTER);
		expect(s2.getCredential('openAI')).toBe('sk-persist-secret-123');
		s2.close();
	});

	it('cannot decrypt keys with a different master key', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-prov-wrongkey-'));
		dirs.push(dir);
		const s1 = new ProviderStore(dir, MASTER);
		s1.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-secret',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		});
		s1.close();
		const s2 = new ProviderStore(dir, 'totally-different-master-key-9');
		expect(() => s2.getCredential('openAI')).toThrow();
		s2.close();
	});

	it('allows keyless local providers (ollama) to resolve without an API key', () => {
		const s = store();
		s.provision({
			providerId: 'ollama', displayName: 'Ollama',
			baseUrl: 'http://127.0.0.1:11434/v1', models: [], source: 'local', configVersion: '1',
		});
		const resolved = s.resolveModel('ollama', 'llama3');
		expect(resolved.ok).toBe(true);
		s.close();
	});

	it('fails closed for a model not in a non-empty catalog', () => {
		const s = store();
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-x',
			baseUrl: 'https://api.openai.com/v1',
			models: [{ modelId: 'gpt-4o', capabilities: { streaming: true, toolCalling: true, parallelToolCalls: true, reasoning: false, vision: false } }],
			source: 'editor_copy', configVersion: '1',
		});
		const bad = s.resolveModel('openAI', 'gpt-nonexistent');
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.code).toBe('model_unsupported');
		const good = s.resolveModel('openAI', 'gpt-4o');
		expect(good.ok).toBe(true);
		s.close();
	});

	it('rejects a model that explicitly disables tool calling', () => {
		const s = store();
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-x',
			baseUrl: 'https://api.openai.com/v1',
			models: [{ modelId: 'no-tools', capabilities: { streaming: true, toolCalling: false, parallelToolCalls: false, reasoning: false, vision: false } }],
			source: 'editor_copy', configVersion: '1',
		});
		const res = s.resolveModel('openAI', 'no-tools');
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.code).toBe('tool_calling_unavailable');
		s.close();
	});

	it('reports provider_not_configured for an unknown provider', () => {
		const s = store();
		const res = s.resolveModel('openAI', 'gpt-4o');
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.code).toBe('provider_not_configured');
		s.close();
	});

	it('rejects resolving Orbit / OAuth-managed providers on the runner', () => {
		const s = store();
		const res = s.resolveModel('anthropic', 'claude');
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.code).toBe('orbit_provider_remote_unavailable');
		s.close();
	});

	it('revoke removes a provider and returns false when nothing was removed', () => {
		const s = store();
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-x',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		});
		expect(s.revoke('openAI')).toBe(true);
		expect(s.revoke('openAI')).toBe(false);
		expect(s.resolveModel('openAI', 'anything').ok).toBe(false);
		s.close();
	});

	it('updates models without re-sending the key, but preserves the stored credential', () => {
		const s = store();
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-keep-me',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		});
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI (updated)',
			baseUrl: 'https://api.openai.com/v1',
			models: [{ modelId: 'gpt-4o', capabilities: { streaming: true, toolCalling: true, parallelToolCalls: true, reasoning: false, vision: false } }],
			source: 'editor_copy', configVersion: '2',
		});
		expect(s.getCredential('openAI')).toBe('sk-keep-me');
		const resolved = s.resolveModel('openAI', 'gpt-4o');
		expect(resolved.ok).toBe(true);
		s.close();
	});

	it('requires an API key to first provision a key-bearing provider', () => {
		const s = store();
		expect(() => s.provision({
			providerId: 'openAI', displayName: 'OpenAI',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		})).toThrow(/API key required/);
		s.close();
	});

	it('never leaks the api key or ciphertext in the public catalog', () => {
		const s = store();
		s.provision({
			providerId: 'openAI', displayName: 'OpenAI', apiKey: 'sk-super-secret-leak-check',
			baseUrl: 'https://api.openai.com/v1', models: [], source: 'editor_copy', configVersion: '1',
		});
		const blob = JSON.stringify(s.listCatalog());
		expect(blob).not.toContain('sk-super-secret-leak-check');
		expect(s.listCatalog()[0]!.hasCredential).toBe(true);
		s.close();
	});

	it('encrypts custom headers and returns them only via resolveModel', () => {
		const s = store();
		s.provision({
			providerId: 'openAICompatible', displayName: 'Custom', apiKey: 'sk-x',
			baseUrl: 'https://compute.virtuals.io/v1',
			headersJSON: JSON.stringify({ 'X-Org': 'secret-org' }),
			models: [], source: 'editor_copy', configVersion: '1',
		});
		expect(JSON.stringify(s.listCatalog())).not.toContain('secret-org');
		const resolved = s.resolveModel('openAICompatible', 'any');
		expect(resolved.ok).toBe(true);
		if (resolved.ok) expect(resolved.headers['X-Org']).toBe('secret-org');
		s.close();
	});
});
