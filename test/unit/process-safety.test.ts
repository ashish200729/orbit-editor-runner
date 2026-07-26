import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	describeShutdown,
	installProcessSafetyNets,
	ShutdownJournal,
	summarizeError,
} from '../../src/util/processSafety.js';

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'orbit-safety-'));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('ShutdownJournal', () => {
	it('reports unknown when no journal exists', () => {
		const journal = new ShutdownJournal(dir);
		expect(journal.consume().reason).toBe('unknown');
	});

	it('round-trips a clean shutdown and consumes it once', () => {
		const journal = new ShutdownJournal(dir);
		journal.write({ reason: 'clean' });
		expect(journal.consume().reason).toBe('clean');
		// Consuming removes the record so the next boot does not reuse it.
		expect(journal.consume().reason).toBe('unknown');
	});

	it('preserves the crash error and source', () => {
		const journal = new ShutdownJournal(dir);
		journal.write({ reason: 'crash', error: 'boom', source: 'uncaughtException' });
		const record = journal.consume();
		expect(record.reason).toBe('crash');
		expect(record.error).toBe('boom');
		expect(record.source).toBe('uncaughtException');
	});

	it('treats a corrupt journal as unknown rather than throwing', () => {
		writeFileSync(join(dir, '.last-shutdown.json'), '{not json');
		expect(new ShutdownJournal(dir).consume().reason).toBe('unknown');
	});

	it('removes the journal file after consuming', () => {
		const journal = new ShutdownJournal(dir);
		journal.write({ reason: 'clean' });
		expect(existsSync(join(dir, '.last-shutdown.json'))).toBe(true);
		journal.consume();
		expect(existsSync(join(dir, '.last-shutdown.json'))).toBe(false);
	});
});

describe('describeShutdown', () => {
	it('distinguishes a clean restart from a crash and from a kill', () => {
		const clean = describeShutdown({ reason: 'clean', at: 0 });
		const crash = describeShutdown({ reason: 'crash', at: 0, error: 'ECONNRESET: socket hang up' });
		const unknown = describeShutdown({ reason: 'unknown', at: 0 });

		expect(clean).toContain('restarted');
		expect(crash).toContain('crashed');
		expect(crash).toContain('ECONNRESET');
		expect(unknown).toContain('out of memory');
		expect(new Set([clean, crash, unknown]).size).toBe(3);
	});
});

describe('summarizeError', () => {
	it('includes an error code when present', () => {
		const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
		expect(summarizeError(err)).toBe('ECONNRESET: socket hang up');
	});

	it('handles non-Error values', () => {
		expect(summarizeError('plain string')).toBe('plain string');
	});
});

describe('isRecoverableProcessError', () => {
	it('treats Docker socket faults as recoverable even without a Node code', async () => {
		const { isRecoverableProcessError } = await import('../../src/util/processSafety.js');
		const err = new Error('connect ENOENT /var/run/docker.sock');
		expect(isRecoverableProcessError(err)).toBe(true);
		expect(isRecoverableProcessError(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(true);
		expect(isRecoverableProcessError(new Error('syntax error in config'))).toBe(false);
	});
});

describe('installProcessSafetyNets', () => {
	it('swallows unhandled rejections instead of letting Node exit', () => {
		const journal = new ShutdownJournal(dir);
		const handle = installProcessSafetyNets({ journal, onFatal: () => undefined });
		try {
			// Emit directly rather than creating a real rejected promise, so the
			// assertion does not depend on microtask timing.
			process.emit('unhandledRejection', new Error('stray'), Promise.resolve());
			expect(handle.stats.unhandledRejections).toBe(1);
			expect(handle.stats.lastError).toContain('stray');
		} finally {
			handle.dispose();
		}
	});

	it('recovers from transient socket errors without exiting', () => {
		const journal = new ShutdownJournal(dir);
		const handle = installProcessSafetyNets({ journal, onFatal: () => undefined });
		try {
			process.emit('uncaughtException', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
			expect(handle.stats.recoveredExceptions).toBe(1);
			// A recovered error must not be recorded as a crash.
			expect(journal.consume().reason).toBe('unknown');
		} finally {
			handle.dispose();
		}
	});

	it('removes its listeners on dispose', () => {
		const journal = new ShutdownJournal(dir);
		const baseRejection = process.listenerCount('unhandledRejection');
		const baseException = process.listenerCount('uncaughtException');

		const handle = installProcessSafetyNets({ journal, onFatal: () => undefined });
		expect(process.listenerCount('unhandledRejection')).toBe(baseRejection + 1);
		expect(process.listenerCount('uncaughtException')).toBe(baseException + 1);

		handle.dispose();
		expect(process.listenerCount('unhandledRejection')).toBe(baseRejection);
		expect(process.listenerCount('uncaughtException')).toBe(baseException);
	});
});
