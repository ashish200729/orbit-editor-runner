#!/usr/bin/env node
import { loadConfig } from './config.js';
import { startDaemon, type RunnerDaemon } from './index.js';
import { installProcessSafetyNets, ShutdownJournal, summarizeError } from './util/processSafety.js';

function printHelp(): void {
	console.log(`orbit-runner — self-hosted remote agent runner for Orbit Editor

Usage:
  orbit-runner start          Start the runner daemon (dashboard + WebSocket)
  orbit-runner version        Print version
  orbit-runner help           Show this help

Environment: see .env.example

UI label: Local | Self-hosted Runner
Protocol: orbit-runner-protocol/1
`);
}

async function main(): Promise<void> {
	const cmd = process.argv[2] ?? 'start';
	switch (cmd) {
		case 'help':
		case '--help':
		case '-h':
			printHelp();
			return;
		case 'version':
		case '--version':
		case '-v':
			console.log('0.1.0');
			return;
		case 'start': {
			const config = loadConfig();
			const journal = new ShutdownJournal(config.dataDir);

			// Installed before the daemon boots so a startup fault is recorded too.
			let daemon: RunnerDaemon | null = null;
			installProcessSafetyNets({
				journal,
				onFatal: async () => {
					await daemon?.stop({ recordShutdown: false, cause: 'crash' });
				},
			});

			try {
				daemon = await startDaemon(config, journal);
			} catch (err) {
				journal.write({ reason: 'crash', error: summarizeError(err), source: 'startup' });
				throw err;
			}

			const activeDaemon = daemon;
			let shuttingDown = false;
			const shutdown = async (signal: string) => {
				if (shuttingDown) return;
				shuttingDown = true;
				console.log(`\n[orbit-runner] shutting down (${signal})…`);
				console.log(
					'[orbit-runner] Tip: `docker compose up --build` and `docker stop` send this signal and end in-flight tasks. Prefer `docker compose up -d` without rebuild while tasks are running.',
				);
				try {
					await activeDaemon.stop({ cause: 'signal' });
				} catch (err) {
					console.error(`[orbit-runner] shutdown error: ${summarizeError(err)}`);
				}
				process.exit(0);
			};
			process.on('SIGINT', () => void shutdown('SIGINT'));
			process.on('SIGTERM', () => void shutdown('SIGTERM'));
			return;
		}
		default:
			console.error(`Unknown command: ${cmd}`);
			printHelp();
			process.exit(1);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
