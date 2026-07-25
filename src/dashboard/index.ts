import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import type { AuthStore } from '../auth/index.js';
import type { TaskStore } from '../tasks/index.js';
import type { SecretsStore } from '../secrets/index.js';
import type { ProviderStore } from '../providers/index.js';
import type { RunnerConfig } from '../config.js';
import { collectDiagnostics } from '../diagnostics.js';
import type { Isolator } from '../isolation/index.js';
import { createRateLimiter } from '../util/rateLimit.js';

export interface DashboardDeps {
	config: RunnerConfig;
	auth: AuthStore;
	tasks: TaskStore;
	secrets: SecretsStore;
	providers: ProviderStore;
	isolator: Isolator;
	startedAt: number;
	/** True only when Docker engine is actually available (not local fallback). */
	dockerOk: boolean;
	onEmergencyStop: () => Promise<{ tasks: number; containers: number }>;
	onCancelTask: (taskId: string) => { state: string };
	onRevokeDevice: (deviceId: string) => boolean;
	onRevokeAllDevices: () => number;
}

const SESSION_COOKIE = 'orbit_runner_session';
const CSRF_COOKIE = 'orbit_runner_csrf';

export function createDashboardApp(deps: DashboardDeps): Hono {
	const app = new Hono();
	const webRoot = join(fileURLToPath(new URL('.', import.meta.url)), '../../dashboard-web');
	const authLimiter = createRateLimiter({ windowMs: 5 * 60_000, maxAttempts: 10 });

	const clientKey = (c: { req: { header(name: string): string | undefined } }, prefix: string): string => {
		if (deps.config.trustedProxy) {
			const xff = c.req.header('x-forwarded-for');
			if (xff) return `${prefix}:${xff.split(',')[0]!.trim()}`;
		}
		return `${prefix}:${c.req.header('x-real-ip') ?? 'direct'}`;
	};

	const secureCookie = (c: { req: { header(name: string): string | undefined } }) =>
		c.req.header('x-forwarded-proto') === 'https';

	const issueCsrf = (c: Parameters<typeof setCookie>[0]): string => {
		const token = randomBytes(24).toString('base64url');
		setCookie(c, CSRF_COOKIE, token, {
			httpOnly: false,
			sameSite: 'Strict',
			path: '/',
			maxAge: 86400,
			secure: secureCookie(c),
		});
		return token;
	};

	const requireCsrf = (c: {
		req: { method: string; header(name: string): string | undefined };
	}): boolean => {
		const method = c.req.method.toUpperCase();
		if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
		const header = c.req.header('x-orbit-csrf');
		const cookie = getCookie(c as never, CSRF_COOKIE);
		return !!header && !!cookie && header === cookie;
	};

	app.use('*', async (c, next) => {
		c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
		c.header('X-Content-Type-Options', 'nosniff');
		c.header('Referrer-Policy', 'no-referrer');
		await next();
	});

	app.get('/healthz', (c) => {
		return c.json({
			ok: deps.dockerOk,
			uptimeMs: Date.now() - deps.startedAt,
		});
	});

	app.get('/api/public/status', (c) => {
		const nonLoopback = !['127.0.0.1', '::1', 'localhost'].includes(deps.config.bind);
		return c.json({
			uiLabel: 'Self-hosted Runner',
			setupRequired: !deps.auth.hasDashboardPassword(),
			setupTokenRequired: !!(deps.config.dashboardSetupToken || (nonLoopback && !deps.config.allowInitialSetupWithoutToken)),
			protocol: 'orbit-runner-protocol/1',
		});
	});

	app.post('/api/setup', async (c) => {
		if (!authLimiter.allow(clientKey(c, 'setup'))) return c.json({ error: 'Too many attempts' }, 429);
		if (deps.auth.hasDashboardPassword()) {
			return c.json({ error: 'Already set up' }, 400);
		}
		const body = await c.req.json<{ password?: string; setupToken?: string }>();
		const nonLoopback = !['127.0.0.1', '::1', 'localhost'].includes(deps.config.bind);
		if (nonLoopback && !deps.config.dashboardSetupToken && !deps.config.allowInitialSetupWithoutToken) {
			return c.json({ error: 'Set ORBIT_RUNNER_DASHBOARD_SETUP_TOKEN before remote dashboard setup' }, 503);
		}
		if (deps.config.dashboardSetupToken
			&& (body.setupToken ?? c.req.header('x-orbit-setup-token')) !== deps.config.dashboardSetupToken) {
			return c.json({ error: 'Invalid setup token' }, 403);
		}
		if (!body.password || body.password.length < 8) {
			return c.json({ error: 'Password must be at least 8 characters' }, 400);
		}
		deps.auth.setDashboardPassword(body.password);
		const token = deps.auth.createSession();
		setCookie(c, SESSION_COOKIE, token, {
			httpOnly: true,
			sameSite: 'Strict',
			path: '/',
			maxAge: 86400,
			secure: secureCookie(c),
		});
		const csrf = issueCsrf(c);
		return c.json({ ok: true, csrf });
	});

	app.post('/api/login', async (c) => {
		if (!authLimiter.allow(clientKey(c, 'login'))) return c.json({ error: 'Too many attempts' }, 429);
		const body = await c.req.json<{ password?: string }>();
		if (!body.password || !deps.auth.verifyDashboardPassword(body.password)) {
			return c.json({ error: 'Invalid password' }, 401);
		}
		const token = deps.auth.createSession();
		setCookie(c, SESSION_COOKIE, token, {
			httpOnly: true,
			sameSite: 'Strict',
			path: '/',
			maxAge: 86400,
			secure: secureCookie(c),
		});
		const csrf = issueCsrf(c);
		return c.json({ ok: true, csrf });
	});

	app.post('/api/logout', async (c) => {
		const token = getCookie(c, SESSION_COOKIE);
		if (token) deps.auth.revokeSession(token);
		deleteCookie(c, SESSION_COOKIE, { path: '/' });
		deleteCookie(c, CSRF_COOKIE, { path: '/' });
		return c.json({ ok: true });
	});

	app.use('/api/*', async (c, next) => {
		const path = c.req.path;
		if (
			path === '/api/setup' ||
			path === '/api/login' ||
			path === '/api/logout' ||
			path.startsWith('/api/public')
		) {
			await next();
			return;
		}
		const token = getCookie(c, SESSION_COOKIE);
		if (!token || !deps.auth.verifySession(token)) {
			return c.json({ error: 'unauthorized' }, 401);
		}
		if (!requireCsrf(c)) {
			return c.json({ error: 'CSRF validation failed' }, 403);
		}
		await next();
	});

	app.get('/api/me', (c) => {
		const csrf = getCookie(c, CSRF_COOKIE) ?? issueCsrf(c);
		return c.json({
			authenticated: true,
			runnerId: deps.config.runnerId,
			uiLabel: 'Self-hosted Runner',
			csrf,
		});
	});

	app.get('/api/diagnostics', (c) => {
		return c.json(collectDiagnostics(deps.config));
	});

	app.post('/api/pairing', (c) => {
		const { code, expiresAt } = deps.auth.createPairingCode(deps.config.pairingTtlMs);
		return c.json({
			code,
			expiresAt,
			ttlMs: deps.config.pairingTtlMs,
			hint: 'Enter this code in Orbit Editor → Self-hosted Runner pairing. Orbit login is not required for direct/LAN mode. This code is shown once and is not stored in plaintext.',
		});
	});

	app.get('/api/pairing', (c) => {
		const active = deps.auth.getActivePairing();
		return c.json({ active: active ? { expiresAt: active.expiresAt, codeShown: false } : null });
	});

	app.get('/api/devices', (c) => {
		return c.json({
			devices: deps.auth.listDevices().map((d) => ({
				deviceId: d.deviceId,
				deviceName: d.deviceName,
				createdAt: d.createdAt,
				revokedAt: d.revokedAt,
				lastSeenAt: d.lastSeenAt,
			})),
		});
	});

	app.post('/api/devices/:id/revoke', (c) => {
		const id = c.req.param('id');
		const ok = deps.onRevokeDevice(id);
		return c.json({ ok });
	});

	app.post('/api/devices/revoke-all', (c) => {
		const n = deps.onRevokeAllDevices();
		return c.json({ revoked: n });
	});

	app.get('/api/tasks', (c) => {
		return c.json({
			tasks: deps.tasks.list(100).map((t) => ({
				taskId: t.taskId,
				state: t.state,
				prompt: t.prompt.slice(0, 120),
				promptFull: t.prompt,
				error: t.error,
				createdAt: t.createdAt,
				updatedAt: t.updatedAt,
				model: { provider: t.model.provider, modelId: t.model.modelId },
				git: {
					provider: t.git.provider,
					repoUrl: t.git.repoUrl,
					branch: t.git.branch ?? null,
					commit: t.git.commit ? t.git.commit.slice(0, 12) : null,
				},
				workspacePath: t.workspacePath,
			})),
		});
	});

	app.post('/api/tasks/:id/cancel', (c) => {
		const id = c.req.param('id');
		try {
			const task = deps.onCancelTask(id);
			return c.json({ ok: true, state: task.state });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				400,
			);
		}
	});

	app.post('/api/emergency-stop', async (c) => {
		const result = await deps.onEmergencyStop();
		return c.json({ ok: true, ...result });
	});

	app.get('/api/secrets', (c) => {
		return c.json({
			providers: deps.providers.listCatalog(),
		});
	});

	app.put('/api/secrets/:provider', async (c) => {
		const provider = c.req.param('provider');
		const body = await c.req.json<{
			apiKey?: string;
			label?: string;
			baseUrl?: string;
			models?: Array<{ modelId: string }>;
		}>();
		if (!body.apiKey || body.apiKey.length < 8) {
			return c.json({ error: 'apiKey required' }, 400);
		}
		const entry = deps.providers.provision({
			providerId: provider,
			displayName: body.label ?? provider,
			apiKey: body.apiKey,
			baseUrl: body.baseUrl,
			models: (body.models ?? []).map((m) => ({
				modelId: m.modelId,
				capabilities: {
					streaming: true,
					toolCalling: true,
					parallelToolCalls: true,
					reasoning: false,
					vision: false,
				},
			})),
			source: 'dashboard',
			configVersion: '1',
		});
		return c.json({ ok: true, provider, fingerprint: entry.fingerprint });
	});

	app.delete('/api/secrets/:provider', (c) => {
		const provider = c.req.param('provider');
		const ok = deps.providers.revoke(provider);
		return c.json({ ok });
	});

	app.use(
		'/*',
		serveStatic({
			root: webRoot,
			rewriteRequestPath: (path) => (path === '/' ? '/index.html' : path),
		}),
	);

	return app;
}
