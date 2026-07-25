#!/usr/bin/env node
import { loadConfig } from './config.js';
import { startDaemon } from './index.js';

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
			const daemon = await startDaemon(config);
			const shutdown = async () => {
				console.log('\n[orbit-runner] shutting down…');
				await daemon.stop();
				process.exit(0);
			};
			process.on('SIGINT', () => void shutdown());
			process.on('SIGTERM', () => void shutdown());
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
