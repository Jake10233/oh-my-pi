import type { SessionPeerTransport } from "../../src/session/session-peer-protocol";

type Handlers = { frame(frame: Uint8Array): void; close(reason?: string): void };

/** Deterministic byte transport for SessionPeerHost tests; no sockets or timers. */
export class InMemorySessionPeerTransport implements SessionPeerTransport {
	readonly sent: Uint8Array[] = [];
	readonly #subscribers = new Set<Handlers>();
	#closed = false;
	#closeReason: string | undefined;
	#sendGate: Promise<void> | undefined;
	#releaseGate: (() => void) | undefined;

	get closed(): boolean {
		return this.#closed;
	}
	get closeReason(): string | undefined {
		return this.#closeReason;
	}

	subscribe(handlers: Handlers): () => void {
		if (this.#closed) handlers.close(this.#closeReason);
		else this.#subscribers.add(handlers);
		return () => this.#subscribers.delete(handlers);
	}

	async send(frame: Uint8Array): Promise<void> {
		if (this.#closed) throw new Error(this.#closeReason ?? "transport closed");
		if (this.#sendGate) await this.#sendGate;
		if (this.#closed) throw new Error(this.#closeReason ?? "transport closed");
		this.sent.push(frame.slice());
	}

	deliver(frame: Uint8Array): void {
		if (this.#closed) return;
		for (const handlers of [...this.#subscribers]) handlers.frame(frame.slice());
	}

	blockSends(): void {
		if (this.#sendGate) return;
		this.#sendGate = new Promise<void>(resolve => {
			this.#releaseGate = resolve;
		});
	}

	releaseSends(): void {
		this.#releaseGate?.();
		this.#releaseGate = undefined;
		this.#sendGate = undefined;
	}

	close(reason = "closed"): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#closeReason = reason;
		const subscribers = [...this.#subscribers];
		this.#subscribers.clear();
		for (const handlers of subscribers) handlers.close(reason);
	}
}

export function createInMemorySessionPeerTransportPair(): readonly [
	InMemorySessionPeerTransport,
	InMemorySessionPeerTransport,
] {
	const first = new InMemorySessionPeerTransport();
	const second = new InMemorySessionPeerTransport();
	const firstSend = first.send.bind(first);
	const secondSend = second.send.bind(second);
	first.send = async (frame: Uint8Array) => {
		await firstSend(frame);
		second.deliver(frame);
	};
	second.send = async (frame: Uint8Array) => {
		await secondSend(frame);
		first.deliver(frame);
	};
	return [first, second];
}
