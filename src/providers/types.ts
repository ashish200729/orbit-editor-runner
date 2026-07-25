import { createHash } from 'node:crypto';
import { z } from 'zod';

/** Mirrors Orbit ModelCapabilities subset for runner catalog (no secrets). */
export const ModelCapabilitiesSchema = z.object({
	streaming: z.boolean().default(true),
	toolCalling: z.boolean().default(true),
	parallelToolCalls: z.boolean().default(true),
	reasoning: z.boolean().default(false),
	vision: z.boolean().default(false),
	maxContextTokens: z.number().int().positive().optional(),
	maxOutputTokens: z.number().int().positive().optional(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const CatalogModelSchema = z.object({
	modelId: z.string().min(1),
	displayName: z.string().optional(),
	capabilities: ModelCapabilitiesSchema.default({
		streaming: true,
		toolCalling: true,
		parallelToolCalls: true,
		reasoning: false,
		vision: false,
	}),
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

export const ProviderSourceSchema = z.enum([
	'editor_copy',
	'dashboard',
	'local',
]);
export type ProviderSource = z.infer<typeof ProviderSourceSchema>;

/** Public catalog entry — never includes API keys. */
export const ProviderCatalogEntrySchema = z.object({
	providerId: z.string().min(1),
	displayName: z.string().min(1),
	source: ProviderSourceSchema,
	baseUrlFingerprint: z.string().nullable(),
	configVersion: z.string().min(1),
	fingerprint: z.string().min(1),
	enabled: z.boolean().default(true),
	hasCredential: z.boolean(),
	models: z.array(CatalogModelSchema),
	/** Orbit Provider remote is unsupported without orbit-backend task tokens. */
	unavailableReason: z.string().optional(),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

export const ProviderProvisionSchema = z.object({
	providerId: z.string().min(1),
	displayName: z.string().min(1),
	/** Optional: local / OpenAI-compatible endpoints may have no key. */
	apiKey: z.string().min(1).optional(),
	baseUrl: z.string().min(1).optional(),
	headersJSON: z.string().optional(),
	models: z.array(CatalogModelSchema).default([]),
	source: ProviderSourceSchema.default('editor_copy'),
	configVersion: z.string().min(1).default('1'),
});
export type ProviderProvision = z.infer<typeof ProviderProvisionSchema>;

/** Providers that cannot be copied / used for remote without special auth. */
export const REMOTE_UNSUPPORTED_PROVIDER_IDS = new Set([
	'orbit',
	'clinePass',
	'openAICodex',
	'xAISuperGrok',
	// The v1 runner uses the OpenAI Chat Completions wire format. Native Anthropic
	// requires different auth, request, response, and tool-call adapters.
	'anthropic',
	// Vertex uses Google ADC on the editor machine — no portable API key to copy.
	'googleVertex',
]);

export function fingerprintProvider(input: {
	providerId: string;
	baseUrl?: string | null;
	configVersion: string;
	modelIds: string[];
}): string {
	const h = createHash('sha256');
	h.update(input.providerId);
	h.update('|');
	h.update(input.baseUrl ?? '');
	h.update('|');
	h.update(input.configVersion);
	h.update('|');
	h.update([...input.modelIds].sort().join(','));
	return h.digest('hex').slice(0, 16);
}

export function fingerprintBaseUrl(baseUrl?: string | null): string | null {
	if (!baseUrl) return null;
	return createHash('sha256').update(baseUrl).digest('hex').slice(0, 12);
}

/** Default OpenAI-compatible base URLs aligned with Orbit provider names. */
export function defaultBaseUrlForProvider(providerId: string): string | undefined {
	switch (providerId) {
		case 'openAI':
			return 'https://api.openai.com/v1';
		case 'openRouter':
			return 'https://openrouter.ai/api/v1';
		case 'groq':
			return 'https://api.groq.com/openai/v1';
		case 'deepseek':
			return 'https://api.deepseek.com/v1';
		case 'mistral':
			return 'https://api.mistral.ai/v1';
		case 'xAI':
			return 'https://api.x.ai/v1';
		case 'gemini':
			return 'https://generativelanguage.googleapis.com/v1beta/openai';
		case 'ollama':
			return 'http://127.0.0.1:11434/v1';
		case 'vLLM':
			return 'http://127.0.0.1:8000/v1';
		case 'lmStudio':
			return 'http://127.0.0.1:1234/v1';
		default:
			return undefined;
	}
}
