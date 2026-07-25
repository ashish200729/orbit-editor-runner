import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	extractToolPathArg,
	readWorkspaceFile,
	resolveExistingFile,
	globWorkspaceFiles,
} from '../../src/tools/fileTools.js';

describe('fileTools', () => {
	it('extracts path aliases used by models', () => {
		expect(extractToolPathArg({ path: 'README.md' })).toBe('README.md');
		expect(extractToolPathArg({ uri: 'src/a.ts' })).toBe('src/a.ts');
		expect(extractToolPathArg({ file_path: 'pkg.json' })).toBe('pkg.json');
		expect(extractToolPathArg({ target_file: 'x.ts' })).toBe('x.ts');
	});

	it('reads files from the host workspace with numbered lines', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-read-')));
		writeFileSync(join(root, 'README.md'), '# Hello\nworld\n');
		const result = readWorkspaceFile({
			workspaceRoot: root,
			workspaceContainerRoot: '/workspace',
			pathArg: 'README.md',
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.output).toContain('README.md');
		expect(result.output).toContain('     1|# Hello');
		expect(result.output).toContain('     2|world');
	});

	it('resolves case-insensitive filenames', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-case-')));
		writeFileSync(join(root, 'README.md'), '# Hi\n');
		const resolved = resolveExistingFile(root, join(root, 'readme.md'));
		expect(resolved).toBe(join(root, 'README.md'));
		const result = readWorkspaceFile({
			workspaceRoot: root,
			workspaceContainerRoot: '/workspace',
			pathArg: 'readme.md',
		});
		expect(result.ok).toBe(true);
	});

	it('accepts /workspace container paths and uri aliases', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-uri-')));
		mkdirSync(join(root, 'src'));
		writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n');
		const result = readWorkspaceFile({
			workspaceRoot: root,
			workspaceContainerRoot: '/workspace',
			pathArg: '/workspace/src/index.ts',
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.output).toContain('src/index.ts');
	});

	it('globs relative paths for follow-up reads', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-glob-')));
		mkdirSync(join(root, 'src'));
		writeFileSync(join(root, 'src', 'a.ts'), 'a');
		writeFileSync(join(root, 'src', 'b.md'), 'b');
		const result = globWorkspaceFiles({
			workspaceRoot: root,
			workspaceContainerRoot: '/workspace',
			globPattern: '*.ts',
		});
		expect(result.ok).toBe(true);
		expect(result.output).toContain('src/a.ts');
		expect(result.output).not.toContain('src/b.md');
	});
});
