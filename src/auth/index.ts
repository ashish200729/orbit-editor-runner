import Database from 'better-sqlite3';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import {
	generateCredential,
	generatePairingCode,
	hashToken,
	safeEqual,
} from '../crypto/index.js';

export interface DeviceCredential {
	deviceId: string;
	deviceName: string;
	credentialHash: string;
	createdAt: number;
	revokedAt: number | null;
	lastSeenAt: number | null;
}

export interface PairingSession {
	code: string;
	codeHash: string;
	createdAt: number;
	expiresAt: number;
	redeemedAt: number | null;
}

export interface DashboardUser {
	passwordHash: string;
	salt: string;
	createdAt: number;
}

const PAIRING_TTL_MS = 10 * 60 * 1000;

export class AuthStore {
	private db: Database.Database;
	private pepper: Buffer;

	constructor(dataDir: string, sessionSecret: string) {
		const dbPath = join(dataDir, 'auth.sqlite');
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.pepper = createHash('sha256').update(sessionSecret).digest();
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS dashboard_user (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				password_hash TEXT NOT NULL,
				salt TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS pairing (
				code_hash TEXT PRIMARY KEY,
				code_display TEXT NOT NULL DEFAULT '',
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				redeemed_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS devices (
				device_id TEXT PRIMARY KEY,
				device_name TEXT NOT NULL,
				credential_hash TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				revoked_at INTEGER,
				last_seen_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS sessions (
				token_hash TEXT PRIMARY KEY,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);
		`);
	}

	hasDashboardPassword(): boolean {
		const row = this.db.prepare('SELECT 1 FROM dashboard_user WHERE id = 1').get();
		return !!row;
	}

	setDashboardPassword(password: string): void {
		if (password.length < 8) {
			throw new Error('Dashboard password must be at least 8 characters');
		}
		const salt = randomBytes(16).toString('hex');
		const passwordHash = this.hashPassword(password, salt);
		this.db
			.prepare(
				`INSERT INTO dashboard_user (id, password_hash, salt, created_at)
				 VALUES (1, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, salt = excluded.salt`,
			)
			.run(passwordHash, salt, Date.now());
	}

	verifyDashboardPassword(password: string): boolean {
		const row = this.db
			.prepare('SELECT password_hash, salt FROM dashboard_user WHERE id = 1')
			.get() as { password_hash: string; salt: string } | undefined;
		if (!row) return false;
		const hash = this.hashPassword(password, row.salt);
		return safeEqual(hash, row.password_hash);
	}

	createSession(ttlMs = 24 * 60 * 60 * 1000): string {
		const token = generateCredential(32);
		const tokenHash = hashToken(token, this.pepper);
		const now = Date.now();
		this.db
			.prepare(
				'INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
			)
			.run(tokenHash, now, now + ttlMs);
		return token;
	}

	verifySession(token: string): boolean {
		const tokenHash = hashToken(token, this.pepper);
		const row = this.db
			.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?')
			.get(tokenHash) as { expires_at: number } | undefined;
		if (!row) return false;
		if (row.expires_at < Date.now()) {
			this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
			return false;
		}
		return true;
	}

	revokeSession(token: string): void {
		const tokenHash = hashToken(token, this.pepper);
		this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
	}

	/** Delete expired dashboard sessions (called periodically). */
	purgeExpiredSessions(): number {
		const result = this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
		return result.changes;
	}

	/** Create a one-time pairing code (8 chars, TTL 10 min). Invalidates prior unredeemed codes.
	 * The plaintext code is returned once and never persisted (code_display is empty).
	 */
	createPairingCode(ttlMs = PAIRING_TTL_MS): { code: string; expiresAt: number } {
		this.db
			.prepare('DELETE FROM pairing WHERE redeemed_at IS NULL OR expires_at < ?')
			.run(Date.now());
		const code = generatePairingCode(8);
		const codeHash = hashToken(code, this.pepper);
		const now = Date.now();
		const expiresAt = now + ttlMs;
		this.db
			.prepare(
				'INSERT INTO pairing (code_hash, code_display, created_at, expires_at, redeemed_at) VALUES (?, ?, ?, ?, NULL)',
			)
			.run(codeHash, '', now, expiresAt);
		return { code, expiresAt };
	}

	getActivePairing(): { expiresAt: number } | null {
		const row = this.db
			.prepare(
				`SELECT expires_at FROM pairing
				 WHERE redeemed_at IS NULL AND expires_at > ?
				 ORDER BY created_at DESC LIMIT 1`,
			)
			.get(Date.now()) as { expires_at: number } | undefined;
		if (!row) return null;
		return { expiresAt: row.expires_at };
	}

	/**
	 * Redeem a pairing code. Returns device credentials or throws on invalid/expired.
	 */
	redeemPairing(
		code: string,
		deviceName: string,
	): { deviceId: string; credential: string; expiresAt: null } {
		const normalized = code.trim().toUpperCase();
		if (normalized.length !== 8) {
			throw new PairingError('INVALID_CODE', 'Pairing code must be 8 characters');
		}
		const codeHash = hashToken(normalized, this.pepper);
		const row = this.db
			.prepare(
				'SELECT code_hash, expires_at, redeemed_at FROM pairing WHERE code_hash = ?',
			)
			.get(codeHash) as
			| { code_hash: string; expires_at: number; redeemed_at: number | null }
			| undefined;

		if (!row) {
			throw new PairingError('INVALID_CODE', 'Invalid pairing code');
		}
		if (row.redeemed_at !== null) {
			throw new PairingError('ALREADY_REDEEMED', 'Pairing code already used');
		}
		if (row.expires_at < Date.now()) {
			throw new PairingError('EXPIRED', 'Pairing code expired');
		}

		const deviceId = `dev_${randomBytes(12).toString('hex')}`;
		const credential = generateCredential(32);
		const credentialHash = hashToken(credential, this.pepper);
		const now = Date.now();

		const tx = this.db.transaction(() => {
			this.db
				.prepare('UPDATE pairing SET redeemed_at = ? WHERE code_hash = ?')
				.run(now, codeHash);
			this.db
				.prepare(
					`INSERT INTO devices (device_id, device_name, credential_hash, created_at, revoked_at, last_seen_at)
					 VALUES (?, ?, ?, ?, NULL, ?)`,
				)
				.run(deviceId, deviceName.slice(0, 128), credentialHash, now, now);
		});
		tx();

		return { deviceId, credential, expiresAt: null };
	}

	authenticateDevice(deviceId: string, credential: string): boolean {
		const row = this.db
			.prepare(
				'SELECT credential_hash, revoked_at FROM devices WHERE device_id = ?',
			)
			.get(deviceId) as
			| { credential_hash: string; revoked_at: number | null }
			| undefined;
		if (!row || row.revoked_at !== null) return false;
		const credentialHash = hashToken(credential, this.pepper);
		const ok = safeEqual(credentialHash, row.credential_hash);
		if (ok) {
			this.db
				.prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ?')
				.run(Date.now(), deviceId);
		}
		return ok;
	}

	listDevices(): DeviceCredential[] {
		const rows = this.db
			.prepare(
				`SELECT device_id, device_name, credential_hash, created_at, revoked_at, last_seen_at
				 FROM devices ORDER BY created_at DESC`,
			)
			.all() as Array<{
			device_id: string;
			device_name: string;
			credential_hash: string;
			created_at: number;
			revoked_at: number | null;
			last_seen_at: number | null;
		}>;
		return rows.map((r) => ({
			deviceId: r.device_id,
			deviceName: r.device_name,
			credentialHash: r.credential_hash,
			createdAt: r.created_at,
			revokedAt: r.revoked_at,
			lastSeenAt: r.last_seen_at,
		}));
	}

	revokeDevice(deviceId: string): boolean {
		const info = this.db
			.prepare(
				'UPDATE devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
			)
			.run(Date.now(), deviceId);
		return info.changes > 0;
	}

	revokeAllDevices(): number {
		const info = this.db
			.prepare('UPDATE devices SET revoked_at = ? WHERE revoked_at IS NULL')
			.run(Date.now());
		return info.changes;
	}

	private hashPassword(password: string, salt: string): string {
		return scryptSync(password, salt, 32).toString('base64url');
	}

	close(): void {
		this.db.close();
	}
}

export class PairingError extends Error {
	constructor(
		public readonly code: 'INVALID_CODE' | 'EXPIRED' | 'ALREADY_REDEEMED',
		message: string,
	) {
		super(message);
		this.name = 'PairingError';
	}
}

/** Pure helpers for unit tests (no DB). */
export function isPairingExpired(expiresAt: number, now = Date.now()): boolean {
	return now >= expiresAt;
}

export function validatePairingCodeFormat(code: string): boolean {
	return /^[A-HJ-NP-Z2-9]{8}$/.test(code.trim().toUpperCase());
}

export { PAIRING_TTL_MS };
