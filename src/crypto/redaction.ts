/**
 * Redact secrets from logs and event payloads before persistence/streaming.
 */

const PATTERNS: Array<{ name: string; re: RegExp }> = [
	{ name: 'openai', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
	{ name: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
	{ name: 'github_pat', re: /\bghp_[A-Za-z0-9_]{20,}\b/g },
	{ name: 'github_fine', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
	{ name: 'gitlab', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
	{ name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi },
	{ name: 'aws_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
	{ name: 'generic_api', re: /\b(?:api[_-]?key|apikey|secret|token|password)\s*[:=]\s*['"]?[^\s'"]{8,}/gi },
];

export function redactSecrets(input: string, extraSecrets: string[] = []): string {
	let out = input;
	for (const secret of extraSecrets) {
		if (!secret || secret.length < 4) continue;
		const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		out = out.replace(new RegExp(escaped, 'g'), '[REDACTED]');
	}
	for (const { re } of PATTERNS) {
		re.lastIndex = 0;
		out = out.replace(re, '[REDACTED]');
	}
	return out;
}

export function redactObject<T>(value: T, extraSecrets: string[] = []): T {
	if (typeof value === 'string') {
		return redactSecrets(value, extraSecrets) as T;
	}
	if (Array.isArray(value)) {
		return value.map((v) => redactObject(v, extraSecrets)) as T;
	}
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const keyLower = k.toLowerCase();
			if (
				keyLower.includes('password') ||
				keyLower.includes('secret') ||
				keyLower.includes('credential') ||
				keyLower === 'apikey' ||
				keyLower === 'api_key' ||
				keyLower === 'token'
			) {
				out[k] = '[REDACTED]';
			} else {
				out[k] = redactObject(v, extraSecrets);
			}
		}
		return out as T;
	}
	return value;
}
