import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../../src/tasks/index.js';

const model = { provider: 'openAI', modelId: 'gpt-4o' };
const git = { provider: 'github' as const, repoUrl: 'https://github.com/example/repo.git', branch: 'main', commit: 'a'.repeat(40), shallow: true };

describe('TaskStore edge cases', () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function store(): TaskStore {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-tasks-edge-'));
		dirs.push(dir);
		return new TaskStore(dir, 60_000);
	}

	function toRunning(tasks: TaskStore, id: string): void {
		tasks.queue(id);
		tasks.assign(id);
		tasks.transition(id, 'PROVISIONING');
		tasks.transition(id, 'PREPARING_WORKSPACE');
		tasks.transition(id, 'RUNNING');
	}

	it('creates in CREATED with a generated uuid-ish id and empty lease', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		expect(t.state).toBe('CREATED');
		expect(t.leaseId).toBeNull();
		expect(t.fenceToken).toBe(0);
		expect(tasks.get(t.taskId)?.prompt).toBe('hi');
	});

	it('returns null for a missing task', () => {
		const tasks = store();
		expect(tasks.get('nope')).toBeNull();
	});

	it('throws on an illegal transition', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		expect(() => tasks.transition(t.taskId, 'RUNNING')).toThrow(/Invalid task transition/);
	});

	it('throws when transitioning a non-existent task', () => {
		const tasks = store();
		expect(() => tasks.transition('ghost', 'QUEUED')).toThrow(/not found/i);
	});

	it('increments the fence token on each fresh assignment', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		const first = tasks.assign(t.taskId);
		expect(first.fenceToken).toBe(1);
	});

	it('renews a lease with the correct lease id + fence token', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		const assigned = tasks.assign(t.taskId);
		const renewed = tasks.renewLease(t.taskId, assigned.leaseId!, assigned.fenceToken);
		expect(renewed.leaseId).toBe(assigned.leaseId);
		expect(renewed.expiresAt).toBeGreaterThan(Date.now() - 1);
	});

	it('rejects lease renew with a mismatched lease id or fence token', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		const assigned = tasks.assign(t.taskId);
		expect(() => tasks.renewLease(t.taskId, 'wrong-lease', assigned.fenceToken)).toThrow(/Lease mismatch/);
		expect(() => tasks.renewLease(t.taskId, assigned.leaseId!, assigned.fenceToken + 99)).toThrow(/Fence token mismatch/);
	});

	it('rejects lease renew once the task is terminal', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		const assigned = tasks.assign(t.taskId);
		tasks.transition(t.taskId, 'FAILED', 'boom');
		expect(() => tasks.renewLease(t.taskId, assigned.leaseId!, assigned.fenceToken)).toThrow(/terminal/i);
	});

	it('cancel on an already-terminal task is a no-op returning the same state', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		tasks.transition(t.taskId, 'FAILED', 'x');
		const res = tasks.cancel(t.taskId, 'late cancel');
		expect(res.state).toBe('FAILED');
	});

	it('cancel from QUEUED goes straight to CANCELLED', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(t.taskId);
		expect(tasks.cancel(t.taskId).state).toBe('CANCELLED');
	});

	it('records the reason as the error when cancelling', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		toRunning(tasks, t.taskId);
		tasks.cancel(t.taskId, 'user aborted');
		expect(tasks.get(t.taskId)?.error).toBe('user aborted');
	});

	it('stores container id and workspace path', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git });
		tasks.setContainer(t.taskId, 'container-abc');
		tasks.setWorkspace(t.taskId, '/data/workspaces/x');
		const got = tasks.get(t.taskId)!;
		expect(got.containerId).toBe('container-abc');
		expect(got.workspacePath).toBe('/data/workspaces/x');
	});

	it('lists newest-first and honors the limit', () => {
		const tasks = store();
		const a = tasks.create({ prompt: 'a', model, git });
		const b = tasks.create({ prompt: 'b', model, git });
		const list = tasks.list(10);
		expect(list[0]!.taskId).toBe(b.taskId);
		expect(list[1]!.taskId).toBe(a.taskId);
		expect(tasks.list(1)).toHaveLength(1);
	});

	it('listActive excludes terminal tasks', () => {
		const tasks = store();
		const active = tasks.create({ prompt: 'active', model, git });
		const done = tasks.create({ prompt: 'done', model, git });
		tasks.queue(active.taskId);
		tasks.queue(done.taskId);
		tasks.transition(done.taskId, 'CANCELLED');
		const ids = tasks.listActive().map((t) => t.taskId);
		expect(ids).toContain(active.taskId);
		expect(ids).not.toContain(done.taskId);
	});

	it('emergencyStopAll cancels every active task and reports the count', () => {
		const tasks = store();
		for (let i = 0; i < 3; i++) {
			const t = tasks.create({ prompt: `t${i}`, model, git });
			tasks.queue(t.taskId);
		}
		expect(tasks.emergencyStopAll('shutdown')).toBe(3);
		expect(tasks.listActive()).toHaveLength(0);
	});

	it('round-trips metadata as JSON', () => {
		const tasks = store();
		const t = tasks.create({ prompt: 'hi', model, git, metadata: { foo: 'bar', n: 42 } });
		expect(tasks.get(t.taskId)?.metadata).toEqual({ foo: 'bar', n: 42 });
	});
});
