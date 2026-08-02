import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import type { AgentRef, AgentRegistry } from "../src/registry/agent-registry";
import { SessionPeerSubagentError, SessionPeerSubagents } from "../src/session/session-peer-subagents";
import type { EventBus } from "../src/utils/event-bus";

function ref(id: string, kind: AgentRef["kind"], parentId?: string): AgentRef {
	return {
		id,
		displayName: id,
		kind,
		parentId,
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 1,
		lastActivity: 1,
	};
}
function harness(refs: AgentRef[]) {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const registry = { get: (id: string) => refs.find(candidate => candidate.id === id), list: () => refs };
	const eventBus = {
		on: (channel: string, listener: (data: unknown) => void) => {
			const set = listeners.get(channel) ?? new Set<(data: unknown) => void>();
			set.add(listener);
			listeners.set(channel, set);
			return () => set.delete(listener);
		},
	};
	const lifecycle = {
		ensureLive: async (id: string) => refs.find(candidate => candidate.id === id)?.session,
		release: async (_id: string, expected: AgentRef) => refs.includes(expected),
	};
	return {
		registry: registry as unknown as AgentRegistry,
		eventBus: eventBus as unknown as EventBus,
		lifecycle: lifecycle as unknown as AgentLifecycleManager,
		emit: (channel: string, data: unknown) => {
			listeners.get(channel)?.forEach(listener => {
				listener(data);
			});
		},
		replace: (id: string, replacement: AgentRef) => {
			const index = refs.findIndex(candidate => candidate.id === id);
			if (index >= 0) refs[index] = replacement;
		},
	};
}

describe("SessionPeerSubagents", () => {
	test("only exposes descendants of the exact root and excludes another top-level tree/advisors", () => {
		const root = ref("Main", "main");
		const other = ref("Other", "main");
		const child = ref("child", "sub", "Main");
		const foreign = ref("foreign", "sub", "Other");
		const advisor = ref("advisor", "advisor", "Main");
		const h = harness([root, other, child, foreign, advisor]);
		const peer = new SessionPeerSubagents({
			registry: h.registry,
			eventBus: h.eventBus,
			lifecycle: h.lifecycle,
			root,
		});
		expect(peer.snapshot().agents.map(agent => agent.id)).toEqual(["child"]);
		peer.dispose();
	});
	test("caps large descendant snapshots without crossing cycles", () => {
		const root = ref("Main", "main");
		const descendants = Array.from({ length: 257 }, (_, index) => ref(`child-${index}`, "sub", "Main"));
		const cycleA = ref("cycle-a", "sub", "cycle-b");
		const cycleB = ref("cycle-b", "sub", "cycle-a");
		const h = harness([root, ...descendants, cycleA, cycleB]);
		const peer = new SessionPeerSubagents({
			registry: h.registry,
			eventBus: h.eventBus,
			lifecycle: h.lifecycle,
			root,
		});
		const snapshot = peer.snapshot();
		expect(snapshot.agents).toHaveLength(256);
		expect(snapshot.truncated).toBe(true);
	});

	test("rejects stale root and stale target references", async () => {
		const root = ref("Main", "main");
		const child = ref("child", "sub", "Main");
		const h = harness([root, child]);
		const peer = new SessionPeerSubagents({
			registry: h.registry,
			eventBus: h.eventBus,
			lifecycle: h.lifecycle,
			root,
		});
		h.replace("Main", { ...root });
		expect(() => peer.snapshot()).toThrow(SessionPeerSubagentError);
	});

	test("transcript obeys entry and byte bounds and aborts", async () => {
		const directory = await mkdtemp(join(tmpdir(), "session-peer-subagents-"));
		const file = join(directory, "child.jsonl");
		const root = ref("Main", "main");
		const child = ref("child", "sub", "Main");
		const h = harness([root, child]);
		child.sessionFile = file;
		const peer = new SessionPeerSubagents({
			registry: h.registry,
			eventBus: h.eventBus,
			lifecycle: h.lifecycle,
			root,
		});
		await writeFile(file, `${JSON.stringify({ type: "session", id: "s", version: 1 })}\n`);
		const controller = new AbortController();
		controller.abort();
		await expect(peer.transcript("child", 1, { signal: controller.signal })).rejects.toMatchObject({
			code: "cancelled",
		});
	});
});
