import { describe, expect, it } from 'vitest';
import { expandGlobBraces, matchGlob, normalizeGlobPattern } from '../../src/tools/glob.js';
import { resolveToolHostPath } from '../../src/tools/paths.js';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('matchGlob', () => {
	it('auto-prepends **/ for patterns without a slash', () => {
		expect(normalizeGlobPattern('*.ts')).toBe('**/*.ts');
		expect(matchGlob('/workspace/src/a.ts', '*.ts')).toBe(true);
		expect(matchGlob('/workspace/src/a.ts', '**/*.ts')).toBe(true);
	});

	it('supports brace expansion', () => {
		expect(expandGlobBraces('**/*.{ts,tsx}')).toEqual(['**/*.ts', '**/*.tsx']);
		expect(matchGlob('/workspace/src/a.tsx', '**/*.{ts,tsx}')).toBe(true);
		expect(matchGlob('/workspace/src/a.js', '**/*.{ts,tsx}')).toBe(false);
	});

	it('matches basename-only patterns', () => {
		expect(matchGlob('/workspace/README.md', 'README.md')).toBe(true);
		expect(matchGlob('/workspace/docs/README.md', 'README.md')).toBe(true);
	});
});

describe('resolveToolHostPath', () => {
	it('resolves relative and container paths; rejects foreign host absolutes', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-runner-path-')));
		mkdirSync(join(root, 'src'));
		writeFileSync(join(root, 'src', 'index.ts'), 'export {}');
		writeFileSync(join(root, 'README.md'), '# hi');

		expect(resolveToolHostPath(root, '/workspace', 'README.md')).toBe(join(root, 'README.md'));
		expect(resolveToolHostPath(root, '/workspace', '/workspace/src/index.ts')).toBe(join(root, 'src', 'index.ts'));
		expect(() => resolveToolHostPath(root, '/workspace', '/Users/someone/elsewhere/src/index.ts'))
			.toThrow(/Absolute host paths outside the workspace/);
		expect(() => resolveToolHostPath(root, '/workspace', '.git/hooks/pre-commit'))
			.toThrow(/protected/i);
	});
});
