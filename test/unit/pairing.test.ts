import { describe, expect, it } from 'vitest';
import {
	isPairingExpired,
	validatePairingCodeFormat,
	PAIRING_TTL_MS,
} from '../../src/auth/index.js';
import { generatePairingCode } from '../../src/crypto/index.js';

describe('pairing', () => {
	it('generates 8-char codes with unambiguous alphabet', () => {
		const code = generatePairingCode(8);
		expect(code).toHaveLength(8);
		expect(validatePairingCodeFormat(code)).toBe(true);
		expect(code).not.toMatch(/[01OIL]/);
	});

	it('expires after TTL (10 minutes)', () => {
		const created = 1_000_000;
		const expiresAt = created + PAIRING_TTL_MS;
		expect(PAIRING_TTL_MS).toBe(10 * 60 * 1000);
		expect(isPairingExpired(expiresAt, expiresAt - 1)).toBe(false);
		expect(isPairingExpired(expiresAt, expiresAt)).toBe(true);
		expect(isPairingExpired(expiresAt, expiresAt + 1)).toBe(true);
	});

	it('rejects malformed codes', () => {
		expect(validatePairingCodeFormat('ABC')).toBe(false);
		expect(validatePairingCodeFormat('abcdefgh')).toBe(true); // normalized upper in redeem; format check uppercases
	});
});
