import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export function deriveKey(masterKey: string, salt = 'orbit-runner-v1'): Buffer {
	const raw = masterKey.includes(':')
		? Buffer.from(masterKey.split(':')[1]!, 'base64')
		: /^[0-9a-fA-F]+$/.test(masterKey)
			? Buffer.from(masterKey, 'hex')
			: Buffer.from(masterKey, 'utf8');
	return scryptSync(raw, salt, KEY_LEN);
}

/** AES-256-GCM secret box. Output: base64(iv || tag || ciphertext) */
export function seal(plaintext: string | Buffer, key: Buffer): string {
	const iv = randomBytes(IV_LEN);
	const cipher = createCipheriv(ALGO, key, iv);
	const pt = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
	const enc = Buffer.concat([cipher.update(pt), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function open(sealed: string, key: Buffer): Buffer {
	const buf = Buffer.from(sealed, 'base64');
	// A valid payload is iv(12) || tag(16) || ciphertext(>=0). GCM permits a
	// zero-length ciphertext (empty plaintext), so the minimum is IV_LEN + TAG_LEN.
	if (buf.length < IV_LEN + TAG_LEN) {
		throw new Error('Invalid sealed payload');
	}
	const iv = buf.subarray(0, IV_LEN);
	const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
	const data = buf.subarray(IV_LEN + TAG_LEN);
	const decipher = createDecipheriv(ALGO, key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function openUtf8(sealed: string, key: Buffer): string {
	return open(sealed, key).toString('utf8');
}

const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Generate an 8-character pairing code (no ambiguous chars). Rejection sampling avoids modulo bias. */
export function generatePairingCode(length = 8): string {
	const alphabetLen = PAIRING_ALPHABET.length;
	let out = '';
	while (out.length < length) {
		const bytes = randomBytes(length);
		for (const b of bytes) {
			if (b! >= Math.floor(256 / alphabetLen) * alphabetLen) continue;
			out += PAIRING_ALPHABET[b! % alphabetLen]!;
			if (out.length >= length) break;
		}
	}
	return out;
}

export function generateCredential(bytes = 32): string {
	return randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string, pepper: Buffer): string {
	return createHmac('sha256', pepper).update(token).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
	const ba = Buffer.from(a);
	const bb = Buffer.from(b);
	// Compare fixed-length HMAC digests only — pad to equal length to avoid early exit.
	const len = Math.max(ba.length, bb.length, 1);
	const pa = Buffer.alloc(len);
	const pb = Buffer.alloc(len);
	ba.copy(pa);
	bb.copy(pb);
	const lengthsEqual = ba.length === bb.length;
	return timingSafeEqual(pa, pb) && lengthsEqual;
}

export function randomId(prefix = ''): string {
	const id = randomBytes(16).toString('hex');
	return prefix ? `${prefix}_${id}` : id;
}
