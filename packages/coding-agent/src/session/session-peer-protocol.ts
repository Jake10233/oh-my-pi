import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
export const SESSION_PEER_PROTOCOL_VERSION = 2 as const;
export const SESSION_PEER_MAX_FRAME_BYTES = 24 * 1024 * 1024;
export const SESSION_PEER_MAX_HOST_FRAME_BYTES = 4 * 1024 * 1024;
export const SESSION_PEER_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const SESSION_PEER_MAX_STREAM_FRAME_BYTES = SESSION_PEER_MAX_FRAME_BYTES;
export const SESSION_PEER_MAX_ID_LENGTH = 256;
export const SESSION_PEER_MAX_TEXT_BYTES = 1024 * 1024;
export const SESSION_PEER_MAX_MEDIA_ITEMS = 16;
export const SESSION_PEER_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const SESSION_PEER_MAX_DEPTH = 64;
export const SESSION_PEER_MAX_TOKENS = 250_000;

export interface SessionPeerTransport {
	send(frame: Uint8Array): Promise<void>;
	subscribe(handlers: { frame(frame: Uint8Array): void; close(reason?: string): void }): () => void;
	close(reason: string): void;
}
export interface SessionPeerAttachment {
	readonly id: string;
	dispose(): void;
}
export type SessionPeerAttachErrorCode = "backpressure" | "capability_unavailable";
export class SessionPeerAttachError extends Error {
	readonly code: SessionPeerAttachErrorCode;
	constructor(code: SessionPeerAttachErrorCode, message: string = code) {
		super(message);
		this.name = "SessionPeerAttachError";
		this.code = code;
	}
}
export type SessionPeerDecodeErrorCode = "protocol_mismatch" | "invalid_frame" | "frame_too_large";
export class SessionPeerDecodeError extends Error {
	readonly code: SessionPeerDecodeErrorCode;
	constructor(code: SessionPeerDecodeErrorCode, message: string = code) {
		super(message);
		this.name = "SessionPeerDecodeError";
		this.code = code;
	}
}
export type SessionPeerErrorCode =
	| "protocol_mismatch"
	| "invalid_frame"
	| "frame_too_large"
	| "stale_session"
	| "stale_revision"
	| "stale_catalog"
	| "intent_conflict"
	| "intent_unknown"
	| "conversation_in_use"
	| "session_busy"
	| "capability_unavailable"
	| "invalid_request"
	| "not_found"
	| "permission_denied"
	| "cancelled"
	| "operation_failed"
	| "ui_unavailable"
	| "backpressure"
	| "timeout"
	| "internal_error";
export interface SessionPeerError {
	code: SessionPeerErrorCode;
	message: string;
	sessionPath?: string;
	ownerPid?: number;
	commandCatalogId?: string;
}
export type SessionPeerCapability =
	| "prompt"
	| "steer"
	| "follow_up"
	| "abort"
	| "abort_and_prompt"
	| "get_state"
	| "get_snapshot"
	| "get_history"
	| "get_intent_status"
	| "get_available_commands"
	| "get_model_catalog"
	| "set_model"
	| "cycle_model"
	| "set_thinking"
	| "compact"
	| "set_session_name"
	| "new_session"
	| "switch_session"
	| "branch"
	| "handoff"
	| "invoke_command"
	| "set_steering_mode"
	| "set_follow_up_mode"
	| "set_interrupt_mode"
	| "get_todos"
	| "set_todos"
	| "get_subagents"
	| "subagent_transcript"
	| "chat_subagent"
	| "kill_subagent"
	| "revive_subagent";
export interface SessionPeerCapabilities {
	readonly commands: readonly SessionPeerCapability[];
	readonly uiMethods?: readonly string[];
}
export interface SessionPeerCommandCatalogEntry {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly invocation?: string;
}
export interface SessionPeerCommandCatalog {
	readonly id: string;
	readonly commands: readonly SessionPeerCommandCatalogEntry[];
	readonly truncated?: boolean;
}
export interface SessionPeerMedia {
	readonly mediaType: string;
	readonly data: string;
	readonly alt?: string;
}
export type SessionPeerCommand =
	| { type: "prompt" | "steer" | "follow_up" | "abort_and_prompt"; text: string; media?: readonly SessionPeerMedia[] }
	| {
			type:
				| "abort"
				| "get_state"
				| "get_snapshot"
				| "get_available_commands"
				| "get_model_catalog"
				| "get_todos"
				| "get_subagents";
	  }
	| { type: "new_session"; parentSession?: string }
	| { type: "handoff"; customInstructions?: string }
	| { type: "get_history"; cursor?: string; limit: number }
	| { type: "get_intent_status"; originSessionId: string; intentId: string }
	| { type: "set_model"; provider: string; modelId: string }
	| { type: "cycle_model"; direction: "next" | "previous" }
	| { type: "set_thinking"; level: ThinkingLevel }
	| { type: "compact"; instructions?: string }
	| { type: "set_session_name"; name: string }
	| { type: "switch_session"; sessionPath: string }
	| { type: "branch"; entryId: string }
	| { type: "invoke_command"; commandCatalogId: string; commandId: string; arguments: string }
	| { type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }
	| { type: "set_interrupt_mode"; mode: "immediate" | "wait" }
	| { type: "set_todos"; todos: readonly unknown[] }
	| { type: "subagent_transcript"; agentId: string; cursor?: string; limit: number }
	| { type: "chat_subagent"; agentId: string; text: string }
	| { type: "kill_subagent" | "revive_subagent"; agentId: string };
export interface PeerHelloFrame {
	type: "peer_hello";
	protocolVersion: 2;
	peerId: string;
	endpointInstanceId?: string;
	lastRevision?: number;
}
export interface SnapshotRequestFrame {
	type: "snapshot_request";
	protocolVersion: 2;
	requestId: string;
}
export interface HistoryRequestFrame {
	type: "history_request";
	protocolVersion: 2;
	requestId: string;
	sessionId: string;
	sessionGeneration: number;
	cursor?: string;
	limit: number;
}
type DistributeSessionPeerCommand<T> = T extends unknown
	? T extends { type: infer Type extends string }
		? { [K in Type]: Omit<T, "type"> & { type: K } }[Type]
		: never
	: never;
export type SessionPeerReadCommand = Extract<
	DistributeSessionPeerCommand<SessionPeerCommand>,
	{
		type:
			| "get_state"
			| "get_snapshot"
			| "get_available_commands"
			| "get_model_catalog"
			| "get_todos"
			| "get_subagents"
			| "get_history"
			| "get_intent_status"
			| "subagent_transcript";
	}
>;
export type SessionPeerMutationCommand = Exclude<
	DistributeSessionPeerCommand<SessionPeerCommand>,
	SessionPeerReadCommand
>;
export type CommandFrame = {
	type: "command";
	protocolVersion: 2;
	requestId: string;
	sessionId: string;
	sessionGeneration: number;
	expectedRevision?: number;
} & ({ command: SessionPeerReadCommand; intentId?: never } | { command: SessionPeerMutationCommand; intentId: string });
export interface UiResponseFrame {
	type: "ui_response";
	protocolVersion: 2;
	responseId: string;
	sessionId: string;
	sessionGeneration: number;
	pendingRequestId: string;
	value: unknown;
}
export type SessionPeerToHostFrame =
	| PeerHelloFrame
	| SnapshotRequestFrame
	| HistoryRequestFrame
	| CommandFrame
	| UiResponseFrame;
export interface HostHelloFrame {
	type: "host_hello";
	protocolVersion: 2;
	endpointInstanceId: string;
	sessionId: string;
	sessionGeneration: number;
	capabilities: SessionPeerCapabilities;
}
export interface SnapshotFrame {
	type: "snapshot";
	protocolVersion: 2;
	requestId?: string;
	revision: number;
	snapshot: Record<string, unknown>;
}
export interface EventsFrame {
	type: "events";
	protocolVersion: 2;
	fromRevision: number;
	toRevision: number;
	events: readonly Record<string, unknown>[];
}
export interface HistoryPageFrame {
	type: "history_page";
	protocolVersion: 2;
	requestId: string;
	chunkIndex: number;
	final: boolean;
	entries: readonly Record<string, unknown>[];
	cursor?: string;
	truncated?: boolean;
}
export interface CommandResultFrame {
	type: "command_result";
	protocolVersion: 2;
	requestId: string;
	status: "applied" | "failed" | "duplicate" | "rejected" | "unknown";
	intentId?: string;
	revision: number;
	result?: unknown;
	error?: SessionPeerError;
	resultTruncated?: boolean;
}
export interface UiRequestFrame {
	type: "ui_request";
	protocolVersion: 2;
	requestId: string;
	sessionId: string;
	sessionGeneration: number;
	method: string;
	value: unknown;
}
export interface UiResponseResultFrame {
	type: "ui_response_result";
	protocolVersion: 2;
	responseId: string;
	status: "accepted" | "duplicate" | "rejected" | "unknown";
	error?: SessionPeerError;
}
export interface UiRequestEndFrame {
	type: "ui_request_end";
	protocolVersion: 2;
	requestId: string;
	winner?: string;
	reason: string;
}
export interface SnapshotRequiredFrame {
	type: "snapshot_required";
	protocolVersion: 2;
	revision: number;
}
export interface FatalErrorFrame {
	type: "fatal_error";
	protocolVersion: 2;
	error: SessionPeerError;
}
export type SessionPeerToHostReplyFrame =
	| HostHelloFrame
	| SnapshotFrame
	| EventsFrame
	| HistoryPageFrame
	| CommandResultFrame
	| UiRequestFrame
	| UiResponseResultFrame
	| UiRequestEndFrame
	| SnapshotRequiredFrame
	| FatalErrorFrame;
export type SessionPeerFrame = SessionPeerToHostFrame | SessionPeerToHostReplyFrame;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const ID = /^[A-Za-z0-9._:-]{1,256}$/;
const PEER_TYPES = new Set(["peer_hello", "snapshot_request", "history_request", "command", "ui_response"]);
const HOST_TYPES = new Set([
	"host_hello",
	"snapshot",
	"events",
	"history_page",
	"command_result",
	"ui_request",
	"ui_response_result",
	"ui_request_end",
	"snapshot_required",
	"fatal_error",
]);
const ERROR_CODES = new Set<SessionPeerErrorCode>([
	"protocol_mismatch",
	"invalid_frame",
	"frame_too_large",
	"stale_session",
	"stale_revision",
	"stale_catalog",
	"intent_conflict",
	"intent_unknown",
	"conversation_in_use",
	"session_busy",
	"capability_unavailable",
	"invalid_request",
	"not_found",
	"permission_denied",
	"cancelled",
	"operation_failed",
	"ui_unavailable",
	"backpressure",
	"timeout",
	"internal_error",
]);
const READ_COMMANDS = new Set([
	"get_state",
	"get_snapshot",
	"get_available_commands",
	"get_model_catalog",
	"get_todos",
	"get_subagents",
	"get_history",
	"get_intent_status",
	"subagent_transcript",
]);
const COMMAND_TYPES = new Set([
	"prompt",
	"steer",
	"follow_up",
	"abort_and_prompt",
	"abort",
	"get_state",
	"get_snapshot",
	"get_available_commands",
	"get_model_catalog",
	"get_todos",
	"get_subagents",
	"new_session",
	"handoff",
	"get_history",
	"get_intent_status",
	"set_model",
	"cycle_model",
	"set_thinking",
	"compact",
	"set_session_name",
	"switch_session",
	"branch",
	"invoke_command",
	"set_steering_mode",
	"set_follow_up_mode",
	"set_interrupt_mode",
	"set_todos",
	"subagent_transcript",
	"chat_subagent",
	"kill_subagent",
	"revive_subagent",
]);
const UI_METHODS: Record<string, true> = { select: true, editor: true, input: true, confirm: true, askDialog: true };

function fail(message: string): never {
	throw new TypeError(message);
}
function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function fields(value: Record<string, unknown>, allowed: readonly string[]): void {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`unknown field: ${key}`);
}
function text(value: unknown, name: string, max = SESSION_PEER_MAX_TEXT_BYTES): asserts value is string {
	if (typeof value !== "string" || encoder.encode(value).byteLength > max) fail(`${name} invalid`);
}
function id(value: unknown, name: string): asserts value is string {
	if (typeof value !== "string" || !ID.test(value)) fail(`${name} invalid`);
}
function integer(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): asserts value is number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) fail(`${name} invalid`);
}
function optionalInteger(value: unknown, name: string): void {
	if (value !== undefined) integer(value, name);
}
function array(value: unknown, name: string, max = 4096): asserts value is unknown[] {
	if (!Array.isArray(value) || value.length > max) fail(`${name} invalid`);
}

function scanJson(source: string): void {
	let position = 0;
	let tokens = 0;
	const whitespace = () => {
		while (position < source.length && /\s/.test(source[position]!)) position++;
	};
	const string = (): string => {
		const start = position;
		if (source[position++] !== '"') fail("invalid string");
		while (position < source.length) {
			const char = source[position++];
			if (char === "\\") {
				if (position >= source.length) fail("invalid escape");
				position += source[position] === "u" ? 5 : 1;
				continue;
			}
			if (char === '"') {
				try {
					return JSON.parse(source.slice(start, position));
				} catch {
					fail("invalid string");
				}
			}
			if (char < " ") fail("invalid string");
		}
		fail("unterminated string");
	};
	const value = (depth: number): void => {
		tokens++;
		if (tokens > SESSION_PEER_MAX_TOKENS || depth > SESSION_PEER_MAX_DEPTH) fail("JSON bounds exceeded");
		whitespace();
		const char = source[position];
		if (char === "{") {
			position++;
			tokens++;
			const keys = new Set<string>();
			whitespace();
			if (source[position] === "}") {
				position++;
				return;
			}
			while (true) {
				whitespace();
				const key = string();
				if (keys.has(key)) fail("duplicate object key");
				keys.add(key);
				whitespace();
				if (source[position++] !== ":") fail("invalid object");
				value(depth + 1);
				whitespace();
				if (source[position] === "}") {
					position++;
					return;
				}
				if (source[position++] !== ",") fail("invalid object");
			}
		}
		if (char === "[") {
			position++;
			tokens++;
			whitespace();
			if (source[position] === "]") {
				position++;
				return;
			}
			while (true) {
				value(depth + 1);
				whitespace();
				if (source[position] === "]") {
					position++;
					return;
				}
				if (source[position++] !== ",") fail("invalid array");
			}
		}
		if (char === '"') {
			string();
			return;
		}
		const start = position;
		while (position < source.length && !",]}\t\r\n ".includes(source[position]!)) position++;
		const atom = source.slice(start, position);
		if (!["true", "false", "null"].includes(atom) && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(atom))
			fail("invalid scalar");
	};
	value(0);
	whitespace();
	if (position !== source.length) fail("trailing JSON");
}

function rejectLoneSurrogates(value: unknown, depth = 0): void {
	if (depth > SESSION_PEER_MAX_DEPTH) fail("JSON bounds exceeded");
	if (typeof value === "string") {
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code >= 0xd800 && code <= 0xdbff) {
				const next = value.charCodeAt(index + 1);
				if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) fail("lone surrogate");
				index++;
			} else if (code >= 0xdc00 && code <= 0xdfff) fail("lone surrogate");
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) rejectLoneSurrogates(item, depth + 1);
		return;
	}
	if (isObject(value)) for (const item of Object.values(value)) rejectLoneSurrogates(item, depth + 1);
}
function rejectNonFinite(value: unknown, depth = 0): void {
	if (depth > SESSION_PEER_MAX_DEPTH) fail("JSON bounds exceeded");
	if (typeof value === "number" && !Number.isFinite(value)) fail("non-finite number");
	if (Array.isArray(value)) {
		for (const item of value) rejectNonFinite(item, depth + 1);
		return;
	}
	if (isObject(value)) for (const item of Object.values(value)) rejectNonFinite(item, depth + 1);
}

function validateMedia(value: unknown): asserts value is readonly SessionPeerMedia[] {
	array(value, "media", SESSION_PEER_MAX_MEDIA_ITEMS);
	let bytes = 0;
	for (const item of value) {
		if (!isObject(item)) fail("media item invalid");
		fields(item, ["mediaType", "data", "alt"]);
		text(item.mediaType, "mediaType", 4096);
		text(item.data, "data", SESSION_PEER_MAX_MEDIA_BYTES * 2);
		if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.data))
			fail("media data invalid");
		bytes += Buffer.from(item.data, "base64").byteLength;
		if (item.alt !== undefined) text(item.alt, "alt", SESSION_PEER_MAX_TEXT_BYTES);
	}
	if (bytes > SESSION_PEER_MAX_MEDIA_BYTES) fail("media bytes exceeded");
}
function validateTodos(value: unknown): void {
	array(value, "todos", 256);
	for (const phase of value) {
		if (!isObject(phase)) fail("todo phase invalid");
		fields(phase, ["name", "tasks"]);
		text(phase.name, "todo phase name", 4096);
		array(phase.tasks, "todo tasks", 256);
		for (const task of phase.tasks) {
			if (!isObject(task)) fail("todo task invalid");
			fields(task, ["content", "status", "blocker"]);
			text(task.content, "todo content", 16 * 1024);
			if (
				typeof task.status !== "string" ||
				!["pending", "in_progress", "completed", "abandoned", "blocked"].includes(task.status)
			)
				fail("todo status invalid");
			if (task.blocker !== undefined) text(task.blocker, "todo blocker", 16 * 1024);
		}
	}
}

function validateCommand(value: unknown): asserts value is SessionPeerCommand {
	if (!isObject(value) || typeof value.type !== "string" || !COMMAND_TYPES.has(value.type)) fail("command invalid");
	const type = value.type;
	if (["prompt", "steer", "follow_up", "abort_and_prompt"].includes(type)) {
		fields(value, ["type", "text", "media"]);
		text(value.text, "text");
		if (value.media !== undefined) validateMedia(value.media);
		return;
	}
	if (
		[
			"abort",
			"get_state",
			"get_snapshot",
			"get_available_commands",
			"get_model_catalog",
			"get_todos",
			"get_subagents",
		].includes(type)
	) {
		fields(value, ["type"]);
		return;
	}
	if (type === "new_session") {
		fields(value, ["type", "parentSession"]);
		if (value.parentSession !== undefined) id(value.parentSession, "parentSession");
		return;
	}
	if (type === "handoff") {
		fields(value, ["type", "customInstructions"]);
		if (value.customInstructions !== undefined) text(value.customInstructions, "customInstructions");
		return;
	}
	if (type === "get_history") {
		fields(value, ["type", "cursor", "limit"]);
		if (value.cursor !== undefined) id(value.cursor, "cursor");
		integer(value.limit, "limit", 256);
		if (value.limit < 1) fail("limit invalid");
		return;
	}
	if (type === "get_intent_status") {
		fields(value, ["type", "originSessionId", "intentId"]);
		id(value.originSessionId, "originSessionId");
		id(value.intentId, "intentId");
		return;
	}
	if (type === "set_model") {
		fields(value, ["type", "provider", "modelId"]);
		text(value.provider, "provider", 256);
		text(value.modelId, "modelId", 4096);
		return;
	}
	if (type === "cycle_model") {
		fields(value, ["type", "direction"]);
		if (value.direction !== "next" && value.direction !== "previous") fail("direction invalid");
		return;
	}
	if (type === "set_thinking") {
		fields(value, ["type", "level"]);
		if (
			typeof value.level !== "string" ||
			!["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value.level)
		)
			fail("level invalid");
		return;
	}
	if (type === "compact") {
		fields(value, ["type", "instructions"]);
		if (value.instructions !== undefined) text(value.instructions, "instructions");
		return;
	}
	if (type === "set_session_name") {
		fields(value, ["type", "name"]);
		text(value.name, "name", 4096);
		return;
	}
	if (type === "switch_session") {
		fields(value, ["type", "sessionPath"]);
		text(value.sessionPath, "sessionPath", 4096);
		return;
	}
	if (type === "branch") {
		fields(value, ["type", "entryId"]);
		id(value.entryId, "entryId");
		return;
	}
	if (type === "invoke_command") {
		fields(value, ["type", "commandCatalogId", "commandId", "arguments"]);
		id(value.commandCatalogId, "commandCatalogId");
		id(value.commandId, "commandId");
		text(value.arguments, "arguments");
		return;
	}
	if (["set_steering_mode", "set_follow_up_mode"].includes(type)) {
		fields(value, ["type", "mode"]);
		if (value.mode !== "all" && value.mode !== "one-at-a-time") fail("mode invalid");
		return;
	}
	if (type === "set_interrupt_mode") {
		fields(value, ["type", "mode"]);
		if (value.mode !== "immediate" && value.mode !== "wait") fail("mode invalid");
		return;
	}
	if (type === "set_todos") {
		fields(value, ["type", "todos"]);
		validateTodos(value.todos);
		return;
	}
	if (type === "subagent_transcript") {
		fields(value, ["type", "agentId", "cursor", "limit"]);
		id(value.agentId, "agentId");
		if (value.cursor !== undefined) text(value.cursor, "cursor");
		integer(value.limit, "limit", 256);
		if (value.limit < 1) fail("limit invalid");
		return;
	}
	if (type === "chat_subagent") {
		fields(value, ["type", "agentId", "text"]);
		id(value.agentId, "agentId");
		text(value.text, "text");
		return;
	}
	fields(value, ["type", "agentId"]);
	id(value.agentId, "agentId");
}

function validateError(value: unknown): asserts value is SessionPeerError {
	if (!isObject(value)) fail("error invalid");
	fields(value, ["code", "message", "sessionPath", "ownerPid", "commandCatalogId"]);
	if (typeof value.code !== "string" || !ERROR_CODES.has(value.code as SessionPeerErrorCode))
		fail("error code invalid");
	text(value.message, "message");
	if (value.sessionPath !== undefined) {
		text(value.sessionPath, "sessionPath", 4096);
		if (value.code !== "conversation_in_use") fail("sessionPath not permitted");
	}
	if (value.ownerPid !== undefined) {
		integer(value.ownerPid, "ownerPid");
		if (value.code !== "conversation_in_use") fail("ownerPid not permitted");
	}
	if (value.commandCatalogId !== undefined) {
		id(value.commandCatalogId, "commandCatalogId");
		if (value.code !== "stale_catalog") fail("commandCatalogId not permitted");
	}
	if (value.code === "stale_catalog" && value.commandCatalogId === undefined) fail("commandCatalogId required");
}
function validateUiResponseValue(value: unknown): void {
	if (value === undefined || typeof value === "string" || typeof value === "boolean") return;
	if (!isObject(value)) fail("ui response value invalid");
	if (value.kind === "cancel" || value.kind === "chat") {
		fields(value, ["kind"]);
		return;
	}
	if (value.kind !== "submit") fail("ui response value invalid");
	fields(value, ["kind", "results"]);
	array(value.results, "results", 64);
	for (const result of value.results) {
		if (!isObject(result)) fail("ui result invalid");
		fields(result, ["id", "question", "options", "multi", "selectedOptions", "customInput", "note", "timedOut"]);
		id(result.id, "result id");
		text(result.question, "result question", 16 * 1024);
		array(result.options, "result options", 256);
		for (const option of result.options) text(option, "result option", 4096);
		if (typeof result.multi !== "boolean") fail("result multi invalid");
		array(result.selectedOptions, "selected options", 256);
		for (const option of result.selectedOptions) text(option, "selected option", 4096);
		if (result.customInput !== undefined) text(result.customInput, "custom input", 16 * 1024);
		if (result.note !== undefined) text(result.note, "result note", 16 * 1024);
		if (result.timedOut !== undefined && typeof result.timedOut !== "boolean") fail("timedOut invalid");
	}
}
function validateUiRequestPayload(method: string, payload: Record<string, unknown>): void {
	const common = [
		"title",
		"message",
		"placeholder",
		"initialValue",
		"defaultValue",
		"options",
		"questions",
		"inputGuard",
		"kind",
	];
	fields(payload, common);
	if (method === "askDialog") {
		if (!Array.isArray(payload.questions) || payload.questions.length > 64) fail("questions invalid");
		for (const question of payload.questions) {
			if (!isObject(question)) fail("question invalid");
			fields(question, ["id", "question", "header", "options", "multi", "recommended"]);
			id(question.id, "question id");
			text(question.question, "question", 16 * 1024);
			array(question.options, "question options", 256);
			for (const option of question.options)
				if (typeof option !== "string" && !isObject(option)) fail("question option invalid");
			if (question.header !== undefined) text(question.header, "question header", 4096);
			if (question.multi !== undefined && typeof question.multi !== "boolean") fail("question multi invalid");
			if (question.recommended !== undefined) integer(question.recommended, "recommended", 255);
		}
	}
	if (payload.title !== undefined) text(payload.title, "ui title", 4096);
	if (payload.message !== undefined) text(payload.message, "ui message", 16 * 1024);
}
function validateFrame(value: unknown): SessionPeerFrame {
	if (!isObject(value) || value.protocolVersion !== 2 || typeof value.type !== "string") fail("invalid frame");
	if (PEER_TYPES.has(value.type)) {
		if (value.type === "peer_hello") {
			fields(value, ["type", "protocolVersion", "peerId", "endpointInstanceId", "lastRevision"]);
			id(value.peerId, "peerId");
			if (value.endpointInstanceId !== undefined) id(value.endpointInstanceId, "endpointInstanceId");
			optionalInteger(value.lastRevision, "lastRevision");
			return value as unknown as SessionPeerFrame;
		}
		if (value.type === "snapshot_request") {
			fields(value, ["type", "protocolVersion", "requestId"]);
			id(value.requestId, "requestId");
			return value as unknown as SessionPeerFrame;
		}
		if (value.type === "history_request") {
			fields(value, ["type", "protocolVersion", "requestId", "sessionId", "sessionGeneration", "cursor", "limit"]);
			id(value.requestId, "requestId");
			id(value.sessionId, "sessionId");
			integer(value.sessionGeneration, "sessionGeneration");
			integer(value.limit, "limit", 256);
			if (value.limit < 1) fail("limit invalid");
			if (value.cursor !== undefined) text(value.cursor, "cursor");
			return value as unknown as SessionPeerFrame;
		}
		if (value.type === "command") {
			fields(value, [
				"type",
				"protocolVersion",
				"requestId",
				"sessionId",
				"sessionGeneration",
				"expectedRevision",
				"intentId",
				"command",
			]);
			id(value.requestId, "requestId");
			id(value.sessionId, "sessionId");
			integer(value.sessionGeneration, "sessionGeneration");
			optionalInteger(value.expectedRevision, "expectedRevision");
			validateCommand(value.command);
			const mutation = !READ_COMMANDS.has(value.command.type);
			if (mutation && (value.intentId === undefined || typeof value.intentId !== "string"))
				fail("mutation intentId required");
			if (!mutation && value.intentId !== undefined) fail("read command cannot carry intentId");
			if (value.intentId !== undefined) id(value.intentId, "intentId");
			return value as unknown as SessionPeerFrame;
		}
		fields(value, [
			"type",
			"protocolVersion",
			"responseId",
			"sessionId",
			"sessionGeneration",
			"pendingRequestId",
			"value",
		]);
		id(value.responseId, "responseId");
		id(value.sessionId, "sessionId");
		integer(value.sessionGeneration, "sessionGeneration");
		id(value.pendingRequestId, "pendingRequestId");
		validateUiResponseValue(value.value);
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "host_hello") {
		fields(value, [
			"type",
			"protocolVersion",
			"endpointInstanceId",
			"sessionId",
			"sessionGeneration",
			"capabilities",
		]);
		id(value.endpointInstanceId, "endpointInstanceId");
		id(value.sessionId, "sessionId");
		integer(value.sessionGeneration, "sessionGeneration");
		if (!isObject(value.capabilities)) fail("capabilities invalid");
		fields(value.capabilities, ["commands", "uiMethods"]);
		array(value.capabilities.commands, "commands");
		for (const command of value.capabilities.commands)
			if (typeof command !== "string" || !COMMAND_TYPES.has(command)) fail("capability invalid");
		if (value.capabilities.uiMethods !== undefined) {
			array(value.capabilities.uiMethods, "uiMethods");
			for (const method of value.capabilities.uiMethods)
				if (typeof method !== "string" || !UI_METHODS[method]) fail("uiMethod invalid");
		}
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "snapshot") {
		fields(value, ["type", "protocolVersion", "requestId", "revision", "snapshot"]);
		if (value.requestId !== undefined) id(value.requestId, "requestId");
		integer(value.revision, "revision");
		if (!isObject(value.snapshot)) fail("snapshot invalid");
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "events") {
		fields(value, ["type", "protocolVersion", "fromRevision", "toRevision", "events"]);
		integer(value.fromRevision, "fromRevision");
		integer(value.toRevision, "toRevision");
		if (value.fromRevision < 1 || value.toRevision < value.fromRevision) fail("revision range invalid");
		array(value.events, "events");
		if (value.events.length !== value.toRevision - value.fromRevision + 1) fail("event range invalid");
		for (const event of value.events) if (!isObject(event)) fail("event invalid");
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "history_page") {
		fields(value, ["type", "protocolVersion", "requestId", "chunkIndex", "final", "entries", "cursor", "truncated"]);
		id(value.requestId, "requestId");
		integer(value.chunkIndex, "chunkIndex");
		if (typeof value.final !== "boolean") fail("final invalid");
		if (value.truncated !== undefined && typeof value.truncated !== "boolean") fail("truncated invalid");
		array(value.entries, "entries");
		for (const entry of value.entries) if (!isObject(entry)) fail("entry invalid");
		if (value.cursor !== undefined) {
			if (!value.final) fail("cursor only on final page");
			text(value.cursor, "cursor");
		}
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "command_result") {
		fields(value, [
			"type",
			"protocolVersion",
			"requestId",
			"status",
			"intentId",
			"revision",
			"result",
			"error",
			"resultTruncated",
		]);
		id(value.requestId, "requestId");
		if (!["applied", "failed", "duplicate", "rejected", "unknown"].includes(value.status as string))
			fail("status invalid");
		if (value.intentId !== undefined) id(value.intentId, "intentId");
		integer(value.revision, "revision");
		if (value.error !== undefined) validateError(value.error);
		if (value.resultTruncated !== undefined && typeof value.resultTruncated !== "boolean")
			fail("resultTruncated invalid");
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "ui_request") {
		fields(value, ["type", "protocolVersion", "requestId", "sessionId", "sessionGeneration", "method", "value"]);
		if (!("value" in value) || !isObject(value.value)) fail("ui payload required");
		id(value.requestId, "requestId");
		id(value.sessionId, "sessionId");
		integer(value.sessionGeneration, "sessionGeneration");
		if (typeof value.method !== "string" || !UI_METHODS[value.method]) fail("ui method invalid");
		validateUiRequestPayload(value.method, value.value);
		rejectNonFinite(value.value);
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "ui_response_result") {
		fields(value, ["type", "protocolVersion", "responseId", "status", "error"]);
		id(value.responseId, "responseId");
		if (!["accepted", "duplicate", "rejected", "unknown"].includes(value.status as string)) fail("status invalid");
		if (value.error !== undefined) validateError(value.error);
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "ui_request_end") {
		fields(value, ["type", "protocolVersion", "requestId", "winner", "reason"]);
		id(value.requestId, "requestId");
		if (value.winner !== undefined) id(value.winner, "winner");
		text(value.reason, "reason", 4096);
		return value as unknown as SessionPeerFrame;
	}
	if (value.type === "snapshot_required") {
		fields(value, ["type", "protocolVersion", "revision"]);
		integer(value.revision, "revision");
		return value as unknown as SessionPeerFrame;
	}
	fields(value, ["type", "protocolVersion", "error"]);
	validateError(value.error);
	return value as unknown as SessionPeerFrame;
}

function decode(bytes: Uint8Array): SessionPeerFrame {
	if (!(bytes instanceof Uint8Array)) throw new SessionPeerDecodeError("invalid_frame", "frame must be bytes");
	if (bytes.byteLength > SESSION_PEER_MAX_FRAME_BYTES) throw new SessionPeerDecodeError("frame_too_large");
	try {
		const source = decoder.decode(bytes);
		scanJson(source);
		const value: unknown = JSON.parse(source);
		rejectLoneSurrogates(value);
		rejectNonFinite(value);
		if (
			isObject(value) &&
			(value.type === "peer_hello" || value.type === "host_hello") &&
			value.protocolVersion !== 2
		)
			throw new SessionPeerDecodeError("protocol_mismatch", "install matching OMP/extension build");
		return validateFrame(value);
	} catch (error) {
		if (error instanceof SessionPeerDecodeError) throw error;
		throw new SessionPeerDecodeError("invalid_frame", error instanceof Error ? error.message : "invalid frame");
	}
}

export function encodeSessionPeerFrame(frame: SessionPeerFrame): Uint8Array {
	const value = validateFrame(frame);
	rejectNonFinite(value);
	const bytes = encoder.encode(JSON.stringify(value));
	const cap =
		value.type === "snapshot"
			? SESSION_PEER_MAX_SNAPSHOT_BYTES
			: HOST_TYPES.has(value.type)
				? SESSION_PEER_MAX_HOST_FRAME_BYTES
				: SESSION_PEER_MAX_FRAME_BYTES;
	if (bytes.byteLength > cap) throw new RangeError("frame_too_large");
	return bytes;
}
export function decodePeerToHostFrame(bytes: Uint8Array): SessionPeerToHostFrame {
	const frame = decode(bytes);
	if (!PEER_TYPES.has(frame.type)) throw new SessionPeerDecodeError("invalid_frame", "not peer-to-host frame");
	return frame as SessionPeerToHostFrame;
}
export function decodeHostToPeerFrame(bytes: Uint8Array): SessionPeerToHostReplyFrame {
	const frame = decode(bytes);
	if (!HOST_TYPES.has(frame.type)) throw new SessionPeerDecodeError("invalid_frame", "not host-to-peer frame");
	const cap = frame.type === "snapshot" ? SESSION_PEER_MAX_SNAPSHOT_BYTES : SESSION_PEER_MAX_HOST_FRAME_BYTES;
	if (bytes.byteLength > cap) throw new SessionPeerDecodeError("frame_too_large");
	return frame as SessionPeerToHostReplyFrame;
}
export function encodeLengthPrefixedSessionPeerFrame(frameBytes: Uint8Array): Uint8Array {
	if (
		!(frameBytes instanceof Uint8Array) ||
		frameBytes.byteLength === 0 ||
		frameBytes.byteLength > SESSION_PEER_MAX_STREAM_FRAME_BYTES
	)
		throw new RangeError("invalid stream frame length");
	const output = new Uint8Array(frameBytes.byteLength + 4);
	new DataView(output.buffer).setUint32(0, frameBytes.byteLength);
	output.set(frameBytes, 4);
	return output;
}

export class SessionPeerStreamReassembler {
	#header = new Uint8Array(0);
	#body: Uint8Array | undefined;
	#offset = 0;
	push(chunk: Uint8Array): readonly Uint8Array[] {
		if (!(chunk instanceof Uint8Array)) fail("chunk must be bytes");
		const frames: Uint8Array[] = [];
		let offset = 0;
		while (offset < chunk.byteLength) {
			if (!this.#body) {
				const count = Math.min(4 - this.#header.byteLength, chunk.byteLength - offset);
				const header = new Uint8Array(this.#header.byteLength + count);
				header.set(this.#header);
				header.set(chunk.subarray(offset, offset + count), this.#header.byteLength);
				this.#header = header;
				offset += count;
				if (this.#header.byteLength < 4) continue;
				const length = new DataView(this.#header.buffer).getUint32(0);
				this.#header = new Uint8Array(0);
				if (length === 0 || length > SESSION_PEER_MAX_STREAM_FRAME_BYTES)
					throw new RangeError("invalid stream frame length");
				this.#body = new Uint8Array(length);
				this.#offset = 0;
			}
			const count = Math.min(this.#body.length - this.#offset, chunk.byteLength - offset);
			this.#body.set(chunk.subarray(offset, offset + count), this.#offset);
			this.#offset += count;
			offset += count;
			if (this.#offset === this.#body.length) {
				frames.push(this.#body);
				this.#body = undefined;
				this.#offset = 0;
			}
		}
		return frames;
	}
	reset(): void {
		this.#header = new Uint8Array(0);
		this.#body = undefined;
		this.#offset = 0;
	}
}
