import Database from 'better-sqlite3';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { deriveKey, openUtf8, seal } from '../crypto/index.js';

export interface ProviderSecret {
	provider: string;
	label: string;
	createdAt: number;
	updatedAt: number;
}

export class SecretsStore {
	private db: Database.Database;
	private key: Buffer;

	constructor(dataDir: string, masterKey: string) {
		const dbPath = join(dataDir, 'secrets.sqlite');
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.key = deriveKey(masterKey);
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS provider_keys (
				provider TEXT PRIMARY KEY,
				label TEXT NOT NULL,
				ciphertext TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
	}

	setProviderKey(provider: string, apiKey: string, label?: string): void {
		const now = Date.now();
		const ciphertext = seal(apiKey, this.key);
		this.db
			.prepare(
				`INSERT INTO provider_keys (provider, label, ciphertext, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(provider) DO UPDATE SET
				   label = excluded.label,
				   ciphertext = excluded.ciphertext,
				   updated_at = excluded.updated_at`,
			)
			.run(provider, label ?? provider, ciphertext, now, now);
	}

	getProviderKey(provider: string): string | null {
		const row = this.db
			.prepare('SELECT ciphertext FROM provider_keys WHERE provider = ?')
			.get(provider) as { ciphertext: string } | undefined;
		if (!row) return null;
		return openUtf8(row.ciphertext, this.key);
	}

	listProviders(): ProviderSecret[] {
		const rows = this.db
			.prepare(
				'SELECT provider, label, created_at, updated_at FROM provider_keys ORDER BY provider',
			)
			.all() as Array<{
			provider: string;
			label: string;
			created_at: number;
			updated_at: number;
		}>;
		return rows.map((r) => ({
			provider: r.provider,
			label: r.label,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		}));
	}

	deleteProviderKey(provider: string): boolean {
		const info = this.db
			.prepare('DELETE FROM provider_keys WHERE provider = ?')
			.run(provider);
		return info.changes > 0;
	}

	close(): void {
		this.db.close();
	}
}
