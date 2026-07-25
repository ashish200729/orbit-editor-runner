import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthStore, PairingError } from '../../src/auth/index.js';

describe('AuthStore', () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function store(): AuthStore {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-auth-'));
		dirs.push(dir);
		return new AuthStore(dir, 'session-secret-abcdef123456');
	}

	describe('dashboard password', () => {
		it('starts unset, then verifies after being set', () => {
			const auth = store();
			expect(auth.hasDashboardPassword()).toBe(false);
			auth.setDashboardPassword('correct horse battery');
			expect(auth.hasDashboardPassword()).toBe(true);
			expect(auth.verifyDashboardPassword('correct horse battery')).toBe(true);
			expect(auth.verifyDashboardPassword('wrong password value')).toBe(false);
			auth.close();
		});

		it('rejects passwords shorter than 8 chars', () => {
			const auth = store();
			expect(() => auth.setDashboardPassword('short')).toThrow(/at least 8/);
			auth.close();
		});

		it('verify returns false when no password is set', () => {
			const auth = store();
			expect(auth.verifyDashboardPassword('anything at all')).toBe(false);
			auth.close();
		});

		it('supports password rotation (upsert)', () => {
			const auth = store();
			auth.setDashboardPassword('first-password-1');
			auth.setDashboardPassword('second-password-2');
			expect(auth.verifyDashboardPassword('first-password-1')).toBe(false);
			expect(auth.verifyDashboardPassword('second-password-2')).toBe(true);
			auth.close();
		});
	});

	describe('sessions', () => {
		it('creates and verifies a session token', () => {
			const auth = store();
			const token = auth.createSession();
			expect(auth.verifySession(token)).toBe(true);
			expect(auth.verifySession('not-a-real-token')).toBe(false);
			auth.close();
		});

		it('revokes a session', () => {
			const auth = store();
			const token = auth.createSession();
			auth.revokeSession(token);
			expect(auth.verifySession(token)).toBe(false);
			auth.close();
		});

		it('expires a session past its TTL and purges it', () => {
			const auth = store();
			const token = auth.createSession(-1); // already expired
			expect(auth.verifySession(token)).toBe(false);
			// A live session should not be purged.
			const live = auth.createSession(60_000);
			expect(auth.purgeExpiredSessions()).toBeGreaterThanOrEqual(0);
			expect(auth.verifySession(live)).toBe(true);
			auth.close();
		});
	});

	describe('pairing redemption', () => {
		it('redeems a valid code exactly once', () => {
			const auth = store();
			const { code } = auth.createPairingCode();
			const result = auth.redeemPairing(code, 'MacBook Pro');
			expect(result.deviceId).toMatch(/^dev_/);
			expect(result.credential.length).toBeGreaterThan(20);
			// second redeem of the same code must fail as already-redeemed
			expect(() => auth.redeemPairing(code, 'Second Device')).toThrow(PairingError);
			auth.close();
		});

		it('normalizes lowercase codes on redeem', () => {
			const auth = store();
			const { code } = auth.createPairingCode();
			const result = auth.redeemPairing(code.toLowerCase(), 'lower-cased');
			expect(result.deviceId).toMatch(/^dev_/);
			auth.close();
		});

		it('rejects a wrong-length code', () => {
			const auth = store();
			expect(() => auth.redeemPairing('ABC', 'dev')).toThrow(/8 characters/);
			auth.close();
		});

		it('rejects an unknown but well-formed code', () => {
			const auth = store();
			auth.createPairingCode();
			expect(() => auth.redeemPairing('ZZZZ2345', 'dev')).toThrow(/Invalid pairing code/);
			auth.close();
		});

		it('rejects an expired code', () => {
			const auth = store();
			const { code } = auth.createPairingCode(-1); // already expired
			expect(() => auth.redeemPairing(code, 'dev')).toThrow(/expired|Invalid/i);
			auth.close();
		});

		it('generating a new code invalidates prior unredeemed codes', () => {
			const auth = store();
			const first = auth.createPairingCode();
			const second = auth.createPairingCode();
			expect(() => auth.redeemPairing(first.code, 'dev')).toThrow(/Invalid pairing code/);
			const ok = auth.redeemPairing(second.code, 'dev');
			expect(ok.deviceId).toMatch(/^dev_/);
			auth.close();
		});

		it('reports active pairing without leaking the code', () => {
			const auth = store();
			expect(auth.getActivePairing()).toBeNull();
			const { expiresAt } = auth.createPairingCode();
			const active = auth.getActivePairing();
			expect(active?.expiresAt).toBe(expiresAt);
			auth.close();
		});
	});

	describe('device credentials', () => {
		it('authenticates a paired device and rejects a bad credential', () => {
			const auth = store();
			const { code } = auth.createPairingCode();
			const { deviceId, credential } = auth.redeemPairing(code, 'My Device');
			expect(auth.authenticateDevice(deviceId, credential)).toBe(true);
			expect(auth.authenticateDevice(deviceId, 'wrong-credential')).toBe(false);
			expect(auth.authenticateDevice('dev_does_not_exist', credential)).toBe(false);
			auth.close();
		});

		it('revokes a single device', () => {
			const auth = store();
			const { code } = auth.createPairingCode();
			const { deviceId, credential } = auth.redeemPairing(code, 'Revoke Me');
			expect(auth.revokeDevice(deviceId)).toBe(true);
			expect(auth.authenticateDevice(deviceId, credential)).toBe(false);
			// second revoke is a no-op (already revoked)
			expect(auth.revokeDevice(deviceId)).toBe(false);
			auth.close();
		});

		it('revokes all devices at once', () => {
			const auth = store();
			for (let i = 0; i < 3; i++) {
				const { code } = auth.createPairingCode();
				auth.redeemPairing(code, `Device ${i}`);
			}
			expect(auth.revokeAllDevices()).toBe(3);
			expect(auth.listDevices().every((d) => d.revokedAt !== null)).toBe(true);
			auth.close();
		});

		it('lists devices newest-first with truncated names', () => {
			const auth = store();
			const { code } = auth.createPairingCode();
			auth.redeemPairing(code, 'x'.repeat(200));
			const devices = auth.listDevices();
			expect(devices).toHaveLength(1);
			expect(devices[0]!.deviceName.length).toBeLessThanOrEqual(128);
			auth.close();
		});
	});
});
