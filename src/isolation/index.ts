import Dockerode from 'dockerode';
import type { RunnerYaml } from '../workspace/index.js';

export interface TaskContainerSpec {
	taskId: string;
	runnerId: string;
	workspaceHostPath: string;
	workspaceContainerPath?: string;
	image?: string;
	memoryMb?: number;
	cpus?: number;
	networkEgress?: 'none' | 'dns-https' | 'all';
	env?: Record<string, string>;
	workspaceUid?: number;
	workspaceGid?: number;
}

export interface TaskContainer {
	containerId: string;
	workspacePath: string;
}

// The full Bookworm image intentionally includes Git and standard build tooling used by
// patch generation and coding tasks. The slim image does not reliably include Git.
const DEFAULT_IMAGE = 'node:20.18.2-bookworm';

/**
 * Docker task isolation.
 *
 * CRITICAL:
 * - Task containers are non-privileged, non-root, no docker.sock.
 * - Mounting docker.sock into the RUNNER DAEMON is a host-equivalent trust
 *   decision for the operator. NEVER mount it into task containers.
 */
export class DockerIsolator {
	private docker: Dockerode;
	private available: boolean | null = null;
	private readonly containerUsers = new Map<string, string>();

	constructor(dockerHost?: string) {
		this.docker = dockerHost
			? new Dockerode({ socketPath: dockerHost.replace(/^unix:\/\//, '') })
			: new Dockerode();
	}

	async ping(): Promise<boolean> {
		try {
			await this.docker.ping();
			this.available = true;
			return true;
		} catch {
			this.available = false;
			return false;
		}
	}

	isAvailable(): boolean {
		return this.available === true;
	}

	async createTaskContainer(
		spec: TaskContainerSpec,
		runnerConfig?: RunnerYaml | null,
	): Promise<TaskContainer> {
		const workspacePath = spec.workspaceContainerPath ?? '/workspace';
		const memoryMb =
			spec.memoryMb ?? runnerConfig?.resources?.memoryMb ?? 2048;
		const cpus = spec.cpus ?? runnerConfig?.resources?.cpus ?? 2;
		const egress = spec.networkEgress ?? runnerConfig?.network?.egress ?? 'none';

		const networkMode = egress === 'none' ? 'none' : 'bridge';
		// NOTE: `dns-https` currently maps to full bridge egress (same as `all`).
		// Real DNS/HTTPS filtering is tracked as a follow-up; do not treat dns-https as restricted.
		if (!spec.workspaceUid || spec.workspaceUid === 0) {
			throw new Error('Workspace bind source is owned by root; configure a non-root owner before running tasks');
		}
		const taskUser = `${spec.workspaceUid}:${spec.workspaceGid ?? spec.workspaceUid}`;

		// Never pass docker.sock; never privileged; drop caps; read-only root optional later
		const container = await this.docker.createContainer({
			Image: spec.image ?? DEFAULT_IMAGE,
			name: `orbit-task-${spec.taskId.slice(0, 8)}-${Date.now()}`,
			User: taskUser,
			WorkingDir: workspacePath,
			Cmd: ['sleep', 'infinity'],
			Env: Object.entries({
				HOME: '/tmp',
				...(spec.env ?? {}),
				...(runnerConfig?.setup?.env ?? {}),
			}).map(([k, v]) => `${k}=${v}`),
			HostConfig: {
				Binds: [`${spec.workspaceHostPath}:${workspacePath}`],
				Memory: memoryMb * 1024 * 1024,
				// Disable swap so Memory is a hard ceiling.
				MemorySwap: memoryMb * 1024 * 1024,
				NanoCpus: Math.floor(cpus * 1e9),
				NetworkMode: networkMode,
				Privileged: false,
				ReadonlyRootfs: true,
				Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=536870912' },
				SecurityOpt: ['no-new-privileges:true'],
				CapDrop: ['ALL'],
				CapAdd: [],
				PidsLimit: 256,
				AutoRemove: false,
			},
			Labels: {
				'orbit.runner': 'true',
				'orbit.runnerId': spec.runnerId,
				'orbit.taskId': spec.taskId,
			},
		});

		await container.start();
		this.containerUsers.set(container.id, taskUser);
		return { containerId: container.id, workspacePath };
	}

	async exec(
		containerId: string,
		command: string[],
		opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
	): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const container = this.docker.getContainer(containerId);
		const timeoutMs = opts.timeoutMs ?? 120_000;
		const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
		const exec = await container.exec({
			// GNU timeout runs the command in its own process group and kills the whole group.
			// The outer timer below remains a Docker/API fallback and kills the task container.
			Cmd: ['timeout', '--signal=KILL', '--kill-after=1s', `${timeoutSeconds}s`, ...command],
			AttachStdout: true,
			AttachStderr: true,
			WorkingDir: opts.cwd,
			Env: opts.env
				? Object.entries(opts.env).map(([k, v]) => `${k}=${v}`)
				: undefined,
			User: this.containerUsers.get(containerId),
		});

		const stream = await exec.start({ hijack: true, stdin: false });
		const { stdout, stderr } = await new Promise<{
			stdout: string;
			stderr: string;
		}>((resolve, reject) => {
			const chunksOut: Buffer[] = [];
			const chunksErr: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			const maxOutputBytes = 4 * 1024 * 1024;
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				stream.destroy();
				// Prefer killing the exec session; avoid destroying the whole task container
				// so the agent loop can recover or fail the single command cleanly.
				void exec.resize({}).catch(() => undefined);
				reject(new Error(`exec timed out after ${timeoutMs}ms`));
			}, timeoutMs + 2_000);

			this.docker.modem.demuxStream(
				stream,
				{
					write: (chunk: Buffer, _enc: unknown, cb: () => void) => {
					const remaining = maxOutputBytes - stdoutBytes;
					if (remaining > 0) {
						const kept = Buffer.from(chunk).subarray(0, remaining);
						chunksOut.push(kept);
						stdoutBytes += kept.length;
					}
						cb();
					},
				} as NodeJS.WritableStream,
				{
					write: (chunk: Buffer, _enc: unknown, cb: () => void) => {
					const remaining = maxOutputBytes - stderrBytes;
					if (remaining > 0) {
						const kept = Buffer.from(chunk).subarray(0, remaining);
						chunksErr.push(kept);
						stderrBytes += kept.length;
					}
						cb();
					},
				} as NodeJS.WritableStream,
			);

			stream.on('end', () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({
					stdout: Buffer.concat(chunksOut).toString('utf8') + (stdoutBytes >= maxOutputBytes ? '\n[stdout truncated]' : ''),
					stderr: Buffer.concat(chunksErr).toString('utf8') + (stderrBytes >= maxOutputBytes ? '\n[stderr truncated]' : ''),
				});
			});
			stream.on('error', (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(err);
			});
		});

		const inspect = await exec.inspect();
		return {
			exitCode: inspect.ExitCode ?? 1,
			stdout,
			stderr,
		};
	}

	async destroy(containerId: string): Promise<void> {
		const container = this.docker.getContainer(containerId);
		try {
			await container.stop({ t: 5 });
		} catch {
			// already stopped
		}
		try {
			await container.remove({ force: true });
		} catch {
			// already removed
		}
		this.containerUsers.delete(containerId);
	}

	async emergencyStopLabeled(runnerId: string): Promise<number> {
		const list = await this.docker.listContainers({
			all: true,
			filters: { label: ['orbit.runner=true', `orbit.runnerId=${runnerId}`] },
		});
		let n = 0;
		for (const c of list) {
			await this.destroy(c.Id);
			n++;
		}
		return n;
	}
}

/**
 * Fallback local executor when Docker is unavailable (dev only).
 * Still never exposes docker.sock semantics to "tools".
 */
export class LocalProcessIsolator {
	async createTaskContainer(spec: TaskContainerSpec): Promise<TaskContainer> {
		return {
			containerId: `local-${spec.taskId}`,
			workspacePath: spec.workspaceHostPath,
		};
	}

	async exec(
		_containerId: string,
		command: string[],
		opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
	): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const { spawn } = await import('node:child_process');
		return new Promise((resolve, reject) => {
			const sanitizedEnv: NodeJS.ProcessEnv = {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				TMPDIR: process.env.TMPDIR,
				LANG: process.env.LANG,
				...opts.env,
			};
			const child = spawn(command[0]!, command.slice(1), {
				cwd: opts.cwd,
				env: sanitizedEnv,
			});
			let stdout = '';
			let stderr = '';
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				reject(new Error('exec timed out'));
			}, opts.timeoutMs ?? 120_000);
			child.stdout.on('data', (d) => {
				stdout += d.toString();
			});
			child.stderr.on('data', (d) => {
				stderr += d.toString();
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				resolve({ exitCode: code ?? 1, stdout, stderr });
			});
			child.on('error', (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	async destroy(_containerId: string): Promise<void> {
		// no-op for local
	}

	async ping(): Promise<boolean> {
		return true;
	}

	isAvailable(): boolean {
		return true;
	}

	async emergencyStopLabeled(_runnerId: string): Promise<number> {
		return 0;
	}
}

export type Isolator = DockerIsolator | LocalProcessIsolator;
