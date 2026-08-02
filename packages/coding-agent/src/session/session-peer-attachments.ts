import {
	decodePeerToHostFrame,
	encodeSessionPeerFrame,
	type HostHelloFrame,
	type PeerHelloFrame,
	SESSION_PEER_MAX_SNAPSHOT_BYTES,
	SESSION_PEER_PROTOCOL_VERSION,
	SessionPeerAttachError,
	type SessionPeerAttachment,
	type SessionPeerToHostFrame,
	type SessionPeerToHostReplyFrame,
	type SessionPeerTransport,
} from "./session-peer-protocol";

const CANDIDATES = 4,
	ESTABLISHED = 4;
const IN_FRAMES = 64,
	IN_BYTES = 32 * 1024 * 1024;
const OUT_FRAMES = 1024,
	OUT_BYTES = 32 * 1024 * 1024,
	AGG_OUT = 64 * 1024 * 1024;
const REPLAY_MAX = 2048,
	REPLAY_BYTES = 8 * 1024 * 1024;
const REQUEST_BYTES = 32 * 1024 * 1024,
	AGG_REQUEST_BYTES = 64 * 1024 * 1024;
const HELLO_MS = 15_000,
	SEND_MS = 15_000,
	FIRST_BYTES = 4096;
const coreBytes = (frame: SessionPeerToHostReplyFrame): number =>
	Math.max(1, new TextEncoder().encode(JSON.stringify(frame)).byteLength);
const later = (ms: number, cb: () => void): ReturnType<typeof setTimeout> => {
	const timer = setTimeout(cb, ms);
	timer.unref?.();
	return timer;
};
type NonHello = Exclude<SessionPeerToHostFrame, PeerHelloFrame>;

export interface SessionPeerAttachmentContext {
	readonly peerId: string;
	readonly generation: number;
	readonly kind: "wire" | "core";
	readonly principalPeerId?: string;
	readonly isCurrent: () => boolean;
	readonly send: (frame: SessionPeerToHostReplyFrame, kind?: "result" | "ui" | "event") => Promise<boolean>;
}
export interface SessionPeerCoreAttachment extends SessionPeerAttachment {
	readonly context: SessionPeerAttachmentContext;
	readonly ready: Promise<void>;
}
export interface SessionPeerCoreConsumer {
	send(frame: SessionPeerToHostReplyFrame): Promise<void>;
	close?(reason?: string): void;
}
export interface RequestAdmission {
	readonly accepted: boolean;
	readonly reserved: boolean;
	readonly peerId: string;
	readonly bytes: number;
	readonly reason?: "duplicate_request" | "backpressure" | "invalid_request";
	readonly settle: () => void;
}
export interface SessionPeerAttachmentEngineOptions {
	readonly endpointInstanceId: string;
	readonly hostHello: () => Omit<HostHelloFrame, "type" | "protocolVersion" | "endpointInstanceId"> &
		Partial<Pick<HostHelloFrame, "endpointInstanceId">>;
	readonly captureSnapshot: (
		requestId?: string,
	) =>
		| Promise<Extract<SessionPeerToHostReplyFrame, { type: "snapshot" }>>
		| Extract<SessionPeerToHostReplyFrame, { type: "snapshot" }>;
	readonly onFrame: (ctx: SessionPeerAttachmentContext, frame: NonHello, bytes: number) => void | Promise<void>;
	readonly onEstablished?: (peer: SessionPeerAttachmentContext, hello: PeerHelloFrame) => void | Promise<void>;
	readonly onClosed?: (peerId: string | undefined, generation: number | undefined) => void;
	readonly onError?: (error: unknown) => void;
	readonly maxEstablished?: number;
	readonly maxCandidates?: number;
}
interface Base {
	id: string;
	closed: boolean;
	transport: SessionPeerTransport;
	unsubscribe: () => void;
	lane: Promise<void>;
	queuedIn: number;
	queuedInBytes: number;
	first: boolean;
	helloTimer?: ReturnType<typeof setTimeout>;
}
interface Peer extends Base {
	peerId: string;
	generation: number;
	queue: Uint8Array[];
	queueKinds: Array<"result" | "ui" | "event">;
	queueWaiters: Array<(ok: boolean) => void>;
	queueBytes: number;
	pumping: boolean;
	waiters: Array<(ok: boolean) => void>;
	core?: SessionPeerCoreConsumer;
	coreQueue?: Array<{ frame: SessionPeerToHostReplyFrame; kind: "result" | "ui" | "event"; bytes: number }>;
	coreQueueBytes?: number;
	desync?: boolean;
	syncing?: boolean;
}
interface ReplayEntry {
	revision: number;
	bytes: Uint8Array;
	frame: Extract<SessionPeerToHostReplyFrame, { type: "events" }>;
}

export class SessionPeerAttachmentEngine {
	readonly #o: SessionPeerAttachmentEngineOptions;
	readonly #endpoint: string;
	readonly #candidates = new Map<string, Base>();
	readonly #peers = new Map<string, Peer>();
	readonly #gens = new Map<string, number>();
	readonly #replay: ReplayEntry[] = [];
	#replayBytes = 0;
	#revision = 0;
	#aggregate = 0;
	readonly #requests = new Map<string, { peerId: string; reserved: boolean; bytes: number }>();
	readonly #recent = new Map<string, true>();
	readonly #peerOrdinary = new Map<string, number>();
	readonly #peerReserved = new Map<string, number>();
	readonly #peerRequestBytes = new Map<string, number>();
	#requestBytes = 0;
	#disposed = false;
	#id = 0;
	constructor(options: SessionPeerAttachmentEngineOptions) {
		this.#o = options;
		this.#endpoint = options.endpointInstanceId;
	}
	get currentRevision(): number {
		return this.#revision;
	}
	get revision(): number {
		return this.#revision;
	}
	get endpointInstanceId(): string {
		return this.#endpoint;
	}
	get candidateCount(): number {
		return this.#candidates.size;
	}
	get establishedCount(): number {
		return this.#peers.size;
	}
	attach(transport: SessionPeerTransport): SessionPeerAttachment {
		if (this.#disposed) throw new SessionPeerAttachError("capability_unavailable", "attachment engine disposed");
		if (this.#candidates.size >= (this.#o.maxCandidates ?? CANDIDATES)) {
			try {
				transport.close("backpressure");
			} catch {}
			throw new SessionPeerAttachError("backpressure", "backpressure");
		}
		this.#id++;
		const attachmentId = this.#id;
		const c: Base = {
			id: `attachment-${attachmentId}`,
			closed: false,
			transport,
			unsubscribe: () => undefined,
			lane: Promise.resolve(),
			queuedIn: 0,
			queuedInBytes: 0,
			first: true,
		};
		this.#candidates.set(c.id, c);
		c.helloTimer = later(HELLO_MS, () => this.#close(c, "timeout"));
		c.unsubscribe = transport.subscribe({
			frame: bytes => this.#admit(c, bytes),
			close: reason => this.#close(c, reason ?? "closed"),
		});
		return { id: c.id, dispose: () => this.#close(c, "disposed") };
	}
	attachCore(consumer: SessionPeerCoreConsumer): SessionPeerCoreAttachment {
		if (this.#disposed) throw new SessionPeerAttachError("capability_unavailable", "attachment engine disposed");
		if (this.#peers.size >= (this.#o.maxEstablished ?? ESTABLISHED))
			throw new SessionPeerAttachError("backpressure", "attachment cap reached");
		this.#id++;
		const peerId = `core-${this.#id}`;
		const generation = (this.#gens.get(peerId) ?? 0) + 1;
		const p = this.#peer(
			{
				id: peerId,
				closed: false,
				transport: {
					send: async () => {},
					subscribe: () => () => undefined,
					close: reason => consumer.close?.(reason),
				},
				unsubscribe: () => undefined,
				lane: Promise.resolve(),
				queuedIn: 0,
				queuedInBytes: 0,
				first: false,
			},
			peerId,
			generation,
		);
		p.core = consumer;
		p.syncing = true;
		this.#peers.set(peerId, p);
		const context = this.#context(p);
		const ready = (async () => {
			try {
				for (let attempt = 0; attempt < 2; attempt++) {
					const snapshot = await this.#o.captureSnapshot();
					if (!(await this.#enqueueCore(p, snapshot, "result"))) throw new Error("initial snapshot send failed");
					const suffix = this.#replay.filter(item => item.revision > snapshot.revision);
					if (suffix.length && suffix[0]!.revision !== snapshot.revision + 1) continue;
					let failed = false;
					for (const item of suffix)
						if (!(await this.#enqueueCore(p, item.frame, "event"))) {
							failed = true;
							break;
						}
					if (failed) {
						if (attempt === 1) throw new Error("initial replay send failed");
						continue;
					}
					break;
				}
				await this.#o.onEstablished?.(context, { type: "peer_hello", protocolVersion: 2, peerId });
				p.syncing = false;
			} catch (error) {
				this.#o.onError?.(error);
				this.#close(p, "internal_error");
				throw error;
			}
		})();
		return { id: peerId, context, ready, dispose: () => this.#close(p, "disposed") };
	}
	attachCoreConsumer(consumer: SessionPeerCoreConsumer): SessionPeerCoreAttachment {
		return this.attachCore(consumer);
	}
	publish(event: Readonly<Record<string, unknown>>): number {
		const revision = this.#revision + 1;
		this.#revision = revision;
		const frame = {
			type: "events",
			protocolVersion: SESSION_PEER_PROTOCOL_VERSION,
			fromRevision: revision,
			toRevision: revision,
			events: [event],
		} as const;
		const bytes = encodeSessionPeerFrame(frame);
		this.#replay.push({ revision, bytes, frame });
		this.#replayBytes += bytes.byteLength;
		while (this.#replay.length > REPLAY_MAX || this.#replayBytes > REPLAY_BYTES) {
			const evicted = this.#replay.shift();
			if (!evicted) break;
			this.#replayBytes -= evicted.bytes.byteLength;
		}
		for (const p of this.#peers.values())
			if (!p.syncing && !p.desync)
				void (p.core ? this.#enqueueCore(p, frame, "event") : this.#enqueue(p, bytes, "event"));
		return revision;
	}
	markDirty(): void {
		/* observation owners may coalesce and call publish */
	}
	async send(
		ctx: SessionPeerAttachmentContext,
		frame: SessionPeerToHostReplyFrame,
		kind: "result" | "ui" | "event" = "event",
	): Promise<boolean> {
		const p = this.#peers.get(ctx.peerId);
		if (!p || p.generation !== ctx.generation || p.closed) return false;
		const effectiveKind = frame.type === "snapshot" ? "result" : kind;
		return p.core
			? this.#enqueueCore(p, frame, effectiveKind)
			: this.#enqueue(p, encodeSessionPeerFrame(frame), effectiveKind);
	}
	beginRequest(
		ctx: SessionPeerAttachmentContext,
		input: { requestId: string; bytes: number; reserved?: boolean; build: () => unknown },
	): RequestAdmission {
		const reserved = input.reserved === true,
			p = this.#peers.get(ctx.peerId),
			generation = p?.generation ?? ctx.generation,
			requestPeerId = ctx.principalPeerId ?? ctx.peerId,
			key = `${ctx.peerId}:${generation}:${requestPeerId}:${input.requestId}`;
		const duplicate = this.#requests.has(key) || this.#recent.has(key);
		const valid =
			!!p &&
			p.generation === ctx.generation &&
			!p.closed &&
			!duplicate &&
			Number.isSafeInteger(input.bytes) &&
			input.bytes >= 0 &&
			input.bytes <= REQUEST_BYTES;
		const ordinary = this.#peerOrdinary.get(ctx.peerId) ?? 0,
			reservedCount = this.#peerReserved.get(ctx.peerId) ?? 0,
			peerBytes = this.#peerRequestBytes.get(ctx.peerId) ?? 0;
		const slots = reserved ? reservedCount < 8 : ordinary < 24;
		if (
			!valid ||
			!slots ||
			peerBytes + input.bytes > REQUEST_BYTES ||
			this.#requests.size >= 128 ||
			this.#requestBytes + input.bytes > AGG_REQUEST_BYTES
		)
			return {
				accepted: false,
				reserved,
				peerId: ctx.peerId,
				bytes: 0,
				reason: duplicate ? "duplicate_request" : "backpressure",
				settle: () => undefined,
			};
		try {
			input.build();
		} catch (error) {
			this.#o.onError?.(error);
			return {
				accepted: false,
				reserved,
				peerId: ctx.peerId,
				bytes: 0,
				reason: "invalid_request",
				settle: () => undefined,
			};
		}
		this.#requests.set(key, { peerId: ctx.peerId, reserved, bytes: input.bytes });
		this.#requestBytes += input.bytes;
		this.#peerRequestBytes.set(ctx.peerId, peerBytes + input.bytes);
		if (reserved) {
			this.#peerReserved.set(ctx.peerId, reservedCount + 1);
		} else {
			this.#peerOrdinary.set(ctx.peerId, ordinary + 1);
		}
		let settled = false;
		const settle = () => {
			if (settled) return;
			settled = true;
			const item = this.#requests.get(key);
			if (!item) return;
			this.#requests.delete(key);
			this.#requestBytes -= item.bytes;
			const currentBytes = this.#peerRequestBytes.get(item.peerId) ?? 0;
			this.#peerRequestBytes.set(item.peerId, Math.max(0, currentBytes - item.bytes));
			if (item.reserved) {
				this.#peerReserved.set(item.peerId, Math.max(0, (this.#peerReserved.get(item.peerId) ?? 1) - 1));
			} else {
				this.#peerOrdinary.set(item.peerId, Math.max(0, (this.#peerOrdinary.get(item.peerId) ?? 1) - 1));
			}
			this.#recent.set(key, true);
			if (this.#recent.size > 1024) this.#recent.delete(this.#recent.keys().next().value!);
		};
		return { accepted: true, reserved, peerId: ctx.peerId, bytes: input.bytes, settle };
	}
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const c of [...this.#candidates.values()]) this.#close(c, "disposed");
		for (const p of [...this.#peers.values()]) this.#close(p, "disposed");
		this.#requests.clear();
		this.#recent.clear();
		this.#peerOrdinary.clear();
		this.#peerReserved.clear();
		this.#peerRequestBytes.clear();
		this.#requestBytes = 0;
		this.#replay.length = 0;
		this.#replayBytes = 0;
	}
	#peer(base: Base, peerId: string, generation: number): Peer {
		return Object.assign(base, {
			peerId,
			generation,
			queue: [] as Uint8Array[],
			queueKinds: [] as Array<"result" | "ui" | "event">,
			queueWaiters: [] as Array<(ok: boolean) => void>,
			queueBytes: 0,
			pumping: false,
			waiters: [] as Array<(ok: boolean) => void>,
		});
	}
	beginDispose(): void {
		this.dispose();
	}
	#context(p: Peer): SessionPeerAttachmentContext {
		return {
			peerId: p.peerId,
			generation: p.generation,
			kind: p.core ? "core" : "wire",
			isCurrent: () => this.#peers.get(p.peerId) === p && !p.closed,
			send: (f, k) => this.send(this.#context(p), f, k),
		};
	}
	#admit(c: Base, bytes: Uint8Array): void {
		if (c.closed) return;
		const candidatePeerId = (c as Partial<Peer>).peerId;
		const established = candidatePeerId !== undefined && this.#peers.get(candidatePeerId) === c;
		if (!established && (!c.first || bytes.byteLength > FIRST_BYTES)) return this.#close(c, "backpressure");
		if (established && bytes.byteLength > 24 * 1024 * 1024) return this.#close(c, "frame_too_large");
		if (c.queuedIn >= IN_FRAMES || c.queuedInBytes + bytes.byteLength > IN_BYTES)
			return this.#close(c, "backpressure");
		c.first = false;
		++c.queuedIn;
		c.queuedInBytes += bytes.byteLength;
		c.lane = c.lane
			.then(
				() => this.#receive(c, bytes),
				() => this.#receive(c, bytes),
			)
			.finally(() => {
				--c.queuedIn;
				c.queuedInBytes -= bytes.byteLength;
			});
	}
	async #receive(c: Base, bytes: Uint8Array): Promise<void> {
		if (c.closed) return;
		let frame: SessionPeerToHostFrame;
		try {
			frame = decodePeerToHostFrame(bytes);
		} catch (error) {
			this.#o.onError?.(error);
			const code = (error as { code?: string }).code === "protocol_mismatch" ? "protocol_mismatch" : "invalid_frame";
			return this.#fatal(
				c,
				code,
				code === "protocol_mismatch" ? "install matching OMP/extension build" : "invalid peer frame",
			);
		}
		if (frame.type !== "peer_hello" && !(c as Partial<Peer>).peerId)
			return this.#fatal(c, "invalid_frame", "peer hello required");
		if (frame.type === "peer_hello") {
			if ((c as Partial<Peer>).peerId) return this.#fatal(c, "invalid_frame", "duplicate peer hello");
			const generation = (this.#gens.get(frame.peerId) ?? 0) + 1;
			if (this.#peers.size >= (this.#o.maxEstablished ?? ESTABLISHED) && !this.#peers.has(frame.peerId))
				return this.#close(c, "backpressure");
			clearTimeout(c.helloTimer);
			const p = this.#peer(c, frame.peerId, generation);
			p.syncing = true;
			const hello = {
				type: "host_hello",
				protocolVersion: SESSION_PEER_PROTOCOL_VERSION,
				...this.#o.hostHello(),
				endpointInstanceId: this.#endpoint,
			} as HostHelloFrame;
			try {
				await this.#sendDirect(p, hello);
			} catch (error) {
				this.#o.onError?.(error);
				return this.#close(p, "timeout");
			}
			this.#candidates.delete(c.id);
			const old = this.#peers.get(frame.peerId);
			this.#peers.set(frame.peerId, p);
			this.#gens.set(frame.peerId, generation);
			if (old) this.#close(old, "replaced");
			const cursor = frame.lastRevision;
			const needsSnapshot =
				cursor === undefined ||
				frame.endpointInstanceId !== this.#endpoint ||
				cursor > this.#revision ||
				(!!this.#replay[0] && cursor < this.#replay[0]!.revision - 1);
			const sendFenced = async (): Promise<boolean> => {
				for (let attempt = 0; attempt < 2; attempt++) {
					const snapshot = await this.#o.captureSnapshot();
					if (!(await this.send(this.#context(p), snapshot))) return false;
					const suffix = this.#replay.filter(item => item.revision > snapshot.revision);
					if (suffix.length && suffix[0]!.revision !== snapshot.revision + 1) continue;
					let failed = false;
					for (const item of suffix)
						if (!(await this.#enqueue(p, item.bytes, "event"))) {
							failed = true;
							break;
						}
					if (failed) {
						if (attempt === 1) return false;
						continue;
					}
					return true;
				}
				return false;
			};
			if (needsSnapshot) {
				try {
					if (!(await sendFenced())) return this.#close(p, "backpressure");
				} catch (error) {
					this.#o.onError?.(error);
					return this.#close(p, "internal_error");
				}
			} else if (cursor < this.#revision) {
				const suffix = this.#replay.filter(item => item.revision > cursor);
				if (!suffix.length || suffix[0]!.revision !== cursor + 1) {
					try {
						if (!(await sendFenced())) return this.#close(p, "backpressure");
					} catch (error) {
						this.#o.onError?.(error);
						return this.#close(p, "internal_error");
					}
				} else
					for (const item of suffix)
						if (!(await this.#enqueue(p, item.bytes, "event"))) return this.#close(p, "backpressure");
			}
			try {
				await this.#o.onEstablished?.(this.#context(p), frame);
				p.syncing = false;
			} catch (error) {
				this.#o.onError?.(error);
				this.#close(p, "internal_error");
			}
			return;
		}
		const p = c as Peer;
		if (!p.peerId || this.#peers.get(p.peerId) !== p || p.closed) return;
		const task = this.#o.onFrame(this.#context(p), frame, bytes.byteLength);
		const reserved =
			frame.type === "ui_response" ||
			(frame.type === "command" && ["abort", "steer", "follow_up", "abort_and_prompt"].includes(frame.command.type));
		if (reserved) {
			void Promise.resolve(task).catch(error => this.#o.onError?.(error));
			return;
		}
		try {
			await task;
		} catch (error) {
			this.#o.onError?.(error);
		}
	}
	async #fatal(c: Base, code: "invalid_frame" | "protocol_mismatch", message: string): Promise<void> {
		if (c.closed) return;
		try {
			await this.#sendDirect(c as Peer, { type: "fatal_error", protocolVersion: 2, error: { code, message } });
		} catch {}
		this.#close(c, code);
	}
	async #sendBytes(p: Peer, bytes: Uint8Array): Promise<void> {
		const core = (p as Peer & { core?: SessionPeerCoreConsumer }).core;
		if (core) throw new Error("core attachment cannot send encoded bytes");
		if (bytes.byteLength > SESSION_PEER_MAX_SNAPSHOT_BYTES) throw new Error("frame too large");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				p.transport.send(bytes),
				new Promise<never>((_, reject) => {
					timer = later(SEND_MS, () => reject(new Error("send timeout")));
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	async #sendDirect(p: Peer, frame: SessionPeerToHostReplyFrame): Promise<void> {
		const core = (p as Peer & { core?: SessionPeerCoreConsumer }).core;
		if (core) return core.send(frame);
		return this.#sendBytes(p, encodeSessionPeerFrame(frame));
	}
	#enqueueCore(p: Peer, frame: SessionPeerToHostReplyFrame, kind: "result" | "ui" | "event"): Promise<boolean> {
		const bytes = coreBytes(frame);
		if (
			p.closed ||
			!p.core ||
			(p.coreQueue?.length ?? 0) >= OUT_FRAMES ||
			(p.coreQueueBytes ?? 0) + bytes > OUT_BYTES ||
			this.#aggregate + bytes > AGG_OUT
		) {
			if (kind === "event" && !p.desync) {
				p.desync = true;
				const kept: Array<{ frame: SessionPeerToHostReplyFrame; kind: "result" | "ui" | "event"; bytes: number }> =
					[];
				const waiters: Array<(ok: boolean) => void> = [];
				this.#aggregate -= p.coreQueueBytes ?? 0;
				for (const item of p.coreQueue ?? []) {
					const waiter = p.waiters.shift();
					if (item.kind === "event") {
						if (waiter) waiter(false);
					} else {
						kept.push(item);
						if (waiter) waiters.push(waiter);
					}
				}
				p.coreQueue = kept;
				p.waiters = waiters;
				p.coreQueueBytes = kept.reduce((sum, item) => sum + item.bytes, 0);
				this.#aggregate += p.coreQueueBytes;
				const marker = {
					type: "snapshot_required",
					protocolVersion: SESSION_PEER_PROTOCOL_VERSION,
					revision: this.#revision,
				} as const;
				const markerBytes = 256;
				if (this.#aggregate + markerBytes <= AGG_OUT && markerBytes <= OUT_BYTES) {
					const coreQueue = p.coreQueue ?? [];
					p.coreQueue = coreQueue;
					coreQueue.push({ frame: marker, kind: "event", bytes: markerBytes });
					p.coreQueueBytes = (p.coreQueueBytes ?? 0) + markerBytes;
					this.#aggregate += markerBytes;
					if (!p.pumping) void this.#pump(p);
				} else this.#close(p, "backpressure");
				return Promise.resolve(false);
			}
			this.#close(p, "backpressure");
			return Promise.resolve(false);
		}
		const coreQueue = p.coreQueue ?? [];
		p.coreQueue = coreQueue;
		coreQueue.push({ frame, kind, bytes });
		p.coreQueueBytes = (p.coreQueueBytes ?? 0) + bytes;
		this.#aggregate += bytes;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		p.waiters.push(resolve);
		if (!p.pumping) void this.#pump(p);
		return promise;
	}
	#enqueue(p: Peer, bytes: Uint8Array, kind: "result" | "ui" | "event"): Promise<boolean> {
		if (
			p.closed ||
			p.queue.length >= OUT_FRAMES ||
			p.queueBytes + bytes.byteLength > OUT_BYTES ||
			this.#aggregate + bytes.byteLength > AGG_OUT
		) {
			if (kind === "event") {
				p.desync = true;
				const kept: Uint8Array[] = [];
				const keptKinds: Array<"result" | "ui" | "event"> = [];
				const keptWaiters: Array<(ok: boolean) => void> = [];
				let removed = 0;
				for (let i = 0; i < p.queue.length; i++) {
					if (p.queueKinds[i] === "event") {
						removed += p.queue[i]!.byteLength;
						p.queueWaiters[i]?.(false);
					} else {
						kept.push(p.queue[i]!);
						keptKinds.push(p.queueKinds[i]!);
						if (p.queueWaiters[i]) keptWaiters.push(p.queueWaiters[i]!);
					}
				}
				p.queue = kept;
				p.queueKinds = keptKinds;
				p.queueWaiters = keptWaiters;
				p.queueBytes -= removed;
				this.#aggregate -= removed;
				const marker = encodeSessionPeerFrame({
					type: "snapshot_required",
					protocolVersion: SESSION_PEER_PROTOCOL_VERSION,
					revision: this.#revision,
				});
				if (
					marker.byteLength <= OUT_BYTES &&
					p.queueBytes + marker.byteLength <= OUT_BYTES &&
					this.#aggregate + marker.byteLength <= AGG_OUT
				) {
					p.queue.push(marker);
					p.queueKinds.push("event");
					p.queueBytes += marker.byteLength;
					this.#aggregate += marker.byteLength;
					if (!p.pumping) void this.#pump(p);
				} else this.#close(p, "backpressure");
				return Promise.resolve(false);
			}
			this.#close(p, "backpressure");
			return Promise.resolve(false);
		}
		p.queue.push(bytes);
		p.queueKinds.push(kind);
		p.queueBytes += bytes.byteLength;
		this.#aggregate += bytes.byteLength;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		p.queueWaiters.push(resolve);
		if (!p.pumping) void this.#pump(p);
		return promise;
	}
	async #pump(p: Peer): Promise<void> {
		p.pumping = true;
		try {
			while (!p.closed && ((p.coreQueue?.length ?? 0) > 0 || p.queue.length > 0)) {
				if (p.coreQueue?.length) {
					const item = p.coreQueue.shift()!;
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							p.core!.send(item.frame),
							new Promise<never>((_, reject) => {
								timer = later(SEND_MS, () => reject(new Error("send timeout")));
							}),
						]);
					} finally {
						clearTimeout(timer);
						p.coreQueueBytes = Math.max(0, (p.coreQueueBytes ?? 0) - item.bytes);
						this.#aggregate = Math.max(0, this.#aggregate - item.bytes);
					}
				} else {
					const bytes = p.queue.shift()!;
					p.queueKinds.shift();
					const resolve = p.queueWaiters.shift()!;
					try {
						await this.#sendBytes(p, bytes);
						resolve(true);
					} catch {
						resolve(false);
						throw new Error("send failed");
					} finally {
						p.queueBytes = Math.max(0, p.queueBytes - bytes.byteLength);
						this.#aggregate = Math.max(0, this.#aggregate - bytes.byteLength);
					}
				}
			}
			for (const resolve of p.waiters.splice(0)) resolve(true);
		} catch (error) {
			this.#o.onError?.(error);
			for (const resolve of p.waiters.splice(0)) resolve(false);
			for (const resolve of p.queueWaiters.splice(0)) resolve(false);
			this.#close(p, "timeout");
		} finally {
			p.pumping = false;
			if (!p.closed && ((p.coreQueue?.length ?? 0) > 0 || p.queue.length > 0)) void this.#pump(p);
		}
	}
	#close(c: Base, reason: string): void {
		if (c.closed) return;
		c.closed = true;
		clearTimeout(c.helloTimer);
		this.#candidates.delete(c.id);
		const p = c as Peer;
		if (p.peerId && this.#peers.get(p.peerId) === p) this.#peers.delete(p.peerId);
		if (p.peerId) {
			this.#gens.set(p.peerId, p.generation);
			this.#aggregate -= (p.queueBytes ?? 0) + (p.coreQueueBytes ?? 0);
			p.queue = [];
			p.queueKinds = [];
			for (const resolve of p.queueWaiters ?? []) resolve(false);
			p.queueWaiters?.splice(0);
			p.coreQueue?.splice(0);
			p.coreQueueBytes = 0;
			for (const resolve of p.waiters ?? []) resolve(false);
			p.waiters?.splice(0);
			this.#o.onClosed?.(p.peerId, p.generation);
		}
		try {
			c.unsubscribe();
		} catch {}
		try {
			c.transport.close(reason);
		} catch {}
	}
}
export const SESSION_PEER_ATTACHMENT_LIMITS = Object.freeze({
	candidates: CANDIDATES,
	established: ESTABLISHED,
	ingressFrames: IN_FRAMES,
	ingressBytes: IN_BYTES,
	outputFrames: OUT_FRAMES,
	outputBytes: OUT_BYTES,
	aggregateOutputBytes: AGG_OUT,
	replayEvents: REPLAY_MAX,
	replayBytes: REPLAY_BYTES,
	helloDeadlineMs: HELLO_MS,
	sendDeadlineMs: SEND_MS,
});
