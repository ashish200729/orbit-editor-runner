import { describe, expect, it } from 'vitest';
import { probeLocalProvider } from '../../src/providers/probe.js';

describe('probeLocalProvider', () => {
	it('returns error when base URL is missing for unknown provider', async () => {
		const result = await probeLocalProvider('openAICompatible', undefined);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain('No base URL');
		}
	});
});
