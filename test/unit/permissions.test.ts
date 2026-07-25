import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalClassOf, approvalFingerprint, evaluatePermission } from '../../src/policies/index.js';

describe('permission evaluation', () => {
	it('allows safe read tools', () => {
		expect(
			evaluatePermission({ toolName: 'Read', args: { path: 'src/a.ts' } }).decision,
		).toBe('ALLOW');
		expect(
			evaluatePermission({ toolName: 'Glob', args: { glob_pattern: '**/*.ts' } }).decision,
		).toBe('ALLOW');
	});

	it('allows container and relative paths that resolve into the workspace', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-perm-')));
		writeFileSync(join(root, 'README.md'), '# hi');
		expect(
			evaluatePermission({
				toolName: 'Read',
				args: { path: '/workspace/README.md' },
				workspaceRoot: root,
				workspaceContainerRoot: '/workspace',
			}).decision,
		).toBe('ALLOW');
		expect(
			evaluatePermission({
				toolName: 'Read',
				args: { path: 'README.md' },
				workspaceRoot: root,
				workspaceContainerRoot: '/workspace',
			}).decision,
		).toBe('ALLOW');
	});

	it('denies docker / sudo in shell', () => {
		expect(
			evaluatePermission({
				toolName: 'Shell',
				args: { command: 'docker ps' },
			}).decision,
		).toBe('DENY');
		expect(
			evaluatePermission({
				toolName: 'Shell',
				args: { command: 'sudo apt install foo' },
			}).decision,
		).toBe('DENY');
	});

	it('asks for default shell and edits (matches local Orbit defaults)', () => {
		expect(
			evaluatePermission({
				toolName: 'Shell',
				args: { command: 'npm test' },
			}).decision,
		).toBe('ASK');
		expect(
			evaluatePermission({
				toolName: 'AwaitShell',
				args: { block_until_ms: 1000 },
			}).decision,
		).toBe('ASK');
		expect(
			evaluatePermission({
				toolName: 'Write',
				args: { path: 'src/a.ts', contents: 'x' },
			}).decision,
		).toBe('ASK');
		expect(
			evaluatePermission({
				toolName: 'StrReplace',
				args: { path: 'src/a.ts', old_string: 'a', new_string: 'b' },
			}).decision,
		).toBe('ASK');
	});

	it('honors editor autoApprove for terminal and edits', () => {
		expect(
			evaluatePermission({
				toolName: 'Shell',
				args: { command: 'npm test' },
				autoApprove: { terminal: true },
			}).decision,
		).toBe('ALLOW');
		expect(
			evaluatePermission({
				toolName: 'Write',
				args: { path: 'src/a.ts', contents: 'x' },
				autoApprove: { edits: true },
			}).decision,
		).toBe('ALLOW');
		// Soft-ask secret writes still require approval even with autoApprove.edits.
		expect(
			evaluatePermission({
				toolName: 'Write',
				args: { path: '.env', contents: 'SECRET=1' },
				autoApprove: { edits: true },
			}).decision,
		).toBe('ASK');
	});

	it('denies true path escape with ..', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-perm-escape-')));
		expect(
			evaluatePermission({
				toolName: 'Read',
				args: { path: '../../etc/passwd' },
				workspaceRoot: root,
				workspaceContainerRoot: '/workspace',
			}).decision,
		).toBe('DENY');
	});

	it('maps tools to the same approval classes as the local editor', () => {
		expect(approvalClassOf('Shell')).toBe('terminal');
		expect(approvalClassOf('AwaitShell')).toBe('terminal');
		expect(approvalClassOf('Write')).toBe('edits');
		expect(approvalClassOf('StrReplace')).toBe('edits');
		expect(approvalClassOf('Read')).toBeUndefined();
	});

	it('builds stable approval fingerprints per tool args', () => {
		const a = approvalFingerprint('Shell', { command: 'ls -la', working_directory: '/workspace' });
		const b = approvalFingerprint('Shell', { working_directory: '/workspace', command: 'ls -la' });
		const c = approvalFingerprint('Shell', { command: 'rm -rf /' });
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});
});
