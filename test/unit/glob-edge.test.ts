import { describe, expect, it } from 'vitest';
import { expandGlobBraces, matchGlob, normalizeGlobPattern } from '../../src/tools/glob.js';

describe('glob edge cases', () => {
	it('normalizes empty patterns to a recursive match-all', () => {
		expect(normalizeGlobPattern('')).toBe('**/*');
		expect(normalizeGlobPattern('   ')).toBe('**/*');
	});

	it('leaves slash-bearing patterns anchored', () => {
		expect(normalizeGlobPattern('src/*.ts')).toBe('src/*.ts');
		expect(normalizeGlobPattern('**/x.ts')).toBe('**/x.ts');
	});

	it('expands nested brace groups', () => {
		expect(expandGlobBraces('a.{js,ts}').sort()).toEqual(['a.js', 'a.ts']);
		// two groups expand combinatorially
		const out = expandGlobBraces('{a,b}.{js,ts}').sort();
		expect(out).toEqual(['a.js', 'a.ts', 'b.js', 'b.ts']);
	});

	it('returns the original pattern when there are no braces', () => {
		expect(expandGlobBraces('src/index.ts')).toEqual(['src/index.ts']);
	});

	it('single-star does not cross directory boundaries (relative-path anchored pattern)', () => {
		// Slash-bearing patterns are anchored; fileTools matches them against workspace-relative paths.
		expect(matchGlob('src/a.ts', 'src/*.ts')).toBe(true);
		expect(matchGlob('src/deep/a.ts', 'src/*.ts')).toBe(false);
	});

	it('double-star crosses directory boundaries', () => {
		expect(matchGlob('src/deep/nested/a.ts', 'src/**/*.ts')).toBe(true);
	});

	it('? matches exactly one non-slash character', () => {
		expect(matchGlob('/workspace/a.ts', 'a.t?')).toBe(true);
		expect(matchGlob('/workspace/a.tss', 'a.t?')).toBe(false);
	});

	it('normalizes backslash paths (windows style) before matching', () => {
		expect(matchGlob('C:\\proj\\src\\a.ts', '**/*.ts')).toBe(true);
	});

	it('treats regex-special filename chars literally', () => {
		expect(matchGlob('/workspace/a+b(1).ts', 'a+b(1).ts')).toBe(true);
		expect(matchGlob('/workspace/axb.ts', 'a+b(1).ts')).toBe(false);
	});

	it('matches basename-only when the pattern has no slash', () => {
		expect(matchGlob('/workspace/deep/dir/config.json', 'config.json')).toBe(true);
	});
});
