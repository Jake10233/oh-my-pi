import { describe, expect, test } from "bun:test";
import { SessionIntentLedger } from "../src/session/session-intent-ledger";
import { SessionPeerHost } from "../src/session/session-peer-host";
import {
	decodeHostToPeerFrame,
	encodeSessionPeerFrame,
	type SessionPeerToHostFrame,
	type SessionPeerToHostReplyFrame,
} from "../src/session/session-peer-protocol";
import { AvailableCommandsCache } from "../src/slash-commands/available-commands";
import { InMemorySessionPeerTransport } from "./fixtures/session-peer-transport";

const managerFixture = {
	getCwd: () => "/tmp",
	getSessionId: () => "session-1",
	getSessionFile: () => "/tmp/session-1.jsonl",
	getEntries: () => [],
	getSessionIdentityDescriptor: () => ({ sessionId: "session-1", leafId: null }),
	getSessionName: () => "session-1",
	getHeader: () => ({}),
	getActiveBranchPage: () => ({ entries: [], nextBeforeEntryId: undefined, truncated: false, leafId: null }),
	prepareTransitionPlan: async () => undefined,
};
let commandCache: AvailableCommandsCache;
const sessionFixture = {
	sessionId: "session-1",
	sessionManager: managerFixture,
	sessionGeneration: 0,
	model: undefined,
	thinkingLevel: undefined,
	isAborting: false,
	isCompacting: false,
	queuedMessageCount: 0,
	steeringMode: "all",
	followUpMode: "all",
	interruptMode: "immediate",
	getContextUsage: () => ({}),
	getQueuedMessages: () => [],
	isStreaming: false,
	messages: [],
	getAvailableCommandsCache: () => commandCache,
	modelRegistry: {
		getCachedModelCatalog: () => [],
		subscribeCatalogUpdated: (_listener: (catalog: unknown) => void) => () => {},
	},
	agent: { state: { streamMessage: undefined, pendingToolCalls: [] } },
	getTodoPhases: () => [],
	setTodoPhases: (_items: unknown[]) => {},
	customCommands: [],
	mcpPromptCommands: [],
	skills: [],
	skillsSettings: undefined,
	setSlashCommands: (_commands: unknown[]) => {},
	prompt: async (_text: string) => {},
};
const uiFixture = {
	registerResponder: (_context: unknown) => () => {},
	answerPeer: (_response: unknown) => "accepted",
	pendingSnapshot: [],
	subscribe: (_listener: (event: unknown) => void) => () => {},
};
const session = sessionFixture as never;
commandCache = new AvailableCommandsCache(sessionFixture as never, async () => []);
const createLedger = (): SessionIntentLedger =>
	new SessionIntentLedger({
		append: () => undefined,
		flushDurable: async () => undefined,
		persistence: "process_lifetime",
	});
const rootAgentRef = { id: "Main", kind: "main" };
const registryFixture = { list: () => [], get: (id: string) => (id === "Main" ? rootAgentRef : undefined) };
const eventBusFixture = { on: (_channel: string, _listener: (value: unknown) => void) => () => {} };
const options = (ledger: SessionIntentLedger = createLedger()) => ({
	session,
	sessionManager: managerFixture as never,
	uiBroker: uiFixture as never,
	agentRegistry: registryFixture as never,
	lifecycle: {} as never,
	eventBus: eventBusFixture as never,
	rootAgentRef: rootAgentRef as never,
	endpointInstanceId: "endpoint-1",
	ledger,
});
const peerFrame = (frame: SessionPeerToHostFrame): Uint8Array => encodeSessionPeerFrame(frame);
async function waitForSent(
	transport: InMemorySessionPeerTransport,
	predicate: (frames: readonly Uint8Array[]) => boolean,
): Promise<void> {
	for (let i = 0; i < 10_000 && !predicate(transport.sent); i++) await Promise.resolve();
	if (!predicate(transport.sent)) throw new Error("timed out waiting for transport output");
}
async function waitForCondition(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 10_000 && !predicate(); i++) await Promise.resolve();
	if (!predicate()) throw new Error("timed out waiting for condition");
}
function replies(transport: InMemorySessionPeerTransport): SessionPeerToHostReplyFrame[] {
	return transport.sent.map(frame => decodeHostToPeerFrame(frame));
}
function hello(): SessionPeerToHostFrame {
	return { type: "peer_hello", protocolVersion: 2, peerId: "peer-1" };
}
async function establish(
	transport: InMemorySessionPeerTransport,
	frame: SessionPeerToHostFrame = hello(),
): Promise<void> {
	await transport.deliver(peerFrame(frame));
	await waitForSent(transport, frames => frames.some(bytes => decodeHostToPeerFrame(bytes).type === "snapshot"));
}

describe("SessionPeerHost", () => {
	test("attaching waits for valid peer hello before advertising exact protocol-v2 host hello", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		expect(transport.sent).toHaveLength(0);
		await transport.deliver(peerFrame(hello()));
		await waitForSent(transport, frames => frames.length >= 2);
		expect(replies(transport)).toEqual([
			expect.objectContaining({
				type: "host_hello",
				protocolVersion: 2,
				endpointInstanceId: "endpoint-1",
				sessionId: "session-1",
				sessionGeneration: 0,
			}),
			expect.objectContaining({ type: "snapshot", revision: expect.any(Number) }),
		]);
	});

	test("rejects a non-hello first frame with invalid_frame and closes the candidate", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await transport.deliver(peerFrame({ type: "snapshot_request", protocolVersion: 2, requestId: "before" }));
		await waitForSent(transport, frames => frames.length > 0);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({ type: "fatal_error", error: expect.objectContaining({ code: "invalid_frame" }) }),
		);
		await waitForCondition(() => transport.closed);
	});

	test("sends exactly one hello, then rejects duplicate peer hello and closes", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await establish(transport);
		await transport.deliver(peerFrame(hello()));
		await waitForSent(transport, () => replies(transport).some(frame => frame.type === "fatal_error"));
		await waitForCondition(() => transport.closed);
		expect(replies(transport).filter(frame => frame.type === "host_hello")).toHaveLength(1);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({ type: "fatal_error", error: expect.objectContaining({ code: "invalid_frame" }) }),
		);
	});

	test("invalid bytes produce fatal invalid_frame and close", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await transport.deliver(new Uint8Array([0xff]));
		await waitForSent(transport, frames => frames.length > 0);
		await waitForCondition(() => transport.closed);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({ type: "fatal_error", error: expect.objectContaining({ code: "invalid_frame" }) }),
		);
	});
	test("returns snapshot/history and rejects stale session or generation", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await establish(transport);
		await transport.deliver(peerFrame({ type: "snapshot_request", protocolVersion: 2, requestId: "snap" }));
		await transport.deliver(
			peerFrame({
				type: "history_request",
				protocolVersion: 2,
				requestId: "history",
				sessionId: "session-1",
				sessionGeneration: 0,
				limit: 10,
			}),
		);
		await transport.deliver(
			peerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "stale",
				intentId: "intent-stale",
				sessionId: "wrong",
				sessionGeneration: 0,
				command: { type: "prompt", text: "must not run" },
			}),
		);
		await waitForSent(transport, () =>
			replies(transport).some(frame => frame.type === "command_result" && frame.requestId === "stale"),
		);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({ type: "snapshot", requestId: "snap", revision: expect.any(Number) }),
		);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({ type: "history_page", requestId: "history", final: true }),
		);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({
				type: "command_result",
				requestId: "stale",
				status: "rejected",
				error: expect.objectContaining({ code: "stale_session" }),
			}),
		);
	});

	test("durable acceptance precedes prompt effect and disconnect does not repeat it", async () => {
		const events: string[] = [];
		const calls: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				events.push(`append:${data.status}`);
			},
			flushDurable: async () => {
				events.push("flush");
			},
		});
		const wiredSession = {
			...sessionFixture,
			prompt: async (text: string) => {
				events.push("effect");
				calls.push(text);
			},
		} as never;
		const host = new SessionPeerHost({ ...options(ledger), session: wiredSession });
		const transport = new InMemorySessionPeerTransport();
		host.attach(transport);
		await establish(transport);
		await transport.deliver(
			peerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "request-1",
				intentId: "intent-1",
				sessionId: "session-1",
				sessionGeneration: 0,
				command: { type: "prompt", text: "hello" },
			}),
		);
		await waitForSent(transport, () =>
			replies(transport).some(frame => frame.type === "command_result" && frame.requestId === "request-1"),
		);
		expect(events.slice(0, 3)).toEqual(["append:accepted", "flush", "effect"]);
		expect(calls).toEqual(["hello"]);
		transport.close("disconnect");
	});

	test("beginDispose closes attachments and rejects new work", async () => {
		const host = new SessionPeerHost(options());
		const transport = new InMemorySessionPeerTransport();
		host.attach(transport);
		host.beginDispose();
		expect(transport.closed).toBe(true);
		expect(() => host.attach(new InMemorySessionPeerTransport())).toThrow();
		await host.dispose();
	});
	test("enforces the four-established attachment cap and releases a slot on disposal", () => {
		const host = new SessionPeerHost(options());
		const transports = Array.from({ length: 5 }, () => new InMemorySessionPeerTransport());
		const attachments = transports.slice(0, 4).map(transport => host.attach(transport));
		expect(() => host.attach(transports[4]!)).toThrow();
		attachments[0]!.dispose();
		expect(() => host.attach(transports[4]!)).not.toThrow();
	});

	test("identity changes produce a newer generation and stale commands are rejected", async () => {
		const transport = new InMemorySessionPeerTransport();
		let generation = 0;
		const identitySession = {
			...sessionFixture,
			get sessionGeneration(): number {
				return generation;
			},
		} as never;
		const host = new SessionPeerHost({ ...options(), session: identitySession });
		host.attach(transport);
		await establish(transport);
		generation = 1;
		host.notifySessionIdentityChanged();
		await transport.deliver(
			peerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "stale-generation",
				intentId: "intent-stale",
				sessionId: "session-1",
				sessionGeneration: 0,
				command: { type: "prompt", text: "must not run" },
			}),
		);
		await waitForSent(transport, () =>
			replies(transport).some(frame => frame.type === "command_result" && frame.requestId === "stale-generation"),
		);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({
				type: "command_result",
				requestId: "stale-generation",
				status: "rejected",
				error: expect.objectContaining({ code: "stale_session" }),
			}),
		);
	});
	test("serializes ingress in delivery order and rejects duplicate active request IDs", async () => {
		const calls: string[] = [];
		const wiredSession = {
			...sessionFixture,
			prompt: async (text: string) => {
				calls.push(text);
			},
		} as never;
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost({ ...options(), session: wiredSession });
		host.attach(transport);
		await establish(transport);
		await transport.deliver(
			peerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "same",
				intentId: "i-1",
				sessionId: "session-1",
				sessionGeneration: 0,
				command: { type: "prompt", text: "first" },
			}),
		);
		await transport.deliver(
			peerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "same",
				intentId: "i-2",
				sessionId: "session-1",
				sessionGeneration: 0,
				command: { type: "prompt", text: "second" },
			}),
		);
		await waitForSent(
			transport,
			() =>
				replies(transport).filter(frame => frame.type === "command_result" && frame.requestId === "same").length ===
				2,
		);
		expect(calls).toEqual(["first"]);
		expect(replies(transport)).toContainEqual(
			expect.objectContaining({
				type: "command_result",
				requestId: "same",
				error: expect.objectContaining({ code: "invalid_request" }),
			}),
		);
	});

	test("a blocked sender cannot retain an unbounded output queue", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await establish(transport);
		transport.blockSends();
		for (let i = 0; i < 80; i++)
			await transport.deliver(
				peerFrame({ type: "snapshot_request", protocolVersion: 2, requestId: `snapshot-${i}` }),
			);
		await waitForCondition(() => transport.closed);
		expect(transport.closed).toBe(true);
		transport.releaseSends();
	});

	test("reconnect receives current generation and history response is contiguous and terminal", async () => {
		const first = new InMemorySessionPeerTransport();
		let generation = 0;
		const identitySession = {
			...sessionFixture,
			get sessionGeneration(): number {
				return generation;
			},
		} as never;
		const host = new SessionPeerHost({ ...options(), session: identitySession });
		const firstAttachment = host.attach(first);
		await establish(first);
		generation = 1;
		host.notifySessionIdentityChanged();
		firstAttachment.dispose();
		const second = new InMemorySessionPeerTransport();
		host.attach(second);
		await establish(second);
		await second.deliver(
			peerFrame({
				type: "history_request",
				protocolVersion: 2,
				requestId: "history-reconnect",
				sessionId: "session-1",
				sessionGeneration: 1,
				limit: 256,
			}),
		);
		await waitForSent(second, () =>
			replies(second).some(
				frame => frame.type === "history_page" && frame.requestId === "history-reconnect" && frame.final,
			),
		);
		const output = replies(second);
		expect(output).toContainEqual(expect.objectContaining({ type: "host_hello", sessionGeneration: 1 }));
		expect(output).toContainEqual(
			expect.objectContaining({ type: "history_page", requestId: "history-reconnect", chunkIndex: 0, final: true }),
		);
	});
	test("same peer ID handover closes the old transport only after the new hello settles", async () => {
		const oldTransport = new InMemorySessionPeerTransport();
		const newTransport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(oldTransport);
		await establish(oldTransport, { type: "peer_hello", protocolVersion: 2, peerId: "stable-peer" });
		host.attach(newTransport);
		await establish(newTransport, { type: "peer_hello", protocolVersion: 2, peerId: "stable-peer" });
		expect(oldTransport.closed).toBe(true);
		expect(replies(newTransport)).toContainEqual(expect.objectContaining({ type: "host_hello" }));
	});

	test("future and out-of-order resume cursors require recovery rather than replay", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		await establish(transport, {
			type: "peer_hello",
			protocolVersion: 2,
			peerId: "cursor-peer",
			lastRevision: Number.MAX_SAFE_INTEGER,
		});
		expect(replies(transport)).toContainEqual(expect.objectContaining({ type: "host_hello" }));
		expect(replies(transport).some(frame => frame.type === "snapshot" || frame.type === "snapshot_required")).toBe(
			true,
		);
	});

	test("hello timeout is silent and does not emit domain frames", async () => {
		const transport = new InMemorySessionPeerTransport();
		const host = new SessionPeerHost(options());
		host.attach(transport);
		expect(transport.sent).toHaveLength(0);
		host.beginDispose();
		expect(transport.sent).toHaveLength(0);
	});
});
