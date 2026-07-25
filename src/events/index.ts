import Database from 'better-sqlite3';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { redactObject } from '../crypto/index.js';

export interface TaskEvent {
	taskId: string;
	seq: number;
	kind: string;
	data: unknown;
	ts: number;
}

export class EventLog {
	private db: Database.Database;
	private readonly extraSecretsByTask = new Map<string, string[]>();
	private readonly appendListeners = new Set<(event: TaskEvent) => void>();

	constructor(dataDir: string) {
		const dbPath = join(dataDir, 'events.sqlite');
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS events (
				task_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				kind TEXT NOT NULL,
				data_json TEXT NOT NULL,
				ts INTEGER NOT NULL,
				PRIMARY KEY (task_id, seq)
			);
			CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
		`);
	}

	setExtraSecrets(taskId: string, secrets: string[]): void {
		this.extraSecretsByTask.set(taskId, secrets.filter((s) => s.length >= 4));
	}

	clearExtraSecrets(taskId: string): void {
		this.extraSecretsByTask.delete(taskId);
	}

	append(taskId: string, kind: string, data: unknown): TaskEvent {
		const last = this.db
			.prepare('SELECT MAX(seq) AS m FROM events WHERE task_id = ?')
			.get(taskId) as { m: number | null };
		const seq = (last.m ?? -1) + 1;
		const ts = Date.now();
		const safe = redactObject(data, this.extraSecretsByTask.get(taskId) ?? []);
		this.db
			.prepare(
				'INSERT INTO events (task_id, seq, kind, data_json, ts) VALUES (?, ?, ?, ?, ?)',
			)
			.run(taskId, seq, kind, JSON.stringify(safe), ts);
		const event = { taskId, seq, kind, data: safe, ts };
		for (const listener of this.appendListeners) {
			listener(event);
		}
		return event;
	}

	/** Observe events after they are committed, so live delivery and replay share one source. */
	onDidAppend(listener: (event: TaskEvent) => void): () => void {
		this.appendListeners.add(listener);
		return () => this.appendListeners.delete(listener);
	}

	/** Replay events with seq >= fromSeq (inclusive next-sequence cursor). */
	replay(taskId: string, fromSeq: number, limit = 1000): TaskEvent[] {
		const rows = this.db
			.prepare(
				`SELECT task_id, seq, kind, data_json, ts FROM events
				 WHERE task_id = ? AND seq >= ?
				 ORDER BY seq ASC LIMIT ?`,
			)
			.all(taskId, fromSeq, limit) as Array<{
			task_id: string;
			seq: number;
			kind: string;
			data_json: string;
			ts: number;
		}>;
		return rows.map((r) => ({
			taskId: r.task_id,
			seq: r.seq,
			kind: r.kind,
			data: JSON.parse(r.data_json),
			ts: r.ts,
		}));
	}

	latestSeq(taskId: string): number {
		const row = this.db
			.prepare('SELECT MAX(seq) AS m FROM events WHERE task_id = ?')
			.get(taskId) as { m: number | null };
		return row.m ?? -1;
	}

	latestOfKind(taskId: string, kind: string): TaskEvent | undefined {
		const row = this.db.prepare(
			`SELECT task_id, seq, kind, data_json, ts FROM events
			 WHERE task_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1`,
		).get(taskId, kind) as { task_id: string; seq: number; kind: string; data_json: string; ts: number } | undefined;
		return row ? { taskId: row.task_id, seq: row.seq, kind: row.kind, data: JSON.parse(row.data_json), ts: row.ts } : undefined;
	}

	close(): void {
		this.db.close();
	}
}
