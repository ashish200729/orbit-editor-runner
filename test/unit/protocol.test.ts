import { describe, expect, it } from 'vitest';
import {
	PROTOCOL_VERSION,
	createEnvelope,
	parseEnvelope,
	negotiateCapabilities,
	TaskCreatePayloadSchema,
} from '../../src/protocol/index.js';

describe('protocol validation', () => {
	it('uses orbit-runner-protocol/1', () => {
		expect(PROTOCOL_VERSION).toBe('orbit-runner-protocol/1');
	});

	it('creates and parses a valid envelope', () => {
		const env = createEnvelope('heartbeat', {});
		expect(env.protocol).toBe(PROTOCOL_VERSION);
		expect(env.type).toBe('heartbeat');
		const parsed = parseEnvelope(env);
		expect(parsed.id).toBe(env.id);
	});

	it('rejects unknown message types', () => {
		expect(() =>
			parseEnvelope({
				protocol: PROTOCOL_VERSION,
				type: 'not.a.type',
				id: crypto.randomUUID(),
				ts: Date.now(),
				payload: {},
			}),
		).toThrow(/Unknown message type/);
	});

	it('validates task.create payload', () => {
		const ok = TaskCreatePayloadSchema.parse({
			prompt: 'fix the bug',
			model: { provider: 'openai', modelId: 'gpt-4.1' },
			git: {
				provider: 'github',
				repoUrl: 'https://github.com/example/repo',
				branch: 'main',
				commit: '0123456789abcdef0123456789abcdef01234567',
				shallow: true,
			},
		});
		expect(ok.prompt).toBe('fix the bug');
	});

	it('negotiates unsupported capabilities to false', () => {
		const { agreed, unsupported } = negotiateCapabilities({
			browser: true,
			computer_use: true,
			shell: true,
		});
		expect(agreed.browser).toBe(false);
		expect(agreed.computer_use).toBe(false);
		expect(agreed.shell).toBe(true);
		expect(unsupported).toEqual(expect.arrayContaining(['browser', 'computer_use']));
	});

	it('ignores unknown optional capability keys instead of hard-failing', () => {
		const { agreed, unsupported } = negotiateCapabilities({
			shell: true,
			// @ts-expect-error intentional unknown key
			future_optional_cap: true,
		});
		expect(agreed.shell).toBe(true);
		expect(unsupported).toEqual([]);
	});

	it('rejects oversized prompts and invalid commit injection', () => {
		const base = {
			model: { provider: 'openAI', modelId: 'gpt-4.1' },
			git: { provider: 'github' as const, repoUrl: 'https://github.com/example/repo', branch: 'main', commit: '0123456789abcdef0123456789abcdef01234567', shallow: true },
		};
		expect(() => TaskCreatePayloadSchema.parse({ ...base, prompt: 'x'.repeat(200_001) })).toThrow();
		expect(() => TaskCreatePayloadSchema.parse({ ...base, prompt: 'ok', git: { ...base.git, commit: 'deadbeef; touch /tmp/pwned' } })).toThrow();
	});

	it('welcome payload includes Self-hosted Runner label', () => {
		const env = createEnvelope('welcome', {
			runnerId: 'runner_test',
			runnerVersion: '0.1.0',
			protocol: PROTOCOL_VERSION,
			capabilities: {
				browser: false,
				computer_use: false,
				semantic_search: false,
				local_workspace_transfer: false,
				git_github: true,
				git_gitlab: true,
				git_push: true,
				shell: true,
				file_tools: true,
			},
			uiLabel: 'Self-hosted Runner',
			transportMode: 'direct',
		});
		expect((env.payload as { uiLabel: string }).uiLabel).toBe('Self-hosted Runner');
	});
});
