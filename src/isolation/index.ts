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

/** Aggregated `docker pull` progress across all layers of an image. */
export interface ImagePullProgress {
	image: string;
	status: string;
	downloadedBytes: number;
	totalBytes: number;
	/** 0..1, only once Docker has reported sizes for at least one layer. */
	ratio?: number;
	layers: number;
	completedLayers: number;
}

/** Incremental output from a command running inside a task container. */
export interface ExecOutputChunk {
	stream: 'stdout' | 'stderr';
	text: string;
}

export interface ExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	/** Called as output arrives, so callers can stream instead of waiting for exit. */
	onOutput?: (chunk: ExecOutputChunk) => void;
}

export interface ExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	/** True when the command was killed for exceeding `timeoutMs`. */
	timedOut?: boolean;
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

	/** The image task containers run on, unless a repo config overrides it. */
	get defaultImage(): string {
		return DEFAULT_IMAGE;
	}

	async hasImage(image: string): Promise<boolean> {
		try {
			await this.docker.getImage(image).inspect();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Pulls the task image if it is not present locally.
	 *
	 * Without this, the first task on a fresh host fails with a bare "No such
	 * image" from the Docker API. The image is ~1 GB, so a first pull can take
	 * minutes on a small VPS — progress is reported rather than left silent.
	 *
	 * @returns whether a pull actually happened.
	 */
	async ensureImage(
		image: string = DEFAULT_IMAGE,
		onProgress?: (progress: ImagePullProgress) => void,
	): Promise<boolean> {
		if (await this.hasImage(image)) return false;

		onProgress?.({
			image,
			status: 'Downloading task image',
			downloadedBytes: 0,
			totalBytes: 0,
			layers: 0,
			completedLayers: 0,
		});

		const stream = await this.docker.pull(image);
		const layerCurrent = new Map<string, number>();
		const layerTotal = new Map<string, number>();
		const doneLayers = new Set<string>();
		let lastEmit = 0;

		await new Promise<void>((resolve, reject) => {
			this.docker.modem.followProgress(
				stream,
				(err: Error | null) => (err ? reject(err) : resolve()),
				(event: {
					id?: string;
					status?: string;
					progressDetail?: { current?: number; total?: number };
				}) => {
					if (!onProgress) return;
					const id = event.id;
					if (id) {
						const current = event.progressDetail?.current;
						const total = event.progressDetail?.total;
						if (typeof current === 'number') layerCurrent.set(id, current);
						if (typeof total === 'number' && total > 0) layerTotal.set(id, total);
						const status = event.status ?? '';
						if (status === 'Download complete' || status === 'Pull complete' || status === 'Already exists') {
							doneLayers.add(id);
							const total2 = layerTotal.get(id);
							if (total2) layerCurrent.set(id, total2);
						}
					}

					// Docker emits progress per chunk per layer; throttle so a slow link
					// does not flood the event log and the editor's socket.
					const now = Date.now();
					if (now - lastEmit < 400) return;
					lastEmit = now;

					let downloaded = 0;
					for (const v of layerCurrent.values()) downloaded += v;
					let total = 0;
					for (const v of layerTotal.values()) total += v;

					onProgress({
						image,
						status: event.status ?? 'Downloading task image',
						downloadedBytes: downloaded,
						totalBytes: total,
						ratio: total > 0 ? Math.min(1, downloaded / total) : undefined,
						layers: layerTotal.size,
						completedLayers: doneLayers.size,
					});
				},
			);
		});

		onProgress?.({
			image,
			status: 'Task image ready',
			downloadedBytes: 0,
			totalBytes: 0,
			ratio: 1,
			layers: layerTotal.size,
			completedLayers: layerTotal.size,
		});
		return true;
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
		opts: ExecOptions = {},
	): Promise<ExecResult> {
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
		const { stdout, stderr, timedOut } = await new Promise<{
			stdout: string;
			stderr: string;
			timedOut: boolean;
		}>((resolve, reject) => {
			const chunksOut: Buffer[] = [];
			const chunksErr: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			const maxOutputBytes = 4 * 1024 * 1024;
			let settled = false;

			const collect = (
				target: Buffer[],
				which: 'stdout' | 'stderr',
			) => (chunk: Buffer, _enc: unknown, cb: () => void) => {
				const used = which === 'stdout' ? stdoutBytes : stderrBytes;
				const remaining = maxOutputBytes - used;
				if (remaining > 0) {
					const kept = Buffer.from(chunk).subarray(0, remaining);
					target.push(kept);
					if (which === 'stdout') stdoutBytes += kept.length;
					else stderrBytes += kept.length;
					// Stream as it arrives. Buffering until exit is what made long
					// commands look frozen with no output in the editor.
					if (opts.onOutput) {
						try {
							opts.onOutput({ stream: which, text: kept.toString('utf8') });
						} catch {
							// A misbehaving consumer must not abort the command.
						}
					}
				}
				cb();
			};

			const finish = (wasTimeout: boolean) => {
				settled = true;
				clearTimeout(timer);
				resolve({
					stdout: Buffer.concat(chunksOut).toString('utf8') + (stdoutBytes >= maxOutputBytes ? '\n[stdout truncated]' : ''),
					stderr: Buffer.concat(chunksErr).toString('utf8') + (stderrBytes >= maxOutputBytes ? '\n[stderr truncated]' : ''),
					timedOut: wasTimeout,
				});
			};

			// GNU `timeout` inside the container is the primary killer. This outer
			// timer only fires if the Docker stream itself wedges, so treat it as a
			// timeout result rather than throwing away output already collected.
			const timer = setTimeout(() => {
				if (settled) return;
				stream.destroy();
				finish(true);
			}, timeoutMs + 2_000);

			this.docker.modem.demuxStream(
				stream,
				{ write: collect(chunksOut, 'stdout') } as unknown as NodeJS.WritableStream,
				{ write: collect(chunksErr, 'stderr') } as unknown as NodeJS.WritableStream,
			);

			stream.on('end', () => {
				if (settled) return;
				finish(false);
			});
			stream.on('error', (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(err);
			});
		});

		if (timedOut) {
			return {
				exitCode: 124,
				stdout,
				stderr: stderr
					? `${stderr}\n[command timed out after ${timeoutMs}ms]`
					: `[command timed out after ${timeoutMs}ms]`,
				timedOut: true,
			};
		}

		// A destroyed or racing stream can leave ExitCode null while the process is
		// still reaping; treat "no reported code" as success only if it exited.
		const inspect = await exec.inspect().catch(() => null);
		return {
			exitCode: inspect?.ExitCode ?? (inspect?.Running ? 1 : 0),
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
		opts: ExecOptions = {},
	): Promise<ExecResult> {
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
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill('SIGKILL');
			}, opts.timeoutMs ?? 120_000);
			const emit = (stream: 'stdout' | 'stderr', text: string) => {
				if (!opts.onOutput) return;
				try {
					opts.onOutput({ stream, text });
				} catch {
					// A misbehaving consumer must not abort the command.
				}
			};
			child.stdout.on('data', (d) => {
				const text = d.toString();
				stdout += text;
				emit('stdout', text);
			});
			child.stderr.on('data', (d) => {
				const text = d.toString();
				stderr += text;
				emit('stderr', text);
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				if (timedOut) {
					resolve({
						exitCode: 124,
						stdout,
						stderr: stderr
							? `${stderr}\n[command timed out after ${opts.timeoutMs ?? 120_000}ms]`
							: `[command timed out after ${opts.timeoutMs ?? 120_000}ms]`,
						timedOut: true,
					});
					return;
				}
				resolve({ exitCode: code ?? 1, stdout, stderr });
			});
			child.on('error', (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	get defaultImage(): string {
		return 'local-process';
	}

	async hasImage(): Promise<boolean> {
		return true;
	}

	async ensureImage(): Promise<boolean> {
		return false;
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
