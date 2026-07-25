import { describe, expect, it } from 'vitest';
import {
	assertProviderEndpointAllowed,
	canonicalizeOrigin,
	normalizeProviderOrigin,
	EndpointNotAllowedError,
} from '../../src/providers/originPolicy.js';

const trusted = (baseUrl: string, allowed: string[] = []) =>
	assertProviderEndpointAllowed({
		providerId: 'openAICompatible',
		baseUrl,
		allowedOrigins: new Set(allowed),
		policy: 'trusted',
	});

const allowlist = (baseUrl: string, allowed: string[] = []) =>
	assertProviderEndpointAllowed({
		providerId: 'openAICompatible',
		baseUrl,
		allowedOrigins: new Set(allowed),
		policy: 'allowlist',
	});

describe('canonicalizeOrigin', () => {
	it('rewrites localhost to 127.0.0.1 and lowercases', () => {
		expect(canonicalizeOrigin('http://localhost:1234')).toBe('http://127.0.0.1:1234');
		expect(canonicalizeOrigin('HTTPS://API.EXAMPLE.COM')).toBe('https://api.example.com');
	});

	it('returns input lowercased on parse failure', () => {
		expect(canonicalizeOrigin('not a url')).toBe('not a url');
	});
});

describe('normalizeProviderOrigin', () => {
	it('accepts http/https and returns the canonical origin', () => {
		expect(normalizeProviderOrigin('https://api.openai.com/v1')).toBe('https://api.openai.com');
	});

	it('rejects non-http(s) schemes', () => {
		expect(() => normalizeProviderOrigin('ftp://example.com')).toThrow(EndpointNotAllowedError);
	});
});

describe('assertProviderEndpointAllowed — SSRF protection (all policies)', () => {
	it('blocks AWS/GCP IMDS 169.254.169.254', () => {
		expect(() => trusted('http://169.254.169.254/latest')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('blocks Alibaba IMDS 100.100.100.200', () => {
		expect(() => trusted('http://100.100.100.200/')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('blocks GCP metadata hostnames', () => {
		expect(() => trusted('https://metadata.google.internal/x')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('blocks IPv6 link-local fe80::', () => {
		expect(() => trusted('http://[fe80::1]/')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('blocks IPv6 unique-local fc00::/7', () => {
		expect(() => trusted('http://[fc00::1]/')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('blocks IPv4-mapped IPv6 metadata target', () => {
		expect(() => trusted('http://[::ffff:169.254.169.254]/')).toThrow(/blocked|SSRF|metadata/i);
	});

	it('rejects octet-overflow disguised ipv4 (invalid URL)', () => {
		// The URL parser rejects 999.999.999.999 outright; either way it must not be allowed.
		expect(() => trusted('http://999.999.999.999/')).toThrow(EndpointNotAllowedError);
	});
});

describe('assertProviderEndpointAllowed — URL hygiene', () => {
	it('rejects credentials, query, or fragment', () => {
		expect(() => trusted('https://user:pw@api.example.com')).toThrow(/credentials|query|fragment/i);
		expect(() => trusted('https://api.example.com/?k=v')).toThrow(/credentials|query|fragment/i);
		expect(() => trusted('https://api.example.com/#f')).toThrow(/credentials|query|fragment/i);
	});

	it('rejects an invalid URL', () => {
		expect(() => trusted('%%%not-a-url%%%')).toThrow(/not a valid URL/i);
	});

	it('rejects non-http(s) schemes', () => {
		expect(() => trusted('ftp://api.example.com')).toThrow(/HTTP or HTTPS/i);
	});
});

describe('assertProviderEndpointAllowed — trusted policy', () => {
	it('allows any public HTTPS origin', () => {
		expect(() => trusted('https://compute.virtuals.io/v1')).not.toThrow();
	});

	it('allows loopback HTTP', () => {
		expect(() => trusted('http://127.0.0.1:11434/v1')).not.toThrow();
		expect(() => trusted('http://localhost:1234/v1')).not.toThrow();
	});

	it('rejects non-loopback plain HTTP', () => {
		expect(() => trusted('http://insecure.example.com/v1')).toThrow(/only allowed on localhost|HTTPS/i);
	});
});

describe('assertProviderEndpointAllowed — allowlist policy', () => {
	it('rejects a public HTTPS origin that is not operator-approved', () => {
		expect(() => allowlist('https://compute.virtuals.io/v1')).toThrow(/not operator-approved/i);
	});

	it('accepts an operator-approved origin (canonicalized match)', () => {
		expect(() => allowlist('https://compute.virtuals.io/v1', ['https://compute.virtuals.io'])).not.toThrow();
	});

	it('accepts a built-in vendor origin regardless of allowlist', () => {
		expect(() => assertProviderEndpointAllowed({
			providerId: 'openAI',
			baseUrl: 'https://api.openai.com/v1',
			builtInBaseUrl: 'https://api.openai.com/v1',
			allowedOrigins: new Set(),
			policy: 'allowlist',
		})).not.toThrow();
	});
});
