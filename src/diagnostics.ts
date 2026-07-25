import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerConfig } from './config.js';

export interface DiagnosticsReport {
	runnerId: string;
	version: string;
	dataDir: string;
	dataDirWritable: boolean;
	workspacesDir: string;
	workspacesHostDir: string;
	dockerHost?: string;
	nodeVersion: string;
	platform: string;
	arch: string;
	pid: number;
	memoryRssMb: number;
	files: Record<string, boolean>;
}

export function collectDiagnostics(config: RunnerConfig): DiagnosticsReport {
	const mem = process.memoryUsage();
	return {
		runnerId: config.runnerId,
		version: config.runnerVersion,
		dataDir: config.dataDir,
		dataDirWritable: isWritable(config.dataDir),
		workspacesDir: config.workspacesDir,
		workspacesHostDir: config.workspacesHostDir,
		dockerHost: config.dockerHost,
		nodeVersion: process.version,
		platform: process.platform,
		arch: process.arch,
		pid: process.pid,
		memoryRssMb: Math.round(mem.rss / 1024 / 1024),
		files: {
			'auth.sqlite': existsSync(join(config.dataDir, 'auth.sqlite')),
			'tasks.sqlite': existsSync(join(config.dataDir, 'tasks.sqlite')),
			'events.sqlite': existsSync(join(config.dataDir, 'events.sqlite')),
			'secrets.sqlite': existsSync(join(config.dataDir, 'secrets.sqlite')),
			'providers.sqlite': existsSync(join(config.dataDir, 'providers.sqlite')),
		},
	};
}

function isWritable(dir: string): boolean {
	try {
		const s = statSync(dir);
		return s.isDirectory();
	} catch {
		return false;
	}
}
