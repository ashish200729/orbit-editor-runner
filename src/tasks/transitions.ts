import type { TaskState } from '../protocol/index.js';

/** Allowed state transitions for the task lifecycle state machine. */
export const TASK_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
	CREATED: ['QUEUED', 'CANCELLED', 'FAILED'],
	QUEUED: ['ASSIGNED', 'CANCELLING', 'CANCELLED', 'FAILED'],
	ASSIGNED: ['PROVISIONING', 'CANCELLING', 'CANCELLED', 'FAILED', 'TIMED_OUT', 'LOST'],
	PROVISIONING: ['PREPARING_WORKSPACE', 'CANCELLING', 'FAILED', 'TIMED_OUT', 'LOST'],
	PREPARING_WORKSPACE: ['RUNNING', 'CANCELLING', 'FAILED', 'TIMED_OUT', 'LOST'],
	RUNNING: [
		'WAITING_FOR_APPROVAL',
		'VERIFYING',
		'FINALIZING',
		'CANCELLING',
		'FAILED',
		'TIMED_OUT',
		'LOST',
	],
	WAITING_FOR_APPROVAL: ['RUNNING', 'CANCELLING', 'FAILED', 'TIMED_OUT', 'CANCELLED'],
	VERIFYING: ['FINALIZING', 'FAILED', 'CANCELLING'],
	FINALIZING: ['COMPLETED', 'FAILED'],
	COMPLETED: [],
	FAILED: [],
	CANCELLING: ['CANCELLED', 'FAILED'],
	CANCELLED: [],
	TIMED_OUT: [],
	LOST: [],
};

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set([
	'COMPLETED',
	'FAILED',
	'CANCELLED',
	'TIMED_OUT',
	'LOST',
]);

export function canTransition(from: TaskState, to: TaskState): boolean {
	if (from === to) return false;
	return (TASK_TRANSITIONS[from] ?? []).includes(to);
}

export function assertTransition(from: TaskState, to: TaskState): void {
	if (!canTransition(from, to)) {
		throw new Error(`Invalid task transition: ${from} → ${to}`);
	}
}

export function isTerminal(state: TaskState): boolean {
	return TERMINAL_STATES.has(state);
}
