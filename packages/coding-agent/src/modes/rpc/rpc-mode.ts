/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { isZodSchema, zodToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { $env, isRecord, Snowflake } from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../../capability";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	type ExtensionUISelectItem,
	type ExtensionWidgetOptions,
	getExtensionUISelectOptionLabel,
} from "../../extensibility/extensions";
import { buildSkillPromptMessage, parseSkillInvocation } from "../../extensibility/skills";
import { type Theme, theme } from "../../modes/theme/theme";
import type { AgentSession } from "../../session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../../session/messages";
import { fingerprintIntentCommand } from "../../session/session-intent-ledger";
import { runSessionTransitionPlan } from "../../session/session-manager";
import type { SessionPeerUiBroker } from "../../session/session-peer-ui";
import type { SlashCommandRuntime } from "../../slash-commands/types";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import type { EventBus } from "../../utils/event-bus";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import { initializeExtensions } from "../runtime-init";
import { isRpcHostToolResult, isRpcHostToolUpdate, RpcHostToolBridge } from "./host-tools";
import { isRpcHostUriResult, RpcHostUriBridge } from "./host-uris";
import { validateRpcCommand } from "./rpc-codec";
import {
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	RpcFrameEncoder,
	readBoundedRpcLines,
	scanRpcJson,
} from "./rpc-frame";
import { claimRpcInput } from "./rpc-input";
import { pageRpcMessages, RPC_MESSAGES_PAGE_BUSY_ERROR, RpcMessagesPageError } from "./rpc-messages";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "./rpc-subagents";
import type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcIntentId,
	RpcMutatingCommandType,
	RpcResponse,
	RpcSessionState,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";

// Re-export types for consumers
export type * from "./rpc-types";

type RpcOutput = (
	obj:
		| RpcResponse
		| RpcExtensionUIRequest
		| RpcHostToolCallRequest
		| RpcHostToolCancelRequest
		| RpcHostUriRequest
		| RpcHostUriCancelRequest
		| object,
) => void;

export type RpcSessionChangeCommand = Extract<
	RpcCommand,
	{ type: "new_session" } | { type: "switch_session" } | { type: "branch" }
>;

export type RpcSessionChangeResult =
	| { type: "new_session"; data: { cancelled: boolean } }
	| { type: "switch_session"; data: { cancelled: boolean } }
	| { type: "branch"; data: { text: string; cancelled: boolean } };

export type RpcSessionChangeSession = Pick<AgentSession, "newSession" | "switchSession" | "branch">;

export type RpcSkillCommandSession = Pick<AgentSession, "promptCustomMessage" | "skills" | "skillsSettings">;
export type RpcSkillCommandResult = { agentInvoked: true };

export async function tryRunRpcSkillCommand(
	session: RpcSkillCommandSession,
	text: string,
	streamingBehavior: "steer" | "followUp" = "steer",
): Promise<RpcSkillCommandResult | false> {
	if (!session.skillsSettings?.enableSkillCommands) return false;
	const parsed = parseSkillInvocation(text);
	if (!parsed) return false;
	const skill = session.skills.find(candidate => candidate.name === parsed.name);
	if (!skill) return false;
	const built = await buildSkillPromptMessage(skill, parsed.args, "user");
	await session.promptCustomMessage(
		{
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: built.message,
			display: true,
			details: built.details,
			attribution: "user",
		},
		{ streamingBehavior },
	);
	return { agentInvoked: true };
}

export function reportLocalOnlyPromptResult(input: {
	id: string | undefined;
	intentId?: import("./rpc-types").RpcIntentId;
	prompt: Promise<boolean>;
	output: (obj: object) => void;
	onError: (error: Error) => void;
	hasExtensionAgentMessageTask?: () => boolean;
	waitForExtensionAgentMessageTasks?: () => Promise<void>;
}): void {
	void input.prompt
		.then(async agentInvoked => {
			if (agentInvoked) return;
			await input.waitForExtensionAgentMessageTasks?.();
			if (!input.hasExtensionAgentMessageTask?.()) {
				input.output({
					type: "prompt_result",
					id: input.id,
					...(input.intentId ? { intentId: input.intentId } : {}),
					agentInvoked: false,
				});
			}
		})
		.catch(error => {
			input.onError(error instanceof Error ? error : new Error(String(error)));
		});
}

type RpcExtensionUserMessageScope = {
	hasAgentMessageTask: boolean;
	pendingAgentMessageTasks: Set<Promise<void>>;
};

/**
 * Tracks extension-originated messages while an RPC prompt is executing.
 * A slash command can resolve the outer prompt as local-only while also
 * scheduling agent work through pi.sendUserMessage() or pi.sendMessage()
 * with triggerTurn; that prompt must not report agentInvoked:false to the host.
 */
export class RpcExtensionUserMessageTracker {
	#activePromptScopes = new Set<RpcExtensionUserMessageScope>();

	markAgentMessageTask(): void {
		for (const scope of this.#activePromptScopes) {
			scope.hasAgentMessageTask = true;
		}
	}

	trackAgentMessageTask(task: Promise<unknown>): void {
		for (const scope of this.#activePromptScopes) {
			this.#trackAgentMessageTaskForScope(scope, task);
		}
	}

	#trackAgentMessageTaskForScope(scope: RpcExtensionUserMessageScope, task: Promise<unknown>): void {
		const scopedTask = task.then(
			() => {
				scope.hasAgentMessageTask = true;
			},
			() => {},
		);
		scope.pendingAgentMessageTasks.add(scopedTask);
		void scopedTask.finally(() => {
			scope.pendingAgentMessageTasks.delete(scopedTask);
		});
	}

	async #waitForAgentMessageTasks(scope: RpcExtensionUserMessageScope): Promise<void> {
		while (scope.pendingAgentMessageTasks.size > 0) {
			await Promise.allSettled(Array.from(scope.pendingAgentMessageTasks));
		}
	}

	watchPrompt<T>(startPrompt: () => Promise<T>): {
		prompt: Promise<T>;
		hasAgentMessageTask: () => boolean;
		waitForAgentMessageTasks: () => Promise<void>;
	} {
		const scope: RpcExtensionUserMessageScope = {
			hasAgentMessageTask: false,
			pendingAgentMessageTasks: new Set(),
		};
		this.#activePromptScopes.add(scope);
		let prompt: Promise<T>;
		try {
			prompt = startPrompt();
		} catch (error) {
			this.#activePromptScopes.delete(scope);
			throw error;
		}
		return {
			prompt: prompt.finally(() => {
				this.#activePromptScopes.delete(scope);
			}),
			hasAgentMessageTask: () => scope.hasAgentMessageTask,
			waitForAgentMessageTasks: () => this.#waitForAgentMessageTasks(scope),
		};
	}
}

export function watchAndReportLocalOnlyPromptResult(input: {
	id: string | undefined;
	intentId?: import("./rpc-types").RpcIntentId;
	startPrompt: () => Promise<boolean>;
	output: (obj: object) => void;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
}): void {
	const trackedPrompt = input.extensionUserMessageTracker.watchPrompt(input.startPrompt);
	reportLocalOnlyPromptResult({
		id: input.id,
		intentId: input.intentId,
		prompt: trackedPrompt.prompt,
		output: input.output,
		onError: input.onError,
		hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		waitForExtensionAgentMessageTasks: trackedPrompt.waitForAgentMessageTasks,
	});
}

/**
 * Dependencies for {@link dispatchRpcInputFrame}. Provided by the RPC mode
 * entrypoint; broken out so tests can drive the input loop with stubs.
 */
export interface RpcInputFrameDeps {
	handleCommand: (command: RpcCommand) => Promise<RpcResponse>;
	output: RpcOutput;
	errorResponse: (id: string | undefined, command: string, message: string) => RpcResponse;
	trackBackgroundTask?: (task: Promise<void>) => void;
	uiBroker: SessionPeerUiBroker;
	onHostToolResult: (frame: RpcHostToolResult) => void;
	onHostToolUpdate: (frame: RpcHostToolUpdate) => void;
	onHostUriResult: (frame: RpcHostUriResult) => void;
}

/**
 * Structural guard for a well-formed extension UI response frame. Mirrors the
 * shape declared in {@link RpcExtensionUIResponse} — a truthy record with
 * `type === "extension_ui_response"` and a string `id`. Payload variants (value,
 * confirmed, cancelled) are validated at the read site.
 */
function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	if (
		!isRecord(value) ||
		value.type !== "extension_ui_response" ||
		typeof value.id !== "string" ||
		value.id.length === 0
	)
		return false;
	const keys = Object.keys(value);
	if ("confirmed" in value)
		return keys.every(key => ["type", "id", "confirmed"].includes(key)) && typeof value.confirmed === "boolean";
	if ("value" in value)
		return keys.every(key => ["type", "id", "value"].includes(key)) && typeof value.value === "string";
	return (
		keys.every(key => ["type", "id", "cancelled", "timedOut"].includes(key)) &&
		value.cancelled === true &&
		(value.timedOut === undefined || typeof value.timedOut === "boolean")
	);
}
function isStrictControlFrame(value: unknown): boolean {
	if (!isRecord(value) || typeof value.type !== "string") return false;
	const allowed: Record<string, string[]> = {
		extension_ui_response: ["type", "id", "value", "confirmed", "cancelled", "timedOut"],
		host_tool_result: ["type", "id", "result", "isError"],
		host_tool_update: ["type", "id", "partialResult"],
		host_uri_result: ["type", "id", "result", "isError"],
	};
	const fields = allowed[value.type];
	if (!fields) return true;
	if (Object.keys(value).some(key => !fields.includes(key))) return false;
	if (value.type === "extension_ui_response") return isRpcExtensionUIResponse(value);
	return typeof value.id === "string" && value.id.length > 0;
}

/** Dispatch side-channel frames that must overtake the serialized command queue. */
export function dispatchRpcControlFrame(parsed: unknown, deps: RpcInputFrameDeps): boolean {
	if (isRpcExtensionUIResponse(parsed)) {
		let value: unknown;
		if ("confirmed" in parsed && typeof parsed.confirmed === "boolean") value = parsed.confirmed;
		else if ("value" in parsed && typeof parsed.value === "string") value = parsed.value;
		else if ("cancelled" in parsed && parsed.cancelled) value = { kind: "cancel" };
		else return true;
		deps.uiBroker.answerPeer({
			responseId: parsed.id,
			requestId: parsed.id,
			peerId: "rpc-ui",
			sessionId: deps.uiBroker.originSessionId,
			generation: deps.uiBroker.generation,
			value,
		});
		return true;
	}
	if (isRpcHostToolResult(parsed)) {
		deps.onHostToolResult(parsed);
		return true;
	}

	if (isRpcHostToolUpdate(parsed)) {
		deps.onHostToolUpdate(parsed);
		return true;
	}

	if (isRpcHostUriResult(parsed)) {
		deps.onHostUriResult(parsed);
		return true;
	}

	return false;
}

/**
 * Dispatch a single parsed frame from the RPC input stream.
 *
 * Bash commands are dispatched in the background so the caller can keep reading
 * subsequent frames while a shell command is still running. This lets a client
 * send `abort_bash` while a long-running `bash` is in flight. Response
 * correlation is preserved via each command's `id`; ordering across concurrent
 * commands is not guaranteed and clients MUST match on `id`.
 *
 * @returns `undefined` when the frame was routed to a side-channel handler
 *   (extension UI response, host tool/URI frames) or dispatched in the
 *   background (`bash`). Otherwise a promise that resolves once the response
 *   for the command has been emitted via `output`.
 */
export function dispatchRpcInputFrame(parsed: unknown, deps: RpcInputFrameDeps): Promise<void> | undefined {
	if (
		isRecord(parsed) &&
		["extension_ui_response", "host_tool_result", "host_tool_update", "host_uri_result"].includes(
			String(parsed.type),
		) &&
		!isStrictControlFrame(parsed)
	) {
		deps.output(
			deps.errorResponse(
				typeof parsed.id === "string" ? parsed.id : undefined,
				String(parsed.type),
				"Invalid RPC request",
			),
		);
		return Promise.resolve();
	}
	if (dispatchRpcControlFrame(parsed, deps)) return undefined;
	const validation = validateRpcCommand(parsed);
	if (!validation.ok) {
		deps.output(deps.errorResponse(validation.id, validation.command ?? "", "Invalid RPC request"));
		return Promise.resolve();
	}
	const command = validation.command;

	// `bash` can run for a long time. Dispatch it in the background so a
	// subsequent `abort_bash` frame can be read and handled without waiting
	// for the shell command to finish on its own. The response is emitted
	// when `handleCommand` resolves; clients correlate via `command.id`.
	if (command.type === "bash") {
		const task = (async () => {
			try {
				deps.output(await deps.handleCommand(command));
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				deps.output(deps.errorResponse(command.id, "bash", message));
			}
		})();
		deps.trackBackgroundTask?.(task);
		return undefined;
	}

	return (async () => {
		deps.output(await deps.handleCommand(command));
	})();
}

/** Serializes ordinary RPC commands while allowing control frames to dispatch immediately. */
export const RPC_SERIAL_QUEUE_LIMIT = 24;
export const RPC_SERIAL_RETAINED_BYTES = 32 * 1024 * 1024;
export const RPC_BACKGROUND_QUEUE_LIMIT = 8;
export const RPC_BACKGROUND_RETAINED_BYTES = 64 * 1024 * 1024;
export const RPC_AGGREGATE_QUEUE_LIMIT = 128;
export const RPC_AGGREGATE_RETAINED_BYTES = 64 * 1024 * 1024;
export class RpcInputDispatcher {
	#tail: Promise<void> = Promise.resolve();
	#tasks = new Set<Promise<void>>();
	#serialCount = 0;
	#serialBytes = 0;
	#backgroundCount = 0;
	#backgroundBytes = 0;
	#aggregateCount = 0;
	#aggregateBytes = 0;
	readonly #deps: RpcInputFrameDeps;
	readonly #afterSerialCommand: (() => Promise<void>) | undefined;
	readonly #limits: {
		serialCount: number;
		serialBytes: number;
		backgroundCount: number;
		backgroundBytes: number;
		aggregateCount: number;
		aggregateBytes: number;
	};
	constructor(options: {
		deps: RpcInputFrameDeps;
		afterSerialCommand?: () => Promise<void>;
		limits?: Partial<{
			serialCount: number;
			serialBytes: number;
			backgroundCount: number;
			backgroundBytes: number;
			aggregateCount: number;
			aggregateBytes: number;
		}>;
	}) {
		this.#deps = options.deps;
		this.#afterSerialCommand = options.afterSerialCommand;
		this.#limits = {
			serialCount: options.limits?.serialCount ?? RPC_SERIAL_QUEUE_LIMIT,
			serialBytes: options.limits?.serialBytes ?? RPC_SERIAL_RETAINED_BYTES,
			backgroundCount: options.limits?.backgroundCount ?? RPC_BACKGROUND_QUEUE_LIMIT,
			backgroundBytes: options.limits?.backgroundBytes ?? RPC_BACKGROUND_RETAINED_BYTES,
			aggregateCount: options.limits?.aggregateCount ?? RPC_AGGREGATE_QUEUE_LIMIT,
			aggregateBytes: options.limits?.aggregateBytes ?? RPC_AGGREGATE_RETAINED_BYTES,
		};
	}

	/** Accept a parsed input frame without blocking the stdin reader. */
	/** Accept a parsed input frame without blocking the stdin reader. */
	dispatch(parsed: unknown): void {
		try {
			if (dispatchRpcControlFrame(parsed, this.#deps)) return;
			if (!isRecord(parsed) || typeof parsed.type !== "string") {
				this.#deps.output(
					this.#deps.errorResponse(undefined, "parse", "Failed to parse command: Invalid RPC command"),
				);
				return;
			}
			const command = parsed as RpcCommand;
			const bytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
			const background = command.type === "bash";
			const count = background ? this.#backgroundCount : this.#serialCount;
			const retained = background ? this.#backgroundBytes : this.#serialBytes;
			const limitCount = background ? this.#limits.backgroundCount : this.#limits.serialCount;
			const limitBytes = background ? this.#limits.backgroundBytes : this.#limits.serialBytes;
			if (
				bytes > limitBytes ||
				count >= limitCount ||
				retained + bytes > limitBytes ||
				this.#aggregateCount >= this.#limits.aggregateCount ||
				this.#aggregateBytes + bytes > this.#limits.aggregateBytes
			) {
				this.#deps.output(this.#deps.errorResponse(command.id, command.type, "RPC input backpressure"));
				return;
			}
			this.#aggregateCount++;
			if (background) {
				this.#backgroundCount++;
				this.#backgroundBytes += bytes;
				let backgroundTask: Promise<void> | undefined;
				const task = (async () => {
					try {
						await dispatchRpcInputFrame(command, {
							...this.#deps,
							trackBackgroundTask: tracked => {
								backgroundTask = tracked;
								this.#deps.trackBackgroundTask?.(tracked);
							},
						});
						if (backgroundTask) await backgroundTask;
					} finally {
						this.#backgroundCount--;
						this.#backgroundBytes -= bytes;
						this.#aggregateCount--;
						this.#aggregateBytes -= bytes;
					}
				})();
				this.#tasks.add(task);
				void task.finally(() => this.#tasks.delete(task));
				return;
			}
			this.#serialCount++;
			this.#serialBytes += bytes;
			const task = this.#tail
				.then(
					() => this.#dispatchSerialCommand(command),
					() => this.#dispatchSerialCommand(command),
				)
				.finally(() => {
					this.#serialCount--;
					this.#serialBytes -= bytes;
					this.#aggregateCount--;
					this.#aggregateBytes -= bytes;
				});
			this.#tail = task.catch(() => {});
			this.#tasks.add(task);
			void task.finally(() => this.#tasks.delete(task));
			return;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(undefined, "parse", `Failed to parse command: ${message}`));
		}
	}
	/** Await every accepted command, including queued commands before EOF. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	async #dispatchSerialCommand(command: RpcCommand): Promise<void> {
		try {
			const awaited = dispatchRpcInputFrame(command, this.#deps);
			if (awaited) await awaited;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(command.id, command.type, message));
		} finally {
			await this.#afterSerialCommand?.();
		}
	}
}

/**
 * Coordinates deferred shutdown with in-flight background input tasks.
 *
 * `pi.shutdown()` from an extension only *requests* shutdown; the process must
 * not exit while a background-dispatched command (`bash`, see
 * {@link dispatchRpcInputFrame}) still owes the client a response frame. The
 * coordinator tracks those tasks, re-checks the shutdown request whenever one
 * settles (covering a shutdown requested mid-bash with no follow-up client
 * frame), and drains every tracked task before invoking `performShutdown`.
 * The shutdown sequence is latched so concurrent triggers (input loop and
 * settling tasks) run it exactly once.
 */
export class RpcShutdownCoordinator {
	#tasks = new Set<Promise<void>>();
	#shutdown: Promise<void> | undefined;
	readonly #isShutdownRequested: () => boolean;
	readonly #performShutdown: () => Promise<void>;

	constructor(options: { isShutdownRequested: () => boolean; performShutdown: () => Promise<void> }) {
		this.#isShutdownRequested = options.isShutdownRequested;
		this.#performShutdown = options.performShutdown;
	}

	/**
	 * Track a background input task. When it settles it is untracked and the
	 * shutdown request is re-checked, so a deferred shutdown fires even when
	 * no further client frames arrive.
	 */
	track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
			// Fire-and-forget: performShutdown ends the process. Rejections are
			// not expected — hook errors are caught inside extensionRunner.emit,
			// and background tasks catch their own dispatch errors.
			void this.checkShutdownRequested();
		});
	}

	/** Await every tracked task, including tasks tracked while draining. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	/**
	 * If shutdown was requested, drain background tasks (so every owed
	 * response frame is written) before running the shutdown sequence.
	 */
	checkShutdownRequested(): Promise<void> {
		if (!this.#shutdown) {
			if (!this.#isShutdownRequested()) return Promise.resolve();
			this.#shutdown = this.drain().then(() => this.#performShutdown());
		}
		return this.#shutdown;
	}
}

export type RpcSubagentResetRegistry = Pick<RpcSubagentRegistry, "clear">;

export async function handleRpcSessionChange(
	session: RpcSessionChangeSession,
	command: RpcSessionChangeCommand,
	subagentRegistry?: RpcSubagentResetRegistry,
): Promise<RpcSessionChangeResult> {
	switch (command.type) {
		case "new_session": {
			const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
			const cancelled = !(await session.newSession(options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "new_session", data: { cancelled } };
		}

		case "switch_session": {
			const cancelled = !(await session.switchSession(command.sessionPath));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "switch_session", data: { cancelled } };
		}

		case "branch": {
			const result = await session.branch(command.entryId);
			if (!result.cancelled) subagentRegistry?.clear();
			return { type: "branch", data: { text: result.selectedText, cancelled: result.cancelled } };
		}
	}
	throw new Error("Unsupported RPC session change command");
}

function normalizeHostToolDefinitions(tools: RpcHostToolDefinition[]): RpcHostToolDefinition[] {
	return tools.map((tool, index) => {
		const name = typeof tool.name === "string" ? tool.name.trim() : "";
		if (!name) {
			throw new Error(`Host tool at index ${index} must provide a non-empty name`);
		}
		const description = typeof tool.description === "string" ? tool.description.trim() : "";
		if (!description) {
			throw new Error(`Host tool "${name}" must provide a non-empty description`);
		}
		if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) {
			throw new Error(`Host tool "${name}" must provide a JSON Schema object`);
		}
		const label = typeof tool.label === "string" && tool.label.trim() ? tool.label.trim() : name;
		return {
			name,
			label,
			description,
			parameters: tool.parameters,
			hidden: tool.hidden === true,
			loadMode: defaultLoadModeForToolName(name, tool.loadMode),
		};
	});
}

function parseValueDialogResponse(
	response: RpcExtensionUIResponse,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): string | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions?.onTimeout?.();
		return undefined;
	}
	if ("value" in response) return response.value;
	return undefined;
}

function shouldEmitRpcTitles(): boolean {
	const raw = $env.PI_RPC_EMIT_TITLE;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

export function requestRpcEditor(
	broker: SessionPeerUiBroker,
	output: RpcOutput,
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
): Promise<string | undefined> {
	return requestRpcDialog(
		broker,
		output,
		dialogOptions,
		undefined,
		{ method: "editor", title, prefill, promptStyle: editorOptions?.promptStyle },
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Sends an RPC extension dialog through the shared UI broker. */
export function requestRpcDialog<T>(
	broker: SessionPeerUiBroker,
	_output: RpcOutput,
	opts: ExtensionUIDialogOptions | undefined,
	defaultValue: T,
	request: Record<string, unknown>,
	parseResponse: (response: RpcExtensionUIResponse) => T,
): Promise<T> {
	const method = request.method;
	if (method !== "select" && method !== "editor" && method !== "input" && method !== "confirm")
		return Promise.resolve(defaultValue);
	const { method: _method, ...payload } = request;
	return broker
		.request(
			{ method, payload },
			{ signal: opts?.signal, deadline: opts?.timeout === undefined ? undefined : Date.now() + opts.timeout },
		)
		.then(outcome => {
			if (outcome.reason !== "answered") {
				if (outcome.reason === "deadline") opts?.onTimeout?.();
				return defaultValue;
			}
			const response: RpcExtensionUIResponse =
				method === "confirm" && typeof outcome.value === "boolean"
					? {
							type: "extension_ui_response",
							id: outcome.responseId ?? outcome.requestId,
							confirmed: outcome.value,
						}
					: typeof outcome.value === "string"
						? { type: "extension_ui_response", id: outcome.responseId ?? outcome.requestId, value: outcome.value }
						: { type: "extension_ui_response", id: outcome.responseId ?? outcome.requestId, cancelled: true };
			return parseResponse(response);
		});
}
/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(
	session: AgentSession,
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void,
	eventBus?: EventBus,
	input: ReadableStream<Uint8Array> = claimRpcInput(),
): Promise<never> {
	// Signal to RPC clients that the server is ready to accept commands
	// Suppress terminal notifications: they write \x07 (BEL) or OSC sequences directly to
	// process.stdout with no newline, which the reader merges with the next JSON line and
	// breaks JSON.parse. In RPC mode stdout is the JSON protocol channel — nothing else
	// may write there.
	process.env.PI_NOTIFICATIONS = "off";

	const frameEncoder = new RpcFrameEncoder();
	// Ordered stdout writer honoring backpressure: chunked v2 frames are produced
	// lazily by the encoder and written one physical line at a time, so a near-limit
	// logical frame never materializes its full base64 transport in memory.
	let stdoutQueue: Promise<void> = Promise.resolve();
	const writeFrames = (frames: Iterable<string>) => {
		stdoutQueue = stdoutQueue
			.then(async () => {
				for (const line of frames) {
					if (!process.stdout.write(line)) await once(process.stdout, "drain");
				}
			})
			// stdout gone (host exited) — nothing left to deliver; keep the queue alive.
			.catch(() => {});
	};
	writeFrames(
		frameEncoder.encodeFrames({
			type: "ready",
			protocolVersion: 2,
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
		}),
	);
	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		writeFrames(frameEncoder.encodeFrames(obj));
	};
	const emitRpcTitles = shouldEmitRpcTitles();

	const intentContext = new AsyncLocalStorage<RpcIntentId | undefined>();
	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		const activeIntentId = intentContext.getStore();
		const base = {
			id,
			type: "response",
			command,
			success: true,
			...(activeIntentId ? { intentId: activeIntentId } : {}),
		};
		return (data === undefined ? base : { ...base, data }) as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse => {
		const activeIntentId = intentContext.getStore();
		return {
			id,
			type: "response",
			command,
			success: false,
			...(activeIntentId ? { intentId: activeIntentId } : {}),
			error: message,
			...(code ? { code } : {}),
		} as RpcResponse;
	};

	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	const uiBroker = session.getOrCreateSessionPeerUiBroker();
	const hostToolBridge = new RpcHostToolBridge(output);
	const hostUriBridge = new RpcHostUriBridge(output);
	const subagentRegistry = eventBus ? new RpcSubagentRegistry(eventBus, output) : undefined;

	// Shutdown request flag (wrapped in object to allow mutation with const)
	const shutdownState = { requested: false };

	/**
	 * Extension UI context that uses the shared session broker and preserves
	 * the established RPC extension_ui_request wire DTO.
	 */
	class RpcExtensionUIContext implements ExtensionUIContext {
		readonly #unregister: () => void;
		constructor(
			private broker: SessionPeerUiBroker,
			private output: (obj: RpcResponse | RpcExtensionUIRequest | object) => void,
		) {
			this.#unregister = this.broker.registerResponder({
				peerId: "rpc-ui",
				send: request =>
					this.output({
						type: "extension_ui_request",
						id: request.id,
						method: request.method,
						...request.payload,
					}),
			});
		}
		dispose(): void {
			this.#unregister();
		}

		select(
			title: string,
			options: ExtensionUISelectItem[],
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcDialog(
				this.broker,
				this.output,
				dialogOptions,
				undefined,
				{
					method: "select",
					title,
					options: options.map(getExtensionUISelectOptionLabel),
					timeout: dialogOptions?.timeout,
				},
				response => parseValueDialogResponse(response, dialogOptions),
			);
		}

		confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
			return requestRpcDialog(
				this.broker,
				this.output,
				dialogOptions,
				false,
				{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
				response => {
					if ("cancelled" in response && response.cancelled) {
						if (response.timedOut) dialogOptions?.onTimeout?.();
						return false;
					}
					if ("confirmed" in response) return response.confirmed;
					return false;
				},
			);
		}

		input(
			title: string,
			placeholder?: string,
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcDialog(
				this.broker,
				this.output,
				dialogOptions,
				undefined,
				{ method: "input", title, placeholder, timeout: dialogOptions?.timeout },
				response => parseValueDialogResponse(response, dialogOptions),
			);
		}

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		}

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		}

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		}

		setWorkingMessage(_message?: string): void {
			// Not supported in RPC mode
		}

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next() as string,
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		}

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		}

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		}

		setTitle(title: string): void {
			// Title updates are low-value noise for most RPC hosts; opt in via PI_RPC_EMIT_TITLE=1.
			if (!emitRpcTitles) return;
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		}

		async custom(): Promise<never> {
			// Custom UI not supported in RPC mode
			return undefined as never;
		}

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		}

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		}

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		}

		async editor(
			title: string,
			prefill?: string,
			dialogOptions?: ExtensionUIDialogOptions,
			editorOptions?: { promptStyle?: boolean },
		): Promise<string | undefined> {
			return requestRpcEditor(this.broker, this.output, title, prefill, dialogOptions, editorOptions);
		}

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		}

		get theme(): Theme {
			return theme;
		}

		getAllThemes(): Promise<{ name: string; path: string | undefined }[]> {
			return Promise.resolve([]);
		}

		getTheme(_name: string): Promise<Theme | undefined> {
			return Promise.resolve(undefined);
		}

		setTheme(_theme: string | Theme): Promise<{ success: boolean; error?: string }> {
			// Theme switching not supported in RPC mode
			return Promise.resolve({ success: false, error: "Theme switching not supported in RPC mode" });
		}

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		}

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		}

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		}
	}

	// Wire up UI context for tool execution (ask tool, etc.) and extensions.
	// A single shared instance routes all responses received on stdin to the
	// correct waiting promise regardless of which code path created the request.
	const rpcUiContext = new RpcExtensionUIContext(uiBroker, output);
	setToolUIContext?.(rpcUiContext, true);

	// Set up extensions with RPC-based UI context
	await initializeExtensions(session, {
		reportSendError: (action, err) => {
			output(error(undefined, action, err.message));
		},
		reportRuntimeError: err => {
			output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
		},
		onShutdown: () => {
			shutdownState.requested = true;
		},
		trackAgentInvokingMessage: task => {
			extensionUserMessageTracker.trackAgentMessageTask(task);
		},
		uiContext: rpcUiContext,
	});
	const { dispatchHeadlessCommand, preflightHeadlessCommand } = await import("../../slash-commands/headless-dispatch");
	const commandCache = session.getAvailableCommandsCache();
	let commandCatalog = commandCache.getCatalog().dispatchCatalog;
	const getAvailableCommands = () => commandCache.getCatalog().publicCatalog;
	const reloadPluginState = async () => {
		const cwd = session.sessionManager.getCwd();
		const projectPath = await resolveActiveProjectRegistryPath(cwd);
		clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
		resetCapabilities();
		await session.refreshSkills();
		await commandCache.refresh(cwd, commandCache.getSnapshot().generation + 1);
		await emitAvailableCommandsUpdate();
	};
	const slashRuntime: SlashCommandRuntime = {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: () => {},
		refreshCommands: async () => {
			await commandCache.refresh();
		},
		reloadPlugins: reloadPluginState,
		notifyTitleChanged: async () => {},
		notifyConfigChanged: async () => {},
	};
	const emitAvailableCommandsUpdate = async () => {
		output({ type: "available_commands_update", commands: await getAvailableCommands() });
	};
	session.subscribeCommandMetadataChanged(() => {
		void emitAvailableCommandsUpdate();
	});
	const unsubscribeCommandCache = commandCache.subscribeUpdated(snapshot => {
		commandCatalog = snapshot.catalog.dispatchCatalog;
		void emitAvailableCommandsUpdate();
	});
	await emitAvailableCommandsUpdate();

	// Handle a single command
	const executeRpcCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		const id = command.id;
		switch (command.type) {
			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Exact-v2 prompt is always literal agent input; slash dispatch uses invoke_command.
				await session.prompt(command.message, { images: command.images });
				return success(id, "prompt");
			}
			case "steer": {
				await session.steer(command.message, command.images);
				return success(id, "steer");
			}

			case "follow_up": {
				await session.followUp(command.message, command.images);
				return success(id, "follow_up");
			}

			case "abort": {
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				return success(id, "abort");
			}

			case "abort_and_prompt": {
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				await session.prompt(command.message, { images: command.images });
				return success(id, "abort_and_prompt");
			}

			case "new_session":
			case "switch_session":
			case "branch": {
				const result = await handleRpcSessionChange(session, command, subagentRegistry);
				if (!result.data.cancelled) await emitAvailableCommandsUpdate();
				return success(id, result.type, result.data);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_intent_status": {
				const marker = await session.sessionIntentLedger.lookupWithRecovery(
					command.originSessionId,
					command.intentId,
				);
				const persistence =
					session.sessionIntentLedger.persistence === "durable"
						? "durable"
						: session.sessionIntentLedger.persistence === "process_lifetime"
							? "process"
							: "unavailable";
				return success(id, "get_intent_status", {
					originSessionId: command.originSessionId,
					intentId: command.intentId,
					outcome: marker?.status ?? "unknown",
					...(marker?.errorCode ? { errorCode: marker.errorCode } : {}),
					persistence,
					poisoned: marker?.poisoned === true || session.sessionIntentLedger.degraded,
				});
			}

			case "get_capabilities": {
				const persistence =
					session.sessionIntentLedger.persistence === "durable"
						? "durable"
						: session.sessionIntentLedger.persistence === "process_lifetime"
							? "process"
							: "unavailable";
				return success(id, "get_capabilities", {
					protocolVersion: 2,
					commands: [
						"prompt",
						"steer",
						"follow_up",
						"abort",
						"abort_and_prompt",
						"new_session",
						"get_state",
						"get_available_commands",
						"get_intent_status",
						"set_model",
						"cycle_model",
						"get_available_models",
						"set_thinking_level",
						"cycle_thinking_level",
						"compact",
						"bash",
						"abort_bash",
						"switch_session",
						"branch",
						"handoff",
						"invoke_command",
					],
					extensionUi: true,
					intentPersistence: persistence,
				});
			}

			case "get_state": {
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					interruptMode: session.interruptMode,
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					queuedMessageCount: session.queuedMessageCount,
					todoPhases: session.getTodoPhases(),
					fastModeEnabled: session.isFastModeEnabled(),
					tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
					fastModeActive: session.isFastModeActive(),
					messageCount: session.messages.length,
					systemPrompt: session.systemPrompt,
					dumpTools: session.agent.state.tools.map(tool => ({
						name: tool.name,
						description: tool.description,
						parameters: isZodSchema(tool.parameters) ? zodToWireSchema(tool.parameters) : tool.parameters,
						examples: tool.examples,
					})),
					contextUsage: session.getContextUsage(),
				};
				return success(id, "get_state", state);
			}

			case "set_fast_mode": {
				const supported = session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_fast_mode", "Fast mode is unavailable for the current model.");
				}
				return success(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "get_available_commands": {
				return success(id, "get_available_commands", { commands: await getAvailableCommands() });
			}

			case "set_todos": {
				session.setTodoPhases(command.phases);
				return success(id, "set_todos", { todoPhases: session.getTodoPhases() });
			}

			case "set_host_tools": {
				const tools = normalizeHostToolDefinitions(command.tools);
				const rpcTools = hostToolBridge.setTools(tools);
				await session.refreshRpcHostTools(rpcTools);
				return success(id, "set_host_tools", { toolNames: tools.map(tool => tool.name) });
			}

			case "set_host_uri_schemes": {
				try {
					const schemes = hostUriBridge.setSchemes(command.schemes);
					return success(id, "set_host_uri_schemes", { schemes });
				} catch (err) {
					return error(id, "set_host_uri_schemes", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_subscription": {
				if (!subagentRegistry)
					return error(
						id,
						"set_subagent_subscription",
						"Subagent event bus is unavailable",
						"capability_unavailable",
					);
				if (!isSubagentSubscriptionLevel(command.level))
					return error(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
						"invalid_request",
					);
				subagentRegistry.setSubscriptionLevel(command.level);
				return success(id, "set_subagent_subscription", { level: subagentRegistry.getSubscriptionLevel() });
			}

			case "get_subagents": {
				if (!subagentRegistry) {
					return error(id, "get_subagents", "Subagent event bus is unavailable");
				}
				return success(id, "get_subagents", { subagents: subagentRegistry.getSubagents() });
			}

			case "get_subagent_messages": {
				if (!subagentRegistry) {
					return error(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return error(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					const sessionFile = subagentRegistry.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(sessionFile, command.fromByte);
					return success(id, "get_subagent_messages", transcript);
				} catch (err) {
					return error(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const models = session.getAvailableModels();
				const model = models.find(m => m.provider === command.provider && m.id === command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				const cached = (
					session.modelRegistry as typeof session.modelRegistry & {
						getCachedModelCatalog?: () => unknown;
					}
				).getCachedModelCatalog?.();
				return success(id, "get_available_models", { models: cached ?? session.getAvailableModels() });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			// =================================================================
			// Queue Modes
			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}
			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				session.setInterruptMode(command.mode);
				return success(id, "set_interrupt_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				const result = await session.executeBash(command.command);
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "get_branch_messages": {
				const messages = session.getUserMessagesForBranching();
				return success(id, "get_branch_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				const applied = await session.setSessionName(name, "user");
				if (!applied) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				return success(id, "set_session_name");
			}

			case "handoff": {
				// Resetting the agent mid-stream lets the live turn keep emitting into a
				// session that handoff has already torn down. Refuse while a prompt is in
				// flight (mirrors the TUI /handoff guard).
				if (session.isStreaming) {
					return error(id, "handoff", "Cannot hand off while a response is in progress");
				}
				const result = await session.handoff(command.customInstructions);
				return success(id, "handoff", result ? { savedPath: result.savedPath } : null);
			}
			case "invoke_command": {
				const dispatched = await dispatchHeadlessCommand({
					session,
					runtime: slashRuntime,
					catalog: commandCatalog,
					commandCatalogId: command.commandCatalogId,
					commandId: command.commandId,
					arguments: command.arguments,
				});
				if (dispatched.rejected) return error(id, "invoke_command", dispatched.rejected, dispatched.rejected);
				return success(id, "invoke_command", {
					consumedLocally: dispatched.consumed,
					agentInvoked: dispatched.agentInvoked,
				});
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting)
					return error(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const messages = session.messages;
				try {
					return success(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId: session.sessionId,
								leafId: session.sessionManager.getLeafId(),
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit },
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_messages_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			// =================================================================
			// Login
			// =================================================================

			case "get_login_providers": {
				const providers = getOAuthProviders().map(provider => ({
					id: provider.id,
					name: provider.name,
					available: provider.available,
					authenticated: session.modelRegistry.authStorage.hasAuth(provider.id),
				}));
				return success(id, "get_login_providers", { providers });
			}

			case "login": {
				const knownProvider = getOAuthProviders().find(p => p.id === command.providerId);
				if (!knownProvider) {
					return error(id, "login", `Unknown OAuth provider: ${command.providerId}`);
				}
				const uiCtx = new RpcExtensionUIContext(uiBroker, output);
				// Track whether onAuth has fired. Providers that require interactive
				// input before a browser URL cannot be satisfied headlessly; after
				// onAuth, prompt input is the pasted OAuth code/redirect URL path.
				let authEmitted = false;
				try {
					await session.modelRegistry.authStorage.login(command.providerId, {
						onAuth: info => {
							authEmitted = true;
							output({
								type: "extension_ui_request",
								id: Snowflake.next() as string,
								method: "open_url",
								url: info.url,
								launchUrl: info.launchUrl,
								instructions: info.instructions,
							} as RpcExtensionUIRequest);
						},
						onProgress: message => {
							uiCtx.notify(message, "info");
						},
						onPrompt: async prompt => {
							if (!authEmitted) {
								// onPrompt called before any auth URL — provider requires
								// interactive input that cannot be satisfied headlessly.
								return Promise.reject(
									new Error(
										`Provider '${command.providerId}' requires interactive prompts ` +
											"which are not supported in RPC mode. Use the terminal UI to log in.",
									),
								);
							}
							return (await uiCtx.input(prompt.message, prompt.placeholder, { timeout: 600_000 })) ?? "";
						},
					});
					return success(id, "login", { providerId: command.providerId });
				} catch (err: unknown) {
					return error(id, "login", err instanceof Error ? err.message : String(err));
				}
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(undefined, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const mutationTypes: ReadonlySet<RpcMutatingCommandType> = new Set([
		"prompt",
		"steer",
		"follow_up",
		"abort",
		"abort_and_prompt",
		"new_session",
		"set_fast_mode",
		"set_todos",
		"set_host_tools",
		"set_host_uri_schemes",
		"set_subagent_subscription",
		"set_model",
		"cycle_model",
		"set_thinking_level",
		"cycle_thinking_level",
		"set_steering_mode",
		"set_follow_up_mode",
		"set_interrupt_mode",
		"compact",
		"set_auto_compaction",
		"set_auto_retry",
		"abort_retry",
		"bash",
		"abort_bash",
		"export_html",
		"switch_session",
		"branch",
		"set_session_name",
		"handoff",
		"login",
		"invoke_command",
	]);
	const isRpcMutation = (
		command: RpcCommand,
	): command is Extract<RpcCommand, { intentId: RpcIntentId; type: RpcMutatingCommandType }> =>
		mutationTypes.has(command.type as RpcMutatingCommandType);
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		if (!isRpcMutation(command)) return executeRpcCommand(command);
		const intent = command.intentId;
		let response: RpcResponse | undefined;
		let planningCommand: unknown = command;
		if (command.type === "invoke_command") {
			const preflight = await preflightHeadlessCommand({
				catalog: commandCatalog,
				commandCatalogId: command.commandCatalogId,
				commandId: command.commandId,
				arguments: command.arguments,
				cwd: session.sessionManager.getCwd(),
			});
			if (preflight.kind === "rejected")
				return intentContext.run(intent, () =>
					error(command.id, command.type, preflight.rejected, preflight.rejected),
				);
			if (preflight.kind === "move_session") planningCommand = { type: "move_session", cwd: preflight.cwd };
		}
		const transitionPlan = await session.sessionManager.prepareTransitionPlan(planningCommand);
		const outcome = await runSessionTransitionPlan(transitionPlan, () =>
			session.sessionIntentLedger.admit(
				{
					v: 1,
					intentId: intent,
					originSessionId: session.sessionId,
					fingerprint: fingerprintIntentCommand(
						command,
						new Set(["id", "intentId", "requestId", "resumeCursor", "expectedRevision", "protocolVersion"]),
					),
					command: command.type,
					...(transitionPlan?.targetSessionId ? { targetSessionId: transitionPlan.targetSessionId } : {}),
					...(transitionPlan?.targetSessionPath ? { targetSessionPath: transitionPlan.targetSessionPath } : {}),
				},
				async () => {
					response = await intentContext.run(intent, () => executeRpcCommand(command));
					return response.success ? "applied" : "failed";
				},
			),
		);
		if (response && (outcome.status === "applied" || outcome.status === "failed")) return response;
		if (!response && outcome.status === "applied")
			return intentContext.run(intent, () =>
				success(command.id, command.type, { deduplicated: true, status: outcome.status }),
			);
		if (outcome.status === "failed")
			return intentContext.run(intent, () =>
				error(command.id, command.type, outcome.errorCode ?? "RPC mutation failed", outcome.errorCode),
			);
		if (outcome.status === "unknown")
			return intentContext.run(intent, () =>
				error(command.id, command.type, "Mutation outcome is unknown", "unknown"),
			);
		if (outcome.status === "accepted")
			return intentContext.run(intent, () =>
				error(command.id, command.type, "Mutation is already in progress", "duplicate"),
			);
		return intentContext.run(intent, () =>
			error(command.id, command.type, "Mutation outcome is unavailable", "unknown"),
		);
	};

	// Deferred shutdown (pi.shutdown() from an extension) must not kill the
	// process while a background-dispatched bash still owes the client its
	// response frame. The coordinator drains tracked tasks before exiting and
	// re-checks the request as each task settles.
	const shutdownCoordinator = new RpcShutdownCoordinator({
		isShutdownRequested: () => shutdownState.requested,
		performShutdown: async () => {
			// Route through the idempotent session.dispose() so the browser
			// reaper (releaseTabsForOwner) and other bounded teardown run before
			// the process exits. dispose() also emits `session_shutdown`, so we
			// must NOT emit it separately here or the event fires twice. Skipping
			// dispose left OMP-owned Chromium alive after RPC shutdown (#5643).
			await session.dispose();
			process.exit(0);
		},
	});

	const dispatchFrameDeps: RpcInputFrameDeps = {
		handleCommand,
		output,
		errorResponse: error,
		trackBackgroundTask: task => shutdownCoordinator.track(task),
		uiBroker,
		onHostToolResult: frame => hostToolBridge.handleResult(frame),
		onHostToolUpdate: frame => hostToolBridge.handleUpdate(frame),
		onHostUriResult: frame => hostUriBridge.handleResult(frame),
	};

	const inputDispatcher = new RpcInputDispatcher({
		deps: dispatchFrameDeps,
		afterSerialCommand: () => shutdownCoordinator.checkShutdownRequested(),
	});

	// Keep the stdin reader moving: side-channel frames dispatch immediately,
	// ordinary commands serialize through inputDispatcher, and bash remains
	// background-dispatched so abort_bash can overtake it. Frames are read
	// line-by-line and parsed here (not via readJsonl) so a single malformed
	// line is reported as an error frame and the loop keeps running instead of
	// throwing out of the generator and killing the whole process (issue #5194).
	for await (const line of readBoundedRpcLines(input ?? Bun.stdin.stream())) {
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(line).trim();
		} catch {
			output(error(undefined, "parse", "Invalid UTF-8 RPC frame", "invalid_request"));
			continue;
		}
		if (!text) continue;
		if (line.byteLength > MAX_RPC_FRAME_BYTES) {
			output(error(undefined, "parse", "RPC frame too large", "frame_too_large"));
			continue;
		}
		let parsed: unknown;
		try {
			scanRpcJson(text);
			parsed = JSON.parse(text);
		} catch (e: unknown) {
			const message = e instanceof Error ? e.message : String(e);
			output(error(undefined, "parse", `Failed to parse command: ${message}`));
			continue;
		}
		inputDispatcher.dispatch(parsed);
	}

	// stdin closed — RPC client is gone. Fail pending side-channel requests
	// first so active/queued commands can settle, then drain accepted work.
	rpcUiContext.dispose();
	uiBroker.dispose();
	hostToolBridge.close("RPC client disconnected before host tool execution completed");
	hostUriBridge.clear("RPC client disconnected before host URI request completed");
	await inputDispatcher.drain();
	unsubscribeCommandCache();
	await shutdownCoordinator.drain();
	subagentRegistry?.dispose();
	// Dispose the main session before exiting so the browser reaper and other
	// bounded teardown run on the stdin-EOF path too (#5643). Idempotent: a
	// prior pi.shutdown() through the coordinator makes this await settle
	// immediately.
	await session.dispose();
	process.exit(0);
}
