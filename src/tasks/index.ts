import Database from 'better-sqlite3';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { GitSpec, ModelSelection, TaskState } from '../protocol/index.js';
import { assertTransition, isTerminal } from './transitions.js';

export interface TaskRecord {
	taskId: string;
	state: TaskState;
	prompt: string;
	model: ModelSelection;
	git: GitSpec;
	leaseId: string | null;
	fenceToken: number;
	leaseExpiresAt: number | null;
	containerId: string | null;
	workspacePath: string | null;
	error: string | null;
	createdAt: number;
	updatedAt: number;
	deviceId: string | null;
	metadata: Record<string, unknown>;
}

export class TaskStore {
	private db: Database.Database;
	private leaseTtlMs: number;

	constructor(dataDir: string, leaseTtlMs = 60_000) {
		const dbPath = join(dataDir, 'tasks.sqlite');
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.leaseTtlMs = leaseTtlMs;
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS tasks (
				task_id TEXT PRIMARY KEY,
				state TEXT NOT NULL,
				prompt TEXT NOT NULL,
				model_json TEXT NOT NULL,
				git_json TEXT NOT NULL,
				lease_id TEXT,
				fence_token INTEGER NOT NULL DEFAULT 0,
				lease_expires_at INTEGER,
				container_id TEXT,
				workspace_path TEXT,
				error TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				device_id TEXT,
				metadata_json TEXT NOT NULL DEFAULT '{}'
			);
			CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
		`);
	}

	create(input: {
		taskId?: string;
		prompt: string;
		model: ModelSelection;
		git: GitSpec;
		deviceId?: string;
		metadata?: Record<string, unknown>;
	}): TaskRecord {
		const taskId = input.taskId ?? crypto.randomUUID();
		const now = Date.now();
		const record: TaskRecord = {
			taskId,
			state: 'CREATED',
			prompt: input.prompt,
			model: input.model,
			git: input.git,
			leaseId: null,
			fenceToken: 0,
			leaseExpiresAt: null,
			containerId: null,
			workspacePath: null,
			error: null,
			createdAt: now,
			updatedAt: now,
			deviceId: input.deviceId ?? null,
			metadata: input.metadata ?? {},
		};
		this.db
			.prepare(
				`INSERT INTO tasks (
					task_id, state, prompt, model_json, git_json, lease_id, fence_token,
					lease_expires_at, container_id, workspace_path, error, created_at, updated_at,
					device_id, metadata_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.taskId,
				record.state,
				record.prompt,
				JSON.stringify(record.model),
				JSON.stringify(record.git),
				record.leaseId,
				record.fenceToken,
				record.leaseExpiresAt,
				record.containerId,
				record.workspacePath,
				record.error,
				record.createdAt,
				record.updatedAt,
				record.deviceId,
				JSON.stringify(record.metadata),
			);
		return record;
	}

	get(taskId: string): TaskRecord | null {
		const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapRow(row) : null;
	}

	list(limit = 100): TaskRecord[] {
		// Secondary sort by rowid keeps ordering stable/deterministic when several
		// tasks share the same created_at millisecond (otherwise the dashboard list flickers).
		const rows = this.db
			.prepare('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?')
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapRow(r));
	}

	listActive(): TaskRecord[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM tasks WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED','TIMED_OUT','LOST')
				 ORDER BY created_at ASC, rowid ASC`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapRow(r));
	}

	transition(taskId: string, to: TaskState, reason?: string): TaskRecord {
		const task = this.get(taskId);
		if (!task) throw new Error(`Task not found: ${taskId}`);
		assertTransition(task.state, to);
		const now = Date.now();
		this.db
			.prepare(
				'UPDATE tasks SET state = ?, error = COALESCE(?, error), updated_at = ? WHERE task_id = ?',
			)
			.run(to, reason ?? null, now, taskId);
		return this.get(taskId)!;
	}

	queue(taskId: string): TaskRecord {
		return this.transition(taskId, 'QUEUED');
	}

	assign(taskId: string): TaskRecord {
		const existing = this.get(taskId);
		if (!existing) throw new Error(`Task not found: ${taskId}`);
		// Idempotent for task.accept racing auto-start: if we already hold a lease
		// (ASSIGNED or any later non-terminal state), return it instead of
		// attempting ASSIGNED → ASSIGNED.
		if (existing.leaseId && existing.leaseExpiresAt && existing.state !== 'QUEUED' && existing.state !== 'CREATED') {
			return existing;
		}
		const leaseId = `lease_${randomBytes(8).toString('hex')}`;
		const fenceToken = (existing.fenceToken ?? 0) + 1;
		const expiresAt = Date.now() + this.leaseTtlMs;
		this.transition(taskId, 'ASSIGNED');
		this.db
			.prepare(
				`UPDATE tasks SET lease_id = ?, fence_token = ?, lease_expires_at = ?, updated_at = ? WHERE task_id = ?`,
			)
			.run(leaseId, fenceToken, expiresAt, Date.now(), taskId);
		return this.get(taskId)!;
	}

	renewLease(
		taskId: string,
		leaseId: string,
		fenceToken: number,
	): { leaseId: string; fenceToken: number; expiresAt: number } {
		const task = this.get(taskId);
		if (!task) throw new Error(`Task not found: ${taskId}`);
		if (isTerminal(task.state)) throw new Error('Task is terminal');
		if (task.leaseId !== leaseId) throw new Error('Lease mismatch');
		if (task.fenceToken !== fenceToken) throw new Error('Fence token mismatch');
		const expiresAt = Date.now() + this.leaseTtlMs;
		this.db
			.prepare('UPDATE tasks SET lease_expires_at = ?, updated_at = ? WHERE task_id = ?')
			.run(expiresAt, Date.now(), taskId);
		return { leaseId, fenceToken, expiresAt };
	}

	setContainer(taskId: string, containerId: string | null): void {
		this.db
			.prepare('UPDATE tasks SET container_id = ?, updated_at = ? WHERE task_id = ?')
			.run(containerId, Date.now(), taskId);
	}

	setWorkspace(taskId: string, workspacePath: string): void {
		this.db
			.prepare('UPDATE tasks SET workspace_path = ?, updated_at = ? WHERE task_id = ?')
			.run(workspacePath, Date.now(), taskId);
	}

	cancel(taskId: string, reason?: string): TaskRecord {
		const task = this.get(taskId);
		if (!task) throw new Error(`Task not found: ${taskId}`);
		if (isTerminal(task.state)) return task;
		if (task.state === 'CANCELLING') {
			return this.transition(taskId, 'CANCELLED', reason);
		}
		if (canCancelDirect(task.state)) {
			return this.transition(taskId, 'CANCELLED', reason);
		}
		this.transition(taskId, 'CANCELLING', reason);
		return this.transition(taskId, 'CANCELLED', reason);
	}

	emergencyStopAll(reason = 'emergency stop'): number {
		const active = this.listActive();
		for (const t of active) {
			try {
				this.cancel(t.taskId, reason);
			} catch {
				// best-effort
			}
		}
		return active.length;
	}

	private mapRow(row: Record<string, unknown>): TaskRecord {
		return {
			taskId: row.task_id as string,
			state: row.state as TaskState,
			prompt: row.prompt as string,
			model: JSON.parse(row.model_json as string) as ModelSelection,
			git: JSON.parse(row.git_json as string) as GitSpec,
			leaseId: (row.lease_id as string | null) ?? null,
			fenceToken: row.fence_token as number,
			leaseExpiresAt: (row.lease_expires_at as number | null) ?? null,
			containerId: (row.container_id as string | null) ?? null,
			workspacePath: (row.workspace_path as string | null) ?? null,
			error: (row.error as string | null) ?? null,
			createdAt: row.created_at as number,
			updatedAt: row.updated_at as number,
			deviceId: (row.device_id as string | null) ?? null,
			metadata: JSON.parse((row.metadata_json as string) || '{}') as Record<
				string,
				unknown
			>,
		};
	}

	close(): void {
		this.db.close();
	}
}

function canCancelDirect(state: TaskState): boolean {
	return state === 'CREATED' || state === 'QUEUED' || state === 'WAITING_FOR_APPROVAL';
}

export { canTransition, assertTransition, isTerminal, TASK_TRANSITIONS } from './transitions.js';
