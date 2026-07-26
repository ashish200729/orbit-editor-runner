import { serve } from '@hono/node-server';
import type { RunnerConfig } from './config.js';
import { loadConfig } from './config.js';
import { AuthStore, PairingError } from './auth/index.js';
import { TaskStore, canTransition } from './tasks/index.js';
import { queueBackoffDelay } from './tasks/backoff.js';
import { EventLog } from './events/index.js';
import type { TaskEvent } from './events/index.js';
import { SecretsStore } from './secrets/index.js';
import { ProviderStore, probeLocalProvider } from './providers/index.js';
import { assertProviderEndpointAllowed, EndpointNotAllowedError } from './providers/originPolicy.js';
import { defaultBaseUrlForProvider } from './providers/types.js';
import { DirectWebSocketTransport, type TransportSession } from './transport/index.js';
import {
	createEnvelope,
	negotiateCapabilities,
	V1_CAPABILITIES,
	type Envelope,
	type Capabilities,
} from './protocol/index.js';
import { createDashboardApp } from './dashboard/index.js';
import { DockerIsolator, LocalProcessIsolator, type Isolator } from './isolation/index.js';
import { assertAllowedRemote, inspectPreparedWorkspace, prepareWorkspace, type WorkspacePrepareStage } from './workspace/index.js';
import { finalizeTaskWorkspace } from './workspace/finalize.js';
import { runAgentLoop } from './agent/index.js';
import { approvalClassOf, approvalFingerprint, type AutoApproveSettings } from './policies/index.js';
import { collectDiagnostics } from './diagnostics.js';
import { createRateLimiter } from './util/rateLimit.js';
import { describeShutdown, ShutdownJournal, summarizeError } from './util/processSafety.js';
import { clearTaskTodos } from './tools/index.js';
import { rmSync, statSync } from 'node:fs';

/** User-facing reason when the daemon itself is going away mid-task. */
function interruptReasonForCause(cause: 'signal' | 'crash' | 'emergency'): string {
	switch (cause) {
		case 'crash':
			return 'The Self-hosted Runner crashed while this task was running. This was not cancelled from Orbit — resubmit to continue.';
		case 'emergency':
			return 'The Self-hosted Runner was stopped by an emergency shutdown while this task was running. Resubmit to continue.';
		default:
			return 'The Self-hosted Runner stopped while this task was running (deploy, restart, or host signal such as docker compose up --build / docker stop). This was not cancelled from Orbit — resubmit to continue.';
	}
}

function isInfrastructureInterruptReason(reason: string): boolean {
	const err = reason.toLowerCase();
	return (
		err.includes('self-hosted runner stopped')
		|| err.includes('self-hosted runner crashed')
		|| err.includes('runner shutting down')
		|| err.includes('emergency shutdown')
		|| err.includes('docker compose up --build')
	);
}

class ProtocolAccessError extends Error {
	constructor(
		readonly code: 'TASK_NOT_FOUND' | 'UNAUTHORIZED',
		message: string,
	) {
		super(message);
		this.name = 'ProtocolAccessError';
	}
}

interface SessionState {
	authenticated: boolean;
	deviceId?: string;
	capabilities: Capabilities;
	subscriptions: Set<string>;
	authTimer?: ReturnType<typeof setTimeout>;
}

interface PendingApproval {
	taskId: string;
	toolName: string;
	payload: {
		taskId: string;
		approvalId: string;
		toolCallId?: string;
		toolName: string;
		toolArgs: Record<string, unknown>;
		reason?: string;
	};
	resolve: (ok: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Bounds on in-memory maps that could otherwise grow without limit when many
 * short-lived devices/sessions connect over the runner's lifetime. Generous so
 * legitimate self-hosted use (a handful of editors) is never affected; eviction
 * drops only the oldest entries and never disconnects a live session.
 */
const MAX_SESSION_ENTRIES = 1_000;
const MAX_EVENT_ACK_CURSORS = 1_000;

/** `https://github.com/org/repo.git` → `org/repo`, for progress messages. */
function shortRepoLabel(repoUrl: string): string {
	try {
		const path = new URL(repoUrl).pathname.replace(/^\/+/, '').replace(/\.git$/i, '');
		return path || repoUrl;
	} catch {
		return repoUrl;
	}
}

function parseAutoApprove(metadata: Record<string, unknown> | undefined): AutoApproveSettings {
	const raw = metadata?.autoApprove;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return {};
	}
	const value = raw as Record<string, unknown>;
	return {
		edits: value.edits === true,
		terminal: value.terminal === true,
	};
}

export class RunnerDaemon {
	readonly config: RunnerConfig;
	readonly auth: AuthStore;
	readonly tasks: TaskStore;
	readonly events: EventLog;
	readonly secrets: SecretsStore;
	readonly providers: ProviderStore;
	private isolator: Isolator;
	private transport: DirectWebSocketTransport | null = null;
	private httpServer: ReturnType<typeof serve> | null = null;
	private sessions = new Map<string, SessionState>();
	private startedAt = Date.now();
	private cancelFlags = new Map<string, boolean>();
	private running = new Set<string>();
	private dockerOk = false;
	private readonly pendingApprovals = new Map<string, PendingApproval>();
	private readonly taskAllowedApprovals = new Map<string, Set<string>>();
	/** Per-task auto-approve seeded from editor Settings, updated by "Always Run". */
	private readonly taskAutoApprove = new Map<string, AutoApproveSettings>();
	private readonly activeExecutions = new Map<string, Promise<void>>();
	private readonly taskAbortControllers = new Map<string, AbortController>();
	/** Per-task concurrency-requeue counter for backoff. */
	private readonly queueRequeueCount = new Map<string, number>();
	/** Pending concurrency-requeue timers, so stop()/cancel() can clear them. */
	private readonly queueRequeueTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private stopping = false;
	private readonly disposeEventListener: () => void;
	private readonly pairRedeemLimiter = createRateLimiter({ windowMs: 5 * 60_000, maxAttempts: 10 });
	/** Workspace lock: parentTaskId (or taskId) → active task using that workspace. */
	private readonly workspaceLocks = new Map<string, string>();
	private readonly eventAckCursors = new Map<string, number>();
	/** Insertion-ordered deviceIds of ack cursors, for size-bounded eviction. */
	private readonly eventAckCursorDevices: string[] = [];
	private maintenanceTimer?: ReturnType<typeof setInterval>;
	private httpClose: (() => Promise<void>) | null = null;
	readonly journal: ShutdownJournal;

	constructor(config?: RunnerConfig, journal?: ShutdownJournal) {
		this.config = config ?? loadConfig();
		this.journal = journal ?? new ShutdownJournal(this.config.dataDir);
		this.auth = new AuthStore(this.config.dataDir, this.config.sessionSecret);
		this.tasks = new TaskStore(this.config.dataDir, this.config.leaseTtlMs);
		this.events = new EventLog(this.config.dataDir);
		this.disposeEventListener = this.events.onDidAppend((event) => this.broadcastEvent(event));
		this.secrets = new SecretsStore(this.config.dataDir, this.config.masterKey);
		this.providers = new ProviderStore(
			this.config.dataDir,
			this.config.masterKey,
			{
				allowedProviderOrigins: this.config.allowedProviderOrigins,
				originPolicy: this.config.providerOriginPolicy,
			},
		);
		this.isolator = new DockerIsolator(this.config.dockerHost);
	}

	async start(): Promise<void> {
		const previousShutdown = this.journal.consume();
		const interrupted = this.tasks.listActive();
		if (interrupted.length > 0) {
			const reason = `${describeShutdown(previousShutdown)} Its work was not saved — resubmit to continue.`;
			console.warn(
				`[orbit-runner] ${interrupted.length} task(s) were interrupted by the previous stop (${previousShutdown.reason}).`,
			);
			for (const task of interrupted) {
				const target = canTransition(task.state, 'LOST') ? 'LOST' : 'FAILED';
				if (canTransition(task.state, target)) {
					this.tasks.transition(task.taskId, target, reason);
					this.events.append(task.taskId, 'task.recovered', {
						from: task.state,
						to: target,
						reason,
						shutdown: previousShutdown.reason,
						shutdownError: previousShutdown.error,
					});
				}
			}
		}
		this.dockerOk = await this.isolator.ping();
		if (!this.dockerOk) {
			if (!this.config.allowLocalIsolator) {
				throw new Error(
					'Docker is required for task isolation. Start Docker, or set ORBIT_RUNNER_ALLOW_LOCAL_ISOLATOR=true for insecure local-process fallback (dev only).',
				);
			}
			console.warn(
				'[orbit-runner] Docker unavailable — ORBIT_RUNNER_ALLOW_LOCAL_ISOLATOR=true; using local process isolator. Task isolation is reduced. Do not use in production.',
			);
			this.isolator = new LocalProcessIsolator();
		}
		if (this.dockerOk) {
			await this.isolator.emergencyStopLabeled(this.config.runnerId);
		}

		const app = createDashboardApp({
			config: this.config,
			auth: this.auth,
			tasks: this.tasks,
			secrets: this.secrets,
			providers: this.providers,
			isolator: this.isolator,
			startedAt: this.startedAt,
			dockerOk: this.dockerOk,
			onEmergencyStop: async () => {
				const active = this.tasks.listActive();
				this.interruptActiveTasks('emergency');
				const containers = await this.isolator.emergencyStopLabeled(this.config.runnerId);
				return { tasks: active.length, containers };
			},
			onCancelTask: (taskId) => this.cancelTask(taskId, 'cancelled from dashboard'),
			onRevokeDevice: (deviceId) => this.revokeDevice(deviceId),
			onRevokeAllDevices: () => this.revokeAllDevices(),
		});

		this.httpServer = serve({
			fetch: app.fetch,
			hostname: this.config.bind,
			port: this.config.httpPort,
		});
		this.httpClose = () => new Promise<void>((resolve) => {
			const server = this.httpServer as { close?: (cb?: (err?: Error) => void) => void } | null;
			if (!server?.close) {
				resolve();
				return;
			}
			server.close(() => resolve());
		});

		this.maintenanceTimer = setInterval(() => {
			try {
				this.auth.purgeExpiredSessions();
				this.pruneOldWorkspaces();
			} catch (err) {
				console.warn('[orbit-runner] maintenance error', err);
			}
		}, 60 * 60_000);
		this.maintenanceTimer.unref?.();

		this.transport = new DirectWebSocketTransport(
			{ host: this.config.bind, port: this.config.wsPort, path: '/ws' },
			{
				onConnection: (session) => this.onConnection(session),
				onMessage: (session, envelope) => this.onMessage(session, envelope),
				onClose: (session) => {
					const state = this.sessions.get(session.id);
					if (state?.authTimer) clearTimeout(state.authTimer);
					this.sessions.delete(session.id);
					this.pruneEventAckCursorsIfIdle(state?.deviceId);
				},
			},
		);
		await this.transport.start();

		// Warm the task image in the background so the first task does not pay a
		// multi-minute download. Failures here are non-fatal: executeTask pulls
		// on demand and reports progress to the editor.
		if (this.dockerOk) {
			void this.warmTaskImage();
		}

		const diag = collectDiagnostics(this.config);
		console.log(`[orbit-runner] dashboard http://${this.config.bind}:${this.config.httpPort}`);
		console.log(`[orbit-runner] websocket ws://${this.config.bind}:${this.config.wsPort}/ws`);
		console.log(`[orbit-runner] runnerId=${this.config.runnerId} docker=${this.dockerOk} data=${diag.dataDir}`);
		console.log('[orbit-runner] UI label: Local | Self-hosted Runner');
	}

	/**
	 * @param opts.recordShutdown Pass false when the shutdown journal already
	 * describes a crash, so draining does not overwrite it with a clean stop.
	 * @param opts.cause Distinguishes operator signal vs crash. Infrastructure
	 * stops must NEVER surface as CANCELLED — that reads as the user canceling
	 * from Orbit when they did nothing of the sort.
	 */
	async stop(opts: { recordShutdown?: boolean; cause?: 'signal' | 'crash' | 'emergency' } = {}): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;
		const cause = opts.cause ?? 'signal';
		if (opts.recordShutdown !== false) {
			this.journal.write({ reason: 'clean' });
		}
		if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
		// Drop pending queue requeues so no task can start after shutdown begins.
		for (const timer of this.queueRequeueTimers.values()) clearTimeout(timer);
		this.queueRequeueTimers.clear();
		this.queueRequeueCount.clear();
		await this.transport?.stop();
		this.interruptActiveTasks(cause);
		await this.isolator.emergencyStopLabeled(this.config.runnerId).catch(() => 0);
		await Promise.allSettled([...this.activeExecutions.values()]);
		await this.httpClose?.().catch(() => undefined);
		this.httpServer = null;
		this.httpClose = null;
		this.auth.close();
		this.tasks.close();
		this.disposeEventListener();
		this.events.close();
		this.secrets.close();
		this.providers.close();
	}

	/**
	 * Ends every non-terminal task because the *runner* is going away — not
	 * because the user cancelled. Uses FAILED (or LOST when FAILED is illegal)
	 * so the editor never shows "Remote task cancelled".
	 */
	private interruptActiveTasks(cause: 'signal' | 'crash' | 'emergency'): void {
		const reason = interruptReasonForCause(cause);
		for (const task of this.tasks.listActive()) {
			try {
				this.cancelFlags.set(task.taskId, true);
				this.taskAbortControllers.get(task.taskId)?.abort(reason);
				if (task.containerId) void this.isolator.destroy(task.containerId).catch(() => undefined);
				this.resolvePendingApprovalsForTask(task.taskId, reason);
				const target = canTransition(task.state, 'FAILED')
					? 'FAILED'
					: canTransition(task.state, 'LOST')
						? 'LOST'
						: null;
				if (!target) continue;
				const before = task.state;
				this.tasks.transition(task.taskId, target, reason);
				this.emitState(task.taskId, before, target, reason);
			} catch {
				/* best effort during drain */
			}
		}
	}

	private onConnection(session: TransportSession): void {
		// Bound the session map: evict the oldest *unauthenticated* sessions when
		// over cap. Authenticated (paired device) sessions are never evicted here —
		// they close via the transport. This only sheds idle/handshake connections,
		// which already time out after 15s anyway.
		if (this.sessions.size >= MAX_SESSION_ENTRIES) {
			for (const [id, s] of this.sessions) {
				if (this.sessions.size < MAX_SESSION_ENTRIES) break;
				if (s.authenticated) continue;
				if (s.authTimer) clearTimeout(s.authTimer);
				this.sessions.delete(id);
				this.transport?.getSession(id)?.close(1013, 'server busy');
			}
		}
		const state: SessionState = {
			authenticated: false,
			capabilities: { ...V1_CAPABILITIES },
			subscriptions: new Set(),
		};
		state.authTimer = setTimeout(() => {
			if (!state.authenticated) session.close(4001, 'authentication timeout');
		}, 15_000);
		this.sessions.set(session.id, state);
		session.send(
			createEnvelope('welcome', {
				runnerId: this.config.runnerId,
				runnerVersion: this.config.runnerVersion,
				protocol: 'orbit-runner-protocol/1',
				capabilities: V1_CAPABILITIES,
				uiLabel: 'Self-hosted Runner',
				transportMode: 'direct',
			}),
		);
	}

	private async onMessage(session: TransportSession, envelope: Envelope): Promise<void> {
		const state = this.sessions.get(session.id);
		if (!state) return;

		const reply = (type: Parameters<typeof createEnvelope>[0], payload: unknown) => {
			session.send(createEnvelope(type, payload, envelope.id));
		};

		try {
			switch (envelope.type) {
				case 'hello':
					return;
				case 'pair.redeem': {
					const p = envelope.payload as {
						pairingCode: string;
						deviceName: string;
					};
					const rateKey = `pair:${session.remoteAddress ?? 'unknown'}`;
					if (!this.pairRedeemLimiter.allow(rateKey)) {
						reply('error', {
							code: 'RATE_LIMITED',
							message: 'Too many pairing attempts. Try again in a few minutes.',
							retriable: true,
						});
						return;
					}
					try {
						const result = this.auth.redeemPairing(p.pairingCode, p.deviceName);
						state.authenticated = true;
						state.deviceId = result.deviceId;
						if (state.authTimer) clearTimeout(state.authTimer);
						this.pairRedeemLimiter.reset(rateKey);
						reply('pair.result', { runnerId: this.config.runnerId, ...result });
					} catch (err) {
						const code = err instanceof PairingError ? err.code : 'PAIR_FAILED';
						reply('error', {
							code,
							message: err instanceof Error ? err.message : String(err),
							retriable: false,
						});
					}
					return;
				}
				case 'auth': {
					const p = envelope.payload as { deviceId: string; credential: string };
					const ok = this.auth.authenticateDevice(p.deviceId, p.credential);
					if (ok) {
						state.authenticated = true;
						state.deviceId = p.deviceId;
						if (state.authTimer) clearTimeout(state.authTimer);
						reply('auth.result', {
							ok: true,
							capabilities: V1_CAPABILITIES,
						});
					} else if (state.authenticated) {
						// Do not wipe an already-authenticated task session on a bad retry.
						reply('auth.result', {
							ok: false,
							error: 'Invalid credentials',
						});
					} else {
						state.authenticated = false;
						state.deviceId = undefined;
						reply('auth.result', {
							ok: false,
							error: 'Invalid credentials',
						});
					}
					return;
				}
				case 'heartbeat': {
					reply('heartbeat.ack', {
						serverTs: Date.now(),
						capabilities: V1_CAPABILITIES,
					});
					return;
				}
				case 'capabilities.negotiate': {
					const p = envelope.payload as { requested: Partial<Capabilities> };
					const result = negotiateCapabilities(p.requested);
					state.capabilities = result.agreed;
					reply('capabilities.result', result);
					return;
				}
				default:
					break;
			}

			if (!state.authenticated) {
				reply('error', {
					code: 'UNAUTHORIZED',
					message: 'Authenticate or redeem pairing code first',
					retriable: false,
				});
				return;
			}

			switch (envelope.type) {
				case 'task.create': {
					const p = envelope.payload as {
						taskId?: string;
						parentTaskId?: string;
						prompt: string;
						model: { provider: string; modelId: string; baseUrl?: string };
						git: {
							provider: 'github' | 'gitlab';
							repoUrl: string;
							branch?: string;
							commit: string;
							shallow?: boolean;
						};
						requestedCapabilities?: Partial<Capabilities>;
						metadata?: Record<string, unknown>;
					};
					if (p.requestedCapabilities) {
						const neg = negotiateCapabilities(p.requestedCapabilities);
						if (neg.unsupported.length) {
							reply('error', {
								code: 'CAPABILITY_UNSUPPORTED',
								message: `Unsupported capabilities: ${neg.unsupported.join(', ')}`,
								retriable: false,
							});
							return;
						}
					}
					if (p.parentTaskId) {
						const parent = this.tasks.get(p.parentTaskId);
						if (!parent || parent.deviceId !== state.deviceId) {
							reply('error', { code: 'TASK_NOT_FOUND', message: 'Continuation task was not found', retriable: false });
							return;
						}
						const sameRepo = parent.git.repoUrl === p.git.repoUrl;
						const sameBranch = !parent.git.branch || !p.git.branch || parent.git.branch === p.git.branch;
						if (parent.state !== 'COMPLETED' || !parent.workspacePath || !sameRepo || !sameBranch) {
							reply('error', { code: 'CONTINUATION_UNAVAILABLE', message: 'Continuation requires a completed task on the same repository', retriable: false });
							return;
						}
						const lockHolder = this.workspaceLocks.get(p.parentTaskId);
						if (lockHolder && this.tasks.get(lockHolder) && !['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LOST'].includes(this.tasks.get(lockHolder)!.state)) {
							reply('error', {
								code: 'CONTINUATION_UNAVAILABLE',
								message: `Another continuation task (${lockHolder}) is already using this workspace`,
								retriable: true,
							});
							return;
						}
					}
					try {
						assertAllowedRemote({ ...p.git, shallow: p.git.shallow ?? true });
					} catch (err) {
						reply('error', {
							code: 'INVALID_GIT',
							message: err instanceof Error ? err.message : String(err),
							retriable: false,
						});
						return;
					}
					if (p.taskId) {
						const existing = this.tasks.get(p.taskId);
						if (existing) {
							if (!state.deviceId || existing.deviceId !== state.deviceId) {
								reply('error', { code: 'UNAUTHORIZED', message: 'Task ID belongs to another paired device', retriable: false });
								return;
							}
							const sameRequest = existing.prompt === p.prompt
								&& JSON.stringify(existing.model) === JSON.stringify(p.model)
								&& JSON.stringify(existing.git) === JSON.stringify({ ...p.git, shallow: p.git.shallow ?? true });
							if (!sameRequest) {
								reply('error', { code: 'TASK_ID_CONFLICT', message: 'Task ID was already used for a different request', retriable: false });
								return;
							}
							reply('task.created', { taskId: existing.taskId, state: existing.state });
							return;
						}
					}
					const task = this.tasks.create({
						taskId: p.taskId,
						prompt: p.prompt,
						model: p.model,
						git: { ...p.git, shallow: p.git.shallow ?? true },
						deviceId: state.deviceId,
						metadata: {
							...(p.metadata ?? {}),
							parentTaskId: p.parentTaskId,
							agreedCapabilities: p.requestedCapabilities
								? negotiateCapabilities(p.requestedCapabilities).agreed
								: state.capabilities,
						},
					});
					if (p.parentTaskId) {
						this.workspaceLocks.set(p.parentTaskId, task.taskId);
					} else {
						this.workspaceLocks.set(task.taskId, task.taskId);
					}
					this.tasks.queue(task.taskId);
					reply('task.created', { taskId: task.taskId, state: 'QUEUED' });
					this.emitState(task.taskId, 'CREATED', 'QUEUED');
					this.startTaskExecution(task.taskId);
					return;
				}
				case 'task.subscribe':
				case 'event.replay': {
					const p = envelope.payload as { taskId: string; fromSeq: number };
					const task = this.requireTaskAccess(state, p.taskId);
					const pending = [...this.pendingApprovals.values()].find(a => a.taskId === p.taskId)?.payload;
					reply('task.snapshot', {
						taskId: p.taskId,
						state: task.state,
						lastSeq: this.events.latestSeq(p.taskId),
						error: task.error ?? undefined,
						pendingApproval: pending,
					});
					// Replay first, then join live fan-out, then catch up any events
					// appended between the last replay page and subscription — avoids
					// live high-seq events interleaving mid-replay (editor drops gaps).
					let nextSeq = p.fromSeq;
					const maxReplayEvents = 5_000;
					let replayed = 0;
					const sendReplayPage = async () => {
						while (nextSeq <= this.events.latestSeq(p.taskId) && replayed < maxReplayEvents) {
							const page = this.events.replay(p.taskId, nextSeq, 200);
							if (page.length === 0) break;
							for (const ev of page) {
								session.send(this.eventEnvelope(ev));
								replayed++;
							}
							nextSeq = page[page.length - 1]!.seq + 1;
							// Yield between pages so other sockets stay responsive.
							await new Promise((r) => setImmediate(r));
						}
					};
					await sendReplayPage();
					state.subscriptions.add(p.taskId);
					await sendReplayPage();
					return;
				}
				case 'task.unsubscribe': {
					const p = envelope.payload as { taskId: string };
					this.requireTaskAccess(state, p.taskId);
					state.subscriptions.delete(p.taskId);
					return;
				}
				case 'task.accept': {
					const p = envelope.payload as { taskId: string };
					this.requireTaskAccess(state, p.taskId);
					const before = this.tasks.get(p.taskId);
					if (!before) {
						reply('error', { code: 'NOT_FOUND', message: 'Task not found', retriable: false });
						return;
					}
					// Optional explicit accept: auto-start already assigns. If still
					// queued, assign now; if already leased, return the existing lease.
					const assigned = before.state === 'QUEUED'
						? this.tasks.assign(p.taskId)
						: before;
					if (!assigned.leaseId || !assigned.leaseExpiresAt) {
						reply('error', {
							code: 'INVALID_STATE',
							message: `Task cannot be accepted in state ${assigned.state}`,
							retriable: false,
						});
						return;
					}
					if (before.state === 'QUEUED' && assigned.state === 'ASSIGNED') {
						this.emitState(p.taskId, 'QUEUED', 'ASSIGNED');
					}
					reply('task.lease', {
						taskId: assigned.taskId,
						leaseId: assigned.leaseId,
						fenceToken: assigned.fenceToken,
						expiresAt: assigned.leaseExpiresAt,
					});
					return;
				}
				case 'task.lease.renew': {
					const p = envelope.payload as {
						taskId: string;
						leaseId: string;
						fenceToken: number;
					};
					this.requireTaskAccess(state, p.taskId);
					const lease = this.tasks.renewLease(p.taskId, p.leaseId, p.fenceToken);
					reply('task.lease', {
						taskId: p.taskId,
						...lease,
					});
					return;
				}
				case 'task.cancel': {
					const p = envelope.payload as { taskId: string; reason?: string };
					this.requireTaskAccess(state, p.taskId);
					this.cancelTask(p.taskId, p.reason || 'cancelled from editor');
					return;
				}
			case 'event.ack': {
				const p = envelope.payload as { taskId: string; lastAckSeq: number };
				this.requireTaskAccess(state, p.taskId);
				const key = `${state.deviceId}:${p.taskId}`;
				const prev = this.eventAckCursors.get(key) ?? 0;
				if (typeof p.lastAckSeq === 'number' && p.lastAckSeq > prev) {
					this.eventAckCursors.set(key, p.lastAckSeq);
					this.trackEventAckDevice(state.deviceId);
				}
				return;
			}
				case 'approval.response': {
					const p = envelope.payload as {
						taskId: string;
						approvalId: string;
						decision: 'allow' | 'deny';
						remember?: boolean;
					};
					this.requireTaskAccess(state, p.taskId);
					const pending = this.pendingApprovals.get(p.approvalId);
					if (!pending || pending.taskId !== p.taskId) {
						reply('error', {
							code: 'NOT_FOUND',
							message: `Unknown approvalId: ${p.approvalId}`,
							retriable: false,
						});
						return;
					}
					{
						const allowed = p.decision === 'allow';
						if (allowed && p.remember) {
							const allowedApprovals = this.taskAllowedApprovals.get(p.taskId) ?? new Set<string>();
							allowedApprovals.add(approvalFingerprint(pending.toolName, pending.payload.toolArgs));
							this.taskAllowedApprovals.set(p.taskId, allowedApprovals);
							const approvalClass = approvalClassOf(pending.toolName);
							if (approvalClass) {
								const current = this.taskAutoApprove.get(p.taskId);
								if (current) {
									current[approvalClass] = true;
								} else {
									this.taskAutoApprove.set(p.taskId, { [approvalClass]: true });
								}
							}
						}
						this.events.append(p.taskId, 'approval.resolved', {
							approvalId: p.approvalId,
							toolCallId: pending.payload.toolCallId,
							decision: p.decision,
							remember: !!p.remember,
						});
						pending.resolve(allowed);
					}
					return;
				}
				case 'provider.catalog.request': {
					reply('provider.catalog.response', {
						providers: this.providers.listCatalog(),
						orbitProviderRemote: 'unavailable',
						automaticRouting: 'unsupported',
					});
					return;
				}
				case 'provider.provision.request': {
					const p = envelope.payload as {
						providerId: string;
						displayName: string;
						apiKey?: string;
						baseUrl?: string;
						headersJSON?: string;
						models?: Array<{
							modelId: string;
							displayName?: string;
							capabilities?: Record<string, unknown>;
						}>;
						source?: 'editor_copy' | 'dashboard' | 'local';
						configVersion?: string;
						userConfirmed: true;
					};
					try {
						const entry = this.providers.provision({
							providerId: p.providerId,
							displayName: p.displayName,
							apiKey: p.apiKey,
							baseUrl: p.baseUrl,
							headersJSON: p.headersJSON,
							models: (p.models ?? []) as never,
							source: p.source ?? 'editor_copy',
							configVersion: p.configVersion ?? '1',
						});
						reply('provider.provision.result', {
							ok: true,
							providerId: entry.providerId,
							fingerprint: entry.fingerprint,
						});
					} catch (err) {
						const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
							? (err as { code: string }).code
							: 'provision_failed';
						reply('provider.provision.result', {
							ok: false,
							providerId: p.providerId,
							error: err instanceof Error ? err.message : String(err),
							code,
						});
					}
					return;
				}
				case 'provider.revoke.request': {
					const p = envelope.payload as { providerId: string };
					const ok = this.providers.revoke(p.providerId);
					reply('provider.revoke.result', { ok, providerId: p.providerId });
					return;
				}
				case 'provider.probe.request': {
					const p = envelope.payload as { providerId: string; baseUrl?: string };
					let baseUrl = p.baseUrl;
					if (!baseUrl) {
						const catalog = this.providers.listCatalog().find(e => e.providerId === p.providerId);
						if (catalog) {
							const resolved = this.providers.resolveModel(p.providerId, catalog.models[0]?.modelId ?? 'probe');
							if (resolved.ok) {
								baseUrl = resolved.baseUrl;
							}
						}
					}
					if (!baseUrl) {
						baseUrl = defaultBaseUrlForProvider(p.providerId) ?? undefined;
					}
					if (!baseUrl) {
						reply('provider.probe.result', {
							ok: false,
							providerId: p.providerId,
							models: [],
							probedAt: Date.now(),
							error: `No base URL for provider "${p.providerId}"`,
							code: 'probe_failed',
						});
						return;
					}
					try {
						assertProviderEndpointAllowed({
							providerId: p.providerId,
							baseUrl,
							builtInBaseUrl: defaultBaseUrlForProvider(p.providerId),
							allowedOrigins: new Set(this.config.allowedProviderOrigins),
							policy: this.config.providerOriginPolicy,
						});
					} catch (err) {
						reply('provider.probe.result', {
							ok: false,
							providerId: p.providerId,
							models: [],
							probedAt: Date.now(),
							error: err instanceof Error ? err.message : String(err),
							code: err instanceof EndpointNotAllowedError ? 'endpoint_not_allowed' : 'probe_failed',
						});
						return;
					}
					const result = await probeLocalProvider(p.providerId, baseUrl);
					reply('provider.probe.result', {
						ok: result.ok,
						providerId: p.providerId,
						models: result.ok ? result.models : [],
						probedAt: result.probedAt,
						error: result.ok ? undefined : result.error,
						code: result.ok ? undefined : 'probe_failed',
					});
					return;
				}
				case 'model.resolve.request': {
					const p = envelope.payload as { providerId: string; modelId: string };
					const resolved = this.providers.resolveModel(p.providerId, p.modelId);
					if (!resolved.ok) {
						reply('model.resolve.result', {
							ok: false,
							providerId: p.providerId,
							modelId: p.modelId,
							error: resolved.reason,
							code: resolved.code,
						});
					} else {
						reply('model.resolve.result', {
							ok: true,
							providerId: p.providerId,
							modelId: p.modelId,
							fingerprint: resolved.provider.fingerprint,
							capabilities: resolved.model.capabilities,
						});
					}
					return;
				}
				case 'device.revoke': {
					const deviceId = state.deviceId;
					if (deviceId) this.cancelTasksForDevice(deviceId);
					const ok = !!deviceId && this.auth.revokeDevice(deviceId);
					reply('device.revoke.result', { ok });
					if (deviceId) setTimeout(() => this.closeDeviceSessions(deviceId), 100);
					return;
				}
				default:
					reply('error', {
						code: 'UNKNOWN_TYPE',
						message: `Unhandled type ${envelope.type}`,
						retriable: false,
					});
			}
		} catch (err) {
			if (err instanceof ProtocolAccessError) {
				reply('error', {
					code: err.code,
					message: err.message,
					retriable: false,
				});
				return;
			}
			reply('error', {
				code: 'INTERNAL',
				message: err instanceof Error ? err.message : String(err),
				retriable: true,
			});
		}
	}

	private requireTaskAccess(state: SessionState, taskId: string) {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new ProtocolAccessError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
		}
		if (!state.deviceId || task.deviceId !== state.deviceId) {
			throw new ProtocolAccessError('UNAUTHORIZED', 'Task does not belong to this paired device');
		}
		return task;
	}

	/** Track a device that has at least one ack cursor (most-recent at the end), evicting oldest over cap. */
	private trackEventAckDevice(deviceId: string | undefined): void {
		if (!deviceId) return;
		const idx = this.eventAckCursorDevices.indexOf(deviceId);
		if (idx >= 0) this.eventAckCursorDevices.splice(idx, 1);
		this.eventAckCursorDevices.push(deviceId);
		while (this.eventAckCursors.size > MAX_EVENT_ACK_CURSORS && this.eventAckCursorDevices.length > 0) {
			const oldest = this.eventAckCursorDevices.shift();
			if (!oldest) break;
			const prefix = `${oldest}:`;
			for (const key of this.eventAckCursors.keys()) {
				if (key.startsWith(prefix)) this.eventAckCursors.delete(key);
			}
		}
	}

	/** Drop a device's ack cursors once it has no live sessions (it has gone fully offline). */
	private pruneEventAckCursorsIfIdle(deviceId: string | undefined): void {
		if (!deviceId) return;
		for (const s of this.sessions.values()) {
			if (s.deviceId === deviceId) return; // still connected elsewhere
		}
		const prefix = `${deviceId}:`;
		for (const key of this.eventAckCursors.keys()) {
			if (key.startsWith(prefix)) this.eventAckCursors.delete(key);
		}
		const idx = this.eventAckCursorDevices.indexOf(deviceId);
		if (idx >= 0) this.eventAckCursorDevices.splice(idx, 1);
	}

	private closeDeviceSessions(deviceId: string): void {
		if (!this.transport) return;
		for (const [sessionId, state] of this.sessions) {
			if (state.deviceId === deviceId) this.transport.getSession(sessionId)?.close(4001, 'device revoked');
		}
	}

	private revokeDevice(deviceId: string): boolean {
		this.cancelTasksForDevice(deviceId);
		const ok = this.auth.revokeDevice(deviceId);
		if (ok) this.closeDeviceSessions(deviceId);
		return ok;
	}

	private cancelTasksForDevice(deviceId: string): void {
		for (const task of this.tasks.listActive()) {
			if (task.deviceId === deviceId) this.cancelTask(task.taskId, 'owning device revoked');
		}
	}

	private revokeAllDevices(): number {
		const count = this.auth.revokeAllDevices();
		for (const state of this.sessions.values()) {
			if (state.deviceId) this.closeDeviceSessions(state.deviceId);
		}
		return count;
	}

	private cancelTask(taskId: string, reason: string) {
		const before = this.tasks.get(taskId);
		if (!before) throw new Error(`Task not found: ${taskId}`);
		this.cancelFlags.set(taskId, true);
		this.queueRequeueCount.delete(taskId);
		const requeueTimer = this.queueRequeueTimers.get(taskId);
		if (requeueTimer) {
			clearTimeout(requeueTimer);
			this.queueRequeueTimers.delete(taskId);
		}
		this.taskAbortControllers.get(taskId)?.abort(reason);
		if (before.containerId) void this.isolator.destroy(before.containerId).catch(() => undefined);
		this.resolvePendingApprovalsForTask(taskId, reason);
		const task = this.tasks.cancel(taskId, reason);
		if (before.state !== task.state) {
			if (before.state !== 'CREATED' && before.state !== 'QUEUED' && before.state !== 'WAITING_FOR_APPROVAL') {
				this.emitState(taskId, before.state, 'CANCELLING', reason);
				this.emitState(taskId, 'CANCELLING', task.state, reason);
			} else {
				this.emitState(taskId, before.state, task.state, reason);
			}
		}
		return task;
	}

	private resolvePendingApprovalsForTask(taskId: string, reason: string): void {
		for (const [approvalId, pending] of [...this.pendingApprovals]) {
			if (pending.taskId !== taskId) continue;
			this.events.append(taskId, 'approval.resolved', {
				approvalId,
				toolCallId: pending.payload.toolCallId,
				decision: 'deny',
				reason,
			});
			pending.resolve(false);
		}
	}

	private eventEnvelope(event: TaskEvent): Envelope {
		return createEnvelope('task.event', {
			taskId: event.taskId,
			seq: event.seq,
			kind: event.kind,
			data: event.data,
			ts: event.ts,
		});
	}

	private broadcastToTask(taskId: string, envelope: Envelope): void {
		const ownerDeviceId = this.tasks.get(taskId)?.deviceId;
		if (!ownerDeviceId || !this.transport) return;
		for (const [sessionId, state] of this.sessions) {
			if (!state.authenticated || state.deviceId !== ownerDeviceId || !state.subscriptions.has(taskId)) continue;
			this.transport.getSession(sessionId)?.send(envelope);
		}
	}

	private broadcastEvent(event: TaskEvent): void {
		this.broadcastToTask(event.taskId, this.eventEnvelope(event));
	}

	private emitState(
		taskId: string,
		from: string,
		to: string,
		reason?: string,
	): void {
		const task = this.tasks.get(taskId);
		const data: Record<string, unknown> = { from, to, reason };
		if (to === 'PREPARING_WORKSPACE' && task?.git) {
			data.repoUrl = task.git.repoUrl;
			data.branch = task.git.branch;
			data.commit = task.git.commit;
		}
		this.broadcastToTask(
			taskId,
			createEnvelope('task.state', {
				taskId,
				from,
				to,
				reason,
			}),
		);
		const ev = this.events.append(taskId, 'state', data);
		void ev;
	}

	private async executeTask(taskId: string): Promise<void> {
		if (this.stopping) return;
		if (this.running.size >= this.config.maxConcurrentTasks) {
			const attempt = (this.queueRequeueCount.get(taskId) ?? 0) + 1;
			const { delay, overloaded } = queueBackoffDelay(attempt);
			if (overloaded) {
				this.queueRequeueCount.delete(taskId);
				this.events.append(taskId, 'queue.wait', { reason: 'overloaded — too many requeues' });
				try {
					this.tasks.transition(taskId, 'FAILED', 'Runner is overloaded and could not start this task.');
					this.emitState(taskId, 'QUEUED', 'FAILED', 'Runner is overloaded and could not start this task.');
				} catch { /* best effort */ }
				return;
			}
			this.queueRequeueCount.set(taskId, attempt);
			this.events.append(taskId, 'queue.wait', { reason: 'max concurrent', attempt });
			// Track the requeue timer so stop()/cancel() can clear it — an orphaned
			// timer would otherwise fire after shutdown began (the executeTask
			// `stopping` guard makes that harmless, but clearing it is cleaner and
			// lets the event loop drain promptly on shutdown).
			const existingTimer = this.queueRequeueTimers.get(taskId);
			if (existingTimer) clearTimeout(existingTimer);
			const requeueTimer = setTimeout(() => {
				this.queueRequeueTimers.delete(taskId);
				this.startTaskExecution(taskId);
			}, delay);
			this.queueRequeueTimers.set(taskId, requeueTimer);
			return;
		}
		this.queueRequeueCount.delete(taskId);
		const pendingRequeue = this.queueRequeueTimers.get(taskId);
		if (pendingRequeue) {
			clearTimeout(pendingRequeue);
			this.queueRequeueTimers.delete(taskId);
		}

		const task = this.tasks.get(taskId);
		if (!task || task.state === 'CANCELLED') return;

		this.running.add(taskId);
		this.cancelFlags.set(taskId, false);
		const taskAbortController = new AbortController();
		this.taskAbortControllers.set(taskId, taskAbortController);
		let containerId: string | null = null;
		let taskTimeout: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const deadlineAt = Date.now() + this.config.taskTimeoutMs;
		taskTimeout = setTimeout(() => {
			timedOut = true;
			this.cancelFlags.set(taskId, true);
			taskAbortController.abort('Task timed out');
			const activeContainer = this.tasks.get(taskId)?.containerId;
			if (activeContainer) void this.isolator.destroy(activeContainer).catch(() => undefined);
			this.resolvePendingApprovalsForTask(taskId, 'Task timed out');
		}, this.config.taskTimeoutMs);

		try {
			const beforeAssign = this.tasks.get(taskId);
			if (!beforeAssign || beforeAssign.state === 'CANCELLED') return;
			if (beforeAssign.state === 'QUEUED') {
				this.tasks.assign(taskId);
				this.emitState(taskId, 'QUEUED', 'ASSIGNED');
			} else if (beforeAssign.state !== 'ASSIGNED') {
				// Another path already moved past assign, or task is terminal.
				return;
			}

			this.tasks.transition(taskId, 'PROVISIONING');
			this.emitState(taskId, 'ASSIGNED', 'PROVISIONING');

			this.tasks.transition(taskId, 'PREPARING_WORKSPACE');
			this.emitState(taskId, 'PROVISIONING', 'PREPARING_WORKSPACE');

			const parentTaskId = typeof task.metadata.parentTaskId === 'string' ? task.metadata.parentTaskId : undefined;
			const parentTask = parentTaskId ? this.tasks.get(parentTaskId) : null;
			const prepared = parentTask?.workspacePath
				? inspectPreparedWorkspace(parentTask.workspacePath, this.config.trustRepositoryConfig)
				: await prepareWorkspace(
					this.config.workspacesDir,
					taskId,
					task.git,
					this.config.trustRepositoryConfig,
					deadlineAt,
					taskAbortController.signal,
					this.config.credentialedRepositories,
					(stage) => this.emitPrepareProgress(taskId, stage),
				);
			this.tasks.setWorkspace(taskId, prepared.path);
			if (parentTaskId) this.events.append(taskId, 'task.continued', { parentTaskId });
			const runnerConfig = this.config.trustRepositoryConfig ? prepared.runnerConfig : null;
			const workspaceOwner = statSync(prepared.path);
			if (prepared.hasRunnerConfig && !runnerConfig) {
				this.events.append(taskId, 'environment.config.ignored', {
					reason: 'Repository configuration requires explicit operator opt-in',
				});
			}

			// The task image is ~1 GB. Pulling it lazily here — with progress — is
			// far better than letting createTaskContainer fail with a bare
			// "No such image" on a host that has never run a task.
			await this.ensureTaskImage(taskId);

			this.emitTaskProgress(taskId, 'container', 'Starting the task container…');
			const container = await this.isolator.createTaskContainer(
				{
					taskId,
					runnerId: this.config.runnerId,
					workspaceHostPath: `${this.config.workspacesHostDir}/${parentTaskId ?? taskId}`,
					env: runnerConfig?.setup?.env,
					memoryMb: runnerConfig?.resources?.memoryMb,
					cpus: runnerConfig?.resources?.cpus,
					networkEgress: runnerConfig?.network?.egress,
					workspaceUid: workspaceOwner.uid,
					workspaceGid: workspaceOwner.gid,
				},
				runnerConfig,
			);
			containerId = container.containerId;
			this.tasks.setContainer(taskId, containerId);

			if (runnerConfig?.setup?.install?.length) {
				this.events.append(taskId, 'environment.setup.start', {
					commands: runnerConfig.setup.install.length,
				});
				for (let index = 0; index < runnerConfig.setup.install.length; index++) {
					const cmd = runnerConfig.setup.install[index];
					if (this.cancelFlags.get(taskId)) throw new Error('Task cancelled during environment setup');
					const setup = await this.isolator.exec(containerId, ['bash', '-lc', cmd], {
						cwd: container.workspacePath,
						timeoutMs: Math.max(1, Math.min(600_000, deadlineAt - Date.now())),
					});
					this.events.append(taskId, 'environment.setup.output', {
						index,
						exitCode: setup.exitCode,
						stdout: setup.stdout.slice(-12_000),
						stderr: setup.stderr.slice(-12_000),
					});
					if (setup.exitCode !== 0) {
						throw new Error(`Environment setup command ${index + 1} failed with exit code ${setup.exitCode}`);
					}
				}
				this.events.append(taskId, 'environment.setup.end', { ok: true });
			}

			this.tasks.transition(taskId, 'RUNNING');
			this.emitState(taskId, 'PREPARING_WORKSPACE', 'RUNNING');

			const maxIterations =
				runnerConfig?.agent?.maxIterations ?? this.config.agentMaxIterations;

			const previousDone = parentTaskId ? this.events.latestOfKind(parentTaskId, 'agent.done')?.data as { finalText?: unknown } | undefined : undefined;
			const previousFinal = typeof previousDone?.finalText === 'string' ? previousDone.finalText : '';
			const agentPrompt = parentTaskId
				? `Continue the prior task in the same remote workspace. Previous final response:\n${previousFinal.slice(0, 24_000)}\n\nNew request:\n${task.prompt}`
				: task.prompt;
			const chatMode = task.metadata.chatMode === 'plan' || task.metadata.chatMode === 'normal'
				? task.metadata.chatMode
				: 'agent';
			const readOnlyMode = chatMode !== 'agent';
			const seededAutoApprove: AutoApproveSettings = { ...parseAutoApprove(task.metadata as Record<string, unknown>) };
			this.taskAutoApprove.set(taskId, seededAutoApprove);
			const result = await runAgentLoop({
				taskId,
				prompt: agentPrompt,
				model: task.model,
				workspaceRoot: prepared.path,
				workspaceContainerRoot: container.workspacePath,
				containerId,
				isolator: this.isolator,
				providers: this.providers,
				events: this.events,
				maxIterations,
				chatMode,
				autoApprove: seededAutoApprove,
				systemPromptAppend: runnerConfig?.agent?.systemPromptAppend ?? '',
				allowedToolNames: readOnlyMode ? ['Read', 'Glob', 'Grep'] : undefined,
				shouldCancel: () => this.cancelFlags.get(taskId) === true,
				signal: taskAbortController.signal,
				deadlineAt,
				requestApproval: async (toolName, args, reason, toolCallId) => {
					const fingerprint = approvalFingerprint(toolName, args);
					if (this.taskAllowedApprovals.get(taskId)?.has(fingerprint)) {
						return true;
					}
					// Re-check class auto-approve (may have been enabled mid-task via Always Run).
					const liveAutoApprove = this.taskAutoApprove.get(taskId) ?? {};
					const approvalClass = approvalClassOf(toolName);
					if (approvalClass && liveAutoApprove[approvalClass]) {
						return true;
					}
					const approvalId = crypto.randomUUID();
					this.tasks.transition(taskId, 'WAITING_FOR_APPROVAL');
					this.emitState(taskId, 'RUNNING', 'WAITING_FOR_APPROVAL', reason);
					const payload = {
							taskId,
							approvalId,
							toolCallId,
							toolName,
							toolArgs: args,
							reason,
						};
					const approvalPromise = new Promise<boolean>((resolve) => {
						const timer = setTimeout(() => {
							this.pendingApprovals.delete(approvalId);
							this.events.append(taskId, 'approval.resolved', {
								approvalId,
								toolCallId,
								decision: 'deny',
								reason: 'Approval timed out',
							});
							resolve(false);
						}, 10 * 60 * 1000);
						this.pendingApprovals.set(approvalId, {
							taskId,
							toolName,
							payload,
							timer,
							resolve: (ok) => {
								clearTimeout(timer);
								this.pendingApprovals.delete(approvalId);
								resolve(ok);
							},
						});
					});
					// Persist first so live WS and replay share the same redacted payload.
					const recorded = this.events.append(taskId, 'approval.requested', payload);
					const safePayload = recorded.data as typeof payload;
					const pending = this.pendingApprovals.get(approvalId);
					if (pending) pending.payload = safePayload;
					this.broadcastToTask(taskId, createEnvelope('approval.request', safePayload));
					const allowed = await approvalPromise;
					if (this.cancelFlags.get(taskId)) return false;
					this.tasks.transition(taskId, 'RUNNING');
					this.emitState(taskId, 'WAITING_FOR_APPROVAL', 'RUNNING');
					return allowed;
				},
			});
			if (result.status === 'completed' && !this.cancelFlags.get(taskId) && !timedOut && !taskAbortController.signal.aborted) {
				// Host-side Cursor-like handoff: branch + commit + optional push, then patch.
				let branchTaskId = taskId;
				let walkId: string | undefined = typeof task.metadata.parentTaskId === 'string'
					? task.metadata.parentTaskId
					: undefined;
				const seen = new Set<string>();
				while (walkId && !seen.has(walkId)) {
					seen.add(walkId);
					branchTaskId = walkId;
					const ancestor = this.tasks.get(walkId);
					walkId = typeof ancestor?.metadata.parentTaskId === 'string'
						? ancestor.metadata.parentTaskId
						: undefined;
				}
				const agreedCaps = task.metadata.agreedCapabilities as Partial<Capabilities> | undefined;
				const allowGitPush = agreedCaps?.git_push !== false;
				this.emitTaskProgress(taskId, 'finalize', 'Committing changes and preparing the handoff…');
				const handoff = await finalizeTaskWorkspace({
					workspacePath: prepared.path,
					taskId,
					branchTaskId,
					git: task.git,
					credentialedRepositories: this.config.credentialedRepositories,
					deadlineAt,
					allowGitPush,
				});
				this.events.append(taskId, 'artifact.branch', {
					name: handoff.branchName,
					baseCommit: handoff.baseCommit,
					headCommit: handoff.headCommit,
					baseBranch: handoff.baseBranch,
					pushed: handoff.pushed,
					reason: handoff.pushReason,
					hasChanges: handoff.hasChanges,
				});
				if (handoff.pr) {
					this.events.append(taskId, 'artifact.pr', {
						url: handoff.pr.url,
						kind: handoff.pr.kind,
						baseBranch: handoff.pr.baseBranch,
						headBranch: handoff.pr.headBranch,
					});
				}
				this.events.append(taskId, 'artifact.patch', {
					baseCommit: handoff.baseCommit,
					patch: handoff.patch.patch,
					truncated: handoff.patch.truncated,
					exitCode: handoff.patch.exitCode,
				});
			}

			const finalEv = this.events.append(taskId, 'agent.done', result);
			void finalEv;

			if (timedOut) {
				const before = this.tasks.get(taskId);
				if (before && (before.state === 'RUNNING' || before.state === 'WAITING_FOR_APPROVAL')) {
					this.tasks.transition(taskId, 'TIMED_OUT', 'Task exceeded its configured time limit');
					this.emitState(taskId, before.state, 'TIMED_OUT', 'Task exceeded its configured time limit');
				}
			} else if (result.status === 'cancelled') {
				const before = this.tasks.get(taskId);
				// Infrastructure drain already moved the task to FAILED/LOST with a
				// precise reason. Do not overwrite that as CANCELLED — it would make
				// the editor say the user cancelled when they did not.
				if (before && !['CANCELLED', 'FAILED', 'LOST', 'TIMED_OUT', 'COMPLETED'].includes(before.state)) {
					const abortReason = this.taskAbortControllers.get(taskId)?.signal.reason;
					const reason = typeof abortReason === 'string' && abortReason.trim()
						? abortReason
						: 'cancelled';
					if (isInfrastructureInterruptReason(reason) && canTransition(before.state, 'FAILED')) {
						this.tasks.transition(taskId, 'FAILED', reason);
						this.emitState(taskId, before.state, 'FAILED', reason);
					} else {
						this.cancelTask(taskId, reason);
					}
				}
		} else if (result.status === 'failed') {
			this.tasks.transition(taskId, 'FINALIZING');
			this.emitState(taskId, 'RUNNING', 'FINALIZING');
			this.tasks.transition(taskId, 'FAILED', result.error);
			this.emitState(taskId, 'FINALIZING', 'FAILED', result.error);
		} else {
				this.tasks.transition(taskId, 'FINALIZING');
				this.emitState(taskId, 'RUNNING', 'FINALIZING');
				this.tasks.transition(taskId, 'COMPLETED');
				this.emitState(taskId, 'FINALIZING', 'COMPLETED');
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			try {
				const t = this.tasks.get(taskId);
				if (t && !['FAILED', 'CANCELLED', 'LOST', 'TIMED_OUT', 'COMPLETED'].includes(t.state)) {
					const from = t.state;
					const reason = isInfrastructureInterruptReason(message) ? message : message;
					if (timedOut && canTransition(t.state, 'TIMED_OUT')) {
						this.tasks.transition(taskId, 'TIMED_OUT', 'Task exceeded its configured time limit');
					} else if (canTransition(t.state, 'FAILED')) {
						this.tasks.transition(taskId, 'FAILED', reason);
					}
					const after = this.tasks.get(taskId)?.state;
					if (after === 'FAILED' || after === 'TIMED_OUT') {
						this.emitState(taskId, from, after, after === 'TIMED_OUT' ? 'Task exceeded its configured time limit' : reason);
					}
				}
			} catch {
				// ignore transition errors
			}
			this.events.append(taskId, 'task.error', { message });
			this.broadcastToTask(taskId, createEnvelope('error', {
				code: 'TASK_FAILED',
				message,
				retriable: false,
				relatedId: taskId,
			}));
		} finally {
			if (taskTimeout) clearTimeout(taskTimeout);
			if (containerId) {
				try {
					await this.isolator.destroy(containerId);
				} catch {
					// ignore
				}
				this.tasks.setContainer(taskId, null);
			}
			const parentTaskId = typeof this.tasks.get(taskId)?.metadata.parentTaskId === 'string'
				? String(this.tasks.get(taskId)!.metadata.parentTaskId)
				: undefined;
			const lockKey = parentTaskId ?? taskId;
			if (this.workspaceLocks.get(lockKey) === taskId) {
				this.workspaceLocks.delete(lockKey);
			}
			this.running.delete(taskId);
			this.taskAbortControllers.delete(taskId);
			this.taskAllowedApprovals.delete(taskId);
			this.taskAutoApprove.delete(taskId);
		this.queueRequeueCount.delete(taskId);
		const lingeringRequeue = this.queueRequeueTimers.get(taskId);
		if (lingeringRequeue) {
			clearTimeout(lingeringRequeue);
			this.queueRequeueTimers.delete(taskId);
		}
		clearTaskTodos(taskId);
			this.events.clearExtraSecrets(taskId);
		}
	}

	/**
	 * Emits a coarse setup stage. Everything between task creation and the first
	 * model token used to be silent — on a cold workspace that is routinely a
	 * minute of clone and container startup with nothing shown to the user.
	 */
	private emitTaskProgress(taskId: string, phase: string, message: string, extra?: Record<string, unknown>): void {
		try {
			this.events.append(taskId, 'setup.progress', { phase, message, ...extra });
		} catch (err) {
			console.warn(`[orbit-runner] failed to record progress for ${taskId}: ${summarizeError(err)}`);
		}
	}

	private emitPrepareProgress(taskId: string, stage: WorkspacePrepareStage): void {
		switch (stage.phase) {
			case 'clone':
				this.emitTaskProgress(taskId, 'clone', `Cloning ${shortRepoLabel(stage.repoUrl)}…`, {
					repoUrl: stage.repoUrl,
					branch: stage.branch,
				});
				return;
			case 'fetch':
				this.emitTaskProgress(taskId, 'fetch', 'Fetching the base commit…', { commit: stage.commit });
				return;
			case 'checkout':
				this.emitTaskProgress(taskId, 'checkout', `Checking out ${stage.ref}…`, { ref: stage.ref });
				return;
			case 'ready':
				this.emitTaskProgress(taskId, 'workspace-ready', 'Workspace ready');
				return;
		}
	}

	/**
	 * Makes sure the task image exists before a container is created, reporting
	 * download progress. A first pull on a small VPS can take several minutes.
	 */
	private async warmTaskImage(): Promise<void> {
		const image = this.isolator.defaultImage;
		try {
			if (await this.isolator.hasImage(image)) {
				console.log(`[orbit-runner] task image ready: ${image}`);
				return;
			}
			console.log(`[orbit-runner] downloading task image ${image} (first run, this can take several minutes)…`);
			let lastLogged = -1;
			await this.isolator.ensureImage(image, (progress) => {
				if (progress.ratio === undefined) return;
				const percent = Math.floor(progress.ratio * 100 / 10) * 10;
				if (percent <= lastLogged) return;
				lastLogged = percent;
				console.log(`[orbit-runner] task image download ${percent}%`);
			});
			console.log(`[orbit-runner] task image ready: ${image}`);
		} catch (err) {
			console.warn(
				`[orbit-runner] could not pre-download task image ${image}: ${summarizeError(err)}. ` +
				`The first task will retry. To pre-pull manually: docker pull ${image}`,
			);
		}
	}

	private async ensureTaskImage(taskId: string): Promise<void> {
		const image = this.isolator.defaultImage;
		if (await this.isolator.hasImage(image)) return;

		this.emitTaskProgress(taskId, 'image-pull', `Downloading the task image (${image}). This happens once.`, {
			image,
		});
		try {
			await this.isolator.ensureImage(image, (progress) => {
				const percent = progress.ratio === undefined ? undefined : Math.round(progress.ratio * 100);
				this.emitTaskProgress(
					taskId,
					'image-pull',
					percent === undefined
						? `Downloading the task image (${image})…`
						: `Downloading the task image (${image}) — ${percent}%`,
					{
						image,
						percent,
						downloadedBytes: progress.downloadedBytes,
						totalBytes: progress.totalBytes,
					},
				);
			});
		} catch (err) {
			throw new Error(
				`Could not download the task image "${image}": ${summarizeError(err)}. ` +
				`Check that Docker on the runner host has network access, or pre-pull it with: docker pull ${image}`,
			);
		}
	}

	private pruneOldWorkspaces(): void {
		const retentionDays = this.config.workspaceRetentionDays;
		if (!retentionDays || retentionDays <= 0) return;
		const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
		for (const task of this.tasks.list(500)) {
			if (!task.workspacePath) continue;
			if (!['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LOST'].includes(task.state)) continue;
			if (task.updatedAt > cutoff) continue;
			try {
				rmSync(task.workspacePath, { recursive: true, force: true });
			} catch { /* ignore */ }
		}
	}

	private startTaskExecution(taskId: string): void {
		if (this.stopping || this.activeExecutions.has(taskId)) return;
		const execution = this.executeTask(taskId)
			.catch((err) => {
				// executeTask handles its own failures; anything escaping here would
				// otherwise reject unhandled and take the whole daemon down.
				const message = err instanceof Error ? err.message : String(err);
				console.error(`[orbit-runner] task ${taskId} execution escaped error handling: ${message}`);
				try {
					this.events.append(taskId, 'task.error', { message });
				} catch { /* event log already reported */ }
			})
			.finally(() => {
				if (this.activeExecutions.get(taskId) === execution) this.activeExecutions.delete(taskId);
			});
		this.activeExecutions.set(taskId, execution);
	}
}

export async function startDaemon(config?: RunnerConfig, journal?: ShutdownJournal): Promise<RunnerDaemon> {
	const daemon = new RunnerDaemon(config, journal);
	await daemon.start();
	return daemon;
}
