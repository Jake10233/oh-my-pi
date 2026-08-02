/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */
import type { AgentMessage, AgentToolResult, ThinkingLevel, ToolLoadMode } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { Effort, ImageContent, Model, ToolExample } from "@oh-my-pi/pi-ai";
import type { BashResult } from "../../exec/bash-executor";
import type { ContextUsage } from "../../extensibility/extensions/types";
import type { AgentSessionEvent, SessionStats } from "../../session/agent-session";
import type { FileEntry } from "../../session/session-entries";
import type { AvailableSlashCommandSource } from "../../slash-commands/available-commands";
import type {
	AgentProgress,
	SubagentEventPayload,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
} from "../../task";
import type { TodoPhase } from "../../tools/todo";
import type { RpcMessagesPage } from "./rpc-messages";

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

export type RpcProtocolVersion = 2;

/** Opaque non-empty id used to deduplicate a mutating command. Runtime validation is required at the wire boundary. */
export type RpcIntentId = string;
export const RPC_INTENT_ID_MAX_BYTES = 256;
export function isRpcIntentId(value: unknown): value is RpcIntentId {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.trim() === value &&
		new TextEncoder().encode(value).byteLength <= RPC_INTENT_ID_MAX_BYTES
	);
}
export function makeRpcIntentId(value: string): RpcIntentId {
	if (!isRpcIntentId(value)) throw new Error("intentId must be a non-empty string of at most 256 UTF-8 bytes");
	return value;
}

type NoProperties = Record<never, never>;
type RpcMutation<T extends string, P extends object = NoProperties> = {
	id?: string;
	type: T;
	intentId: RpcIntentId;
} & P;
type RpcRead<T extends string, P extends object = NoProperties> = { id?: string; type: T } & P;

export type RpcReadCommandType =
	| "get_capabilities"
	| "get_state"
	| "get_available_commands"
	| "get_subagents"
	| "get_subagent_messages"
	| "get_available_models"
	| "get_session_stats"
	| "get_branch_messages"
	| "get_last_assistant_text"
	| "get_messages"
	| "get_messages_page"
	| "get_login_providers"
	| "get_intent_status";

export type RpcMutatingCommandType =
	| "prompt"
	| "steer"
	| "follow_up"
	| "abort"
	| "abort_and_prompt"
	| "new_session"
	| "set_fast_mode"
	| "set_todos"
	| "set_host_tools"
	| "set_host_uri_schemes"
	| "set_subagent_subscription"
	| "set_model"
	| "cycle_model"
	| "set_thinking_level"
	| "cycle_thinking_level"
	| "set_steering_mode"
	| "set_follow_up_mode"
	| "set_interrupt_mode"
	| "compact"
	| "set_auto_compaction"
	| "set_auto_retry"
	| "abort_retry"
	| "bash"
	| "abort_bash"
	| "export_html"
	| "switch_session"
	| "branch"
	| "set_session_name"
	| "handoff"
	| "login"
	| "invoke_command";

export interface RpcInvokeCommandRequest {
	commandCatalogId: string;
	commandId: string;
	/** Bounded raw suffix after the advertised invocation token. */
	arguments: string;
}

export interface RpcInvokeCommandResult {
	consumedLocally: boolean;
	agentInvoked: boolean;
}

export interface RpcGetIntentStatusRequest {
	originSessionId: string;
	intentId: RpcIntentId;
}

export type RpcCommand =
	| RpcMutation<"prompt", { message: string; images?: ImageContent[] }>
	| RpcMutation<"steer", { message: string; images?: ImageContent[] }>
	| RpcMutation<"follow_up", { message: string; images?: ImageContent[] }>
	| RpcMutation<"abort">
	| RpcMutation<"abort_and_prompt", { message: string; images?: ImageContent[] }>
	| RpcMutation<"new_session", { parentSession?: string }>
	| RpcRead<"get_capabilities">
	| RpcRead<"get_state">
	| RpcMutation<"set_fast_mode", { enabled: boolean }>
	| RpcRead<"get_available_commands">
	| RpcRead<"get_intent_status", RpcGetIntentStatusRequest>
	| RpcMutation<"set_todos", { phases: TodoPhase[] }>
	| RpcMutation<"set_host_tools", { tools: RpcHostToolDefinition[] }>
	| RpcMutation<"set_host_uri_schemes", { schemes: RpcHostUriSchemeDefinition[] }>
	| RpcMutation<"set_subagent_subscription", { level: RpcSubagentSubscriptionLevel }>
	| RpcRead<"get_subagents">
	| RpcRead<"get_subagent_messages", { subagentId?: string; sessionFile?: string; fromByte?: number }>
	| RpcMutation<"set_model", { provider: string; modelId: string }>
	| RpcMutation<"cycle_model">
	| RpcRead<"get_available_models">
	| RpcMutation<"set_thinking_level", { level: ThinkingLevel }>
	| RpcMutation<"cycle_thinking_level">
	| RpcMutation<"set_steering_mode", { mode: "all" | "one-at-a-time" }>
	| RpcMutation<"set_follow_up_mode", { mode: "all" | "one-at-a-time" }>
	| RpcMutation<"set_interrupt_mode", { mode: "immediate" | "wait" }>
	| RpcMutation<"compact", { customInstructions?: string }>
	| RpcMutation<"set_auto_compaction", { enabled: boolean }>
	| RpcMutation<"set_auto_retry", { enabled: boolean }>
	| RpcMutation<"abort_retry">
	| RpcMutation<"bash", { command: string }>
	| RpcMutation<"abort_bash">
	| RpcRead<"get_session_stats">
	| RpcMutation<"export_html", { outputPath?: string }>
	| RpcMutation<"switch_session", { sessionPath: string }>
	| RpcMutation<"branch", { entryId: string }>
	| RpcRead<"get_branch_messages">
	| RpcRead<"get_last_assistant_text">
	| RpcMutation<"set_session_name", { name: string }>
	| RpcMutation<"handoff", { customInstructions?: string }>
	| RpcRead<"get_messages">
	| RpcRead<"get_messages_page", { cursor?: string; limit?: number }>
	| RpcRead<"get_login_providers">
	| RpcMutation<"login", { providerId: string }>
	| RpcMutation<"invoke_command", RpcInvokeCommandRequest>;
// ============================================================================
// RPC State
// ============================================================================

export interface RpcCapabilities {
	protocolVersion: RpcProtocolVersion;
	commands: string[];
	extensionUi: boolean;
	intentPersistence: "durable" | "process" | "unavailable";
}
export interface RpcSessionState {
	model?: Model;
	thinkingLevel: ThinkingLevel | undefined;
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	interruptMode: "immediate" | "wait";
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	fastModeEnabled: boolean;
	fastModeActive: boolean;
	tokensPerSecond: number | null;
	messageCount: number;
	queuedMessageCount: number;
	todoPhases: TodoPhase[];
	/** For session dump / export (plain-text parity with /dump). */
	systemPrompt?: string[];
	dumpTools?: Array<{ name: string; description: string; parameters: unknown; examples?: readonly ToolExample[] }>;
	/** Current context window usage. */
	contextUsage?: ContextUsage;
}

export interface RpcAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint?: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface RpcAvailableCommandsUpdateFrame {
	type: "available_commands_update";
	commands: RpcAvailableSlashCommand[];
}

export interface RpcPromptResultFrame {
	type: "prompt_result";
	id?: string;
	intentId: RpcIntentId;
	agentInvoked: boolean;
}

export interface RpcReadyFrame {
	type: "ready";
	protocolVersion: RpcProtocolVersion;
	maxFrameBytes: number;
	maxReassembledFrameBytes: number;
}

export interface RpcStartupErrorFrame {
	type: "startup_error";
	protocolVersion: 2;
	error: {
		code: "conversation_in_use";
		message: string;
		sessionPath: string;
		ownerPid?: number;
	};
}

export interface RpcChunkFrame {
	type: "rpc_chunk";
	chunkId: string;
	index: number;
	count: number;
	byteLength: number;
	data: string;
}

export interface RpcHandoffResult {
	savedPath?: string;
}

export type RpcSubagentSubscriptionLevel = "off" | "progress" | "events";

export interface RpcSubagentSnapshot {
	id: string;
	index: number;
	agent: string;
	agentSource: AgentProgress["agentSource"];
	description?: string;
	status: AgentProgress["status"];
	task?: string;
	assignment?: string;
	sessionFile?: string;
	lastUpdate: number;
	progress?: AgentProgress;
	parentToolCallId?: string;
}

export interface RpcSubagentMessagesResult {
	sessionFile: string;
	fromByte: number;
	nextByte: number;
	reset: boolean;
	entries: FileEntry[];
	messages: AgentMessage[];
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

export type RpcErrorCode =
	| "conversation_in_use"
	| "intent_conflict"
	| "stale_session"
	| "stale_catalog"
	| "capability_unavailable"
	| "internal_error"
	| "operation_failed"
	| "invalid_request"
	| "invalid_intent"
	| "unknown"
	| "duplicate"
	| "backpressure"
	| "session_busy";
// Success responses with data
export type RpcMutationSuccess<C extends RpcMutatingCommandType, D = undefined> = {
	id?: string;
	type: "response";
	command: C;
	success: true;
	intentId: RpcIntentId;
} & (D extends undefined ? NoProperties : { data: D });
export type RpcReadSuccess<C extends string, D = undefined> = {
	id?: string;
	type: "response";
	command: C;
	success: true;
} & (D extends undefined ? NoProperties : { data: D });
export type RpcMutationError = {
	id?: string;
	type: "response";
	command: RpcMutatingCommandType;
	success: false;
	intentId: RpcIntentId;
	error: string;
	code?: RpcErrorCode;
};
export type RpcReadError = {
	id?: string;
	type: "response";
	command: RpcReadCommandType;
	success: false;
	error: string;
	code?: RpcErrorCode;
};

export type RpcGetIntentStatusResult = RpcIntentStatusResult;

export interface RpcIntentStatusResult {
	originSessionId: string;
	intentId: RpcIntentId;
	outcome: "duplicate" | "current" | "unknown";
	status?: "accepted" | "applied" | "failed";
	persistence: "durable" | "process" | "unavailable";
	poisoned: boolean;
}

export type RpcResponse =
	| RpcMutationSuccess<"prompt", { agentInvoked: boolean }>
	| RpcMutationSuccess<"steer">
	| RpcMutationSuccess<"follow_up">
	| RpcMutationSuccess<"abort">
	| RpcMutationSuccess<"abort_and_prompt">
	| RpcMutationSuccess<"new_session", { cancelled: boolean }>
	| RpcReadSuccess<"get_capabilities", RpcCapabilities>
	| RpcReadSuccess<"get_state", RpcSessionState>
	| RpcMutationSuccess<"set_fast_mode", { enabled: boolean; active: boolean }>
	| RpcReadSuccess<"get_available_commands", { commands: RpcAvailableSlashCommand[] }>
	| RpcReadSuccess<"get_intent_status", RpcIntentStatusResult>
	| RpcMutationSuccess<"set_todos", { todoPhases: TodoPhase[] }>
	| RpcMutationSuccess<"set_host_tools", { toolNames: string[] }>
	| RpcMutationSuccess<"set_host_uri_schemes", { schemes: string[] }>
	| RpcMutationSuccess<"set_subagent_subscription", { level: RpcSubagentSubscriptionLevel }>
	| RpcReadSuccess<"get_subagents", { subagents: RpcSubagentSnapshot[] }>
	| RpcReadSuccess<"get_subagent_messages", RpcSubagentMessagesResult>
	| RpcMutationSuccess<"set_model", Model>
	| RpcMutationSuccess<
			"cycle_model",
			{ model: Model; thinkingLevel: ThinkingLevel | undefined; isScoped: boolean } | null
	  >
	| RpcReadSuccess<"get_available_models", { models: Model[] }>
	| RpcMutationSuccess<"set_thinking_level">
	| RpcMutationSuccess<"cycle_thinking_level", { level: Effort } | null>
	| RpcMutationSuccess<"set_steering_mode">
	| RpcMutationSuccess<"set_follow_up_mode">
	| RpcMutationSuccess<"set_interrupt_mode">
	| RpcMutationSuccess<"compact", CompactionResult>
	| RpcMutationSuccess<"set_auto_compaction">
	| RpcMutationSuccess<"set_auto_retry">
	| RpcMutationSuccess<"abort_retry">
	| RpcMutationSuccess<"bash", BashResult>
	| RpcMutationSuccess<"abort_bash">
	| RpcReadSuccess<"get_session_stats", SessionStats>
	| RpcMutationSuccess<"export_html", { path: string }>
	| RpcMutationSuccess<"switch_session", { cancelled: boolean }>
	| RpcMutationSuccess<"branch", { text: string; cancelled: boolean }>
	| RpcReadSuccess<"get_branch_messages", { messages: Array<{ entryId: string; text: string }> }>
	| RpcReadSuccess<"get_last_assistant_text", { text: string | null }>
	| RpcMutationSuccess<"set_session_name">
	| RpcMutationSuccess<"handoff", RpcHandoffResult | null>
	| RpcReadSuccess<"get_messages", { messages: AgentMessage[] }>
	| RpcReadSuccess<"get_messages_page", RpcMessagesPage>
	| RpcReadSuccess<
			"get_login_providers",
			{ providers: Array<{ id: string; name: string; available: boolean; authenticated: boolean }> }
	  >
	| RpcMutationSuccess<"login", { providerId: string }>
	| RpcMutationSuccess<"invoke_command", RpcInvokeCommandResult>
	| RpcMutationError
	| RpcReadError;
// ============================================================================
// Subagent Events (stdout)
// ============================================================================

export interface RpcSubagentLifecycleFrame {
	type: "subagent_lifecycle";
	payload: SubagentLifecyclePayload;
}

export interface RpcSubagentProgressFrame {
	type: "subagent_progress";
	payload: SubagentProgressPayload;
}

export interface RpcSubagentEventFrame {
	type: "subagent_event";
	payload: SubagentEventPayload;
}

export type RpcSubagentFrame = RpcSubagentLifecycleFrame | RpcSubagentProgressFrame | RpcSubagentEventFrame;

export type RpcSessionEventFrame = AgentSessionEvent | RpcSubagentFrame;

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================

/** Emitted when an extension needs user input */
export type RpcExtensionUIRequest =
	| { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "editor";
			title: string;
			prefill?: string;
			promptStyle?: boolean;
	  }
	| { type: "extension_ui_request"; id: string; method: "cancel"; targetId: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "open_url";
			url: string;
			/**
			 * Short loopback URL that 302-redirects to {@link url}. When present,
			 * hosts SHOULD surface it as the copy target so terminal viewport
			 * truncation cannot corrupt OAuth query parameters on the full URL.
			 */
			launchUrl?: string;
			instructions?: string;
	  };

// ============================================================================
// Host Tool Frames (bidirectional)
// ============================================================================

export interface RpcHostToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	hidden?: boolean;
	/** How this host tool is presented when enabled; omission normalizes to `"discoverable"` at the adapter boundary. */
	loadMode?: ToolLoadMode;
}

/** Emitted by the RPC server when it needs the host to execute a registered tool. */
export interface RpcHostToolCallRequest {
	type: "host_tool_call";
	id: string;
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
}

/** Emitted by the RPC server when a pending host tool call should be aborted. */
export interface RpcHostToolCancelRequest {
	type: "host_tool_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to stream partial tool updates back to the RPC server. */
export interface RpcHostToolUpdate {
	type: "host_tool_update";
	id: string;
	partialResult: AgentToolResult<unknown>;
}

/** Sent by the host to complete a pending tool call. */
export interface RpcHostToolResult {
	type: "host_tool_result";
	id: string;
	result: AgentToolResult<unknown>;
	isError?: boolean;
}

// ============================================================================
// Host URI Frames (bidirectional)
// ============================================================================

export interface RpcHostUriSchemeDefinition {
	/** URL scheme without trailing `://` (e.g. `db`, `notion`). */
	scheme: string;
	/** Optional human-readable description for logs/diagnostics. */
	description?: string;
	/** When true, the write tool is allowed to dispatch writes to this scheme. */
	writable?: boolean;
	/** When true, downstream callers suppress hashline anchors for resolved content. */
	immutable?: boolean;
}

export type RpcHostUriOperation = "read" | "write";

/** Emitted by the RPC server when it needs the host to satisfy a URI operation. */
export interface RpcHostUriRequest {
	type: "host_uri_request";
	id: string;
	operation: RpcHostUriOperation;
	url: string;
	/** Present for write operations. */
	content?: string;
}

/** Emitted by the RPC server when a pending URI request should be aborted. */
export interface RpcHostUriCancelRequest {
	type: "host_uri_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to complete a pending URI request. */
export interface RpcHostUriResult {
	type: "host_uri_result";
	id: string;
	/**
	 * Required for successful `read` results. Ignored for `write` success.
	 * Set on errors when a textual explanation accompanies `isError`.
	 */
	content?: string;
	/** Defaults to `text/plain` when omitted. */
	contentType?: "text/markdown" | "application/json" | "text/plain";
	/** Optional resolution notes propagated to the read tool. */
	notes?: string[];
	/** Overrides the scheme-level `immutable` flag for this single resolution. */
	immutable?: boolean;
	/** When true, surface the result content as an error to the caller. */
	isError?: boolean;
	/** Optional error message; preferred over `content` for error surfacing. */
	error?: string;
}

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true; timedOut?: boolean };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];
