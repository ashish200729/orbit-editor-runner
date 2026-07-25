import { describe, expect, it } from 'vitest';
import { redactSecrets, redactObject } from '../../src/crypto/redaction.js';

describe('secret redaction', () => {
	it('redacts openai-style keys', () => {
		const s = redactSecrets('using sk-abcdefghijklmnopqrstuvwxyz123456 tip');
		expect(s).toContain('[REDACTED]');
		expect(s).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
	});

	it('redacts github tokens', () => {
		const s = redactSecrets('token ghp_abcdefghijklmnopqrstuvwx');
		expect(s).toContain('[REDACTED]');
	});

	it('redacts explicit extra secrets', () => {
		const s = redactSecrets('leak=SUPERSECRETVALUE99 here', ['SUPERSECRETVALUE99']);
		expect(s).toContain('[REDACTED]');
		expect(s).not.toContain('SUPERSECRETVALUE99');
	});

	it('redacts secrets embedded in toolArgs strings (approval payloads)', () => {
		const out = redactObject({
			taskId: 't1',
			toolName: 'Bash',
			toolArgs: {
				command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456" https://api.example.com',
			},
		});
		const cmd = (out.toolArgs as { command: string }).command;
		expect(cmd).toContain('[REDACTED]');
		expect(cmd).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
	});
});
