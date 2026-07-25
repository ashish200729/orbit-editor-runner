import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog } from '../../src/events/index.js';

describe('durable task events', () => {
	it('uses an inclusive replay cursor and task-scoped secret redaction', () => {
		const dir = mkdtempSync(join(tmpdir(), 'orbit-events-'));
		try {
			const log = new EventLog(dir);
			log.setExtraSecrets('task-a', ['secret-for-a']);
			log.setExtraSecrets('task-b', ['secret-for-b']);
			log.append('task-a', 'message', { text: 'secret-for-a secret-for-b' });
			log.append('task-a', 'message', { text: 'second' });
			expect(log.replay('task-a', 1).map(event => event.seq)).toEqual([1]);
			expect(JSON.stringify(log.replay('task-a', 0)[0]?.data)).not.toContain('secret-for-a');
			expect(JSON.stringify(log.replay('task-a', 0)[0]?.data)).toContain('secret-for-b');
			log.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
