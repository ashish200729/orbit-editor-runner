import { describe, expect, it } from 'vitest';
import { validateRunnerYaml, parseRunnerYaml } from '../../src/workspace/runner-yaml.js';

describe('runner.yaml validation', () => {
	it('accepts a valid config', () => {
		const raw = `
version: 1
name: demo
setup:
  install:
    - npm ci
  env:
    NODE_ENV: development
agent:
  maxIterations: 20
resources:
  memoryMb: 1024
  cpus: 1
network:
  egress: dns-https
`;
		const result = validateRunnerYaml(raw);
		expect(result.ok).toBe(true);
		expect(result.config?.agent?.maxIterations).toBe(20);
	});

	it('accepts empty / null yaml as defaults', () => {
		const cfg = parseRunnerYaml('');
		expect(cfg.version).toBe(1);
	});

	it('rejects invalid types', () => {
		const result = validateRunnerYaml('version: 1\nagent:\n  maxIterations: "nope"\n');
		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
	});

	it('rejects non-object root', () => {
		const result = validateRunnerYaml('- just\n- a\n- list\n');
		expect(result.ok).toBe(false);
	});

	it('rejects unsupported permission and timeout fields', () => {
		expect(validateRunnerYaml('version: 1\npermissions:\n  allowShell: [npm]\n').ok).toBe(false);
		expect(validateRunnerYaml('version: 1\nresources:\n  timeoutMinutes: 30\n').ok).toBe(false);
	});
});
