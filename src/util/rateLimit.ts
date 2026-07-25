/**
 * Sliding-window rate limiter shared by dashboard auth and WebSocket pairing.
 */
export function createRateLimiter(opts: {
	windowMs: number;
	maxAttempts: number;
}): {
	allow: (key: string) => boolean;
	reset: (key: string) => void;
} {
	const attempts = new Map<string, number[]>();
	return {
		allow(key: string): boolean {
			const cutoff = Date.now() - opts.windowMs;
			const recent = (attempts.get(key) ?? []).filter(ts => ts >= cutoff);
			if (recent.length >= opts.maxAttempts) {
				attempts.set(key, recent);
				return false;
			}
			recent.push(Date.now());
			attempts.set(key, recent);
			return true;
		},
		reset(key: string): void {
			attempts.delete(key);
		},
	};
}
