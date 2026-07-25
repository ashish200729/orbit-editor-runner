import type { Envelope } from '../protocol/index.js';

/**
 * Transport abstraction — direct WebSocket today; relay/control service later.
 * Editors speak the same protocol regardless of transport mode.
 */
export interface TransportSession {
	readonly id: string;
	readonly remoteAddress?: string;
	send(envelope: Envelope): void;
	close(code?: number, reason?: string): void;
}

export interface TransportHandlers {
	onConnection(session: TransportSession): void;
	onMessage(session: TransportSession, envelope: Envelope): void | Promise<void>;
	onClose(session: TransportSession): void;
	onError?(session: TransportSession, error: Error): void;
}

export interface Transport {
	readonly mode: 'direct' | 'relay';
	start(): Promise<void>;
	stop(): Promise<void>;
	broadcast(envelope: Envelope, filter?: (session: TransportSession) => boolean): void;
}

export type { Envelope };
