import type { RpcCommand, RpcIntentId, RpcMutatingCommandType, RpcReadCommandType } from "./rpc-types";

const MAX_STRING_BYTES = 256 * 1024;
const MAX_ARRAY = 1024;
const MAX_ID_BYTES = 256;
const MAX_PAGE = 200;
const MUTATIONS = new Set<string>([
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
const READS = new Set<string>([
	"get_capabilities",
	"get_state",
	"get_available_commands",
	"get_intent_status",
	"get_subagents",
	"get_subagent_messages",
	"get_available_models",
	"get_session_stats",
	"get_branch_messages",
	"get_last_assistant_text",
	"get_messages",
	"get_messages_page",
	"get_login_providers",
]);
type RecordValue = Record<string, unknown>;
function plain(value: unknown): value is RecordValue {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}
function bytes(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}
function str(value: unknown, max = MAX_STRING_BYTES): value is string {
	return typeof value === "string" && value.length > 0 && bytes(value) <= max;
}
function id(value: unknown): value is string {
	return str(value, MAX_ID_BYTES) && value.trim() === value;
}
function safeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function keys(value: RecordValue, allowed: readonly string[]): boolean {
	const set = new Set(allowed);
	return Object.keys(value).every(key => set.has(key));
}
function required(value: RecordValue, fields: readonly string[]): boolean {
	return fields.every(field => Object.hasOwn(value, field));
}
function arr(value: unknown, check: (item: unknown) => boolean): boolean {
	return Array.isArray(value) && value.length <= MAX_ARRAY && value.every(check);
}
function images(value: unknown): boolean {
	return arr(
		value,
		item =>
			plain(item) &&
			keys(item, ["type", "data", "mimeType"]) &&
			item.type === "image" &&
			str(item.data) &&
			str(item.mimeType, 128),
	);
}
function optionalString(v: RecordValue, name: string): boolean {
	return !(name in v) || str(v[name]);
}
export type RpcValidationResult =
	| { ok: true; command: RpcCommand }
	| { ok: false; error: "invalid_request"; id?: string; command?: string };
function wireIntent(value: unknown): value is RpcIntentId {
	return typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(value) && bytes(value) <= 256;
}

/** Strict exact-v2 command validation, independent of handler code. */
export function validateRpcCommand(value: unknown): RpcValidationResult {
	if (!plain(value) || typeof value.type !== "string") return { ok: false, error: "invalid_request" };
	const type = value.type;
	const correlationId = value.id === undefined ? undefined : id(value.id) ? value.id : undefined;
	if (value.id !== undefined && correlationId === undefined) return { ok: false, error: "invalid_request" };
	const mutation = MUTATIONS.has(type);
	if (!mutation && !READS.has(type)) return { ok: false, error: "invalid_request", id: correlationId, command: type };
	if (mutation) {
		if (!wireIntent(value.intentId)) return { ok: false, error: "invalid_request", id: correlationId, command: type };
	} else if (type !== "get_intent_status" && "intentId" in value)
		return { ok: false, error: "invalid_request", id: correlationId, command: type };
	let valid = false;
	function hostTool(value: unknown): boolean {
		return (
			plain(value) &&
			keys(value, ["name", "label", "description", "parameters", "hidden", "loadMode"]) &&
			required(value, ["name", "description"]) &&
			id(value.name) &&
			str(value.description) &&
			plain(value.parameters) &&
			optionalString(value, "label") &&
			(value.hidden === undefined || typeof value.hidden === "boolean") &&
			(value.loadMode === undefined || ["eager", "discoverable", "on-demand"].includes(String(value.loadMode)))
		);
	}
	function hostScheme(value: unknown): boolean {
		return (
			plain(value) &&
			keys(value, ["scheme", "description", "writable", "immutable"]) &&
			required(value, ["scheme"]) &&
			id(value.scheme) &&
			optionalString(value, "description") &&
			(value.writable === undefined || typeof value.writable === "boolean") &&
			(value.immutable === undefined || typeof value.immutable === "boolean")
		);
	}
	function todoPhase(value: unknown): boolean {
		if (
			!plain(value) ||
			!keys(value, ["name", "tasks"]) ||
			!str(value.name, 4096) ||
			!Array.isArray(value.tasks) ||
			value.tasks.length > MAX_ARRAY
		)
			return false;
		return value.tasks.every(
			item =>
				plain(item) &&
				keys(item, ["content", "status", "blocker"]) &&
				required(item, ["content", "status"]) &&
				str(item.content, 4096) &&
				["pending", "in_progress", "completed", "abandoned", "blocked"].includes(String(item.status)) &&
				(item.blocker === undefined || str(item.blocker, 4096)),
		);
	}
	switch (type) {
		case "prompt":
		case "steer":
		case "follow_up":
		case "abort_and_prompt":
			valid =
				keys(value, ["type", "id", "intentId", "message", "images"]) &&
				required(value, ["message"]) &&
				str(value.message) &&
				(value.images === undefined || images(value.images));
			break;
		case "abort":
		case "cycle_model":
		case "cycle_thinking_level":
		case "abort_retry":
		case "abort_bash":
		case "get_capabilities":
		case "get_state":
		case "get_available_commands":
		case "get_subagents":
		case "get_available_models":
		case "get_session_stats":
		case "get_branch_messages":
		case "get_last_assistant_text":
		case "get_messages":
		case "get_login_providers":
			valid = keys(value, mutation ? ["type", "id", "intentId"] : ["type", "id"]);
			break;
		case "new_session":
			valid = keys(value, ["type", "id", "intentId", "parentSession"]) && optionalString(value, "parentSession");
			break;
		case "set_fast_mode":
		case "set_auto_compaction":
		case "set_auto_retry":
			valid =
				keys(value, ["type", "id", "intentId", "enabled"]) &&
				required(value, ["enabled"]) &&
				typeof value.enabled === "boolean";
			break;
		case "set_todos":
			valid =
				keys(value, ["type", "id", "intentId", "phases"]) &&
				required(value, ["phases"]) &&
				arr(value.phases, todoPhase);
			break;
		case "set_host_tools":
			valid =
				keys(value, ["type", "id", "intentId", "tools"]) &&
				required(value, ["tools"]) &&
				arr(value.tools, hostTool);
			break;
		case "set_host_uri_schemes":
			valid =
				keys(value, ["type", "id", "intentId", "schemes"]) &&
				required(value, ["schemes"]) &&
				arr(value.schemes, hostScheme);
			break;
		case "set_subagent_subscription":
			valid =
				keys(value, ["type", "id", "intentId", "level"]) &&
				required(value, ["level"]) &&
				["off", "progress", "events"].includes(String(value.level));
			break;
		case "set_thinking_level":
			valid =
				keys(value, ["type", "id", "intentId", "level"]) &&
				required(value, ["level"]) &&
				["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value.level));
			break;
		case "set_model":
			valid =
				keys(value, ["type", "id", "intentId", "provider", "modelId"]) &&
				required(value, ["provider", "modelId"]) &&
				str(value.provider, 1024) &&
				str(value.modelId, 1024);
			break;
		case "set_steering_mode":
		case "set_follow_up_mode":
			valid =
				keys(value, ["type", "id", "intentId", "mode"]) &&
				required(value, ["mode"]) &&
				["all", "one-at-a-time"].includes(String(value.mode));
			break;
		case "set_interrupt_mode":
			valid =
				keys(value, ["type", "id", "intentId", "mode"]) &&
				required(value, ["mode"]) &&
				["immediate", "wait"].includes(String(value.mode));
			break;
		case "compact":
		case "handoff":
			valid =
				keys(value, ["type", "id", "intentId", "customInstructions"]) &&
				(value.customInstructions === undefined ||
					(typeof value.customInstructions === "string" && bytes(value.customInstructions) <= MAX_STRING_BYTES));
			break;
		case "bash":
			valid =
				keys(value, ["type", "id", "intentId", "command"]) && required(value, ["command"]) && str(value.command);
			break;
		case "export_html":
			valid = keys(value, ["type", "id", "intentId", "outputPath"]) && optionalString(value, "outputPath");
			break;
		case "switch_session":
			valid =
				keys(value, ["type", "id", "intentId", "sessionPath"]) &&
				required(value, ["sessionPath"]) &&
				str(value.sessionPath);
			break;
		case "branch":
			valid =
				keys(value, ["type", "id", "intentId", "entryId"]) && required(value, ["entryId"]) && id(value.entryId);
			break;
		case "set_session_name":
			valid =
				keys(value, ["type", "id", "intentId", "name"]) &&
				required(value, ["name"]) &&
				typeof value.name === "string" &&
				bytes(value.name) <= 4096;
			break;
		case "login":
			valid =
				keys(value, ["type", "id", "intentId", "providerId"]) &&
				required(value, ["providerId"]) &&
				id(value.providerId);
			break;
		case "get_intent_status":
			valid =
				keys(value, ["type", "id", "originSessionId", "intentId"]) &&
				required(value, ["originSessionId", "intentId"]) &&
				id(value.originSessionId) &&
				wireIntent(value.intentId);
			break;
		case "get_subagent_messages": {
			const hasId = typeof value.subagentId === "string" && value.subagentId.length > 0;
			const hasFile = typeof value.sessionFile === "string" && value.sessionFile.length > 0;
			valid =
				keys(value, ["type", "id", "subagentId", "sessionFile", "fromByte"]) &&
				hasId !== hasFile &&
				(value.fromByte === undefined || safeInt(value.fromByte));
			break;
		}
		case "invoke_command":
			valid =
				keys(value, ["type", "id", "intentId", "commandCatalogId", "commandId", "arguments"]) &&
				required(value, ["commandCatalogId", "commandId", "arguments"]) &&
				id(value.commandCatalogId) &&
				id(value.commandId) &&
				typeof value.arguments === "string" &&
				bytes(value.arguments) <= MAX_STRING_BYTES;
			break;
		case "get_messages_page":
			valid =
				keys(value, ["type", "id", "cursor", "limit"]) &&
				optionalString(value, "cursor") &&
				(value.limit === undefined || (safeInt(value.limit, MAX_PAGE) && value.limit > 0));
			break;
	}
	return valid
		? { ok: true, command: value as RpcCommand }
		: { ok: false, error: "invalid_request", id: correlationId, command: type };
}
export function isRpcMutationType(type: string): type is RpcMutatingCommandType {
	return MUTATIONS.has(type);
}
export function isRpcReadType(type: string): type is RpcReadCommandType {
	return READS.has(type);
}
