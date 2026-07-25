import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	extractToolPathArg,
	readWorkspaceFile,
	writeWorkspaceFile,
	strReplaceWorkspaceFile,
	grepWorkspaceFiles,
	globWorkspaceFiles,
} from '../../src/tools/fileTools.js';

const CR = '/workspace';

describe('fileTools edge cases', () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	function ws(): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-ft-edge-')));
		dirs.push(root);
		return root;
	}

	describe('extractToolPathArg', () => {
		it('reads nested uri objects ({ path } / { fsPath })', () => {
			expect(extractToolPathArg({ uri: { path: 'src/a.ts' } })).toBe('src/a.ts');
			expect(extractToolPathArg({ uri: { fsPath: 'src/b.ts' } })).toBe('src/b.ts');
		});
		it('throws when no recognizable path field is present', () => {
			expect(() => extractToolPathArg({ nonsense: 1 })).toThrow(/Missing file path/);
		});
		it('ignores blank strings', () => {
			expect(() => extractToolPathArg({ path: '   ' })).toThrow(/Missing file path/);
		});
	});

	describe('readWorkspaceFile', () => {
		it('returns a friendly error for a missing file', () => {
			const root = ws();
			const res = readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'nope.txt' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/File not found/);
		});

		it('reports empty files distinctly', () => {
			const root = ws();
			writeFileSync(join(root, 'empty.txt'), '');
			const res = readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'empty.txt' });
			expect(res.ok).toBe(true);
			if (res.ok) expect(res.output).toBe('File is empty.');
		});

		it('detects binary files with NUL bytes', () => {
			const root = ws();
			writeFileSync(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
			const res = readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'bin.dat' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/binary/);
		});

		it('honors offset and limit slicing', () => {
			const root = ws();
			writeFileSync(join(root, 'lines.txt'), Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n'));
			const res = readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'lines.txt', offset: 3, limit: 2 });
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.output).toContain('     3|line3');
				expect(res.output).toContain('     4|line4');
				expect(res.output).not.toContain('line5');
			}
		});

		it('supports negative offset (from end)', () => {
			const root = ws();
			writeFileSync(join(root, 'lines.txt'), Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n'));
			const res = readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'lines.txt', offset: -2 });
			expect(res.ok).toBe(true);
			if (res.ok) expect(res.output).toContain('line9');
		});

		it('refuses to read protected .git paths (throws)', () => {
			const root = ws();
			mkdirSync(join(root, '.git'));
			writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main');
			expect(() => readWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: '.git/HEAD' }))
				.toThrow(/protected/i);
		});
	});

	describe('writeWorkspaceFile', () => {
		it('creates parent directories and writes contents', () => {
			const root = ws();
			const res = writeWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'a/b/c.txt', contents: 'hello' });
			expect(res.ok).toBe(true);
			expect(readFileSync(join(root, 'a/b/c.txt'), 'utf8')).toBe('hello');
		});

		it('rejects contents over the size cap', () => {
			const root = ws();
			const big = 'x'.repeat(2 * 1024 * 1024 + 1);
			const res = writeWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'big.txt', contents: big });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/too large/);
		});

		it('rejects writes that escape the workspace (throws)', () => {
			const root = ws();
			expect(() => writeWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: '../escape.txt', contents: 'x' }))
				.toThrow(/escapes workspace/i);
		});
	});

	describe('strReplaceWorkspaceFile', () => {
		it('replaces a unique occurrence', () => {
			const root = ws();
			writeFileSync(join(root, 'f.txt'), 'foo bar baz');
			const res = strReplaceWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'f.txt', oldString: 'bar', newString: 'qux' });
			expect(res.ok).toBe(true);
			expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('foo qux baz');
		});

		it('errors when old_string is absent', () => {
			const root = ws();
			writeFileSync(join(root, 'f.txt'), 'abc');
			const res = strReplaceWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'f.txt', oldString: 'zzz', newString: 'x' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/not found/);
		});

		it('errors on ambiguous multi-match without replaceAll', () => {
			const root = ws();
			writeFileSync(join(root, 'f.txt'), 'x x x');
			const res = strReplaceWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'f.txt', oldString: 'x', newString: 'y' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/found 3 times/);
		});

		it('replaces all occurrences when replaceAll is set', () => {
			const root = ws();
			writeFileSync(join(root, 'f.txt'), 'x x x');
			const res = strReplaceWorkspaceFile({ workspaceRoot: root, workspaceContainerRoot: CR, pathArg: 'f.txt', oldString: 'x', newString: 'y', replaceAll: true });
			expect(res.ok).toBe(true);
			expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('y y y');
		});
	});

	describe('grepWorkspaceFiles', () => {
		it('finds matches with file:line prefixes', () => {
			const root = ws();
			mkdirSync(join(root, 'src'));
			writeFileSync(join(root, 'src', 'a.ts'), 'const needle = 1\nother\nneedle again');
			const res = grepWorkspaceFiles({ workspaceRoot: root, workspaceContainerRoot: CR, pattern: 'needle' });
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.output).toMatch(/src\/a\.ts:1:/);
				expect(res.output).toMatch(/src\/a\.ts:3:/);
			}
		});

		it('returns (no matches) when nothing matches', () => {
			const root = ws();
			writeFileSync(join(root, 'a.txt'), 'nothing here');
			const res = grepWorkspaceFiles({ workspaceRoot: root, workspaceContainerRoot: CR, pattern: 'zzz-not-present' });
			expect(res.ok).toBe(true);
			if (res.ok) expect(res.output).toBe('(no matches)');
		});

		it('rejects a catastrophic ReDoS pattern', () => {
			const root = ws();
			const res = grepWorkspaceFiles({ workspaceRoot: root, workspaceContainerRoot: CR, pattern: '(a+)+$' });
			expect(res.ok).toBe(false);
		});

		it('respects a glob filter', () => {
			const root = ws();
			mkdirSync(join(root, 'src'));
			writeFileSync(join(root, 'src', 'a.ts'), 'match');
			writeFileSync(join(root, 'src', 'b.md'), 'match');
			const res = grepWorkspaceFiles({ workspaceRoot: root, workspaceContainerRoot: CR, pattern: 'match', glob: '*.ts' });
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.output).toContain('a.ts');
				expect(res.output).not.toContain('b.md');
			}
		});
	});

	describe('globWorkspaceFiles', () => {
		it('skips .git / node_modules during traversal', () => {
			const root = ws();
			mkdirSync(join(root, 'node_modules'));
			writeFileSync(join(root, 'node_modules', 'dep.ts'), 'x');
			writeFileSync(join(root, 'app.ts'), 'x');
			const res = globWorkspaceFiles({ workspaceRoot: root, workspaceContainerRoot: CR, globPattern: '**/*.ts' });
			expect(res.output).toContain('app.ts');
			expect(res.output).not.toContain('node_modules');
		});
	});
});
