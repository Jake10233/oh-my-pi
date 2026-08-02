import { describe, expect, test } from "bun:test";
import type { AgentSession } from "../src/session/agent-session";
import { SessionIntentLedger } from "../src/session/session-intent-ledger";
import { SessionPeerCommandRouter } from "../src/session/session-peer-command-router";
import type { CommandFrame } from "../src/session/session-peer-protocol";

const frame = (command: CommandFrame["command"], intentId?: string): CommandFrame =>
	({
		type: "command",
		protocolVersion: 2,
		requestId: `req-${intentId ?? command.type}`,
		sessionId: "session",
		sessionGeneration: 0,
		...(intentId ? { intentId } : {}),
		command,
	}) as CommandFrame;

function fixture() {
	const calls: string[] = [];
	const session = {
		sessionId: "session",
		sessionGeneration: 0,
		isStreaming: false,
		prompt: async (text: string) => {
			calls.push(`prompt:${text}`);
			return true;
		},
		steer: async (text: string) => {
			calls.push(`steer:${text}`);
		},
		followUp: async (text: string) => {
			calls.push(`follow:${text}`);
		},
		getAvailableModels: () => [],
		getTodoPhases: () => [],
		setThinkingLevel: () => undefined,
		cycleModel: async () => undefined,
	} as unknown as AgentSession;
	const ledger = new SessionIntentLedger({
		append: () => undefined,
		flushDurable: async () => undefined,
		persistence: "process_lifetime",
	});
	const router = new SessionPeerCommandRouter({
		session,
		manager: { prepareTransitionPlan: async () => undefined } as never,
		ledger,
		capabilities: ["prompt", "steer", "follow_up", "get_state", "cycle_model"],
		getGeneration: () => 0,
		getRevision: () => 0,
		getSnapshot: () => ({ ok: true }),
		getHistory: async () => [],
		getCommandCatalog: () => ({
			publicCatalog: [],
			dispatchCatalog: { commandCatalogId: "catalog", commands: [], truncated: false },
		}),
		getModelCatalog: () => [],
		getTodos: () => [],
	});
	return { router, calls, session };
}

describe("SessionPeerCommandRouter", () => {
	test("reads do not require intent and return typed result", async () => {
		const { router } = fixture();
		const result = await router.route(frame({ type: "get_state" }));
		expect(result.type).toBe("command_result");
		expect(result.status).toBe("applied");
	});
	test("prompt is literal, including slash text", async () => {
		const { router, calls } = fixture();
		const result = await router.route(frame({ type: "prompt", text: "/not-a-command" }, "intent-1"));
		expect(result.status).toBe("applied");
		expect(calls).toEqual(["prompt:/not-a-command"]);
	});
	test("same intent and fingerprint is duplicate", async () => {
		const { router, calls } = fixture();
		await router.route(frame({ type: "prompt", text: "hello" }, "intent-2"));
		const result = await router.route(frame({ type: "prompt", text: "hello" }, "intent-2"));
		expect(result.status).toBe("duplicate");
		expect(calls).toHaveLength(1);
	});

	test("cycle_model no-effect is durably failed", async () => {
		const { router } = fixture();
		const result = await router.route(frame({ type: "cycle_model", direction: "next" }, "cycle-1"));
		expect(result.status).toBe("failed");
	});

	test("routes every protocol command variant to one typed result", async () => {
		const commands: readonly CommandFrame["command"][] = [
			{ type: "prompt", text: "x" },
			{ type: "steer", text: "x" },
			{ type: "follow_up", text: "x" },
			{ type: "abort" },
			{ type: "abort_and_prompt", text: "x" },
			{ type: "get_state" },
			{ type: "get_snapshot" },
			{ type: "get_available_commands" },
			{ type: "get_model_catalog" },
			{ type: "get_todos" },
			{ type: "get_subagents" },
			{ type: "new_session" },
			{ type: "handoff" },
			{ type: "get_history", limit: 1 },
			{ type: "get_intent_status", originSessionId: "session", intentId: "other" },
			{ type: "set_model", provider: "p", modelId: "m" },
			{ type: "cycle_model", direction: "next" },
			{ type: "set_thinking", level: "low" as never },
			{ type: "compact" },
			{ type: "set_session_name", name: "n" },
			{ type: "switch_session", sessionPath: "/tmp/nope" },
			{ type: "branch", entryId: "e" },
			{ type: "invoke_command", commandCatalogId: "catalog", commandId: "builtin:noop", arguments: "" },
			{ type: "set_steering_mode", mode: "all" },
			{ type: "set_follow_up_mode", mode: "all" },
			{ type: "set_interrupt_mode", mode: "immediate" },
			{ type: "set_todos", todos: [] },
			{ type: "subagent_transcript", agentId: "a", limit: 1 },
			{ type: "chat_subagent", agentId: "a", text: "x" },
			{ type: "kill_subagent", agentId: "a" },
			{ type: "revive_subagent", agentId: "a" },
		];
		for (const [index, command] of commands.entries()) {
			const result = await fixture().router.route(frame(command, `all-${index}`));
			expect(result.type).toBe("command_result");
		}
	});
});
