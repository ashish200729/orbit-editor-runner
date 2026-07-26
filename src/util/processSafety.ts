import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Why the previous runner process stopped. Persisted across restarts so the
 * next boot can explain what happened to tasks that were still in flight,
 * instead of blaming a generic "restart".
 */
export type ShutdownReason = 'clean' | 'crash' | 'unknown';

export interface ShutdownRecord {
	reason: ShutdownReason;
	at: number;
	/** Present for `crash`: the error that took the process down. */
	error?: string;
	/** Present for `crash`: which handler fired. */
	source?: 'uncaughtException' | 'unhandledRejection' | 'startup';
}

const JOURNAL_FILE = '.last-shutdown.json';

/**
 * Records how this process exited. A missing journal on the next boot means the
 * process was killed without a chance to write — OOM killer, `kill -9`, host
 * reset — which is diagnostically distinct from a crash we caught.
 */
export class ShutdownJournal {
	private readonly path: string;

	constructor(dataDir: string) {
		this.path = join(dataDir, JOURNAL_FILE);
	}

	/** Reads and consumes the previous record. Returns `unknown` when absent. */
	consume(): ShutdownRecord {
		let record: ShutdownRecord = { reason: 'unknown', at: Date.now() };
		try {
			if (existsSync(this.path)) {
				const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ShutdownRecord>;
				if (parsed && (parsed.reason === 'clean' || parsed.reason === 'crash')) {
					record = {
						reason: parsed.reason,
						at: typeof parsed.at === 'number' ? parsed.at : Date.now(),
						error: typeof parsed.error === 'string' ? parsed.error : undefined,
						source: parsed.source,
					};
				}
			}
		} catch {
			// A corrupt journal is not worth failing a boot over.
		}
		try {
			rmSync(this.path, { force: true });
		} catch {
			// Best effort; a stale journal only affects the next message.
		}
		return record;
	}

	write(record: Omit<ShutdownRecord, 'at'>): void {
		try {
			writeFileSync(
				this.path,
				JSON.stringify({ ...record, at: Date.now() }),
				{ mode: 0o600 },
			);
		} catch {
			// Never let journalling block shutdown.
		}
	}
}

/** Human-readable explanation of a previous stop, for task recovery messages. */
export function describeShutdown(record: ShutdownRecord): string {
	switch (record.reason) {
		case 'clean':
			return 'The runner was restarted while this task was running.';
		case 'crash':
			return record.error
				? `The runner crashed while this task was running (${record.error}).`
				: 'The runner crashed while this task was running.';
		default:
			return 'The runner stopped unexpectedly while this task was running — it was most likely killed by the host (out of memory) or terminated without a chance to shut down.';
	}
}

/**
 * Transient I/O failures that must never take the daemon down. A self-hosted
 * runner holds long-lived sockets to editors and to the Docker API; peers
 * disappearing is routine, not a reason to lose every running task.
 */
const RECOVERABLE_ERROR_CODES = new Set([
	'ECONNRESET',
	'ECONNABORTED',
	'EPIPE',
	'ENOTCONN',
	'ETIMEDOUT',
	'EHOSTUNREACH',
	'ENETUNREACH',
	// Docker socket disappearing/reappearing on the host must not kill every
	// in-flight task. Fail the affected Docker call; keep the daemon up.
	'ENOENT',
	'EACCES',
	'EPERM',
	'EIO',
	'ERR_STREAM_DESTROYED',
	'ERR_STREAM_WRITE_AFTER_END',
	'ERR_SOCKET_CONNECTION_TIMEOUT',
	'ERR_SOCKET_DTLS_INVALID_STATE',
]);

/**
 * True when an exception is a transient I/O / Docker-socket fault that must
 * never take the daemon down. Exported so isolator callers can share the rule.
 */
export function isRecoverableProcessError(err: unknown): boolean {
	const code = errorCode(err);
	if (code && RECOVERABLE_ERROR_CODES.has(code)) return true;
	const message = err instanceof Error ? err.message : String(err);
	// dockerode often wraps sock failures without a Node `code`.
	return /docker|ECONNREFUSED|socket hang up|connect ENOENT|\/var\/run\/docker\.sock/i.test(message)
		&& /ECONN|ENOENT|EACCES|EPERM|hang up|EPIPE|refused|not running|cannot connect/i.test(message);
}

function errorCode(err: unknown): string | undefined {
	if (typeof err === 'object' && err !== null && 'code' in err) {
		const code = (err as { code?: unknown }).code;
		if (typeof code === 'string') return code;
	}
	return undefined;
}

export function formatError(err: unknown): string {
	if (err instanceof Error) {
		return err.stack ?? `${err.name}: ${err.message}`;
	}
	return String(err);
}

/** One-line form suitable for persisting and showing to a user. */
export function summarizeError(err: unknown): string {
	if (err instanceof Error) {
		const code = errorCode(err);
		return code ? `${code}: ${err.message}` : err.message;
	}
	return String(err);
}

export interface ProcessSafetyStats {
	unhandledRejections: number;
	recoveredExceptions: number;
	lastError?: string;
	lastErrorAt?: number;
}

export interface ProcessSafetyOptions {
	journal: ShutdownJournal;
	/** Invoked once for an unrecoverable fault, to drain before the process exits. */
	onFatal: (summary: string) => Promise<void> | void;
	/** Milliseconds allowed for `onFatal` to drain before a hard exit. */
	drainTimeoutMs?: number;
}

export interface ProcessSafetyHandle {
	readonly stats: ProcessSafetyStats;
	dispose(): void;
}

/**
 * Installs process-level fault handlers.
 *
 * Node terminates on an unhandled rejection by default, so a single stray
 * promise anywhere in the daemon would kill every in-flight task. Rejections
 * are therefore logged and swallowed; genuinely unrecoverable exceptions still
 * exit, but only after `onFatal` gets a chance to persist state and stop
 * containers, and only after recording *why* in the shutdown journal.
 */
export function installProcessSafetyNets(opts: ProcessSafetyOptions): ProcessSafetyHandle {
	const stats: ProcessSafetyStats = { unhandledRejections: 0, recoveredExceptions: 0 };
	let fatalInProgress = false;

	const note = (err: unknown): void => {
		stats.lastError = summarizeError(err);
		stats.lastErrorAt = Date.now();
	};

	const onUnhandledRejection = (reason: unknown): void => {
		stats.unhandledRejections++;
		note(reason);
		console.error(
			`[orbit-runner] unhandled promise rejection (task execution continues): ${formatError(reason)}`,
		);
	};

	const onUncaughtException = (err: unknown): void => {
		note(err);
		if (isRecoverableProcessError(err)) {
			stats.recoveredExceptions++;
			const code = errorCode(err) ?? 'io';
			console.error(
				`[orbit-runner] recovered from transient ${code} (task execution continues): ${summarizeError(err)}`,
			);
			return;
		}

		if (fatalInProgress) return;
		fatalInProgress = true;
		const summary = summarizeError(err);
		console.error(`[orbit-runner] fatal uncaught exception: ${formatError(err)}`);
		opts.journal.write({ reason: 'crash', error: summary, source: 'uncaughtException' });

		const hardExit = setTimeout(() => process.exit(1), opts.drainTimeoutMs ?? 10_000);
		hardExit.unref?.();
		void (async () => {
			try {
				await opts.onFatal(summary);
			} catch (drainErr) {
				console.error(`[orbit-runner] shutdown after fatal error failed: ${summarizeError(drainErr)}`);
			} finally {
				clearTimeout(hardExit);
				process.exit(1);
			}
		})();
	};

	process.on('unhandledRejection', onUnhandledRejection);
	process.on('uncaughtException', onUncaughtException);

	return {
		stats,
		dispose(): void {
			process.off('unhandledRejection', onUnhandledRejection);
			process.off('uncaughtException', onUncaughtException);
		},
	};
}
