import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('config', () => {
	it('loads with auto-generated secrets in a temp data dir', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-cfg-'));
		try {
			const cfg = loadConfig({
				dataDir: dir,
				workspacesDir: join(dir, 'workspaces'),
				bind: '127.0.0.1',
				httpPort: 17420,
				wsPort: 17421,
			});
			expect(cfg.runnerId.startsWith('runner_')).toBe(true);
			expect(cfg.masterKey.length).toBeGreaterThanOrEqual(16);
			expect(cfg.pairingTtlMs).toBe(10 * 60 * 1000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('treats blank MASTER_KEY / SESSION_SECRET env as unset', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-cfg-blank-'));
		const prevMaster = process.env.ORBIT_RUNNER_MASTER_KEY;
		const prevSession = process.env.ORBIT_RUNNER_SESSION_SECRET;
		try {
			process.env.ORBIT_RUNNER_MASTER_KEY = '';
			process.env.ORBIT_RUNNER_SESSION_SECRET = '   ';
			const cfg = loadConfig({
				dataDir: dir,
				workspacesDir: join(dir, 'workspaces'),
				bind: '127.0.0.1',
				httpPort: 17422,
				wsPort: 17423,
			});
			expect(cfg.masterKey.length).toBeGreaterThanOrEqual(16);
			expect(cfg.sessionSecret.length).toBeGreaterThanOrEqual(16);
		} finally {
			if (prevMaster === undefined) delete process.env.ORBIT_RUNNER_MASTER_KEY;
			else process.env.ORBIT_RUNNER_MASTER_KEY = prevMaster;
			if (prevSession === undefined) delete process.env.ORBIT_RUNNER_SESSION_SECRET;
			else process.env.ORBIT_RUNNER_SESSION_SECRET = prevSession;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('throws on non-numeric env ints', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-cfg-badint-'));
		const prev = process.env.ORBIT_RUNNER_WS_PORT;
		try {
			process.env.ORBIT_RUNNER_WS_PORT = 'typo';
			expect(() => loadConfig({
				dataDir: dir,
				workspacesDir: join(dir, 'workspaces'),
				bind: '127.0.0.1',
				httpPort: 17424,
			})).toThrow(/ORBIT_RUNNER_WS_PORT/);
		} finally {
			if (prev === undefined) delete process.env.ORBIT_RUNNER_WS_PORT;
			else process.env.ORBIT_RUNNER_WS_PORT = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
