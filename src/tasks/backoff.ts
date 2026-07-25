/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Orbit Editor. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

/** Hard cap on consecutive requeues before a queued task is failed as overloaded. */
export const MAX_QUEUE_REQUEUES = 60;

/** Maximum base delay (ms) for the exponential backoff schedule. */
const MAX_BACKOFF_MS = 30_000;

/**
 * Pure exponential-backoff delay for a queued task requeue attempt.
 *
 * Schedule: 1s, 2s, 4s, 8s, 16s, 30s (capped), with up to 20% jitter added on top.
 * Returns `{ delay, overloaded }` where `overloaded` means the caller should fail
 * the task instead of scheduling another retry.
 *
 * @param attempt 1-based attempt number (number of times this task has been requeued).
 * @param jitter  Pseudorandom value in [0,1); defaults to Math.random(). Injected for tests.
 */
export function queueBackoffDelay(
	attempt: number,
	jitter: () => number = Math.random,
): { delay: number; overloaded: boolean } {
	if (attempt > MAX_QUEUE_REQUEUES) {
		return { delay: 0, overloaded: true };
	}
	const base = Math.min(MAX_BACKOFF_MS, 1_000 * (2 ** Math.min(attempt, 5)));
	const jitterMax = Math.max(250, base * 0.2);
	const delay = base + Math.floor(jitter() * jitterMax);
	return { delay, overloaded: false };
}
