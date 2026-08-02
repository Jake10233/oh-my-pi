import type { Model } from "@oh-my-pi/pi-ai";
import {
	dispatchHeadlessCommand,
	preflightHeadlessCommand,
	type SupportedCommandCatalog,
} from "../slash-commands/headless-dispatch";
import type { SlashCommandRuntime } from "../slash-commands/types";
import type { AgentSession } from "./agent-session";
import { fingerprintIntentCommand, type IntentOutcome, type SessionIntentLedger } from "./session-intent-ledger";
import { runSessionTransitionPlan, type SessionManager } from "./session-manager";
import type {
	CommandFrame,
	CommandResultFrame,
	SessionPeerCommand,
	SessionPeerError,
	SessionPeerErrorCode,
	SessionPeerMutationCommand,
	SessionPeerReadCommand,
} from "./session-peer-protocol";
import { SessionPeerSubagentError, type SessionPeerSubagents } from "./session-peer-subagents";
export interface SessionPeerCommandRouterOptions {
	readonly session: AgentSession;
	readonly manager: SessionManager;
	readonly ledger: SessionIntentLedger;
	readonly capabilities: readonly string[];
	readonly subagents?: SessionPeerSubagents;
	readonly getGeneration: () => number;
	readonly getRevision: () => number;
	readonly getSnapshot: () => unknown;
	readonly getHistory: (
		command: Extract<SessionPeerCommand, { type: "get_history" }>,
		signal?: AbortSignal,
	) => Promise<unknown>;
	readonly getCommandCatalog: () => { publicCatalog: unknown; dispatchCatalog: SupportedCommandCatalog };
	readonly getModelCatalog: () => unknown;
	readonly getTodos: () => unknown;
	readonly setTodos?: (todos: readonly unknown[]) => void | Promise<void>;
	readonly runtime?: SlashCommandRuntime;
	readonly onIntentTerminal?: (outcome: IntentOutcome) => void;
	readonly preAccept?: () => boolean;
	readonly onApplied?: () => void;
}

const READS = new Set([
	"get_state",
	"get_snapshot",
	"get_history",
	"get_intent_status",
	"get_available_commands",
	"get_model_catalog",
	"get_todos",
	"get_subagents",
	"subagent_transcript",
]);
const messages: Record<SessionPeerErrorCode, string> = {
	protocol_mismatch: "protocol mismatch",
	invalid_frame: "invalid frame",
	frame_too_large: "frame too large",
	stale_session: "stale session",
	stale_revision: "stale revision",
	stale_catalog: "stale command catalog",
	intent_conflict: "intent conflicts with a previous request",
	intent_unknown: "intent outcome is unknown",
	conversation_in_use: "conversation is in use",
	session_busy: "session is busy",
	capability_unavailable: "command is unavailable",
	invalid_request: "invalid request",
	not_found: "not found",
	permission_denied: "permission denied",
	cancelled: "cancelled",
	operation_failed: "operation failed",
	ui_unavailable: "UI unavailable",
	backpressure: "request backpressure",
	timeout: "timed out",
	internal_error: "internal error",
};
const error = (code: SessionPeerErrorCode): SessionPeerError => ({ code, message: messages[code] });
const codeOf = (value: unknown): SessionPeerErrorCode => {
	if (value instanceof SessionPeerSubagentError)
		return value.code === "advisor" || value.code === "capability_unavailable"
			? "capability_unavailable"
			: value.code === "not_found" || value.code === "stale_ref"
				? "not_found"
				: value.code === "backpressure"
					? "backpressure"
					: "operation_failed";
	if (value instanceof Error) {
		const named = (value as Error & { code?: unknown }).code;
		if (typeof named === "string" && named in messages) return named as SessionPeerErrorCode;
		const name = value.name.toLowerCase();
		if (name.includes("busy")) return "session_busy";
		if (name.includes("inuse") || name.includes("in_use")) return "conversation_in_use";
		if (name.includes("cancel")) return "cancelled";
		if (name.includes("timeout")) return "timeout";
	}
	return "internal_error";
};
const assertNever = (value: never): never => {
	throw new Error(`Unsupported session-peer command: ${String(value)}`);
};
const images = (
	media: readonly { mediaType: string; data: string; alt?: string }[] | undefined,
): unknown[] | undefined =>
	media?.map(item => ({ type: "image", data: item.data, mimeType: item.mediaType, alt: item.alt }));

export class SessionPeerCommandRouter {
	readonly #o: SessionPeerCommandRouterOptions;
	constructor(options: SessionPeerCommandRouterOptions) {
		this.#o = options;
	}
	async route(
		frame: CommandFrame,
		signal?: AbortSignal,
		options?: { preAccept?: () => boolean },
	): Promise<CommandResultFrame> {
		const result = (
			status: CommandResultFrame["status"],
			value?: unknown,
			problem?: SessionPeerError,
		): CommandResultFrame => ({
			type: "command_result",
			protocolVersion: 2,
			requestId: frame.requestId,
			status,
			revision: this.#o.getRevision(),
			...(frame.intentId ? { intentId: frame.intentId } : {}),
			...(value === undefined ? {} : { result: value }),
			...(problem ? { error: problem } : {}),
		});
		try {
			const revision = this.#o.getRevision();
			if (READS.has(frame.command.type)) {
				if (frame.sessionId !== this.#o.session.sessionId || frame.sessionGeneration !== this.#o.getGeneration())
					return result("rejected", undefined, error("stale_session"));
				return result("applied", await this.#read(frame.command as SessionPeerReadCommand, signal));
			}
			if (!frame.intentId) return result("rejected", undefined, error("invalid_request"));
			const fingerprint = fingerprintIntentCommand(frame.command);
			let prior = this.#o.ledger.lookupExact(frame.sessionId, frame.intentId, fingerprint);
			if (prior.kind === "absent") {
				const recovered = await this.#o.ledger.lookupWithRecovery(frame.sessionId, frame.intentId, signal);
				if (recovered) {
					prior =
						recovered.fingerprint && recovered.fingerprint !== fingerprint
							? { kind: "conflict" }
							: recovered.status === "unknown" || recovered.status === "accepted"
								? { kind: "unknown_poison", outcome: recovered }
								: { kind: "terminal", outcome: recovered };
				}
			}
			if (prior.kind === "conflict") return result("rejected", undefined, error("intent_conflict"));
			if (prior.kind === "unknown_poison") return result("unknown", undefined, error("intent_unknown"));
			if (prior.kind !== "absent") return result("duplicate", prior.outcome);
			if (!this.#o.capabilities.includes(frame.command.type))
				return result("rejected", undefined, error("capability_unavailable"));
			if (frame.sessionId !== this.#o.session.sessionId || frame.sessionGeneration !== this.#o.getGeneration())
				return result("rejected", undefined, error("stale_session"));
			if (frame.expectedRevision !== undefined && frame.expectedRevision !== revision)
				return result("rejected", undefined, error("stale_revision"));
			const planningCommand =
				frame.command.type === "invoke_command"
					? await (async () => {
							const invoke = frame.command as Extract<SessionPeerCommand, { type: "invoke_command" }>;
							const preflight = await preflightHeadlessCommand({
								catalog: this.#o.getCommandCatalog().dispatchCatalog,
								commandCatalogId: invoke.commandCatalogId,
								commandId: invoke.commandId,
								arguments: invoke.arguments,
								cwd: this.#o.session.sessionManager.getCwd(),
							});
							if (preflight.kind === "rejected")
								throw Object.assign(new Error(preflight.rejected), { code: preflight.rejected });
							return preflight.kind === "move_session"
								? { type: "move_session", cwd: preflight.cwd }
								: frame.command;
						})()
					: frame.command;
			const transitionPlan = await this.#o.manager.prepareTransitionPlan(await planningCommand);
			const input = {
				v: 1 as const,
				intentId: frame.intentId,
				originSessionId: frame.sessionId,
				fingerprint,
				command: frame.command.type,
				errorCode: undefined as string | undefined,
				...(transitionPlan?.targetSessionId ? { targetSessionId: transitionPlan.targetSessionId } : {}),
				...(transitionPlan?.targetSessionPath ? { targetSessionPath: transitionPlan.targetSessionPath } : {}),
			};
			const outcome = await runSessionTransitionPlan(transitionPlan, () =>
				this.#o.ledger.admit(
					input,
					async (): Promise<"applied" | "failed"> => {
						try {
							await this.#mutate(frame.command, signal);
							return "applied";
						} catch (cause) {
							const code = codeOf(cause);
							if (
								code === "operation_failed" ||
								code === "not_found" ||
								code === "stale_catalog" ||
								code === "invalid_request" ||
								code === "capability_unavailable"
							) {
								input.errorCode = code;
								return "failed";
							}
							throw cause;
						}
					},
					{ preAccept: options?.preAccept ?? this.#o.preAccept },
				),
			);
			if (outcome.status === "applied") {
				this.#o.onIntentTerminal?.(outcome);
				this.#o.onApplied?.();
				return result("applied", outcome);
			}
			if (outcome.status === "failed") {
				this.#o.onIntentTerminal?.(outcome);
				return result(
					"failed",
					outcome,
					outcome.errorCode && outcome.errorCode in messages
						? error(outcome.errorCode as SessionPeerErrorCode)
						: undefined,
				);
			}
			return result(
				"unknown",
				undefined,
				error(outcome.errorCode === "backpressure" ? "backpressure" : "intent_unknown"),
			);
		} catch (cause) {
			const code = codeOf(cause);
			if (code === "stale_catalog") {
				const catalogId = this.#o.getCommandCatalog().dispatchCatalog.commandCatalogId;
				return result("rejected", undefined, { ...error(code), commandCatalogId: catalogId });
			}
			if (code === "not_found" || code === "invalid_request" || code === "capability_unavailable")
				return result("rejected", undefined, error(code));
			return result("failed", undefined, error(code));
		}
	}
	async #read(command: SessionPeerReadCommand, signal?: AbortSignal): Promise<unknown> {
		switch (command.type) {
			case "get_state":
				return {
					sessionId: this.#o.session.sessionId,
					sessionGeneration: this.#o.getGeneration(),
					isStreaming: this.#o.session.isStreaming,
				};
			case "get_snapshot":
				return this.#o.getSnapshot();
			case "get_history":
				return this.#o.getHistory(command, signal);
			case "get_intent_status":
				return this.#o.ledger.lookupWithRecovery(command.originSessionId, command.intentId, signal);
			case "get_available_commands":
				return this.#o.getCommandCatalog().publicCatalog;
			case "get_model_catalog":
				return this.#o.getModelCatalog();
			case "get_todos":
				return this.#o.getTodos();
			case "get_subagents":
				if (!this.#o.subagents)
					throw Object.assign(new Error("subagents unavailable"), { code: "capability_unavailable" });
				return this.#o.subagents.snapshot();
			case "subagent_transcript":
				if (!this.#o.subagents)
					throw Object.assign(new Error("subagents unavailable"), { code: "capability_unavailable" });
				return this.#o.subagents.transcript(command.agentId, command.limit, { cursor: command.cursor, signal });
			default:
				return assertNever(command);
		}
	}
	async #mutate(command: SessionPeerMutationCommand, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "cancelled" });
		const s = this.#o.session;
		switch (command.type) {
			case "prompt":
				await s.prompt(command.text, { images: images(command.media) as never });
				return;
			case "steer":
				await s.steer(command.text, images(command.media) as never);
				return;
			case "follow_up":
				await s.followUp(command.text, images(command.media) as never);
				return;
			case "abort":
				await s.abort();
				return;
			case "abort_and_prompt":
				await s.abort();
				await s.prompt(command.text, { images: images(command.media) as never });
				return;
			case "set_thinking":
				s.setThinkingLevel(command.level);
				return;
			case "set_steering_mode":
				s.setSteeringMode(command.mode);
				return;
			case "set_follow_up_mode":
				s.setFollowUpMode(command.mode);
				return;
			case "set_interrupt_mode":
				s.setInterruptMode(command.mode);
				return;
			case "set_todos":
				if (!this.#o.setTodos)
					throw Object.assign(new Error("todos unavailable"), { code: "capability_unavailable" });
				await this.#o.setTodos(command.todos);
				return;
			case "set_session_name":
				if ((await s.setSessionName(command.name, "user")) === false)
					throw Object.assign(new Error("session name failed"), { code: "operation_failed" });
				return;
			case "compact": {
				const compacted: unknown = await s.compact(command.instructions);
				if (compacted === false || compacted === undefined)
					throw Object.assign(new Error("compaction had no effect"), { code: "operation_failed" });
				return;
			}
			case "new_session":
				if ((await s.newSession({ parentSession: command.parentSession })) === false)
					throw Object.assign(new Error("new session failed"), { code: "operation_failed" });
				return;
			case "switch_session":
				if ((await s.switchSession(command.sessionPath)) === false)
					throw Object.assign(new Error("switch session failed"), { code: "operation_failed" });
				return;
			case "branch": {
				const branchResult: unknown = await s.branch(command.entryId);
				if (
					branchResult === false ||
					(typeof branchResult === "object" &&
						branchResult !== null &&
						"cancelled" in branchResult &&
						branchResult.cancelled === true)
				)
					throw Object.assign(new Error("branch cancelled"), { code: "operation_failed" });
				return;
			}
			case "cycle_model": {
				const cycled: unknown = await s.cycleModel(command.direction === "next" ? "forward" : "backward");
				if (cycled === false || cycled === undefined)
					throw Object.assign(new Error("cycle model had no effect"), { code: "operation_failed" });
				return;
			}
			case "set_model": {
				const model = s
					.getAvailableModels()
					.find((item: Model) => item.provider === command.provider && item.id === command.modelId);
				if (!model) throw Object.assign(new Error("model not found"), { code: "not_found" });
				await s.setModel(model);
				return;
			}
			case "chat_subagent":
				if (!this.#o.subagents)
					throw Object.assign(new Error("subagents unavailable"), { code: "capability_unavailable" });
				await this.#o.subagents.chat(command.agentId, command.text);
				return;
			case "kill_subagent":
				if (!this.#o.subagents)
					throw Object.assign(new Error("subagents unavailable"), { code: "capability_unavailable" });
				await this.#o.subagents.kill(command.agentId);
				return;
			case "revive_subagent":
				if (!this.#o.subagents)
					throw Object.assign(new Error("subagents unavailable"), { code: "capability_unavailable" });
				await this.#o.subagents.revive(command.agentId);
				return;
			case "invoke_command": {
				const catalogs = this.#o.getCommandCatalog();
				const dispatched = await dispatchHeadlessCommand({
					session: s,
					runtime: this.#o.runtime as never,
					catalog: catalogs.dispatchCatalog,
					commandCatalogId: command.commandCatalogId,
					commandId: command.commandId,
					arguments: command.arguments,
				});
				if (dispatched.rejected) throw Object.assign(new Error(dispatched.rejected), { code: dispatched.rejected });
				if (!dispatched.consumed)
					throw Object.assign(new Error("command not consumed"), { code: "operation_failed" });
				return;
			}
			default:
				return assertNever(command as never);
		}
	}
}
