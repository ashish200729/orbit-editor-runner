import { describe, expect, it } from 'vitest';
import {
	PROTOCOL_VERSION,
	createEnvelope,
	parseEnvelope,
	negotiateCapabilities,
	V1_CAPABILITIES,
	TaskCreatePayloadSchema,
	GitSpecSchema,
	ModelSelectionSchema,
} from '../../src/protocol/index.js';

describe('envelope parsing edge cases', () => {
	it('rejects a wrong protocol version', () => {
		expect(() => parseEnvelope({
			protocol: 'orbit-runner-protocol/999',
			type: 'heartbeat',
			id: crypto.randomUUID(),
			ts: Date.now(),
			payload: {},
		})).toThrow();
	});

	it('rejects a non-uuid envelope id', () => {
		expect(() => parseEnvelope({
			protocol: PROTOCOL_VERSION,
			type: 'heartbeat',
			id: 'not-a-uuid',
			ts: Date.now(),
			payload: {},
		})).toThrow();
	});

	it('rejects a non-positive timestamp', () => {
		expect(() => parseEnvelope({
			protocol: PROTOCOL_VERSION,
			type: 'heartbeat',
			id: crypto.randomUUID(),
			ts: 0,
			payload: {},
		})).toThrow();
	});

	it('strips unknown payload fields (schema.parse)', () => {
		const env = createEnvelope('auth', { deviceId: 'dev1', credential: 'cred1' });
		const withExtra = { ...env, payload: { ...(env.payload as object), sneaky: 'x' } };
		const parsed = parseEnvelope(withExtra);
		expect(parsed.payload).not.toHaveProperty('sneaky');
	});

	it('createEnvelope throws for an unknown message type', () => {
		// @ts-expect-error intentionally invalid type
		expect(() => createEnvelope('not.a.type', {})).toThrow(/Unknown message type/);
	});

	it('round-trips a task.create envelope', () => {
		const env = createEnvelope('task.create', {
			prompt: 'do the thing',
			model: { provider: 'openAI', modelId: 'gpt-4o' },
			git: { provider: 'github', repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40), shallow: true },
		});
		expect(parseEnvelope(env).type).toBe('task.create');
	});
});

describe('GitSpec / ModelSelection validation', () => {
	it('requires a 40-hex commit', () => {
		expect(() => GitSpecSchema.parse({ provider: 'github', repoUrl: 'https://github.com/a/b', commit: 'short', shallow: true })).toThrow();
		expect(GitSpecSchema.parse({ provider: 'github', repoUrl: 'https://github.com/a/b', commit: 'A'.repeat(40), shallow: true }).commit).toHaveLength(40);
	});

	it('rejects an unknown git provider', () => {
		expect(() => GitSpecSchema.parse({ provider: 'bitbucket', repoUrl: 'https://x/y', commit: 'a'.repeat(40), shallow: true })).toThrow();
	});

	it('defaults shallow to true', () => {
		const spec = GitSpecSchema.parse({ provider: 'github', repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40) });
		expect(spec.shallow).toBe(true);
	});

	it('requires non-empty provider and modelId', () => {
		expect(() => ModelSelectionSchema.parse({ provider: '', modelId: 'x' })).toThrow();
		expect(() => ModelSelectionSchema.parse({ provider: 'openAI', modelId: '' })).toThrow();
	});

	it('rejects a task.create with metadata over the size cap', () => {
		const big = { k: 'x'.repeat(100_001) };
		expect(() => TaskCreatePayloadSchema.parse({
			prompt: 'ok',
			model: { provider: 'openAI', modelId: 'gpt-4o' },
			git: { provider: 'github', repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40), shallow: true },
			metadata: big,
		})).toThrow(/metadata is too large/);
	});
});

describe('negotiateCapabilities', () => {
	it('never enables a capability the runner does not support', () => {
		const { agreed, unsupported } = negotiateCapabilities({ browser: true, semantic_search: true, computer_use: true });
		expect(agreed.browser).toBe(false);
		expect(agreed.semantic_search).toBe(false);
		expect(agreed.computer_use).toBe(false);
		expect(unsupported).toEqual(expect.arrayContaining(['browser', 'semantic_search', 'computer_use']));
	});

	it('keeps supported capabilities on', () => {
		const { agreed } = negotiateCapabilities({ shell: true, file_tools: true, git_push: true });
		expect(agreed.shell).toBe(true);
		expect(agreed.file_tools).toBe(true);
		expect(agreed.git_push).toBe(true);
	});

	it('lets the client opt OUT of a supported capability', () => {
		const { agreed, unsupported } = negotiateCapabilities({ git_push: false });
		expect(agreed.git_push).toBe(false);
		expect(unsupported).not.toContain('git_push');
	});

	it('ignores unknown keys (forward-compat) without marking them unsupported', () => {
		// @ts-expect-error unknown future key
		const { agreed, unsupported } = negotiateCapabilities({ some_future_cap: true, shell: true });
		expect(agreed.shell).toBe(true);
		expect(unsupported).toEqual([]);
	});

	it('returns a fresh copy of the defaults when nothing is requested', () => {
		const { agreed } = negotiateCapabilities({});
		expect(agreed).toEqual(V1_CAPABILITIES);
		expect(agreed).not.toBe(V1_CAPABILITIES);
	});
});
