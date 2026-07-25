import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../../src/tasks/index.js';

const model = { provider: 'openai', modelId: 'gpt-4o' };
const git = { repoUrl: 'https://github.com/example/repo.git', branch: 'main', commit: 'abc', shallow: true };

describe('TaskStore assign / cancel', () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function store(): TaskStore {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-tasks-'));
		dirs.push(dir);
		return new TaskStore(dir);
	}

	it('assign is idempotent after the first lease (task.accept vs auto-start)', () => {
		const tasks = store();
		const created = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(created.taskId);
		const first = tasks.assign(created.taskId);
		expect(first.state).toBe('ASSIGNED');
		expect(first.leaseId).toBeTruthy();

		const second = tasks.assign(created.taskId);
		expect(second.leaseId).toBe(first.leaseId);
		expect(second.fenceToken).toBe(first.fenceToken);
		expect(second.state).toBe('ASSIGNED');
	});

	it('assign returns existing lease when already past ASSIGNED', () => {
		const tasks = store();
		const created = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(created.taskId);
		const assigned = tasks.assign(created.taskId);
		tasks.transition(created.taskId, 'PROVISIONING');
		const again = tasks.assign(created.taskId);
		expect(again.state).toBe('PROVISIONING');
		expect(again.leaseId).toBe(assigned.leaseId);
	});

	it('cancel from WAITING_FOR_APPROVAL goes directly to CANCELLED', () => {
		const tasks = store();
		const created = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(created.taskId);
		tasks.assign(created.taskId);
		tasks.transition(created.taskId, 'PROVISIONING');
		tasks.transition(created.taskId, 'PREPARING_WORKSPACE');
		tasks.transition(created.taskId, 'RUNNING');
		tasks.transition(created.taskId, 'WAITING_FOR_APPROVAL');
		const cancelled = tasks.cancel(created.taskId, 'cancelled');
		expect(cancelled.state).toBe('CANCELLED');
	});

	it('cancel from RUNNING passes through CANCELLING', () => {
		const tasks = store();
		const created = tasks.create({ prompt: 'hi', model, git });
		tasks.queue(created.taskId);
		tasks.assign(created.taskId);
		tasks.transition(created.taskId, 'PROVISIONING');
		tasks.transition(created.taskId, 'PREPARING_WORKSPACE');
		tasks.transition(created.taskId, 'RUNNING');
		const cancelled = tasks.cancel(created.taskId, 'cancelled');
		expect(cancelled.state).toBe('CANCELLED');
	});
});
