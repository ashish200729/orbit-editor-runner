import { z } from 'zod';
import yaml from 'js-yaml';

/**
 * Optional per-repo runner config at `.orbit/runner.yaml`.
 */
export const RunnerYamlSchema = z.object({
	version: z.literal(1).default(1),
	name: z.string().min(1).max(128).optional(),
	setup: z
		.object({
			install: z.array(z.string().min(1)).max(32).optional(),
			env: z.record(z.string()).optional(),
		}).strict()
		.optional(),
	agent: z
		.object({
			maxIterations: z.number().int().positive().max(200).optional(),
			systemPromptAppend: z.string().max(8000).optional(),
		}).strict()
		.optional(),
	resources: z
		.object({
			memoryMb: z.number().int().positive().max(32768).optional(),
			cpus: z.number().positive().max(16).optional(),
		}).strict()
		.optional(),
	network: z
		.object({
			egress: z.enum(['none', 'dns-https', 'all']).default('none'),
		}).strict()
		.optional(),
}).strict();

export type RunnerYaml = z.infer<typeof RunnerYamlSchema>;

export function parseRunnerYaml(raw: string): RunnerYaml {
	let parsed: unknown;
	try {
		parsed = yaml.load(raw);
	} catch (err) {
		throw new Error(`Invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (parsed === null || parsed === undefined) {
		return RunnerYamlSchema.parse({ version: 1 });
	}
	if (typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('runner.yaml must be a mapping/object');
	}
	return RunnerYamlSchema.parse(parsed);
}

export function validateRunnerYaml(raw: string): {
	ok: boolean;
	config?: RunnerYaml;
	error?: string;
} {
	try {
		const config = parseRunnerYaml(raw);
		return { ok: true, config };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
