import { createConnection } from "node:net";
import {
	encodeLengthPrefixedSessionPeerFrame,
	SessionPeerStreamReassembler,
	type SessionPeerTransport,
} from "../../src/session/session-peer-protocol";

const socketPath =
	process.env.SESSION_PEER_SOCKET ??
	(() => {
		throw new Error("SESSION_PEER_SOCKET is required");
	})();

class SocketTransport implements SessionPeerTransport {
	readonly #socket = createConnection(socketPath);
	readonly #reassembler = new SessionPeerStreamReassembler();
	#handlers: { frame(frame: Uint8Array): void; close(reason?: string): void } | undefined;
	readonly #pendingFrames: Uint8Array[] = [];
	#pendingBytes = 0;
	#onLoss: (() => void) | undefined;
	#closed = false;

	constructor() {
		this.#socket.on("data", chunk => {
			try {
				if (typeof chunk === "string") throw new Error("unexpected text socket chunk");
				for (const frame of this.#reassembler.push(chunk)) {
					if (this.#handlers) {
						this.#handlers.frame(frame);
						continue;
					}
					if (this.#pendingFrames.length >= 4 || this.#pendingBytes + frame.byteLength > 32 * 1024) {
						throw new Error("pre-subscription input overflow");
					}
					this.#pendingFrames.push(frame);
					this.#pendingBytes += frame.byteLength;
				}
			} catch (error) {
				this.#lose(error instanceof Error ? error.message : "invalid stream frame");
			}
		});
		this.#socket.on("close", () => this.#lose("socket closed"));
		this.#socket.on("error", error => this.#lose(error.message));
	}

	async ready(): Promise<void> {
		if (this.#socket.readyState === "open") return;
		await new Promise<void>((resolve, reject) => {
			this.#socket.once("connect", resolve);
			this.#socket.once("error", reject);
		});
	}

	onLoss(listener: () => void): void {
		this.#onLoss = listener;
	}

	subscribe(handlers: { frame(frame: Uint8Array): void; close(reason?: string): void }): () => void {
		this.#handlers = handlers;
		for (const frame of this.#pendingFrames.splice(0)) handlers.frame(frame);
		this.#pendingBytes = 0;
		return () => {
			if (this.#handlers === handlers) this.#handlers = undefined;
		};
	}

	async send(frame: Uint8Array): Promise<void> {
		if (this.#closed) throw new Error("socket closed");
		await new Promise<void>((resolve, reject) => {
			this.#socket.write(encodeLengthPrefixedSessionPeerFrame(frame), error => (error ? reject(error) : resolve()));
		});
	}

	close(reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#socket.destroy(new Error(reason));
	}

	#lose(reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#handlers?.close(reason);
		this.#onLoss?.();
		this.#onLoss = undefined;
	}
}

export default function register(pi: {
	on(
		event: "session_start",
		handler: (
			_event: unknown,
			ctx: { attachSessionPeer: (transport: SessionPeerTransport) => { dispose(): void } },
		) => void,
	): void;
}): void {
	pi.on("session_start", async (_event, ctx) => {
		const transport = new SocketTransport();
		await transport.ready();
		const attachment = ctx.attachSessionPeer(transport);
		transport.onLoss(() => attachment.dispose());
		process.once("SIGTERM", () => {
			attachment.dispose();
			transport.close("stopped");
		});
	});
}
