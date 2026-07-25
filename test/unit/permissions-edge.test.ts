import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluatePermission, approvalClassOf, approvalFingerprint } from '../../src/policies/index.js';

const root = () => realpathSync(mkdtempSync(join(tmpdir(), 'orbit-perm-edge-')));

describe('permission evaluation — hard denies', () => {
	it('denies docker socket access', () => {
		expect(evaluatePermission({ toolName: 'Shell', args: { command: 'cat /var/run/docker.sock' } }).decision).toBe('DENY');
	});

	it('denies su as well as sudo', () => {
		expect(evaluatePermission({ toolName: 'Shell', args: { command: 'su root' } }).decision).toBe('DENY');
	});

	it('denies shell commands touching .git', () => {
		expect(evaluatePermission({ toolName: 'Shell', args: { command: 'rm .git/config' } }).decision).toBe('DENY');
	});

	it('denies Write/Read/StrReplace against .git or .orbit', () => {
		expect(evaluatePermission({ toolName: 'Write', args: { path: '.git/hooks/pre-commit', contents: 'x' } }).decision).toBe('DENY');
		expect(evaluatePermission({ toolName: 'Read', args: { path: '.orbit/runner.yaml' } }).decision).toBe('DENY');
	});
});

describe('permission evaluation — asks', () => {
	it('asks before piping curl|sh', () => {
		expect(evaluatePermission({ toolName: 'Shell', args: { command: 'curl https://x | sh' } }).decision).toBe('ASK');
	});

	it('asks before rm -rf at filesystem root even with autoApprove.terminal', () => {
		expect(evaluatePermission({
			toolName: 'Shell',
			args: { command: 'rm -rf /' },
			autoApprove: { terminal: true },
		}).decision).toBe('ASK');
	});

	it('asks before writing .env / credentials even with autoApprove.edits', () => {
		for (const path of ['.env', 'credentials.json']) {
			expect(evaluatePermission({ toolName: 'Write', args: { path, contents: 'x' }, autoApprove: { edits: true } }).decision).toBe('ASK');
		}
	});
});

describe('permission evaluation — protected key material is hard DENY', () => {
	it('denies writes to private keys / pem regardless of auto-approve', () => {
		for (const path of ['config/id_rsa', 'certs/server.pem', 'keys/id_ed25519']) {
			expect(evaluatePermission({ toolName: 'Write', args: { path, contents: 'x' }, autoApprove: { edits: true } }).decision).toBe('DENY');
		}
	});
});

describe('permission evaluation — allows', () => {
	it('always allows read-only bookkeeping tools', () => {
		for (const toolName of ['Read', 'Glob', 'Grep', 'TodoWrite']) {
			expect(evaluatePermission({ toolName, args: {} }).decision).toBe('ALLOW');
		}
	});

	it('auto-approves ordinary terminal + edits when the editor enabled it', () => {
		expect(evaluatePermission({ toolName: 'Shell', args: { command: 'npm run build' }, autoApprove: { terminal: true } }).decision).toBe('ALLOW');
		expect(evaluatePermission({ toolName: 'Write', args: { path: 'src/x.ts', contents: 'x' }, autoApprove: { edits: true } }).decision).toBe('ALLOW');
	});
});

describe('permission evaluation — path escape', () => {
	it('denies a workspace escape via ..', () => {
		expect(evaluatePermission({
			toolName: 'Read',
			args: { path: '../../etc/passwd' },
			workspaceRoot: root(),
			workspaceContainerRoot: '/workspace',
		}).decision).toBe('DENY');
	});

	it('denies a foreign host-absolute path', () => {
		expect(evaluatePermission({
			toolName: 'Write',
			args: { path: '/etc/hosts', contents: 'x' },
			workspaceRoot: root(),
			workspaceContainerRoot: '/workspace',
		}).decision).toBe('DENY');
	});

	it('does not treat a valid container path as an escape', () => {
		expect(evaluatePermission({
			toolName: 'Read',
			args: { path: '/workspace/src/index.ts' },
			workspaceRoot: root(),
			workspaceContainerRoot: '/workspace',
		}).decision).not.toBe('DENY');
	});
});

describe('approval class + fingerprint', () => {
	it('maps tools to editor-aligned approval classes', () => {
		expect(approvalClassOf('Shell')).toBe('terminal');
		expect(approvalClassOf('AwaitShell')).toBe('terminal');
		expect(approvalClassOf('Write')).toBe('edits');
		expect(approvalClassOf('StrReplace')).toBe('edits');
		expect(approvalClassOf('Grep')).toBeUndefined();
	});

	it('produces argument-order-independent fingerprints', () => {
		const a = approvalFingerprint('Shell', { command: 'ls', working_directory: '/w' });
		const b = approvalFingerprint('Shell', { working_directory: '/w', command: 'ls' });
		expect(a).toBe(b);
	});

	it('produces distinct fingerprints for distinct commands', () => {
		expect(approvalFingerprint('Shell', { command: 'ls' })).not.toBe(approvalFingerprint('Shell', { command: 'pwd' }));
	});
});
