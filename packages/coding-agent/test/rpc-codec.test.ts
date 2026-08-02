import { describe, expect, test } from "bun:test";
import { validateRpcCommand } from "../src/modes/rpc/rpc-codec";

const intent = "intent-1";
const base: Record<string, unknown> = { id: "request-1" };
const valid: Record<string, Record<string, unknown>> = {
	prompt: { message: "hello" },
	steer: { message: "hello" },
	follow_up: { message: "hello" },
	abort: {},
	abort_and_prompt: { message: "hello" },
	new_session: {},
	set_fast_mode: { enabled: true },
	set_todos: { phases: [] },
	set_host_tools: { tools: [] },
	set_host_uri_schemes: { schemes: [] },
	set_subagent_subscription: { level: "events" },
	set_model: { provider: "p", modelId: "m" },
	cycle_model: {},
	set_thinking_level: { level: "high" },
	cycle_thinking_level: {},
	set_steering_mode: { mode: "all" },
	set_follow_up_mode: { mode: "one-at-a-time" },
	set_interrupt_mode: { mode: "wait" },
	compact: {},
	set_auto_compaction: { enabled: true },
	set_auto_retry: { enabled: false },
	abort_retry: {},
	bash: { command: "echo hi" },
	abort_bash: {},
	export_html: {},
	switch_session: { sessionPath: "/tmp/session.jsonl" },
	branch: { entryId: "entry-1" },
	set_session_name: { name: "name" },
	handoff: {},
	login: { providerId: "provider" },
	invoke_command: { commandCatalogId: "catalog", commandId: "cmd", arguments: "" },
	get_capabilities: {},
	get_state: {},
	get_available_commands: {},
	get_subagents: {},
	get_available_models: {},
	get_session_stats: {},
	get_branch_messages: {},
	get_last_assistant_text: {},
	get_messages: {},
	get_login_providers: {},
	get_intent_status: { originSessionId: "session", intentId: intent },
	get_subagent_messages: { subagentId: "subagent" },
	get_messages_page: {},
};

describe("exact RPC v2 command codec", () => {
	test.each(Object.entries(valid))("accepts %s", (type, fields) => {
		const command = {
			...base,
			type,
			...fields,
			...(type !== "get_intent_status" &&
			type in
				{
					prompt: 1,
					steer: 1,
					follow_up: 1,
					abort: 1,
					abort_and_prompt: 1,
					new_session: 1,
					set_fast_mode: 1,
					set_todos: 1,
					set_host_tools: 1,
					set_host_uri_schemes: 1,
					set_subagent_subscription: 1,
					set_model: 1,
					cycle_model: 1,
					set_thinking_level: 1,
					cycle_thinking_level: 1,
					set_steering_mode: 1,
					set_follow_up_mode: 1,
					set_interrupt_mode: 1,
					compact: 1,
					set_auto_compaction: 1,
					set_auto_retry: 1,
					abort_retry: 1,
					bash: 1,
					abort_bash: 1,
					export_html: 1,
					switch_session: 1,
					branch: 1,
					set_session_name: 1,
					handoff: 1,
					login: 1,
					invoke_command: 1,
				}
				? { intentId: intent }
				: {}),
		};
		expect(validateRpcCommand(command).ok).toBe(true);
	});

	test("rejects malformed mutation without intentId", () => {
		expect(validateRpcCommand({ type: "prompt", message: "x" }).ok).toBe(false);
		expect(validateRpcCommand({ type: "prompt", intentId: "", message: "x" }).ok).toBe(false);
	});
	test("rejects read intentId except status query", () => {
		expect(validateRpcCommand({ type: "get_state", intentId: intent }).ok).toBe(false);
		expect(validateRpcCommand({ type: "get_intent_status", originSessionId: "s", intentId: intent }).ok).toBe(true);
	});
	test("rejects unknown, extra, non-plain and oversized input", () => {
		expect(validateRpcCommand({ type: "nope" }).ok).toBe(false);
		expect(validateRpcCommand({ type: "get_state", extra: true }).ok).toBe(false);
		expect(validateRpcCommand(Object.assign(Object.create(null), { type: "get_state" })).ok).toBe(true);
		expect(validateRpcCommand({ type: "get_state", __proto__: { polluted: true } }).ok).toBe(false);
		expect(validateRpcCommand({ type: "bash", intentId: intent, command: "x".repeat(300_000) }).ok).toBe(false);
		expect(validateRpcCommand({ type: "get_messages_page", limit: Number.NaN }).ok).toBe(false);
	});
});
