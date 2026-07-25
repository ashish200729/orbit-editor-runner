import { describe, expect, it } from 'vitest';
import {
	canTransition,
	assertTransition,
	isTerminal,
	TASK_TRANSITIONS,
} from '../../src/tasks/transitions.js';
import type { TaskState } from '../../src/protocol/index.js';

describe('task state machine', () => {
	it('allows the happy path', () => {
		const path: TaskState[] = [
			'CREATED',
			'QUEUED',
			'ASSIGNED',
			'PROVISIONING',
			'PREPARING_WORKSPACE',
			'RUNNING',
			'VERIFYING',
			'FINALIZING',
			'COMPLETED',
		];
		for (let i = 0; i < path.length - 1; i++) {
			expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
		}
	});

	it('allows RUNNING ↔ WAITING_FOR_APPROVAL', () => {
		expect(canTransition('RUNNING', 'WAITING_FOR_APPROVAL')).toBe(true);
		expect(canTransition('WAITING_FOR_APPROVAL', 'RUNNING')).toBe(true);
	});

	it('rejects illegal transitions', () => {
		expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
		expect(canTransition('CREATED', 'RUNNING')).toBe(false);
		expect(() => assertTransition('FAILED', 'QUEUED')).toThrow(/Invalid task transition/);
	});

	it('marks terminal states', () => {
		for (const s of ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LOST'] as TaskState[]) {
			expect(isTerminal(s)).toBe(true);
			expect(TASK_TRANSITIONS[s]).toEqual([]);
		}
	});
});
