import { describe, expect, it } from 'vitest';
import {
	seal,
	open,
	openUtf8,
	deriveKey,
	generateCredential,
	generatePairingCode,
	hashToken,
	safeEqual,
	randomId,
} from '../../src/crypto/index.js';

describe('crypto: seal / open (AES-256-GCM)', () => {
	const key = deriveKey('unit-test-master-key-abcdef');

	it('round-trips utf8 strings', () => {
		const sealed = seal('hello secret 🌍', key);
		expect(sealed).not.toContain('hello');
		expect(openUtf8(sealed, key)).toBe('hello secret 🌍');
	});

	it('round-trips arbitrary bytes', () => {
		const buf = Buffer.from([0, 1, 2, 255, 128, 64]);
		const sealed = seal(buf, key);
		expect(open(sealed, key).equals(buf)).toBe(true);
	});

	it('produces a unique IV per seal (ciphertext differs for same input)', () => {
		const a = seal('same', key);
		const b = seal('same', key);
		expect(a).not.toBe(b);
		expect(openUtf8(a, key)).toBe(openUtf8(b, key));
	});

	it('fails to decrypt with the wrong key (auth tag mismatch)', () => {
		const sealed = seal('classified', key);
		const wrong = deriveKey('a-different-master-key-999');
		expect(() => open(sealed, wrong)).toThrow();
	});

	it('rejects a tampered ciphertext (GCM integrity)', () => {
		const sealed = seal('do-not-tamper', key);
		const raw = Buffer.from(sealed, 'base64');
		raw[raw.length - 1] ^= 0xff; // flip a byte in the ciphertext
		expect(() => open(raw.toString('base64'), key)).toThrow();
	});

	it('rejects a truncated / too-short payload', () => {
		expect(() => open(Buffer.alloc(4).toString('base64'), key)).toThrow(/Invalid sealed payload/);
	});

	it('handles empty string plaintext', () => {
		const sealed = seal('', key);
		expect(openUtf8(sealed, key)).toBe('');
	});
});

describe('crypto: deriveKey', () => {
	it('is deterministic for the same master key', () => {
		expect(deriveKey('abc123def456').equals(deriveKey('abc123def456'))).toBe(true);
	});

	it('always returns a 32-byte key regardless of input form', () => {
		expect(deriveKey('plain-utf8-secret').length).toBe(32);
		expect(deriveKey('deadbeefdeadbeefdeadbeef').length).toBe(32); // hex-looking
		expect(deriveKey('v1:aGVsbG8gd29ybGQ=').length).toBe(32); // prefixed base64
	});

	it('differs when the salt differs', () => {
		expect(deriveKey('master', 'salt-a').equals(deriveKey('master', 'salt-b'))).toBe(false);
	});
});

describe('crypto: safeEqual', () => {
	it('is true for identical strings', () => {
		expect(safeEqual('abcdef', 'abcdef')).toBe(true);
	});

	it('is false for different strings of equal length', () => {
		expect(safeEqual('abcdef', 'abcxef')).toBe(false);
	});

	it('is false for different lengths (no early exit crash)', () => {
		expect(safeEqual('short', 'a-much-longer-value')).toBe(false);
		expect(safeEqual('', 'x')).toBe(false);
	});

	it('is true for two empty strings', () => {
		expect(safeEqual('', '')).toBe(true);
	});
});

describe('crypto: token / id generators', () => {
	it('generateCredential returns url-safe base64 of expected entropy', () => {
		const cred = generateCredential(32);
		expect(cred).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(cred.length).toBeGreaterThanOrEqual(40);
	});

	it('hashToken is deterministic and pepper-dependent', () => {
		const p1 = Buffer.from('pepper-one-000000');
		const p2 = Buffer.from('pepper-two-000000');
		expect(hashToken('tok', p1)).toBe(hashToken('tok', p1));
		expect(hashToken('tok', p1)).not.toBe(hashToken('tok', p2));
	});

	it('generatePairingCode avoids ambiguous characters and honors length', () => {
		for (let i = 0; i < 50; i++) {
			const code = generatePairingCode(8);
			expect(code).toHaveLength(8);
			expect(code).not.toMatch(/[01OIL]/);
			expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
		}
	});

	it('randomId applies an optional prefix', () => {
		expect(randomId()).toMatch(/^[0-9a-f]{32}$/);
		expect(randomId('dev')).toMatch(/^dev_[0-9a-f]{32}$/);
	});
});
