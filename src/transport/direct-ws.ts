import { createServer, type Server as HttpServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { parseEnvelope, type Envelope } from '../protocol/index.js';
import type { Transport, TransportHandlers, TransportSession } from './types.js';
import { randomBytes } from 'node:crypto';

class WsSession implements TransportSession {
	readonly id: string;
	readonly remoteAddress?: string;
	private ws: WebSocket;
	/** Cleared on every pong or inbound frame; a missed cycle marks the peer dead. */
	alive = true;

	constructor(ws: WebSocket, remoteAddress?: string) {
		this.id = `ws_${randomBytes(8).toString('hex')}`;
		this.ws = ws;
		this.remoteAddress = remoteAddress;
	}

	send(envelope: Envelope): void {
		if (this.ws.readyState !== this.ws.OPEN) return;
		// Errors surface on the socket's 'error' event; the callback keeps a failed
		// write from becoming an unhandled exception on a half-closed socket.
		this.ws.send(JSON.stringify(envelope), (err) => {
			if (err) {
				console.warn(`[orbit-runner] websocket send failed (${this.id}): ${err.message}`);
			}
		});
	}

	ping(): void {
		if (this.ws.readyState !== this.ws.OPEN) return;
		try {
			this.ws.ping();
		} catch {
			// A socket that cannot be pinged is collected on the next sweep.
		}
	}

	terminate(): void {
		this.ws.terminate();
	}

	close(code = 1000, reason = 'bye'): void {
		this.ws.close(code, reason);
	}
}

export interface DirectWsOptions {
	host: string;
	port: number;
	path?: string;
	/**
	 * Ping cadence. Must stay below the shortest idle timeout in the chain:
	 * Caddy and nginx default to 60s, Cloudflare 100s, and cellular NAT can cut
	 * at 30s. 25s clears all of them.
	 */
	heartbeatIntervalMs?: number;
	/** Largest inbound frame accepted, in bytes. */
	maxPayloadBytes?: number;
}

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_PAYLOAD = 8 * 1024 * 1024;

/**
 * Direct mode: editor ↔ runner WebSocket (no relay).
 * Pairing does not require Orbit cloud login.
 */
export class DirectWebSocketTransport implements Transport {
	readonly mode = 'direct' as const;
	private wss: WebSocketServer | null = null;
	private httpServer: HttpServer | null = null;
	private sessions = new Map<string, WsSession>();
	private handlers: TransportHandlers;
	private opts: DirectWsOptions;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

	constructor(opts: DirectWsOptions, handlers: TransportHandlers) {
		this.opts = opts;
		this.handlers = handlers;
	}

	async start(): Promise<void> {
		this.httpServer = createServer((req, res) => {
			// A plain GET on the WS port is the simplest reachability check an
			// operator has when debugging a reverse proxy, so answer it usefully.
			if (req.url === '/healthz') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, sessions: this.sessions.size }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'text/plain' });
			res.end('orbit-runner websocket — use WS upgrade on this port\n');
		});

		this.wss = new WebSocketServer({
			server: this.httpServer,
			path: this.opts.path ?? '/ws',
			maxPayload: this.opts.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD,
			perMessageDeflate: false,
		});

		this.wss.on('connection', (ws, req) => {
			const remoteAddress = req.socket.remoteAddress;
			const existingForAddress = [...this.sessions.values()].filter(s => s.remoteAddress === remoteAddress).length;
			if (existingForAddress >= 10) {
				ws.close(1013, 'too many connections');
				return;
			}
			const session = new WsSession(ws, remoteAddress);
			this.sessions.set(session.id, session);
			this.handlers.onConnection(session);

			// Serialize handlers per socket so overlapping async messages cannot
			// race session auth/subscription/task state.
			let messageChain: Promise<void> = Promise.resolve();
			ws.on('message', (data) => {
				session.alive = true;
				messageChain = messageChain.then(async () => {
					if (!this.sessions.has(session.id)) return;
					try {
						const raw = JSON.parse(data.toString('utf8'));
						const envelope = parseEnvelope(raw);
						await this.handlers.onMessage(session, envelope);
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						session.send({
							protocol: 'orbit-runner-protocol/1',
							type: 'error',
							id: crypto.randomUUID(),
							ts: Date.now(),
							payload: {
								code: 'BAD_MESSAGE',
								message,
								retriable: false,
							},
						});
						this.handlers.onError?.(session, err instanceof Error ? err : new Error(message));
					}
				}).catch(() => {
					/* prior handler errors already reported */
				});
			});

			ws.on('pong', () => {
				session.alive = true;
			});

			ws.on('ping', () => {
				session.alive = true;
			});

			ws.on('close', () => {
				this.sessions.delete(session.id);
				this.handlers.onClose(session);
			});

			ws.on('error', (err) => {
				this.handlers.onError?.(session, err);
			});
		});

		this.startHeartbeat();

		await new Promise<void>((resolve, reject) => {
			this.httpServer!.listen(this.opts.port, this.opts.host, () => resolve());
			this.httpServer!.on('error', reject);
		});
	}

	/**
	 * Keeps idle sockets warm through reverse proxies and reaps peers that stop
	 * answering. Without this, a laptop closing its lid leaves a session that
	 * looks connected while its task events go nowhere.
	 */
	private startHeartbeat(): void {
		const interval = this.opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
		this.heartbeatTimer = setInterval(() => {
			for (const [id, session] of this.sessions) {
				if (!session.alive) {
					this.sessions.delete(id);
					session.terminate();
					this.handlers.onClose(session);
					continue;
				}
				session.alive = false;
				session.ping();
			}
		}, interval);
		this.heartbeatTimer.unref?.();
	}

	async stop(): Promise<void> {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		for (const s of this.sessions.values()) {
			s.close(1001, 'server shutting down');
		}
		this.sessions.clear();
		await new Promise<void>((resolve) => {
			this.wss?.close(() => resolve());
			if (!this.wss) resolve();
		});
		await new Promise<void>((resolve, reject) => {
			this.httpServer?.close((err) => (err ? reject(err) : resolve()));
			if (!this.httpServer) resolve();
		});
		this.wss = null;
		this.httpServer = null;
	}

	broadcast(envelope: Envelope, filter?: (session: TransportSession) => boolean): void {
		for (const s of this.sessions.values()) {
			if (!filter || filter(s)) s.send(envelope);
		}
	}

	getSession(id: string): TransportSession | undefined {
		return this.sessions.get(id);
	}
}

export type { Transport, TransportHandlers, TransportSession } from './types.js';
