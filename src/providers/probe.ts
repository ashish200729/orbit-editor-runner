import {
	defaultBaseUrlForProvider,
	type CatalogModel,
} from './types.js';

const PROBE_TIMEOUT_MS = 8_000;

type ProbeResult =
	| { ok: true; models: CatalogModel[]; probedAt: number }
	| { ok: false; error: string; probedAt: number };

function defaultCapabilities(): CatalogModel['capabilities'] {
	return {
		streaming: true,
		toolCalling: true,
		parallelToolCalls: true,
		reasoning: false,
		vision: false,
	};
}

async function fetchJson(url: string): Promise<unknown> {
	const res = await fetch(url, {
		signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new Error(`HTTP ${res.status}`);
	}
	return res.json() as Promise<unknown>;
}

function modelsFromOpenAIList(data: unknown): CatalogModel[] {
	const models = (data as { data?: Array<{ id?: string }> })?.data ?? [];
	return models
		.filter(m => typeof m.id === 'string' && m.id.length > 0)
		.map(m => ({
			modelId: m.id!,
			displayName: m.id,
			capabilities: defaultCapabilities(),
		}));
}

function modelsFromOllama(data: unknown): CatalogModel[] {
	const models = (data as { models?: Array<{ name?: string }> })?.models ?? [];
	return models
		.filter(m => typeof m.name === 'string' && m.name.length > 0)
		.map(m => ({
			modelId: m.name!,
			displayName: m.name,
			capabilities: defaultCapabilities(),
		}));
}

/**
 * Probe local OpenAI-compatible providers on the runner host.
 */
export async function probeLocalProvider(providerId: string, baseUrl?: string | null): Promise<ProbeResult> {
	const probedAt = Date.now();
	const resolvedBase = (baseUrl ?? defaultBaseUrlForProvider(providerId) ?? '').replace(/\/$/, '');
	if (!resolvedBase) {
		return { ok: false, error: `No base URL for provider "${providerId}"`, probedAt };
	}

	try {
		if (providerId === 'ollama') {
			const origin = resolvedBase.replace(/\/v1$/, '');
			const data = await fetchJson(`${origin}/api/tags`);
			const models = modelsFromOllama(data);
			return models.length > 0
				? { ok: true, models, probedAt }
				: { ok: false, error: 'No Ollama models found on runner localhost', probedAt };
		}

		const data = await fetchJson(`${resolvedBase}/models`);
		const models = modelsFromOpenAIList(data);
		return models.length > 0
			? { ok: true, models, probedAt }
			: { ok: false, error: `No models returned from ${providerId} on runner`, probedAt };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
			probedAt,
		};
	}
}
