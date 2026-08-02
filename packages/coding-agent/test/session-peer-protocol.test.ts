import { describe, expect, test } from "bun:test";
import {
	decodeHostToPeerFrame,
	decodePeerToHostFrame,
	encodeLengthPrefixedSessionPeerFrame,
	encodeSessionPeerFrame,
	SESSION_PEER_MAX_FRAME_BYTES,
	SESSION_PEER_MAX_HOST_FRAME_BYTES,
	SESSION_PEER_MAX_SNAPSHOT_BYTES,
	SESSION_PEER_PROTOCOL_VERSION,
	type SessionPeerFrame,
	SessionPeerStreamReassembler,
	type SessionPeerToHostFrame,
} from "../src/session/session-peer-protocol";

const hello = (extra: Record<string, unknown> = {}): SessionPeerToHostFrame => ({
	type: "peer_hello",
	protocolVersion: SESSION_PEER_PROTOCOL_VERSION,
	peerId: "peer-1",
	...extra,
});
const raw = (value: string): Uint8Array => new TextEncoder().encode(value);
const rejects = (value: Uint8Array): void => expect(() => decodePeerToHostFrame(value)).toThrow();

describe("SessionPeer protocol v2 codecs", () => {
	test("round-trips exact hello and rejects direction mismatch", () => {
		const frame = encodeSessionPeerFrame(hello());
		expect(decodePeerToHostFrame(frame)).toEqual(hello());
		expect(() => decodeHostToPeerFrame(frame)).toThrow();
		expect(decodePeerToHostFrame(raw('{"type":"peer_hello","protocolVersion":2,"peerId":"p"}')).protocolVersion).toBe(
			2,
		);
	});
	test("rejects malformed UTF-8, malformed JSON, unknown fields, and duplicate escaped keys", () => {
		rejects(new Uint8Array([0xff, 0xfe]));
		rejects(raw('{"type":"peer_hello","protocolVersion":2,"peerId":"p"'));
		rejects(raw('{"type":"peer_hello","protocolVersion":2,"peerId":"p","extra":1}'));
		rejects(
			raw(
				'{"type":"peer_hello","protocolVersion":2,"peerId":"p","\\u0065ndpointInstanceId":"a","endpointInstanceId":"b"}',
			),
		);
	});
	test("enforces protocol, numeric, and identifier boundaries", () => {
		rejects(raw('{"type":"peer_hello","protocolVersion":1,"peerId":"p"}'));
		rejects(raw('{"type":"peer_hello","protocolVersion":2,"peerId":"p","lastRevision":1.5}'));
		rejects(raw('{"type":"peer_hello","protocolVersion":2,"peerId":"p","lastRevision":"1"}'));
		rejects(raw(`{"type":"peer_hello","protocolVersion":2,"peerId":"${"x".repeat(257)}"}`));
	});
	test("accepts valid surrogate pairs and rejects lone surrogates", () => {
		const prefix =
			'{"type":"command","protocolVersion":2,"requestId":"r","sessionId":"s","sessionGeneration":0,"intentId":"i","command":{"type":"prompt","text":"';
		expect(decodePeerToHostFrame(raw(`${prefix}\\uD83D\\uDE00"}}`)).type).toBe("command");
		rejects(raw(`${prefix}\\uD83D"}}`));
	});
	test("rejects nesting and token overflows before JSON parsing", () => {
		rejects(raw(`${"{".repeat(65)}"type":"peer_hello","protocolVersion":2,"peerId":"p"${"}".repeat(65)}`));
		rejects(raw(`{"type":"peer_hello","protocolVersion":2,"peerId":"p","x":[${"0,".repeat(250_001)}0]}`));
	});
	test("requires intent IDs for mutation commands while reads remain request-scoped", () => {
		const mutation = JSON.stringify({
			type: "command",
			protocolVersion: 2,
			requestId: "r",
			sessionId: "s",
			sessionGeneration: 0,
			command: { type: "prompt", text: "hello" },
		});
		rejects(raw(mutation));
		const read = raw(
			JSON.stringify({
				type: "command",
				protocolVersion: 2,
				requestId: "r",
				sessionId: "s",
				sessionGeneration: 0,
				command: { type: "get_state" },
			}),
		);
		expect(decodePeerToHostFrame(read).type).toBe("command");
		expect(() =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "read-intent",
				sessionId: "s",
				sessionGeneration: 0,
				intentId: "forbidden",
				command: { type: "get_state" },
			} as never),
		).toThrow();
	});
	test("applies host and snapshot encoded budgets", () => {
		const host = {
			type: "events",
			protocolVersion: 2 as const,
			fromRevision: 0,
			toRevision: 0,
			events: [{ text: "x".repeat(SESSION_PEER_MAX_HOST_FRAME_BYTES) }],
		} as const;
		expect(() => encodeSessionPeerFrame(host)).toThrow();
		const snapshot = {
			type: "snapshot",
			protocolVersion: 2 as const,
			revision: 0,
			snapshot: { text: "x".repeat(SESSION_PEER_MAX_SNAPSHOT_BYTES) },
		} as const;
		expect(() => encodeSessionPeerFrame(snapshot)).toThrow();
	});
	test("length prefix rejects zero and oversized lengths before body allocation", () => {
		expect(() => new SessionPeerStreamReassembler().push(new Uint8Array([0, 0, 0, 0]))).toThrow();
		const bytes = new Uint8Array(4);
		new DataView(bytes.buffer).setUint32(0, SESSION_PEER_MAX_FRAME_BYTES + 1);
		expect(() => new SessionPeerStreamReassembler().push(bytes)).toThrow();
	});
	test("reassembles fragmented and coalesced frames with immutable complete delivery", () => {
		const a = encodeLengthPrefixedSessionPeerFrame(raw("one"));
		const b = encodeLengthPrefixedSessionPeerFrame(raw("two"));
		const all = new Uint8Array(a.length + b.length);
		all.set(a);
		all.set(b, a.length);
		const r = new SessionPeerStreamReassembler();
		expect(r.push(all.subarray(0, 2))).toHaveLength(0);
		const delivered = r.push(all.subarray(2));
		expect(delivered.map(x => new TextDecoder().decode(x))).toEqual(["one", "two"]);
		expect(delivered[0]).not.toBe(delivered[1]);
		delivered[0]![0] = 0x58;
		expect(new TextDecoder().decode(delivered[1]!)).toBe("two");
		r.reset();
	});
	test("rejects lone surrogates during encode and enforces generic 24 MiB decode cap", () => {
		expect(() =>
			encodeSessionPeerFrame({
				type: "peer_hello",
				protocolVersion: 2,
				peerId: "peer-1",
				endpointInstanceId: "\ud800",
			}),
		).toThrow();
		expect(() => decodePeerToHostFrame(new Uint8Array(SESSION_PEER_MAX_FRAME_BYTES + 1))).toThrow();
	});
	test("validates every command shape and media/collection caps", () => {
		const commands = [
			{ type: "prompt", text: "p" },
			{ type: "steer", text: "s" },
			{ type: "follow_up", text: "f" },
			{ type: "abort_and_prompt", text: "a" },
			{ type: "abort" },
			{ type: "get_state" },
			{ type: "get_snapshot" },
			{ type: "get_available_commands" },
			{ type: "get_model_catalog" },
			{ type: "get_todos" },
			{ type: "get_subagents" },
			{ type: "new_session" },
			{ type: "handoff" },
			{ type: "get_history", limit: 1 },
			{ type: "get_intent_status", originSessionId: "s", intentId: "i" },
			{ type: "set_model", provider: "p", modelId: "m" },
			{ type: "cycle_model", direction: "next" },
			{ type: "set_thinking", level: "high" },
			{ type: "compact" },
			{ type: "set_session_name", name: "n" },
			{ type: "switch_session", sessionPath: "/tmp/s" },
			{ type: "branch", entryId: "e" },
			{ type: "invoke_command", commandCatalogId: "c", commandId: "i", arguments: "" },
			{ type: "set_steering_mode", mode: "all" },
			{ type: "set_follow_up_mode", mode: "one-at-a-time" },
			{ type: "set_interrupt_mode", mode: "wait" },
			{ type: "set_todos", todos: [] },
			{ type: "subagent_transcript", agentId: "a", limit: 1 },
			{ type: "chat_subagent", agentId: "a", text: "x" },
			{ type: "kill_subagent", agentId: "a" },
			{ type: "revive_subagent", agentId: "a" },
		] as const;
		for (const command of commands) {
			const isRead = [
				"get_state",
				"get_snapshot",
				"get_available_commands",
				"get_model_catalog",
				"get_todos",
				"get_subagents",
				"get_history",
				"get_intent_status",
				"subagent_transcript",
			].includes(command.type);
			const frame = {
				type: "command",
				protocolVersion: 2 as const,
				requestId: `r-${command.type}`,
				sessionId: "s",
				sessionGeneration: 0,
				...(isRead ? {} : { intentId: `i-${command.type}` }),
				command,
			} as SessionPeerFrame;
			expect(decodePeerToHostFrame(encodeSessionPeerFrame(frame)).type).toBe("command");
		}
		const media = Array.from({ length: 17 }, () => ({ mediaType: "image/png", data: "AAAA" }));
		expect(() =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "media",
				sessionId: "s",
				sessionGeneration: 0,
				intentId: "i",
				command: { type: "prompt", text: "x", media },
			}),
		).toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "unknown",
				sessionId: "s",
				sessionGeneration: 0,
				command: { type: "bogus" } as never,
			}),
		).toThrow();
	});
	test("round-trips representative host frame union and correlation identifiers", () => {
		const frames = [
			{
				type: "host_hello",
				protocolVersion: 2 as const,
				endpointInstanceId: "e",
				sessionId: "s",
				sessionGeneration: 0,
				capabilities: { commands: ["prompt"] },
			},
			{ type: "snapshot", protocolVersion: 2 as const, requestId: "r", revision: 0, snapshot: {} },
			{ type: "events", protocolVersion: 2 as const, fromRevision: 1, toRevision: 1, events: [{}] },
			{ type: "history_page", protocolVersion: 2 as const, requestId: "r", chunkIndex: 0, final: true, entries: [] },
			{
				type: "command_result",
				protocolVersion: 2 as const,
				requestId: "r",
				status: "applied" as const,
				revision: 1,
			},
			{
				type: "ui_request",
				protocolVersion: 2 as const,
				requestId: "r",
				sessionId: "s",
				sessionGeneration: 0,
				method: "confirm",
				value: { title: "Confirm", message: "Proceed?" },
			},
			{ type: "ui_response_result", protocolVersion: 2 as const, responseId: "r", status: "accepted" as const },
			{ type: "ui_request_end", protocolVersion: 2 as const, requestId: "r", reason: "accepted" },
			{ type: "snapshot_required", protocolVersion: 2 as const, revision: 1 },
			{
				type: "fatal_error",
				protocolVersion: 2 as const,
				error: { code: "invalid_frame" as const, message: "invalid" },
			},
		] as const;
		for (const frame of frames) expect(decodeHostToPeerFrame(encodeSessionPeerFrame(frame)).type).toBe(frame.type);
	});
	test("requires closed todo task status values", () => {
		const frame = (status: unknown): Uint8Array =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "todos",
				sessionId: "s",
				sessionGeneration: 0,
				intentId: "todos-intent",
				command: { type: "set_todos", todos: [{ name: "phase", tasks: [{ content: "task", status }] }] },
			} as never);
		expect(() => frame(undefined)).toThrow();
		expect(() => frame("working")).toThrow();
		expect(() => frame("in_progress")).not.toThrow();
	});
	test("rejects missing required fields, extra nested fields, invalid limits, and UI correlation shapes", () => {
		expect(() => decodePeerToHostFrame(raw('{"type":"snapshot_request","protocolVersion":2}'))).toThrow();
		expect(() =>
			decodePeerToHostFrame(
				raw(
					'{"type":"history_request","protocolVersion":2,"requestId":"r","sessionId":"s","sessionGeneration":0,"limit":0}',
				),
			),
		).toThrow();
		expect(() =>
			decodePeerToHostFrame(
				raw(
					'{"type":"command","protocolVersion":2,"requestId":"r","sessionId":"s","sessionGeneration":0,"intentId":"i","command":{"type":"prompt","text":"x","extra":1}}',
				),
			),
		).toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw(
					'{"type":"ui_request","protocolVersion":2,"requestId":"r","sessionId":"s","sessionGeneration":0,"method":"confirm"}',
				),
			),
		).toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw('{"type":"command_result","protocolVersion":2,"requestId":"r","status":"wat","revision":0}'),
			),
		).toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw('{"type":"ui_response_result","protocolVersion":2,"responseId":"r","status":"accepted","extra":true}'),
			),
		).toThrow();
	});
	test("enforces text, ID, host array, and media byte ceilings", () => {
		expect(() =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "text",
				sessionId: "s",
				sessionGeneration: 0,
				intentId: "text-i",
				command: { type: "prompt", text: "x".repeat(1_048_577) },
			} as never),
		).toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				type: "snapshot_request",
				protocolVersion: 2,
				requestId: "é",
			} as never),
		).toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				type: "events",
				protocolVersion: 2,
				fromRevision: 0,
				toRevision: 4096,
				events: Array.from({ length: 4097 }, () => ({})),
			} as never),
		).toThrow();
		const tooMuchMedia = [{ mediaType: "image/png", data: "A".repeat(20 * 1024 * 1024 + 4) }];
		expect(() =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: "media-bytes",
				sessionId: "s",
				sessionGeneration: 0,
				intentId: "media-i",
				command: { type: "prompt", text: "x", media: tooMuchMedia },
			} as never),
		).toThrow();
	});
	test("rejects structural family omissions, extras, enums, and impossible ranges", () => {
		const invalid = [
			'{"type":"host_hello","protocolVersion":2,"endpointInstanceId":"e","sessionId":"s","sessionGeneration":0}',
			'{"type":"snapshot","protocolVersion":2,"revision":0,"snapshot":[]}',
			'{"type":"events","protocolVersion":2,"fromRevision":2,"toRevision":1,"events":[]}',
			'{"type":"history_page","protocolVersion":2,"requestId":"r","chunkIndex":0,"final":"yes","entries":[]}',
			'{"type":"command_result","protocolVersion":2,"requestId":"r","status":"applied","revision":0,"error":{"code":"wat","message":"x"}}',
			'{"type":"ui_request","protocolVersion":2,"requestId":"r","sessionId":"s","sessionGeneration":0,"method":"confirm","value":true,"extra":1}',
			'{"type":"ui_response_result","protocolVersion":2,"responseId":"r","status":"maybe"}',
			'{"type":"ui_request_end","protocolVersion":2,"requestId":"r","reason":1}',
			'{"type":"snapshot_required","protocolVersion":2,"revision":-1}',
			'{"type":"fatal_error","protocolVersion":2,"error":{"code":"invalid_frame"}}',
		];
		for (const frame of invalid) expect(() => decodeHostToPeerFrame(raw(frame))).toThrow();
	});
	test("rejects non-finite nested values and non-conversation error metadata", () => {
		expect(() =>
			encodeSessionPeerFrame({
				type: "snapshot",
				protocolVersion: 2,
				revision: 0,
				snapshot: { usage: Infinity },
			} as never),
		).toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				type: "ui_request",
				protocolVersion: 2,
				requestId: "r",
				sessionId: "s",
				sessionGeneration: 0,
				method: "confirm",
				value: NaN,
			} as never),
		).toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw(
					'{"type":"fatal_error","protocolVersion":2,"error":{"code":"invalid_frame","message":"x","sessionPath":"/tmp"}}',
				),
			),
		).toThrow();
	});
	test("stale catalog errors carry a bounded catalog ID outside message text", () => {
		expect(() =>
			decodeHostToPeerFrame(
				raw(
					'{"type":"fatal_error","protocolVersion":2,"error":{"code":"stale_catalog","message":"refresh","commandCatalogId":"catalog-2"}}',
				),
			),
		).not.toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw('{"type":"fatal_error","protocolVersion":2,"error":{"code":"stale_catalog","message":"refresh"}}'),
			),
		).toThrow();
		expect(() =>
			decodeHostToPeerFrame(
				raw(
					'{"type":"fatal_error","protocolVersion":2,"error":{"code":"invalid_frame","message":"x","commandCatalogId":"catalog-2"}}',
				),
			),
		).toThrow();
	});
	test("accepts strict askDialog chat and submit response values", () => {
		const base = {
			type: "ui_response" as const,
			protocolVersion: 2 as const,
			responseId: "response",
			sessionId: "s",
			sessionGeneration: 0,
			pendingRequestId: "request",
		};
		expect(() => encodeSessionPeerFrame({ ...base, value: { kind: "chat" } })).not.toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				...base,
				value: {
					kind: "submit",
					results: [{ id: "q", question: "Question", options: ["A"], multi: false, selectedOptions: ["A"] }],
				},
			}),
		).not.toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				...base,
				value: {
					kind: "submit",
					results: [
						{ id: "q", question: "Question", options: [], multi: false, selectedOptions: [], unexpected: true },
					],
				},
			} as never),
		).toThrow();
	});
	test("round-trips history truncation projection", () => {
		expect(() =>
			encodeSessionPeerFrame({
				type: "history_page",
				protocolVersion: 2,
				requestId: "history",
				chunkIndex: 0,
				final: true,
				entries: [],
				truncated: true,
			}),
		).not.toThrow();
		expect(() =>
			encodeSessionPeerFrame({
				type: "history_page",
				protocolVersion: 2,
				requestId: "history",
				chunkIndex: 0,
				final: true,
				entries: [],
				truncated: "yes",
			} as never),
		).toThrow();
	});
});
