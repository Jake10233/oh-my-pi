import type { AgentLifecycleManager } from "../registry/agent-lifecycle";
import type { AgentRef, AgentRegistry } from "../registry/agent-registry";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../task/types";
import type { EventBus } from "../utils/event-bus";
import type { AgentSession } from "./agent-session";
import { USER_INTERRUPT_LABEL } from "./messages";
import type { FileEntry, SessionMessageEntry } from "./session-entries";
import { reduceEntriesReadOnly } from "./session-loader";

export const SESSION_PEER_SUBAGENT_MAX_DESCENDANTS = 256;
export const SESSION_PEER_SUBAGENT_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const SESSION_PEER_SUBAGENT_MAX_TRANSCRIPT_ENTRIES = 256;
export const SESSION_PEER_SUBAGENT_MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

export type SessionPeerSubagentErrorCode =
	| "stale_ref"
	| "advisor"
	| "not_found"
	| "capability_unavailable"
	| "backpressure"
	| "cancelled"
	| "operation_failed";

export class SessionPeerSubagentError extends Error {
	readonly code: SessionPeerSubagentErrorCode;
	readonly agentId?: string;
	constructor(code: SessionPeerSubagentErrorCode, message: string, agentId?: string) {
		super(message);
		this.name = "SessionPeerSubagentError";
		this.code = code;
		this.agentId = agentId;
	}
}

export interface SessionPeerSubagentSnapshot {
	id: string;
	displayName: string;
	kind: "main" | "sub";
	parentId?: string;
	status: AgentRef["status"];
	sessionFile: string | null;
	createdAt: number;
	lastActivity: number;
	activity?: string;
}

export interface SessionPeerSubagentTranscript {
	agentId: string;
	entries: SessionMessageEntry[];
	truncated: boolean;
	bytes: number;
	nextCursor?: string;
}
export type SessionPeerSubagentEvent =
	| { kind: "lifecycle"; payload: SubagentLifecyclePayload }
	| { kind: "progress"; payload: SubagentProgressPayload }
	| { kind: "event"; payload: SubagentEventPayload };

function isMessageEntry(entry: FileEntry): entry is SessionMessageEntry {
	return entry.type === "message";
}

/** Scoped registry/lifecycle/event-bus facade for one exact top-level AgentRef. */
export class SessionPeerSubagents {
	readonly #registry: AgentRegistry;
	readonly #lifecycle: AgentLifecycleManager;
	readonly #eventBus: EventBus;
	readonly #root: AgentRef;
	#disposed = false;

	constructor(args: {
		registry: AgentRegistry;
		lifecycle: AgentLifecycleManager;
		eventBus: EventBus;
		root: AgentRef;
	}) {
		this.#registry = args.registry;
		this.#lifecycle = args.lifecycle;
		this.#eventBus = args.eventBus;
		this.#root = args.root;
	}

	dispose(): void {
		this.#disposed = true;
	}

	#assertRoot(): void {
		if (this.#disposed || this.#registry.get(this.#root.id) !== this.#root || this.#root.kind !== "main") {
			throw new SessionPeerSubagentError("stale_ref", "session peer root agent was replaced", this.#root.id);
		}
	}

	#descendantRefs(): { refs: AgentRef[]; truncated: boolean } {
		this.#assertRoot();
		const byParent = new Map<string, AgentRef[]>();
		for (const ref of this.#registry.list()) {
			if (ref.kind === "advisor" || !ref.parentId) continue;
			const children = byParent.get(ref.parentId) ?? [];
			children.push(ref);
			byParent.set(ref.parentId, children);
		}
		const refs: AgentRef[] = [];
		const visited = new Set<string>([this.#root.id]);
		const queue: AgentRef[] = [...(byParent.get(this.#root.id) ?? [])];
		let truncated = false;
		for (let index = 0; index < queue.length; index++) {
			const ref = queue[index]!;
			if (visited.has(ref.id)) continue;
			visited.add(ref.id);
			if (refs.length >= SESSION_PEER_SUBAGENT_MAX_DESCENDANTS) {
				truncated = true;
				break;
			}
			refs.push(ref);
			for (const child of byParent.get(ref.id) ?? []) queue.push(child);
		}
		return { refs, truncated };
	}

	snapshot(): { agents: SessionPeerSubagentSnapshot[]; truncated: boolean } {
		const { refs, truncated: traversalTruncated } = this.#descendantRefs();
		let bytes = 0;
		const agents: SessionPeerSubagentSnapshot[] = [];
		for (const ref of refs) {
			const agent: SessionPeerSubagentSnapshot = {
				id: ref.id,
				displayName: ref.displayName,
				kind: ref.kind as "main" | "sub",
				parentId: ref.parentId,
				status: ref.status,
				sessionFile: ref.sessionFile,
				createdAt: ref.createdAt,
				lastActivity: ref.lastActivity,
				activity: ref.activity,
			};
			const size = Buffer.byteLength(JSON.stringify(agent), "utf8");
			if (bytes + size > SESSION_PEER_SUBAGENT_MAX_SNAPSHOT_BYTES) {
				return { agents, truncated: true };
			}
			bytes += size;
			agents.push(agent);
		}
		return { agents, truncated: traversalTruncated };
	}

	#eventAgentId(event: SessionPeerSubagentEvent): string | undefined {
		if (event.kind === "progress") {
			const payload = event.payload;
			const id = payload && typeof payload === "object" ? payload.progress?.id : undefined;
			return typeof id === "string" ? id : undefined;
		}
		const payload = event.payload;
		const id = payload && typeof payload === "object" ? payload.id : undefined;
		return typeof id === "string" ? id : undefined;
	}
	subscribe(listener: (event: SessionPeerSubagentEvent) => void): () => void {
		this.#assertRoot();
		const accept = (event: SessionPeerSubagentEvent): void => {
			if (this.#disposed) return;
			const id = this.#eventAgentId(event);
			if (!id || this.#disposed || this.#registry.get(this.#root.id) !== this.#root) return;
			const ref = this.#registry.get(id);
			if (!ref || ref.kind === "advisor" || !this.#isDescendant(ref)) return;
			try {
				listener(event);
			} catch {
				// An observer cannot break the shared EventBus dispatch.
			}
		};
		const unsubs = [
			this.#eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data =>
				accept({ kind: "lifecycle", payload: data as SubagentLifecyclePayload }),
			),
			this.#eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data =>
				accept({ kind: "progress", payload: data as SubagentProgressPayload }),
			),
			this.#eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data =>
				accept({ kind: "event", payload: data as SubagentEventPayload }),
			),
		];
		return () => {
			for (const unsubscribe of unsubs) unsubscribe();
		};
	}

	#isDescendant(ref: AgentRef): boolean {
		const seen = new Set<string>();
		let current: AgentRef | undefined = ref;
		while (current?.parentId) {
			if (!seen.add(current.id)) return false;
			if (current.parentId === this.#root.id) return true;
			current = this.#registry.get(current.parentId);
		}
		return false;
	}

	#resolve(id: string): AgentRef {
		this.#assertRoot();
		const ref = this.#registry.get(id);
		if (!ref) throw new SessionPeerSubagentError("not_found", `unknown descendant agent: ${id}`, id);
		if (ref.kind === "advisor") throw new SessionPeerSubagentError("advisor", "advisor control is unavailable", id);
		if (!this.#isDescendant(ref))
			throw new SessionPeerSubagentError("not_found", `unknown descendant agent: ${id}`, id);
		return ref;
	}

	async chat(id: string, text: string): Promise<void> {
		const ref = this.#resolve(id);
		if (!text.trim()) throw new SessionPeerSubagentError("operation_failed", "empty chat message", id);
		const session = await this.#lifecycle.ensureLive(id);
		if (this.#registry.get(id) !== ref || !this.#isDescendant(ref))
			throw new SessionPeerSubagentError("stale_ref", "agent changed while reviving", id);
		const applied = await session.prompt(text, { streamingBehavior: "steer" });
		if (applied === false)
			throw new SessionPeerSubagentError("operation_failed", "subagent chat was not accepted", id);
		this.#assertRoot();
		if (this.#registry.get(id) !== ref || !this.#isDescendant(ref)) {
			throw new SessionPeerSubagentError("stale_ref", "agent changed while chatting", id);
		}
	}

	async kill(id: string): Promise<boolean> {
		const ref = this.#resolve(id);
		if (ref.status === "running" && ref.session) {
			await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
			this.#assertRoot();
			if (this.#registry.get(id) !== ref || !this.#isDescendant(ref)) {
				throw new SessionPeerSubagentError("stale_ref", "agent changed while killing", id);
			}
		}
		const released = await this.#lifecycle.release(id, ref);
		this.#assertRoot();
		if (this.#registry.get(id) !== ref)
			throw new SessionPeerSubagentError("stale_ref", "agent changed while releasing", id);
		return released;
	}

	async revive(id: string): Promise<AgentSession> {
		const ref = this.#resolve(id);
		const session = await this.#lifecycle.ensureLive(id);
		this.#assertRoot();
		if (this.#registry.get(id) !== ref || !this.#isDescendant(ref)) {
			throw new SessionPeerSubagentError("stale_ref", "agent changed while reviving", id);
		}
		return session;
	}

	async transcript(
		id: string,
		limit: number,
		options?: { signal?: AbortSignal; cursor?: string },
	): Promise<SessionPeerSubagentTranscript> {
		const callerSignal = options?.signal;
		if (callerSignal?.aborted) throw new SessionPeerSubagentError("cancelled", "transcript read cancelled", id);
		const timeoutController = new AbortController();
		const timeout = setTimeout(() => timeoutController.abort(), 5000);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, timeoutController.signal])
			: timeoutController.signal;
		try {
			const ref = this.#resolve(id);
			if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_PEER_SUBAGENT_MAX_TRANSCRIPT_ENTRIES) {
				throw new SessionPeerSubagentError("operation_failed", "transcript limit out of range", id);
			}
			const file = ref.sessionFile;
			if (!file) throw new SessionPeerSubagentError("not_found", "no transcript available", id);
			let beforeEntryId: string | undefined;
			if (options?.cursor) {
				if (options.cursor.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(options.cursor)) {
					throw new SessionPeerSubagentError("operation_failed", "invalid transcript cursor", id);
				}
				try {
					const decoded = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as Record<
						string,
						unknown
					>;
					if (
						decoded.v !== 1 ||
						decoded.agentId !== id ||
						decoded.sessionFile !== file ||
						decoded.rootId !== this.#root.id ||
						decoded.rootCreatedAt !== this.#root.createdAt ||
						typeof decoded.beforeEntryId !== "string" ||
						decoded.beforeEntryId.length === 0
					)
						throw new Error();
					beforeEntryId = decoded.beforeEntryId;
				} catch {
					throw new SessionPeerSubagentError("operation_failed", "invalid transcript cursor", id);
				}
			}
			const state = await reduceEntriesReadOnly(
				file,
				() => ({
					entries: [] as SessionMessageEntry[],
					entrySizes: [] as number[],
					bytes: 0,
					truncated: false,
					cursorFound: beforeEntryId === undefined,
					cursorEnded: false,
				}),
				(state, entry) => {
					if (signal.aborted) throw new SessionPeerSubagentError("cancelled", "transcript read cancelled", id);
					if (state.cursorEnded) return;
					if (beforeEntryId !== undefined && entry.id === beforeEntryId) {
						state.cursorFound = true;
						state.cursorEnded = true;
						return;
					}
					if (!isMessageEntry(entry)) return;
					const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
					if (size > SESSION_PEER_SUBAGENT_MAX_TRANSCRIPT_BYTES) {
						state.truncated = true;
						return;
					}
					while (
						state.entries.length >= limit ||
						state.bytes + size > SESSION_PEER_SUBAGENT_MAX_TRANSCRIPT_BYTES
					) {
						const removedSize = state.entrySizes.shift();
						if (removedSize === undefined) break;
						state.bytes -= removedSize;
						state.entries.shift();
						state.truncated = true;
					}
					state.bytes += size;
					state.entries.push(entry);
					state.entrySizes.push(size);
				},
				{ signal },
			);
			this.#assertRoot();
			if (beforeEntryId !== undefined && !state.cursorFound) {
				throw new SessionPeerSubagentError("stale_ref", "transcript cursor is no longer present", id);
			}
			if (this.#registry.get(id) !== ref || !this.#isDescendant(ref) || ref.sessionFile !== file) {
				throw new SessionPeerSubagentError("stale_ref", "agent changed during transcript read", id);
			}
			const oldest = state.entries[0];
			const nextCursor =
				state.truncated && oldest
					? Buffer.from(
							JSON.stringify({
								v: 1,
								agentId: id,
								sessionFile: file,
								rootId: this.#root.id,
								rootCreatedAt: this.#root.createdAt,
								beforeEntryId: oldest.id,
							}),
							"utf8",
						).toString("base64url")
					: undefined;
			return { agentId: id, entries: state.entries, truncated: state.truncated, bytes: state.bytes, nextCursor };
		} catch (error) {
			if (signal.aborted) throw new SessionPeerSubagentError("cancelled", "transcript read cancelled", id);
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}
}
