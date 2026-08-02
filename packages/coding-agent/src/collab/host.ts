import { timingSafeEqual } from "node:crypto";
import type { CollabUiRequest, CollabUiRequestDraft, CollabUiResponseValue } from "@oh-my-pi/pi-wire";
import type { InteractiveModeContext } from "../modes/types";
import type { SessionPeerCoreAttachment } from "../session/session-peer-host";
import type { SessionPeerToHostFrame, SessionPeerToHostReplyFrame } from "../session/session-peer-protocol";
import type { SessionPeerUiRequest, SessionPeerUiResponse } from "../session/session-peer-ui";
import { generateRoomKey, generateWriteToken, importRoomKey } from "./crypto";
import { collabDisplayName } from "./display-name";
import {
	type AgentSnapshot,
	COLLAB_PROTO,
	type CollabFrame,
	type CollabParticipant,
	type CollabSessionState,
	formatCollabLink,
	formatCollabWebLink,
	generateRoomId,
	parseCollabLink,
} from "./protocol";
import { CollabSocket } from "./relay-client";
import { shrinkForReplication } from "./replication-shrink";

const CONNECT_TIMEOUT_MS = 15_000;
const SNAPSHOT_CHUNK_BYTES = 512 * 1024;
const UTF8_ENCODER = new TextEncoder();
export type CollabGuestUiResult = { kind: "answered"; value: CollabUiResponseValue } | { kind: "unavailable" };

type Peer = { name: string; canWrite: boolean; ui?: () => void; nextUi: number };
function idPart(value: string): string {
	return value.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 256);
}

/** Boundary adapter: collab remains the encrypted room wire, while all session semantics live in SessionPeerHost. */
export class CollabHost {
	#ctx: InteractiveModeContext;
	#socket: CollabSocket | null = null;
	#core: SessionPeerCoreAttachment | null = null;
	#link = "";
	#webLink = "";
	#viewLink = "";
	#webViewLink = "";
	#writeToken: Uint8Array | null = null;
	#sessionId = "";
	#generation = 0;
	#roomInstance = "";
	#socketGeneration = 0;
	#receiveOrdinal = 0;
	#peers = new Map<number, Peer>();
	#uiRequests = new Map<string, { peer: number; reqId: number }>();
	#snapshot?: { snapshot: Record<string, unknown>; revision: number };
	#snapshotRequests = new Map<string, number>();
	#stopped = false;

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
	}
	get link(): string {
		return this.#link;
	}
	get webLink(): string {
		return this.#webLink;
	}
	get viewLink(): string {
		return this.#viewLink;
	}
	get webViewLink(): string {
		return this.#webViewLink;
	}
	get participants(): CollabParticipant[] {
		return [
			{ name: collabDisplayName(this.#ctx), role: "host" },
			...[...this.#peers.values()].map(p => ({
				name: p.name,
				role: "guest" as const,
				readOnly: p.canWrite ? undefined : true,
			})),
		];
	}
	requestGuestUi(request: CollabUiRequestDraft, signal?: AbortSignal): Promise<CollabGuestUiResult> | null {
		const { kind, ...payload } = request;
		if (!this.#socket || ![...this.#peers.values()].some(p => p.canWrite)) return null;
		const broker = this.#ctx.sessionPeerUiBroker;
		if (!broker) return Promise.resolve({ kind: "unavailable" });
		return broker
			.request({ method: kind, payload }, { signal })
			.then(o =>
				o.reason === "answered"
					? { kind: "answered", value: typeof o.value === "string" ? o.value : undefined }
					: { kind: "unavailable" },
			);
	}

	async start(relayUrl: string, webUrl = ""): Promise<void> {
		const rawKey = generateRoomKey();
		const token = generateWriteToken();
		const room = generateRoomId();
		this.#roomInstance = room;
		this.#writeToken = token;
		this.#sessionId = this.#ctx.sessionManager.getSessionId();
		this.#generation = this.#ctx.session.sessionGeneration ?? 0;
		this.#link = formatCollabLink(relayUrl, room, rawKey, token);
		this.#webLink = formatCollabWebLink(relayUrl, room, rawKey, token, webUrl);
		this.#viewLink = formatCollabLink(relayUrl, room, rawKey);
		this.#webViewLink = formatCollabWebLink(relayUrl, room, rawKey, undefined, webUrl);
		const parsed = parseCollabLink(this.#link);
		if ("error" in parsed) throw new Error(parsed.error);
		const key = await importRoomKey(rawKey);
		this.#core = this.#ctx.session.attachSessionPeerCoreConsumer({
			send: frame => this.#onCoreFrame(frame),
			close: () => this.#socket?.close(),
		});
		const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "host", key });
		this.#socket = socket;
		const opened = Promise.withResolvers<void>();
		let didOpen = false;
		socket.onOpen = () => {
			this.#socketGeneration++;
			this.#receiveOrdinal = 0;
			if (!didOpen) {
				didOpen = true;
				opened.resolve();
			}
		};
		socket.onFrame = (frame, peer) => this.#handleFrame(frame, peer);
		socket.onControl = msg => {
			if (msg.t === "peer-left") this.#peerLeft(msg.peer);
		};
		socket.onClose = (reason, reconnect) => {
			if (this.#stopped) return;
			if (!didOpen) opened.reject(new Error(reason));
			else if (!reconnect) void this.#teardown();
			else this.#ctx.showStatus(`Collab relay connection lost (${reason}), reconnecting…`, { dim: true });
		};
		socket.connect();
		const timeout = setTimeout(() => opened.reject(new Error("timed out connecting to relay")), CONNECT_TIMEOUT_MS);
		try {
			await opened.promise;
		} catch (error) {
			await this.#teardown();
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}

	async stop(reason: string): Promise<void> {
		if (this.#stopped) return;
		this.#socket?.send({ t: "bye", reason });
		await this.#teardown();
	}
	async #teardown(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		for (const p of this.#peers.values()) p.ui?.();
		this.#peers.clear();
		this.#uiRequests.clear();
		this.#snapshotRequests.clear();
		this.#core?.dispose();
		this.#core = null;
		this.#socket?.close();
		this.#socket = null;
		this.#ctx.collabHost = undefined;
		this.#ctx.statusLine.setCollabStatus(null);
		this.#ctx.ui.requestRender();
	}
	#broadcast(frame: CollabFrame): void {
		if (this.#stopped || !this.#socket) return;
		if (this.#ctx.sessionManager.getSessionId() !== this.#sessionId) {
			void this.stop("session switched");
			this.#ctx.session.emitNotice("warning", "Collab ended: session switched", "collab");
			return;
		}
		this.#socket.send(frame);
	}
	#send(peer: number, frame: CollabFrame): void {
		this.#socket?.send(frame, peer);
	}
	#intent(peer: number): string {
		return `collab:${idPart(this.#roomInstance)}:${peer}:${this.#socketGeneration}:${++this.#receiveOrdinal}`;
	}
	#verify(token?: string): boolean {
		const expected = this.#writeToken;
		if (!expected || !token) return false;
		try {
			const bytes = Buffer.from(token, "base64url");
			return bytes.byteLength === expected.byteLength && timingSafeEqual(bytes, expected);
		} catch {
			return false;
		}
	}
	#reject(action: string, peer: number): void {
		this.#send(peer, { t: "error", message: `${action} is disabled on a read-only link` });
	}

	#handleFrame(frame: CollabFrame, peer: number): void {
		if (frame.t === "hello") {
			this.#hello(frame.name, frame.proto, frame.writeToken, peer);
			return;
		}
		const p = this.#peers.get(peer);
		if (frame.t === "ui-response") {
			if (!p?.canWrite) this.#reject("responding to ask", peer);
			else this.#uiResponse(frame.reqId, frame.value, peer);
			return;
		}
		if (frame.t === "prompt") {
			if (!p?.canWrite) this.#reject("prompting", peer);
			else
				this.#command(peer, "prompt", {
					text: frame.text,
					media: frame.images?.map(image => ({ mediaType: image.type, data: image.data })),
				});
			return;
		}
		if (frame.t === "abort") {
			if (!p?.canWrite) this.#reject("interrupting", peer);
			else this.#command(peer, "abort", {});
			return;
		}
		if (frame.t === "agent-cmd") {
			if (!p?.canWrite) this.#reject("agent control", peer);
			else
				this.#command(
					peer,
					frame.cmd === "chat" ? "chat_subagent" : frame.cmd === "kill" ? "kill_subagent" : "revive_subagent",
					{ agentId: frame.agentId, ...(frame.text ? { text: frame.text } : {}) },
				);
			return;
		}
		if (frame.t === "fetch-transcript") {
			if (!p?.canWrite) this.#reject("transcript access", peer);
			else
				this.#command(
					peer,
					"subagent_transcript",
					{ agentId: frame.agentId, cursor: String(frame.fromByte), limit: 256 },
					frame.reqId,
				);
			return;
		}
	}
	#command(peer: number, type: string, fields: Record<string, unknown>, legacyReq?: number): void {
		const mutation = !["subagent_transcript"].includes(type);
		const requestId = `collab:${peer}:${this.#socketGeneration}:${++this.#receiveOrdinal}`;
		const frame = {
			type: "command" as const,
			protocolVersion: 2 as const,
			requestId,
			sessionId: this.#sessionId,
			sessionGeneration: this.#generation,
			...(mutation ? { intentId: this.#intent(peer) } : {}),
			command: { type, ...fields },
		} as unknown as SessionPeerToHostFrame;
		if (legacyReq !== undefined) this.#uiRequests.set(requestId, { peer, reqId: legacyReq });
		void this.#core
			?.dispatch(frame, { peerId: `collab-${peer}` })
			.catch(error => this.#send(peer, { t: "error", message: String(error) }));
	}
	#hello(name: string, proto: number, token: string | undefined, peer: number): void {
		if (proto !== COLLAB_PROTO) {
			this.#send(peer, {
				t: "error",
				message: `protocol mismatch: host speaks v${COLLAB_PROTO}, guest sent v${proto}`,
			});
			return;
		}
		const clean = name.trim().slice(0, 64) || `guest-${peer}`;
		const writable = this.#verify(token);
		const old = this.#peers.get(peer);
		old?.ui?.();
		const state: Peer = { name: clean, canWrite: writable, nextUi: 0 };
		this.#peers.set(peer, state);
		const broker = this.#ctx.sessionPeerUiBroker;
		if (writable && broker) {
			state.ui = broker.registerResponder({
				peerId: `collab-${peer}`,
				writable: true,
				send: (request: Readonly<SessionPeerUiRequest>) => {
					if (request.method !== "select" && request.method !== "editor") return;
					const method = request.method === "select" ? "select" : "editor";
					const reqId = ++state.nextUi;
					this.#uiRequests.set(`${request.id}\0${peer}`, { peer, reqId });
					const { kind: _kind, ...payload } = request.payload as CollabUiRequestDraft;
					queueMicrotask(() =>
						this.#send(peer, {
							t: "ui-request",
							request: { kind: method, ...payload, reqId } as unknown as CollabUiRequest,
						}),
					);
				},
				onOutcome: outcome => {
					for (const [key, found] of this.#uiRequests) {
						if (key.startsWith(`${outcome.requestId}\0`)) {
							this.#uiRequests.delete(key);
							this.#send(found.peer, { t: "ui-request-end", reqId: found.reqId });
						}
					}
				},
			});
		}
		if (this.#snapshot) {
			const history = this.#snapshot.snapshot.history;
			const entries =
				history && typeof history === "object" && "entries" in history && Array.isArray(history.entries)
					? history.entries
					: [];
			this.#send(peer, {
				t: "welcome",
				proto: COLLAB_PROTO,
				header: this.#snapshot.snapshot.header as never,
				state: this.#stateFromSnapshot(this.#snapshot.snapshot),
				agents: this.#agentsFromSnapshot(this.#snapshot.snapshot),
				entryCount: entries.length,
				readOnly: writable ? undefined : true,
			});
			this.#chunks(entries, peer);
		}
		const snapshotRequestId = `collab:snapshot:${peer}:${this.#socketGeneration}:${++this.#receiveOrdinal}`;
		if (!this.#snapshot) {
			this.#snapshotRequests.set(snapshotRequestId, peer);
			void this.#core?.dispatch(
				{ type: "snapshot_request", protocolVersion: 2, requestId: snapshotRequestId },
				{ peerId: `collab-${peer}` },
			);
		}
		this.#ctx.statusLine.setCollabStatus({ role: "host", participantCount: this.#peers.size + 1 });
		this.#ctx.statusLine.invalidate();
		this.#ctx.ui.requestRender();
	}
	#peerLeft(peer: number): void {
		const p = this.#peers.get(peer);
		p?.ui?.();
		this.#peers.delete(peer);
		for (const [key, value] of this.#uiRequests) if (value.peer === peer) this.#uiRequests.delete(key);
		this.#ctx.statusLine.setCollabStatus({ role: "host", participantCount: this.#peers.size + 1 });
		this.#ctx.statusLine.invalidate();
	}
	#uiResponse(reqId: number, value: CollabUiResponseValue, peer: number): void {
		const found = [...this.#uiRequests.entries()].find(([, v]) => v.peer === peer && v.reqId === reqId);
		const broker = this.#ctx.sessionPeerUiBroker;
		if (!found || !broker) {
			this.#send(peer, { t: "error", message: "UI request is unavailable" });
			return;
		}
		const [requestKey] = found;
		const result: SessionPeerUiResponse = {
			responseId: `collab:${peer}:${this.#socketGeneration}:${reqId}`,
			requestId: requestKey.split("\0", 1)[0],
			peerId: `collab-${peer}`,
			sessionId: this.#sessionId,
			generation: this.#generation,
			value: value === undefined ? { kind: "cancel" } : value,
		};
		broker.answerPeer(result);
	}

	async #onCoreFrame(frame: SessionPeerToHostReplyFrame): Promise<void> {
		if (this.#stopped) return;
		if (frame.type === "snapshot") {
			const snapshot = frame.snapshot as Record<string, unknown>;
			const history = snapshot.history;
			const entries: unknown[] =
				history && typeof history === "object" && "entries" in history && Array.isArray(history.entries)
					? history.entries
					: [];
			this.#snapshot = { snapshot, revision: frame.revision };
			this.#sessionId = typeof snapshot.sessionId === "string" ? snapshot.sessionId : this.#sessionId;
			this.#generation =
				typeof snapshot.sessionGeneration === "number" ? snapshot.sessionGeneration : this.#generation;
			const peer = this.#snapshotRequests.get(frame.requestId ?? "");
			if (peer !== undefined) {
				this.#snapshotRequests.delete(frame.requestId ?? "");
				const writable = this.#peers.get(peer)?.canWrite === true;
				this.#send(peer, {
					t: "welcome",
					proto: COLLAB_PROTO,
					header: snapshot.header as unknown as CollabFrame extends { t: "welcome"; header: infer Header }
						? Header
						: never,
					state: this.#stateFromSnapshot(snapshot),
					agents: this.#agentsFromSnapshot(snapshot),
					entryCount: entries.length,
					readOnly: writable ? undefined : true,
				});
				this.#chunks(entries, peer);
			}
		}
		if (frame.type === "events") {
			for (const event of frame.events) {
				const value = event as Record<string, unknown>;
				if (value.type === "entry_appended" && value.entry)
					this.#broadcast({
						t: "entry",
						entry: shrinkForReplication(value.entry) as unknown as CollabFrame extends {
							t: "entry";
							entry: infer Entry;
						}
							? Entry
							: never,
					});
				else if (value.type === "session_event" && value.event)
					this.#broadcast({
						t: "event",
						event: shrinkForReplication(value.event) as unknown as CollabFrame extends {
							t: "event";
							event: infer Event;
						}
							? Event
							: never,
					});
				else if (value.type === "session_state" && value.state)
					this.#broadcast({ t: "state", state: value.state as never });
			}
			return;
		}
		if (frame.type === "history_page") return;
		if (frame.type === "command_result") {
			const found = this.#uiRequests.get(frame.requestId);
			if (found && frame.result !== undefined) {
				this.#uiRequests.delete(frame.requestId);
				this.#send(found.peer, {
					t: "transcript",
					reqId: found.reqId,
					text: typeof frame.result === "string" ? frame.result : JSON.stringify(frame.result),
					newSize: 0,
				});
			} else if (frame.error) {
				const peer = Number(frame.requestId.split(":")[1]);
				if (Number.isFinite(peer)) this.#send(peer, { t: "error", message: frame.error.message });
			}
		}
	}
	#stateFromSnapshot(snapshot: Record<string, unknown>): CollabSessionState {
		const state =
			snapshot.state && typeof snapshot.state === "object" ? (snapshot.state as Record<string, unknown>) : {};
		const context =
			state.context && typeof state.context === "object" ? (state.context as Record<string, unknown>) : {};
		return {
			isStreaming: state.streaming === true,
			isAborting: state.aborting === true,
			queuedMessageCount: Number(state.queuedMessageCount ?? 0),
			sessionName: typeof snapshot.name === "string" ? snapshot.name : "",
			cwd: typeof snapshot.cwd === "string" ? snapshot.cwd : "",
			model: state.model as unknown as CollabSessionState["model"],
			thinkingLevel: state.thinking as unknown as CollabSessionState["thinkingLevel"],
			contextUsage: {
				tokens: Number(context.tokens ?? 0),
				contextWindow: Number(context.contextWindow ?? 0),
				percent: Number(context.percent ?? 0),
			},
			participants: this.participants,
		};
	}
	#agentsFromSnapshot(snapshot: Record<string, unknown>): AgentSnapshot[] {
		const subagents = snapshot.subagents;
		return Array.isArray(subagents)
			? subagents.filter(
					(value): value is AgentSnapshot =>
						!!value && typeof value === "object" && "id" in value && "displayName" in value,
				)
			: [];
	}
	#chunks(entries: readonly unknown[], peer: number): void {
		if (!entries.length) {
			this.#send(peer, { t: "snapshot-chunk", entries: [], final: true });
			return;
		}
		let index = 0;
		while (index < entries.length) {
			const batch: unknown[] = [];
			let bytes = 0;
			while (index < entries.length) {
				const entry = shrinkForReplication(entries[index]);
				const size = UTF8_ENCODER.encode(JSON.stringify(entry)).byteLength;
				if (batch.length && bytes + size > SNAPSHOT_CHUNK_BYTES) break;
				batch.push(entry);
				bytes += size;
				index++;
			}
			this.#send(peer, {
				t: "snapshot-chunk",
				entries: batch as unknown as CollabFrame extends { t: "snapshot-chunk"; entries: infer Entries }
					? Entries
					: never,
				final: index >= entries.length,
			});
		}
	}
}
