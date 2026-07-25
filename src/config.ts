import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const ConfigSchema = z.object({
	dataDir: z.string().min(1),
	workspacesDir: z.string().min(1),
	/** Host-visible mirror used as the Docker bind source (may differ inside Compose). */
	workspacesHostDir: z.string().min(1),
	httpPort: z.number().int().positive(),
	wsPort: z.number().int().positive(),
	bind: z.string().min(1),
	masterKey: z.string().min(16),
	sessionSecret: z.string().min(16),
	dockerHost: z.string().optional(),
	maxConcurrentTasks: z.number().int().positive(),
	taskTimeoutMs: z.number().int().positive(),
	leaseTtlMs: z.number().int().positive(),
	agentMaxIterations: z.number().int().positive(),
	pairingTtlMs: z.number().int().positive().default(10 * 60 * 1000),
	runnerId: z.string().min(1),
	runnerVersion: z.string().min(1),
	/** Dev-only: allow LocalProcessIsolator when Docker is unavailable. Default false. */
	allowLocalIsolator: z.boolean().default(false),
	/** Explicit operator opt-in before executing configuration from cloned repositories. */
	trustRepositoryConfig: z.boolean().default(false),
	dashboardSetupToken: z.string().min(16).optional(),
	allowInitialSetupWithoutToken: z.boolean().default(false),
	/** Exact provider origins the operator permits in addition to built-in vendor endpoints. */
	allowedProviderOrigins: z.array(z.string()).default([]),
	/**
	 * trusted (default): paired/dashboard may provision any HTTPS BYOK origin (SSRF-blocked hosts excluded).
	 * allowlist: only built-in vendors + ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS.
	 */
	providerOriginPolicy: z.enum(['trusted', 'allowlist']).default('trusted'),
	/** Exact repository URLs allowed to use host Git credentials. Other repos are public-only. */
	credentialedRepositories: z.array(z.string()).default([]),
	/** Days to retain completed workspace directories on disk (0 = never prune). */
	workspaceRetentionDays: z.number().int().nonnegative().default(7),
	/** Only trust X-Forwarded-For when behind a configured reverse proxy. */
	trustedProxy: z.boolean().default(false),
});

export type RunnerConfig = z.infer<typeof ConfigSchema>;

function env(name: string, fallback?: string): string | undefined {
	const raw = process.env[name];
	// Treat missing or blank env values as unset (`.env.example` uses KEY=).
	if (raw === undefined || raw.trim() === '') {
		return fallback;
	}
	return raw;
}

function envInt(name: string, fallback: number): number {
	const v = process.env[name];
	if (v === undefined || v.trim() === '') return fallback;
	const n = Number.parseInt(v, 10);
	if (!Number.isFinite(n)) {
		throw new Error(`Invalid integer for ${name}="${v}". Set a numeric value or leave unset.`);
	}
	return n;
}

function envList(name: string): string[] {
	return (env(name) ?? '').split(',').map(value => value.trim()).filter(Boolean);
}

function loadEnvFile(): void {
	const candidates = [
		resolve(process.cwd(), '.env'),
		join(homedir(), '.orbit-runner', '.env'),
	];

	for (const path of candidates) {
		if (!existsSync(path)) continue;
		const text = readFileSync(path, 'utf8');
		for (const line of text.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith('#')) continue;
			const eq = trimmed.indexOf('=');
			if (eq <= 0) continue;
			const key = trimmed.slice(0, eq).trim();
			let val = trimmed.slice(eq + 1).trim();
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1);
			}
			if (process.env[key] === undefined) {
				process.env[key] = val;
			}
		}
		break;
	}
}

function ensureSecretFile(path: string): string {
	if (existsSync(path)) {
		return readFileSync(path, 'utf8').trim();
	}
	const value = randomBytes(32).toString('hex');
	writeFileSync(path, value, { mode: 0o600 });
	return value;
}

function ensureRunnerId(dataDir: string): string {
	const idFile = join(dataDir, 'runner-id');
	if (existsSync(idFile)) {
		return readFileSync(idFile, 'utf8').trim();
	}
	const id = `runner_${randomBytes(8).toString('hex')}`;
	writeFileSync(idFile, id, { mode: 0o600 });
	return id;
}

export function loadConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
	loadEnvFile();

	const dataDir = resolve(
		overrides.dataDir ?? env('ORBIT_RUNNER_DATA_DIR', './data')!,
	);
	mkdirSync(dataDir, { recursive: true });
	chmodSync(dataDir, 0o700);
	mkdirSync(join(dataDir, 'workspaces'), { recursive: true, mode: 0o700 });
	chmodSync(join(dataDir, 'workspaces'), 0o700);

	const masterKey =
		overrides.masterKey ??
		env('ORBIT_RUNNER_MASTER_KEY') ??
		ensureSecretFile(join(dataDir, '.master-key'));

	const sessionSecret =
		overrides.sessionSecret ??
		env('ORBIT_RUNNER_SESSION_SECRET') ??
		ensureSecretFile(join(dataDir, '.session-secret'));

	const runnerId = overrides.runnerId ?? ensureRunnerId(dataDir);

	const config = ConfigSchema.parse({
		dataDir,
		workspacesDir: resolve(
			overrides.workspacesDir ??
				env('ORBIT_RUNNER_WORKSPACES_DIR', join(dataDir, 'workspaces'))!,
		),
		workspacesHostDir: resolve(
			overrides.workspacesHostDir ??
				env('ORBIT_RUNNER_WORKSPACES_HOST_DIR', overrides.workspacesDir ?? env('ORBIT_RUNNER_WORKSPACES_DIR', join(dataDir, 'workspaces')))!,
		),
		httpPort: overrides.httpPort ?? envInt('ORBIT_RUNNER_HTTP_PORT', 7420),
		wsPort: overrides.wsPort ?? envInt('ORBIT_RUNNER_WS_PORT', 7421),
		bind: overrides.bind ?? env('ORBIT_RUNNER_BIND', '127.0.0.1')!,
		masterKey,
		sessionSecret,
		dockerHost: overrides.dockerHost ?? env('DOCKER_HOST'),
		maxConcurrentTasks:
			overrides.maxConcurrentTasks ?? envInt('ORBIT_RUNNER_MAX_CONCURRENT_TASKS', 2),
		taskTimeoutMs:
			overrides.taskTimeoutMs ?? envInt('ORBIT_RUNNER_TASK_TIMEOUT_MS', 3_600_000),
		leaseTtlMs: overrides.leaseTtlMs ?? envInt('ORBIT_RUNNER_LEASE_TTL_MS', 60_000),
		agentMaxIterations:
			overrides.agentMaxIterations ?? envInt('ORBIT_RUNNER_AGENT_MAX_ITERATIONS', 50),
		pairingTtlMs: overrides.pairingTtlMs ?? 10 * 60 * 1000,
		runnerId,
		runnerVersion: overrides.runnerVersion ?? '0.1.0',
		allowLocalIsolator:
			overrides.allowLocalIsolator ??
			env('ORBIT_RUNNER_ALLOW_LOCAL_ISOLATOR', 'false') === 'true',
		trustRepositoryConfig:
			overrides.trustRepositoryConfig ??
			env('ORBIT_RUNNER_TRUST_REPOSITORY_CONFIG', 'false') === 'true',
		dashboardSetupToken: overrides.dashboardSetupToken ?? env('ORBIT_RUNNER_DASHBOARD_SETUP_TOKEN'),
		allowInitialSetupWithoutToken: overrides.allowInitialSetupWithoutToken
			?? env('ORBIT_RUNNER_ALLOW_INITIAL_SETUP_WITHOUT_TOKEN', 'false') === 'true',
		allowedProviderOrigins: overrides.allowedProviderOrigins ?? envList('ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS'),
		providerOriginPolicy: (() => {
			const explicit = overrides.providerOriginPolicy
				?? env('ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY');
			if (explicit === 'trusted' || explicit === 'allowlist') return explicit;
			const bind = overrides.bind ?? env('ORBIT_RUNNER_BIND', '127.0.0.1')!;
			const loopback = ['127.0.0.1', '::1', 'localhost'].includes(bind);
			// Non-loopback binds default to allowlist to reduce key-exfiltration risk.
			return loopback ? 'trusted' : 'allowlist';
		})(),
		credentialedRepositories: overrides.credentialedRepositories ?? envList('ORBIT_RUNNER_CREDENTIALED_REPOSITORIES'),
		workspaceRetentionDays: overrides.workspaceRetentionDays
			?? envInt('ORBIT_RUNNER_WORKSPACE_RETENTION_DAYS', 7),
		trustedProxy: overrides.trustedProxy
			?? env('ORBIT_RUNNER_TRUSTED_PROXY', 'false') === 'true',
	});

	if (!env('ORBIT_RUNNER_MASTER_KEY') && !overrides.masterKey) {
		console.warn(
			'[orbit-runner] ORBIT_RUNNER_MASTER_KEY is unset — using auto-generated .master-key in the data dir. Set an explicit key for production.',
		);
	}

	mkdirSync(config.workspacesDir, { recursive: true });
	chmodSync(config.workspacesDir, 0o700);
	return config;
}
