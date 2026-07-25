/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Orbit Editor. All rights reserved.
 *--------------------------------------------------------------------------------------*/

/**
 * Provider endpoint origin policy for self-hosted runners.
 *
 * - trusted (default): paired/dashboard provisioning may use any HTTPS origin
 *   (and loopback HTTP). Cloud metadata / link-local SSRF targets stay blocked.
 * - allowlist: only built-in vendor origins + ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS.
 */

export type ProviderOriginPolicy = 'trusted' | 'allowlist';

export class EndpointNotAllowedError extends Error {
	readonly code = 'endpoint_not_allowed' as const;

	constructor(message: string) {
		super(message);
		this.name = 'EndpointNotAllowedError';
	}
}

const BLOCKED_HOSTNAMES = new Set([
	'metadata.google.internal',
	'metadata.goog',
	'instance-data.ec2.internal',
]);

/** True for IPv4 link-local / cloud IMDS-style ranges we never call. */
function isBlockedIpv4(hostname: string): boolean {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
	if (!m) return false;
	const parts = m.slice(1).map(n => Number(n));
	if (parts.some(n => n > 255)) return true;
	const [a, b] = parts;
	// 169.254.0.0/16 link-local / AWS IMDS
	if (a === 169 && b === 254) return true;
	// 100.100.100.200 Alibaba IMDS
	if (a === 100 && b === 100 && parts[2] === 100 && parts[3] === 200) return true;
	return false;
}

/** True for IPv6 link-local / ULA / loopback-adjacent metadata-style addresses. */
function isBlockedIpv6(hostname: string): boolean {
	const h = hostname.toLowerCase();
	if (h === '::' || h === '0:0:0:0:0:0:0:0') return true;
	// Link-local fe80::/10
	if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('fe80:')) return true;
	// Unique local fc00::/7
	if (/^f[cd][0-9a-f]{2}:/i.test(h)) return true;
	// IPv4-mapped IPv6 in dotted form, e.g. ::ffff:169.254.169.254
	const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(h);
	if (mappedDotted && isBlockedIpv4(mappedDotted[1]!)) return true;
	// IPv4-mapped IPv6 in hex form, e.g. ::ffff:a9fe:a9fe (== 169.254.169.254).
	// URL parsers normalize the dotted form to this, so it must be decoded too or
	// cloud-metadata SSRF protection is trivially bypassed.
	const mappedHex = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
	if (mappedHex) {
		const hi = parseInt(mappedHex[1]!, 16);
		const lo = parseInt(mappedHex[2]!, 16);
		const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
		if (isBlockedIpv4(dotted)) return true;
	}
	return false;
}

function isLoopbackHostname(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0:0:0:0:0:0:0:1';
}

/** Rewrite localhost ↔ 127.0.0.1 so built-in local defaults match editor copies. */
export function canonicalizeOrigin(origin: string): string {
	try {
		const url = new URL(origin);
		const host = url.hostname.toLowerCase();
		if (host === 'localhost') {
			url.hostname = '127.0.0.1';
		}
		return url.origin.toLowerCase();
	} catch {
		return origin.toLowerCase();
	}
}

export function normalizeProviderOrigin(value: string): string {
	const url = new URL(value);
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new EndpointNotAllowedError('Provider endpoint must use HTTP or HTTPS');
	}
	return canonicalizeOrigin(url.origin);
}

export function assertProviderEndpointAllowed(input: {
	providerId: string;
	baseUrl: string;
	builtInBaseUrl?: string | null;
	allowedOrigins: ReadonlySet<string>;
	policy: ProviderOriginPolicy;
}): void {
	let url: URL;
	try {
		url = new URL(input.baseUrl);
	} catch {
		throw new EndpointNotAllowedError(`Provider endpoint for "${input.providerId}" is not a valid URL`);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new EndpointNotAllowedError(
			'Provider endpoints must not contain credentials, query parameters, or fragments',
		);
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new EndpointNotAllowedError('Provider endpoint must use HTTP or HTTPS');
	}

	const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (BLOCKED_HOSTNAMES.has(hostname) || isBlockedIpv4(hostname) || isBlockedIpv6(hostname)) {
		throw new EndpointNotAllowedError(
			`Provider endpoint host ${hostname} is blocked (cloud metadata / link-local SSRF protection).`,
		);
	}

	const origin = canonicalizeOrigin(url.origin);
	const builtInOrigin = input.builtInBaseUrl
		? canonicalizeOrigin(new URL(input.builtInBaseUrl).origin)
		: undefined;

	if (builtInOrigin && origin === builtInOrigin) {
		return;
	}
	if (input.allowedOrigins.has(origin) || [...input.allowedOrigins].some(o => canonicalizeOrigin(o) === origin)) {
		return;
	}

	if (input.policy === 'trusted') {
		if (url.protocol === 'https:') {
			return;
		}
		if (url.protocol === 'http:' && isLoopbackHostname(hostname)) {
			return;
		}
		throw new EndpointNotAllowedError(
			`HTTP provider endpoints are only allowed on localhost. Use HTTPS for ${origin}, or add it to ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS.`,
		);
	}

	throw new EndpointNotAllowedError(
		`Provider endpoint origin ${origin} is not operator-approved. Add it to ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS (or set ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY=trusted) before provisioning.`,
	);
}
