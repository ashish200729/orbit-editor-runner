import { describe, expect, it } from 'vitest';
import { MAX_QUEUE_REQUEUES, queueBackoffDelay } from '../../src/tasks/backoff.js';

describe('queue backoff schedule', () => {
	it('grows exponentially and caps at 30s base', () => {
		// With zero jitter, delay equals the pure base schedule.
		// base = 1000 * 2^min(attempt,5), capped at 30s.
		const zero = () => 0;
		const delays = [1, 2, 3, 4, 5, 6].map(n => queueBackoffDelay(n, zero).delay);
		expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
	});

	it('adds up to 20% jitter on top of the base', () => {
		const half = () => 0.5;
		const { delay, overloaded } = queueBackoffDelay(3, half);
		expect(overloaded).toBe(false);
		// base = 8_000; jitterMax = max(250, 1600) = 1600; jitter = floor(0.5 * 1600) = 800
		expect(delay).toBe(8_800);
	});

	it('keeps the jitter floor at 250ms for small bases', () => {
		const full = () => 0.999;
		const { delay, overloaded } = queueBackoffDelay(1, full);
		expect(overloaded).toBe(false);
		// base = 2_000; jitterMax = max(250, 400) = 400; jitter = floor(0.999 * 400) = 399
		expect(delay).toBe(2_399);
	});

	it('marks the task overloaded once the requeue cap is exceeded', () => {
		const { delay, overloaded } = queueBackoffDelay(MAX_QUEUE_REQUEUES + 1, () => 0);
		expect(overloaded).toBe(true);
		expect(delay).toBe(0);
	});

	it('does not mark overloaded at exactly the cap', () => {
		const { overloaded } = queueBackoffDelay(MAX_QUEUE_REQUEUES, () => 0);
		expect(overloaded).toBe(false);
	});

	it('never returns a negative or NaN delay for valid attempts', () => {
		for (let attempt = 1; attempt <= MAX_QUEUE_REQUEUES; attempt++) {
			const { delay, overloaded } = queueBackoffDelay(attempt, () => 0);
			expect(overloaded).toBe(false);
			expect(Number.isFinite(delay)).toBe(true);
			expect(delay).toBeGreaterThanOrEqual(2_000);
			expect(delay).toBeLessThanOrEqual(30_000);
		}
	});
});
