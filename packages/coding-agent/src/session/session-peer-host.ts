import type { AgentLifecycleManager } from "../registry/agent-lifecycle";
import type { AgentRef, AgentRegistry } from "../registry/agent-registry";
import type { AvailableCommandsCache, AvailableCommandsCacheSnapshot } from "../slash-commands/available-commands";
import type { SlashCommandRuntime } from "../slash-commands/types";
import type { EventBus } from "../utils/event-bus";
import type { AgentSession } from "./agent-session";
import type { AgentSessionEvent } from "./agent-session-events";
import { isSessionPeerIntentEntry, type SessionIntentLedger } from "./session-intent-ledger";
import type { SessionManager } from "./session-manager";
import { type SessionPeerAttachmentContext, SessionPeerAttachmentEngine } from "./session-peer-attachments";
import { SessionPeerCommandRouter } from "./session-peer-command-router";
import {
	projectSessionHistory,
	projectSessionPeerEvent,
	projectSessionSnapshot,
	type SessionPeerHistoryPage,
} from "./session-peer-projection";
import {
	encodeSessionPeerFrame,
	SessionPeerAttachError,
	type SessionPeerAttachment,
	type SessionPeerCapabilities,
	type SessionPeerToHostFrame,
	type SessionPeerToHostReplyFrame,
	type SessionPeerTransport,
} from "./session-peer-protocol";
import { SessionPeerSubagents } from "./session-peer-subagents";
import type { SessionPeerUiBroker, SessionPeerUiOutcome, SessionPeerUiRequest } from "./session-peer-ui";
export interface SessionPeerCoreConsumer {
	send(frame: SessionPeerToHostReplyFrame): Promise<void>;
	close?(reason?: string): void;
}
export interface SessionPeerCoreAttachment {
	dispatch(frame: SessionPeerToHostFrame, principal?: { peerId?: string; [key: string]: unknown }): Promise<void>;
	dispose(): void;
}
export interface SessionPeerHostOptions {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly uiBroker: SessionPeerUiBroker;
	readonly agentRegistry: AgentRegistry;
	readonly lifecycle: AgentLifecycleManager;
	readonly eventBus: EventBus;
	readonly rootAgentRef: AgentRef;
	readonly ledger: SessionIntentLedger;
	readonly endpointInstanceId?: string;
	readonly capabilities?: SessionPeerCapabilities;
	readonly maxAttachments?: number;
}

const CAPABILITIES: SessionPeerCapabilities = Object.freeze({
	commands: Object.freeze([
		"prompt",
		"steer",
		"follow_up",
		"abort",
		"abort_and_prompt",
		"get_state",
		"get_snapshot",
		"get_history",
		"get_intent_status",
		"get_available_commands",
		"get_model_catalog",
		"set_model",
		"cycle_model",
		"set_thinking",
		"compact",
		"set_session_name",
		"new_session",
		"switch_session",
		"branch",
		"handoff",
		"invoke_command",
		"set_steering_mode",
		"set_follow_up_mode",
		"set_interrupt_mode",
		"get_todos",
		"set_todos",
		"get_subagents",
		"subagent_transcript",
		"chat_subagent",
		"kill_subagent",
		"revive_subagent",
	]) as SessionPeerCapabilities["commands"],
});

export class SessionPeerHost {
	readonly #session: AgentSession;
	readonly #manager: SessionManager;
	readonly #ui: SessionPeerUiBroker;
	readonly #ledger: SessionIntentLedger;
	readonly #endpoint: string;
	readonly #capabilities: SessionPeerCapabilities;
	readonly #engine: SessionPeerAttachmentEngine;
	readonly #commandCache: AvailableCommandsCache;
	readonly #router: SessionPeerCommandRouter;
	readonly #subagents: SessionPeerSubagents;
	readonly #uiResponderUnsubscribers = new Map<string, () => void>();
	readonly #unsubscribers: Array<() => void> = [];
	#generation: number;
	#disposed = false;
	#transientCounter = 0;
	#currentTransient?: { id: string; role: string; timestamp?: number; nativeKey?: string; customFingerprint?: string };
	readonly #endedTransients: Array<{ id: string; role: string; timestamp?: number; customFingerprint?: string }> = [];
	#drain?: Promise<void>;
	readonly #observationQueue: Array<() => void> = [];
	#drainingObservations = false;
	#dirtyTimer?: ReturnType<typeof setTimeout>;
	#dirtyKey?: string;
	constructor(options: SessionPeerHostOptions) {
		this.#session = options.session;
		this.#ledger = options.ledger;
		this.#endpoint = options.endpointInstanceId ?? Bun.randomUUIDv7();
		this.#capabilities = options.capabilities ?? CAPABILITIES;
		this.#generation = this.#session.sessionGeneration ?? 0;
		this.#manager = options.sessionManager;
		this.#ui = options.uiBroker;
		this.#subagents = new SessionPeerSubagents({
			registry: options.agentRegistry,
			lifecycle: options.lifecycle,
			eventBus: options.eventBus,
			root: options.rootAgentRef,
		});
		this.#commandCache = this.#session.getAvailableCommandsCache();
		const runtime: SlashCommandRuntime = {
			session: this.#session,
			sessionManager: this.#manager,
			settings: this.#session.settings,
			get cwd(): string {
				return options.sessionManager.getCwd();
			},
			output: async (_text: string) => {},
			refreshCommands: async () => {
				await this.#commandCache.refresh(options.sessionManager.getCwd(), this.#generation);
			},
			reloadPlugins: async () => {},
			notifyTitleChanged: async () => {},
			notifyConfigChanged: async () => {},
		};
		this.#router = new SessionPeerCommandRouter({
			session: this.#session,
			manager: this.#manager,
			subagents: this.#subagents,
			ledger: this.#ledger,
			getGeneration: () => this.#generation,
			getRevision: () => this.#engine?.revision ?? 0,
			capabilities: this.#capabilities.commands,
			getSnapshot: () => this.#snapshot(),
			getHistory: async (command, signal) => this.#history(command.cursor, command.limit, signal),
			getCommandCatalog: () => this.#commandCache.getCatalog(),
			getModelCatalog: () => this.#session.modelRegistry.getCachedModelCatalog(),
			getTodos: () => this.#session.getTodoPhases(),
			setTodos: todos => this.#session.setTodoPhases(todos as never),
			onApplied: () => this.#publish({ type: "command_applied" }),
			runtime,
		});
		this.#engine = new SessionPeerAttachmentEngine({
			endpointInstanceId: this.#endpoint,
			captureSnapshot: requestId => {
				const snapshot = this.#snapshot();
				return {
					type: "snapshot",
					protocolVersion: 2,
					...(requestId ? { requestId } : {}),
					revision: this.#engine.revision,
					snapshot,
				};
			},
			hostHello: () => ({
				sessionId: this.#session.sessionId,
				sessionGeneration: this.#generation,
				capabilities: this.#capabilities,
			}),
			onFrame: (context, frame, bytes) => this.#onFrame(context, frame, bytes),
			onEstablished: context => this.#onEstablished(context),
			onClosed: peerId => this.#onClosed(peerId),
			onError: () => undefined,
			maxCandidates: 4,
		});
		const session = this.#session as AgentSession & { subscribe?: (listener: AgentSessionEvent) => () => void };
		const modelRegistry = (
			this.#session as AgentSession & {
				modelRegistry?: { subscribeCatalogUpdated?: (listener: (catalog: unknown) => void) => () => void };
			}
		).modelRegistry;
		const manager = this.#manager as SessionManager & {
			subscribeEntryAppended?: (listener: (entry: unknown) => void) => () => void;
		};
		if (session.subscribe)
			this.#unsubscribers.push(
				session.subscribe(event => this.#enqueueObservation(() => this.#handleSessionEvent(event))),
			);
		if (manager.subscribeEntryAppended)
			this.#unsubscribers.push(
				manager.subscribeEntryAppended(entry =>
					this.#enqueueObservation(() => {
						if (!isSessionPeerIntentEntry(entry)) this.#publishEntry(entry);
					}),
				),
			);
		if (modelRegistry?.subscribeCatalogUpdated)
			this.#unsubscribers.push(
				modelRegistry.subscribeCatalogUpdated((catalog: unknown) =>
					this.#enqueueObservation(() => this.#publish({ type: "model_catalog_updated", catalog })),
				),
			);
		this.#unsubscribers.push(
			this.#commandCache.subscribeUpdated((snapshot: AvailableCommandsCacheSnapshot) =>
				this.#enqueueObservation(() => {
					if (snapshot.generation === this.#generation)
						this.#publish({ type: "command_catalog_updated", catalog: snapshot.catalog });
				}),
			),
		);
		this.#unsubscribers.push(
			this.#subagents.subscribe(event =>
				this.#enqueueObservation(() => this.#publish({ type: "subagent_event", event })),
			),
		);
		this.#unsubscribers.push(
			this.#ui.subscribe(event =>
				this.#enqueueObservation(() => {
					this.#markDirtyObservation();
					if (event.type === "ui_request") this.#publish({ type: "ui_request", request: event.request });
					else if (event.type === "ui_request_end")
						this.#publish({ type: "ui_request_end", outcome: event.outcome });
					else {
						this.#generation = event.generation;
						this.#publish({ type: "session_identity_changed", generation: this.#generation });
					}
				}),
			),
		);
		if (typeof this.#ledger.subscribeStatus === "function") {
			this.#unsubscribers.push(
				this.#ledger.subscribeStatus(
					(event: {
						data?: {
							intentId?: string;
							originSessionId?: string;
							command?: string;
							status?: string;
							errorCode?: string;
						};
					}) => {
						this.#enqueueObservation(() => {
							const data = event.data;
							if (!data) return;
							this.#publish({
								type: "intent_status",
								intentId: data.intentId,
								originSessionId: data.originSessionId,
								command: data.command,
								status: data.status,
								...(data.errorCode ? { errorCode: data.errorCode } : {}),
							});
						});
					},
				),
			);
		}
	}
	get revision(): number {
		return this.#engine.revision;
	}
	attach(transport: SessionPeerTransport): SessionPeerAttachment {
		return this.#engine.attach(transport);
	}
	attachCoreConsumer(consumer: SessionPeerCoreConsumer): SessionPeerCoreAttachment {
		const attachment = this.#engine.attachCore(consumer);
		return {
			dispatch: async (frame, principal) => {
				await attachment.ready;
				const peerId = principal?.peerId;
				if (peerId !== undefined && (typeof peerId !== "string" || peerId.length === 0 || peerId.length > 256))
					throw new SessionPeerAttachError("capability_unavailable", "invalid core principal");
				const dispatchContext =
					peerId === undefined ? attachment.context : { ...attachment.context, principalPeerId: peerId };
				if (frame.type !== "peer_hello")
					await this.#onFrame(dispatchContext, frame, encodeSessionPeerFrame(frame).byteLength);
			},
			dispose: attachment.dispose,
		};
	}
	notifySessionIdentityChanged(): void {
		this.#generation = this.#session.sessionGeneration;
		this.#publish({ type: "session_identity_changed", generation: this.#generation });
	}
	beginDispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#dirtyTimer) {
			clearTimeout(this.#dirtyTimer);
			this.#dirtyTimer = undefined;
		}
		for (const unsubscribe of this.#unsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				/* observer cleanup must not block disposal */
			}
		}
		for (const unsubscribe of this.#uiResponderUnsubscribers.values()) {
			try {
				unsubscribe();
			} catch {
				/* observer cleanup must not block disposal */
			}
		}
		this.#uiResponderUnsubscribers.clear();
		this.#engine.beginDispose();
		this.#subagents.dispose();
		this.#drain = this.#ledger.close(15_000);
	}
	async dispose(): Promise<void> {
		this.beginDispose();
		await this.#drain;
	}

	async #onFrame(
		context: SessionPeerAttachmentContext,
		frame: Exclude<SessionPeerToHostFrame, { type: "peer_hello" }>,
		bytes: number,
	): Promise<void> {
		if (this.#disposed) return;
		if (frame.type === "snapshot_request") {
			let snapshot: Record<string, unknown> | undefined;
			const admission = this.#engine.beginRequest(context, {
				requestId: frame.requestId,
				bytes,
				build: () => {
					snapshot = this.#snapshot();
				},
			});
			if (!admission.accepted) {
				const code = admission.reason === "duplicate_request" ? "invalid_request" : "backpressure";
				await context.send(
					{
						type: "command_result",
						protocolVersion: 2,
						requestId: frame.requestId,
						status: "rejected",
						revision: this.revision,
						error: { code, message: code === "invalid_request" ? "duplicate request" : "request backpressure" },
					},
					"result",
				);
				return;
			}
			try {
				const revision = this.revision;
				await context.send(
					{ type: "snapshot", protocolVersion: 2, requestId: frame.requestId, revision, snapshot: snapshot! },
					"result",
				);
			} finally {
				admission.settle();
			}
			return;
		}
		if (frame.type === "history_request") {
			if (frame.sessionId !== this.#session.sessionId || frame.sessionGeneration !== this.#generation) {
				await context.send(
					{
						type: "command_result",
						protocolVersion: 2,
						requestId: frame.requestId,
						status: "rejected",
						revision: this.revision,
						error: { code: "stale_session", message: "stale session" },
					},
					"result",
				);
				return;
			}
			const admission = this.#engine.beginRequest(context, {
				requestId: frame.requestId,
				bytes,
				build: () => undefined,
			});
			if (!admission.accepted) {
				const code = admission.reason === "duplicate_request" ? "invalid_request" : "backpressure";
				await context.send(
					{
						type: "command_result",
						protocolVersion: 2,
						requestId: frame.requestId,
						status: "rejected",
						revision: this.revision,
						error: { code, message: code === "invalid_request" ? "duplicate request" : "request backpressure" },
					},
					"result",
				);
				return;
			}
			try {
				const page = await this.#history(frame.cursor, frame.limit);
				await context.send(
					{
						type: "history_page",
						protocolVersion: 2,
						requestId: frame.requestId,
						chunkIndex: page.chunkIndex,
						final: page.final,
						entries: page.entries,
						...(page.cursor ? { cursor: page.cursor } : {}),
						...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
					},
					"result",
				);
			} catch (error) {
				const code =
					error instanceof Error && "code" in error
						? String((error as Error & { code?: unknown }).code)
						: "invalid_request";
				await context.send(
					{
						type: "command_result",
						protocolVersion: 2,
						requestId: frame.requestId,
						status: "rejected",
						revision: this.revision,
						error: {
							code: code as never,
							message: error instanceof Error ? error.message : "history request failed",
						},
					},
					"result",
				);
			} finally {
				admission.settle();
			}
			return;
		}
		if (frame.type === "ui_response") {
			if (!context.isCurrent()) return;
			const status = this.#ui.answerPeer({
				responseId: frame.responseId,
				requestId: frame.pendingRequestId,
				peerId: context.peerId,
				sessionId: frame.sessionId,
				generation: frame.sessionGeneration,
				value: frame.value,
			});
			const errorCode =
				status === "malformed"
					? "invalid_request"
					: status === "stale_session"
						? "stale_session"
						: status === "intent_conflict"
							? "intent_conflict"
							: undefined;
			const resultStatus =
				status === "accepted" || status === "duplicate" ? status : status === "unknown" ? "unknown" : "rejected";
			await context.send(
				{
					type: "ui_response_result",
					protocolVersion: 2,
					responseId: frame.responseId,
					status: resultStatus,
					...(errorCode ? { error: { code: errorCode, message: errorCode } } : {}),
				},
				"ui",
			);
			return;
		}
		if (!context.isCurrent()) return;
		const reserved =
			frame.type === "command" && ["abort", "abort_and_prompt", "steer", "follow_up"].includes(frame.command.type);
		const admission = this.#engine.beginRequest(context, {
			requestId: frame.requestId,
			bytes,
			reserved,
			build: () => undefined,
		});
		if (!admission.accepted) {
			const code = admission.reason === "duplicate_request" ? "invalid_request" : "backpressure";
			await context.send(
				{
					type: "command_result",
					protocolVersion: 2,
					requestId: frame.requestId,
					status: "rejected",
					revision: this.revision,
					error: { code, message: code === "invalid_request" ? "duplicate request" : "request backpressure" },
				},
				"result",
			);
			return;
		}
		try {
			await context.send(await this.#router.route(frame, undefined, { preAccept: context.isCurrent }), "result");
		} finally {
			admission.settle();
		}
	}

	#onEstablished(context: SessionPeerAttachmentContext): void {
		if (context.kind === "core") return;
		const previous = this.#uiResponderUnsubscribers.get(context.peerId);
		previous?.();
		const unsubscribe = this.#ui.registerResponder({
			peerId: context.peerId,
			writable: true,
			send: (request: SessionPeerUiRequest) => {
				void context.send(
					{
						type: "ui_request",
						protocolVersion: 2,
						requestId: request.id,
						sessionId: request.originSessionId,
						sessionGeneration: request.generation,
						method: request.method,
						value: request.payload,
					},
					"ui",
				);
			},
			onOutcome: (outcome: SessionPeerUiOutcome) => {
				void context.send(
					{
						type: "ui_request_end",
						protocolVersion: 2,
						requestId: outcome.requestId,
						reason: outcome.reason,
						...(outcome.winner ? { winner: outcome.winner } : {}),
					},
					"ui",
				);
			},
		});
		this.#uiResponderUnsubscribers.set(context.peerId, unsubscribe);
	}
	#onClosed(peerId?: string): void {
		if (!peerId) return;
		const unsubscribe = this.#uiResponderUnsubscribers.get(peerId);
		unsubscribe?.();
		this.#uiResponderUnsubscribers.delete(peerId);
	}
	#publishEntry(entry: unknown): void {
		if (!entry || typeof entry !== "object") {
			this.#publish({ type: "entry_appended", entry });
			return;
		}
		const value = entry as {
			type?: string;
			message?: { role?: string; timestamp?: number; customType?: string; content?: unknown };
			role?: string;
			timestamp?: number;
			customType?: string;
			content?: unknown;
		};
		const message: { role?: string; timestamp?: number; customType?: string; content?: unknown } =
			value.type === "message" ? (value.message ?? {}) : value;
		const role = message.role;
		const timestamp = message.timestamp;
		const customFingerprint =
			role === "custom" || role === "hookMessage"
				? JSON.stringify({ customType: message.customType, content: message.content })
				: undefined;
		let index =
			role && timestamp !== undefined
				? this.#endedTransients.findIndex(item => item.role === role && item.timestamp === timestamp)
				: -1;
		if (index < 0 && customFingerprint) {
			const matches = this.#endedTransients.flatMap((item, i) =>
				item.customFingerprint === customFingerprint ? [i] : [],
			);
			if (matches.length === 1) index = matches[0]!;
		}
		const transientId = index >= 0 ? this.#endedTransients.splice(index, 1)[0]?.id : undefined;
		this.#publish({ type: "entry_appended", entry, ...(transientId ? { replacesTransientId: transientId } : {}) });
	}
	#dirtyObservationKey(): string {
		const state = this.#session.agent.state as unknown as {
			streamMessage?: { role?: string; content?: readonly unknown[] };
			pendingToolCalls?: Iterable<string>;
		};
		const message = state.streamMessage;
		const pending = [...(state.pendingToolCalls ?? [])].slice(0, 128).join(",");
		return `${message?.role ?? ""}:${message?.content?.length ?? 0}:${pending}`;
	}
	#flushDirtyObservation(): void {
		const key = this.#dirtyObservationKey();
		if (key === this.#dirtyKey) return;
		this.#dirtyKey = key;
		this.#publish({ type: "state_changed" });
	}
	#markDirtyObservation(): void {
		if (this.#dirtyTimer || this.#disposed) return;
		this.#dirtyTimer = setTimeout(() => {
			this.#dirtyTimer = undefined;
			this.#enqueueObservation(() => {
				this.#flushDirtyObservation();
				if (this.#currentTransient || this.#ui.pendingSnapshot.length > 0) this.#markDirtyObservation();
			});
		}, 100);
		this.#dirtyTimer.unref();
	}
	#handleSessionEvent(event: AgentSessionEvent): void {
		this.#markDirtyObservation();
		if (event.type === "message_start") {
			const message = event.message as {
				role?: string;
				timestamp?: number;
				content?: readonly unknown[];
				customType?: unknown;
			};
			const customFingerprint =
				message.role === "custom" || message.role === "hookMessage"
					? JSON.stringify({ customType: message.customType, content: message.content })
					: undefined;
			this.#currentTransient = {
				id: `transient-${++this.#transientCounter}`,
				role: message.role ?? "unknown",
				timestamp: message.timestamp,
				customFingerprint,
			};
			this.#publish({
				type: "message_start",
				transientId: this.#currentTransient.id,
				role: this.#currentTransient.role,
				message,
			});
			return;
		}
		if (event.type === "message_update") {
			const current = this.#currentTransient;
			if (!current) return;
			const update = { ...(event.assistantMessageEvent as Record<string, unknown>) };
			delete update.partial;
			this.#publish({ type: "message_update", transientId: current.id, messageRole: current.role, update });
			return;
		}
		if (event.type === "message_end") {
			const current = this.#currentTransient;
			if (!current) return;
			this.#publish({ type: "message_end", transientId: current.id, role: current.role });
			this.#endedTransients.push(current);
			if (this.#endedTransients.length > 64) this.#endedTransients.shift();
			this.#currentTransient = undefined;
			return;
		}
		if (event.type === "agent_end") {
			if (this.#currentTransient || this.#endedTransients.length)
				this.#publish({
					type: "transient_cleared",
					ids: [
						...(this.#currentTransient ? [this.#currentTransient.id] : []),
						...this.#endedTransients.map(item => item.id),
					],
				});
			this.#currentTransient = undefined;
			this.#endedTransients.length = 0;
			return;
		}
		this.#publish({ type: "session_event", event });
	}
	#enqueueObservation(observation: () => void): void {
		this.#observationQueue.push(observation);
		if (this.#drainingObservations) return;
		this.#drainingObservations = true;
		try {
			while (this.#observationQueue.length > 0) {
				const next = this.#observationQueue.shift();
				if (next) next();
			}
		} finally {
			this.#drainingObservations = false;
		}
	}
	#publish(event: Record<string, unknown>): void {
		if (!this.#disposed) this.#engine.publish(Object.freeze(projectSessionPeerEvent(event)));
	}
	#snapshot(): Record<string, unknown> {
		this.#flushDirtyObservation();
		return projectSessionSnapshot({
			endpointInstanceId: this.#endpoint,
			revision: this.revision,
			sessionGeneration: this.#generation,
			session: this.#session,
			manager: this.#manager,
			capabilities: this.#capabilities,
			commandCatalog: this.#commandCache.getCatalog().publicCatalog,
			modelCatalog: this.#session.modelRegistry.getCachedModelCatalog(),
			intentSummaries: this.#ledger.snapshotSummaries(256),
			livePartial: (() => {
				const state = this.#session.agent.state as unknown as {
					streamMessage?: unknown;
					pendingToolCalls?: Iterable<string>;
				};
				return { message: state.streamMessage, pendingToolCallIds: [...(state.pendingToolCalls ?? [])] };
			})(),
			pendingUiRequests: this.#ui.pendingSnapshot,
			intentPersistence: this.#ledger.persistence,
			subagents: this.#subagents?.snapshot(),
		});
	}
	#history(cursor: string | undefined, limit: number, signal?: AbortSignal): SessionPeerHistoryPage {
		if (signal?.aborted) throw new Error("cancelled");
		return projectSessionHistory({
			endpointInstanceId: this.#endpoint,
			revision: this.revision,
			sessionGeneration: this.#generation,
			sessionId: this.#session.sessionId,
			manager: this.#manager,
			cursor,
			limit,
		});
	}
}
