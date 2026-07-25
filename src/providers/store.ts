import Database from 'better-sqlite3';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { deriveKey, openUtf8, seal } from '../crypto/index.js';
import {
	defaultBaseUrlForProvider,
	fingerprintBaseUrl,
	fingerprintProvider,
	type CatalogModel,
	type ProviderCatalogEntry,
	type ProviderProvision,
	type ProviderSource,
	REMOTE_UNSUPPORTED_PROVIDER_IDS,
} from './types.js';
import {
	assertProviderEndpointAllowed,
	canonicalizeOrigin,
	normalizeProviderOrigin,
	type ProviderOriginPolicy,
} from './originPolicy.js';

export interface StoredProvider {
	providerId: string;
	displayName: string;
	source: ProviderSource;
	baseUrl: string | null;
	headersJSON: string | null;
	configVersion: string;
	fingerprint: string;
	enabled: boolean;
	modelsJson: string;
	hasCredential: boolean;
	createdAt: number;
	updatedAt: number;
}

export type ProviderStoreOptions = {
	allowedProviderOrigins?: readonly string[];
	/** Default trusted — any HTTPS BYOK endpoint from paired editor/dashboard. */
	originPolicy?: ProviderOriginPolicy;
};

/**
 * Encrypted provider configuration store.
 * API keys never leave this module except when making model requests.
 */
export class ProviderStore {
	private db: Database.Database;
	private key: Buffer;
	private readonly allowedProviderOrigins: ReadonlySet<string>;
	private readonly originPolicy: ProviderOriginPolicy;

	constructor(dataDir: string, masterKey: string, options: ProviderStoreOptions = {}) {
		const opts = options;
		const dbPath = join(dataDir, 'providers.sqlite');
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.key = deriveKey(masterKey);
		this.allowedProviderOrigins = new Set(
			(opts.allowedProviderOrigins ?? []).map(value => {
				try {
					return canonicalizeOrigin(normalizeProviderOrigin(value));
				} catch {
					return canonicalizeOrigin(value);
				}
			}),
		);
		this.originPolicy = opts.originPolicy ?? 'trusted';
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS providers (
				provider_id TEXT PRIMARY KEY,
				display_name TEXT NOT NULL,
				source TEXT NOT NULL,
				base_url TEXT,
				headers_json TEXT,
				headers_ciphertext TEXT,
				api_key_ciphertext TEXT,
				config_version TEXT NOT NULL,
				fingerprint TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1,
				models_json TEXT NOT NULL DEFAULT '[]',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
		const columns = this.db.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>;
		if (!columns.some(column => column.name === 'headers_ciphertext')) {
			this.db.exec('ALTER TABLE providers ADD COLUMN headers_ciphertext TEXT');
		}
		const legacyRows = this.db.prepare(
			' SELECT provider_id, headers_json FROM providers WHERE headers_json IS NOT NULL AND headers_json != \'\'',
		).all() as Array<{ provider_id: string; headers_json: string }>;
		const migrateHeaders = this.db.prepare(
			'UPDATE providers SET headers_ciphertext = ?, headers_json = NULL WHERE provider_id = ?',
		);
		const transaction = this.db.transaction(() => {
			for (const row of legacyRows) migrateHeaders.run(seal(row.headers_json, this.key), row.provider_id);
		});
		transaction();
	}

	provision(input: ProviderProvision): ProviderCatalogEntry {
		if (REMOTE_UNSUPPORTED_PROVIDER_IDS.has(input.providerId)) {
			throw new Error(
				`Provider "${input.providerId}" cannot be provisioned for remote runner use (OAuth / Orbit-managed).`,
			);
		}
		const needsKey = !['ollama', 'vLLM', 'lmStudio', 'liteLLM'].includes(input.providerId);
		if (needsKey && !input.apiKey && !this.getCredential(input.providerId)) {
			// allow update of models without re-sending key if already present
			const existing = this.getRow(input.providerId);
			if (!existing?.api_key_ciphertext && !input.apiKey) {
				throw new Error(`API key required to provision provider "${input.providerId}"`);
			}
		}

		const now = Date.now();
		const baseUrl = input.baseUrl ?? defaultBaseUrlForProvider(input.providerId) ?? null;
		if (baseUrl) this.assertAllowedBaseUrl(input.providerId, baseUrl);
		const existing = this.getRow(input.providerId);
		if (existing?.api_key_ciphertext && !input.apiKey) {
			const previousHeaders = existing.headers_ciphertext ? openUtf8(existing.headers_ciphertext, this.key) : (existing.headers_json ?? undefined);
			if ((input.baseUrl !== undefined && input.baseUrl !== existing.base_url)
				|| (input.headersJSON !== undefined && input.headersJSON !== previousHeaders)) {
				throw new Error('Re-enter the API key to change a provider endpoint or headers');
			}
		}
		const modelIds = input.models.map((m) => m.modelId);
		const fingerprint = fingerprintProvider({
			providerId: input.providerId,
			baseUrl,
			configVersion: input.configVersion,
			modelIds,
		});
		const ciphertext =
			input.apiKey != null
				? seal(input.apiKey, this.key)
				: (existing?.api_key_ciphertext ?? null);
		const headersCiphertext = input.headersJSON != null
			? seal(input.headersJSON, this.key)
			: (existing?.headers_ciphertext ?? null);

		this.db
			.prepare(
				`INSERT INTO providers (
					provider_id, display_name, source, base_url, headers_json, headers_ciphertext, api_key_ciphertext,
					config_version, fingerprint, enabled, models_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, ?, ?, ?)
				ON CONFLICT(provider_id) DO UPDATE SET
					display_name = excluded.display_name,
					source = excluded.source,
					base_url = excluded.base_url,
					headers_json = NULL,
					headers_ciphertext = COALESCE(excluded.headers_ciphertext, providers.headers_ciphertext),
					api_key_ciphertext = COALESCE(excluded.api_key_ciphertext, providers.api_key_ciphertext),
					config_version = excluded.config_version,
					fingerprint = excluded.fingerprint,
					models_json = excluded.models_json,
					updated_at = excluded.updated_at,
					enabled = 1`,
			)
			.run(
				input.providerId,
				input.displayName,
				input.source,
				baseUrl,
				headersCiphertext,
				ciphertext,
				input.configVersion,
				fingerprint,
				JSON.stringify(input.models),
				existing?.created_at ?? now,
				now,
			);

		return this.toCatalogEntry(this.getRow(input.providerId)!);
	}

	revoke(providerId: string): boolean {
		const info = this.db.prepare('DELETE FROM providers WHERE provider_id = ?').run(providerId);
		return info.changes > 0;
	}

	listCatalog(): ProviderCatalogEntry[] {
		const rows = this.db
			.prepare('SELECT * FROM providers ORDER BY provider_id')
			.all() as ProviderRow[];
		return rows.map((r) => this.toCatalogEntry(r));
	}

	resolveModel(
		providerId: string,
		modelId: string,
	):
		| { ok: true; provider: StoredProvider; model: CatalogModel; apiKey: string | null; baseUrl: string; headers: Record<string, string> }
		| { ok: false; reason: string; code: string } {
		if (REMOTE_UNSUPPORTED_PROVIDER_IDS.has(providerId)) {
			return {
				ok: false,
				code: 'orbit_provider_remote_unavailable',
				reason: 'Orbit Provider / OAuth providers are not available for remote runner tasks without a task-scoped gateway token.',
			};
		}
		const row = this.getRow(providerId);
		if (!row) {
			return {
				ok: false,
				code: 'provider_not_configured',
				reason: `Provider "${providerId}" is not configured on this runner. Use “Copy provider to this runner” in Orbit Settings.`,
			};
		}
		if (!row.enabled) {
			return { ok: false, code: 'provider_disabled', reason: `Provider "${providerId}" is disabled on the runner.` };
		}
		const models = JSON.parse(row.models_json) as CatalogModel[];
		const model = models.find((m) => m.modelId === modelId);
		if (!model && models.length > 0) {
			return {
				ok: false,
				code: 'model_unsupported',
				reason: `Model "${modelId}" is not in the runner catalog for provider "${providerId}".`,
			};
		}
		// Empty catalog (common for custom OpenAI-compatible endpoints): accept the
		// requested modelId with default capabilities. Non-empty catalogs fail closed above.
		const resolvedModel: CatalogModel = model ?? {
			modelId,
			capabilities: {
				streaming: true,
				toolCalling: true,
				parallelToolCalls: true,
				reasoning: false,
				vision: false,
			},
		};
		if (resolvedModel.capabilities?.toolCalling === false) {
			return {
				ok: false,
				code: 'tool_calling_unavailable',
				reason: `Model "${modelId}" does not support tool calling on this runner.`,
			};
		}
		const apiKey = row.api_key_ciphertext ? openUtf8(row.api_key_ciphertext, this.key) : null;
		const needsKey = !['ollama', 'vLLM', 'lmStudio', 'liteLLM'].includes(providerId);
		if (needsKey && !apiKey) {
			return {
				ok: false,
				code: 'credential_missing',
				reason: `No API key stored on the runner for provider "${providerId}".`,
			};
		}
		const baseUrl = (row.base_url ?? defaultBaseUrlForProvider(providerId) ?? '').replace(/\/$/, '');
		if (!baseUrl) {
			return {
				ok: false,
				code: 'endpoint_missing',
				reason: `No base URL configured for provider "${providerId}".`,
			};
		}
		try {
			this.assertAllowedBaseUrl(providerId, baseUrl);
		} catch (error) {
			return {
				ok: false,
				code: 'endpoint_not_allowed',
				reason: error instanceof Error ? error.message : String(error),
			};
		}
		let headers: Record<string, string> = {};
		const headersJSON = row.headers_ciphertext
			? openUtf8(row.headers_ciphertext, this.key)
			: row.headers_json;
		if (headersJSON) {
			try {
				headers = JSON.parse(headersJSON) as Record<string, string>;
			} catch {
				headers = {};
			}
		}
		return {
			ok: true,
			provider: this.toStored(row),
			model: resolvedModel,
			apiKey,
			baseUrl,
			headers,
		};
	}

	/** Decrypt key for a model call only. Never expose via catalog APIs. */
	getCredential(providerId: string): string | null {
		const row = this.getRow(providerId);
		if (!row?.api_key_ciphertext) return null;
		return openUtf8(row.api_key_ciphertext, this.key);
	}

	close(): void {
		this.db.close();
	}

	private assertAllowedBaseUrl(providerId: string, value: string): void {
		assertProviderEndpointAllowed({
			providerId,
			baseUrl: value,
			builtInBaseUrl: defaultBaseUrlForProvider(providerId),
			allowedOrigins: this.allowedProviderOrigins,
			policy: this.originPolicy,
		});
	}

	private getRow(providerId: string): ProviderRow | undefined {
		return this.db
			.prepare('SELECT * FROM providers WHERE provider_id = ?')
			.get(providerId) as ProviderRow | undefined;
	}

	private toStored(row: ProviderRow): StoredProvider {
		return {
			providerId: row.provider_id,
			displayName: row.display_name,
			source: row.source as ProviderSource,
			baseUrl: row.base_url,
			headersJSON: null,
			configVersion: row.config_version,
			fingerprint: row.fingerprint,
			enabled: !!row.enabled,
			modelsJson: row.models_json,
			hasCredential: !!row.api_key_ciphertext,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	private toCatalogEntry(row: ProviderRow): ProviderCatalogEntry {
		const models = JSON.parse(row.models_json) as CatalogModel[];
		return {
			providerId: row.provider_id,
			displayName: row.display_name,
			source: row.source as ProviderSource,
			baseUrlFingerprint: fingerprintBaseUrl(row.base_url),
			configVersion: row.config_version,
			fingerprint: row.fingerprint,
			enabled: !!row.enabled,
			hasCredential: !!row.api_key_ciphertext,
			models,
		};
	}
}

interface ProviderRow {
	provider_id: string;
	display_name: string;
	source: string;
	base_url: string | null;
	headers_json: string | null;
	headers_ciphertext: string | null;
	api_key_ciphertext: string | null;
	config_version: string;
	fingerprint: string;
	enabled: number;
	models_json: string;
	created_at: number;
	updated_at: number;
}

export { SecretsStore } from '../secrets/index.js';
export { EndpointNotAllowedError } from './originPolicy.js';
