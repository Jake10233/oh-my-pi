import { describe, expect, test } from "bun:test";
import {
	projectSessionHistory,
	projectSessionPeerEvent,
	projectSessionSnapshot,
	SessionPeerProjectionError,
} from "../src/session/session-peer-projection";
import { encodeSessionPeerFrame, SESSION_PEER_MAX_SNAPSHOT_BYTES } from "../src/session/session-peer-protocol";

const entry = (id: string, text: string): Record<string, unknown> => ({
	type: "message",
	id,
	parentId: null,
	timestamp: Date.now(),
	message: { role: "user", content: text },
});
function fixture(entries = [entry("e3", "new"), entry("e2", "old")]) {
	let active = [...entries].reverse();
	let leaf = active.at(-1)?.id ?? null;
	const manager = {
		getSessionId: () => "session",
		getSessionFile: () => "/tmp/session.jsonl",
		getCwd: () => "/tmp",
		getSessionName: () => undefined,
		getHeader: () => ({ type: "session", id: "session" }),
		getSessionIdentityDescriptor: () => ({ sessionId: "session", path: "/tmp/session.jsonl", leafId: leaf }),
		getActiveBranchPage: ({ beforeEntryId, limit }: { beforeEntryId?: string; limit: number }) => {
			const end = beforeEntryId === undefined ? active.length : active.findIndex(item => item.id === beforeEntryId);
			if (end < 0) throw new Error("invalid active-branch cursor");
			const start = Math.max(0, end - limit);
			const page = active.slice(start, end);
			const nextBeforeEntryId = start > 0 ? page[0]?.id : undefined;
			return {
				entries: page,
				nextBeforeEntryId,
				truncated: nextBeforeEntryId !== undefined,
				visitCapTruncated: false,
				leafId: leaf,
			};
		},
		getEntries: () => {
			throw new Error("unbounded getEntries called");
		},
		buildSessionContext: () => {
			throw new Error("buildSessionContext called");
		},
		append: (next: typeof entries) => {
			active = [...next].reverse();
			leaf = active.at(-1)?.id ?? null;
		},
		setLeaf: (next: string) => {
			active = [entry(next, next)];
			leaf = next;
		},
	};
	const session = {
		isStreaming: false,
		isAborting: false,
		isCompacting: false,
		queuedMessageCount: 0,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "all",
		thinkingLevel: "off",
		model: { id: "m", provider: "test", name: "Test", contextWindow: 1024, maxTokens: 128, reasoning: false },
		getContextUsage: () => undefined,
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
	};
	return { manager, session };
}

describe("Session peer bounded projection", () => {
	test("keeps pending UI and identity while lower-priority data is giant", () => {
		const { manager, session } = fixture([entry("e", "x".repeat(9 * 1024 * 1024))]);
		const snapshot = projectSessionSnapshot({
			endpointInstanceId: "endpoint",
			revision: 4,
			sessionGeneration: 1,
			session: session as never,
			manager: manager as never,
			pendingUiRequests: [
				{
					request: {
						id: "approval",
						method: "confirm",
						originSessionId: "session",
						generation: 1,
						deadline: Date.now() + 1000,
						payload: { method: "confirm", prompt: "approve" },
					},
				},
			],
			modelCatalog: ["x".repeat(4 * 1024 * 1024)],
			commandCatalog: ["y".repeat(2 * 1024 * 1024)],
		});
		expect(snapshot.pendingUiRequests).toHaveLength(1);
		expect(snapshot.pendingUiRequests).toMatchObject([{ request: { id: "approval" } }]);
	});
	test("truncates a giant entry without exceeding the exact snapshot bound", () => {
		const { manager, session } = fixture([entry("giant", "z".repeat(20 * 1024 * 1024))]);
		const snapshot = projectSessionSnapshot({
			endpointInstanceId: "e",
			revision: 1,
			sessionGeneration: 1,
			session: session as never,
			manager: manager as never,
		});
		expect(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength).toBeLessThanOrEqual(
			SESSION_PEER_MAX_SNAPSHOT_BYTES,
		);
		expect(JSON.stringify(snapshot)).toContain("truncated");
	});
	test("sanitizes cyclic, throwing, bigint, and non-finite events within the event bound", () => {
		const value: Record<string, unknown> = { type: "state", count: 1n, bad: Number.NaN };
		value.self = value;
		Object.defineProperty(value, "throws", {
			enumerable: true,
			get: () => {
				throw new Error("boom");
			},
		});
		const projected = projectSessionPeerEvent(value);
		expect(new TextEncoder().encode(JSON.stringify(projected)).byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
		expect(projected.type).toBe("state");
		expect(projected.self).toMatchObject({ truncated: true });
	});
	test("caps history and emits a typed marker for one oversized entry", () => {
		const state = fixture([entry("huge", "x".repeat(8 * 1024 * 1024))]);
		const page = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 1,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 1,
		});
		expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
		expect(page.entries[0]).toMatchObject({ id: "huge", truncated: true });
	});
	test("returns newest pages without gaps when descendants append", () => {
		const state = fixture([entry("e3", "three"), entry("e2", "two"), entry("e1", "one")]);
		const first = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 1,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 2,
		});
		expect(first.entries.map(item => item.id)).toEqual(["e2", "e3"]);
		state.manager.append([entry("e4", "four"), entry("e3", "three"), entry("e2", "two"), entry("e1", "one")]);
		const second = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 2,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			cursor: first.cursor,
			limit: 2,
		});
		expect(second.entries.map(item => item.id)).toEqual(["e1"]);
	});
	test("rejects malformed, stale, and divergent cursors", () => {
		const state = fixture([entry("e2", "two"), entry("e1", "one")]);
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 1,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: "bad",
				limit: 2,
			}),
		).toThrow(SessionPeerProjectionError);
		const first = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 1,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 1,
		});
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "other",
				revision: 1,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: first.cursor,
				limit: 1,
			}),
		).toThrow(/another session/);
		state.manager.setLeaf("rewound");
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 2,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: first.cursor,
				limit: 1,
			}),
		).toThrow(/diverged/);
	});
	test("rejects future revisions and non-member cursor anchors", () => {
		const state = fixture([entry("e2", "two"), entry("e1", "one")]);
		const first = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 4,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 1,
		});
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 1,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: first.cursor,
				limit: 1,
			}),
		).toThrow(/future/);
		const decoded = JSON.parse(Buffer.from(first.cursor!, "base64url").toString("utf8")) as Record<string, unknown>;
		decoded.beforeEntryId = "missing";
		const unknown = Buffer.from(JSON.stringify(decoded)).toString("base64url");
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 4,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: unknown,
				limit: 1,
			}),
		).toThrow();
	});
	test("rejects cursor generation and endpoint mismatches as stale session", () => {
		const state = fixture([entry("e2", "two"), entry("e1", "one")]);
		const first = projectSessionHistory({
			endpointInstanceId: "endpoint",
			revision: 3,
			sessionGeneration: 2,
			sessionId: "session",
			manager: state.manager as never,
			limit: 1,
		});
		const decoded = JSON.parse(Buffer.from(first.cursor!, "base64url").toString("utf8")) as Record<string, unknown>;
		decoded.sessionGeneration = 1;
		const generationCursor = Buffer.from(JSON.stringify(decoded)).toString("base64url");
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "endpoint",
				revision: 3,
				sessionGeneration: 2,
				sessionId: "session",
				manager: state.manager as never,
				cursor: generationCursor,
				limit: 1,
			}),
		).toThrow(/another session/);
		decoded.sessionGeneration = 2;
		decoded.endpointInstanceId = "other";
		const endpointCursor = Buffer.from(JSON.stringify(decoded)).toString("base64url");
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "endpoint",
				revision: 3,
				sessionGeneration: 2,
				sessionId: "session",
				manager: state.manager as never,
				cursor: endpointCursor,
				limit: 1,
			}),
		).toThrow(/another session/);
	});
	test("rejects oversized and invalidly encoded cursors", () => {
		const state = fixture([entry("e2", "two"), entry("e1", "one")]);
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 1,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: "a".repeat(9000),
				limit: 1,
			}),
		).toThrow(/malformed/);
		expect(() =>
			projectSessionHistory({
				endpointInstanceId: "e",
				revision: 1,
				sessionGeneration: 1,
				sessionId: "session",
				manager: state.manager as never,
				cursor: "%%%%",
				limit: 1,
			}),
		).toThrow(/malformed/);
	});
	test("survives hostile getters and preserves truncated key collisions", () => {
		const value: Record<string, unknown> = { type: "event" };
		Object.defineProperty(value, `${"a".repeat(5000)}-one`, { enumerable: true, get: () => 1 });
		Object.defineProperty(value, `${"a".repeat(5000)}-two`, { enumerable: true, get: () => 2 });
		Object.defineProperty(value, "throws", {
			enumerable: true,
			get: () => {
				throw new Error("hostile");
			},
		});
		const projected = projectSessionPeerEvent(value);
		expect(projected.type).toBe("event");
		expect(Object.keys(projected).length).toBeGreaterThan(1);
	});
	test("caps shared-object traversal without throwing", () => {
		const shared: Record<string, unknown> = { value: "x" };
		const value = { type: "shared", items: Array.from({ length: 9000 }, () => shared) };
		const projected = projectSessionPeerEvent(value);
		expect(projected.type).toBe("shared");
		expect(JSON.stringify(projected)).toContain("visit_cap");
	});
	test("retains admitted pending UI under bounded aggregate accounting", () => {
		const state = fixture([entry("small", "ok")]);
		const requests = Array.from({ length: 64 }, (_, index) => ({
			request: {
				id: `ui-${index}`,
				method: "confirm",
				originSessionId: "session",
				generation: 1,
				payload: "approve".repeat(1000),
			},
		}));
		const snapshot = projectSessionSnapshot({
			endpointInstanceId: "endpoint",
			revision: 1,
			sessionGeneration: 1,
			session: state.session as never,
			manager: state.manager as never,
			pendingUiRequests: requests,
		});
		expect(snapshot.pendingUiRequests).toHaveLength(64);
		expect(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength).toBeLessThanOrEqual(
			SESSION_PEER_MAX_SNAPSHOT_BYTES,
		);
	});
	test("degrades optional snapshot fields in priority order while retaining identity and UI", () => {
		const state = fixture([entry("huge", "h".repeat(20 * 1024 * 1024))]);
		const snapshot = projectSessionSnapshot({
			endpointInstanceId: "endpoint",
			revision: 3,
			sessionGeneration: 1,
			session: state.session as never,
			manager: state.manager as never,
			pendingUiRequests: [
				{ request: { id: "ui", method: "confirm", originSessionId: "session", generation: 1, payload: "approve" } },
			],
			modelCatalog: ["m".repeat(4 * 1024 * 1024)],
			commandCatalog: ["c".repeat(2 * 1024 * 1024)],
			subagents: ["s".repeat(2 * 1024 * 1024)],
			intentSummaries: ["i".repeat(2 * 1024 * 1024)],
		});
		expect(snapshot.sessionId).toBe("session");
		expect(snapshot.pendingUiRequests).toHaveLength(1);
		expect(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength).toBeLessThanOrEqual(
			SESSION_PEER_MAX_SNAPSHOT_BYTES,
		);
	});
	test("excludes durable session-peer intent markers from history", () => {
		const state = fixture([
			{ ...entry("intent", "secret"), customType: "session-peer-intent" },
			entry("visible", "visible"),
		]);
		const page = projectSessionHistory({
			endpointInstanceId: "e",
			revision: 1,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 2,
		});
		expect(page.entries.map(item => item.id)).toEqual(["visible"]);
	});
	test("fits the projected snapshot inside the wrapped protocol frame", () => {
		const { manager, session } = fixture([entry("giant", "x".repeat(20 * 1024 * 1024))]);
		const snapshot = projectSessionSnapshot({
			endpointInstanceId: "endpoint",
			revision: 1,
			sessionGeneration: 1,
			session: session as never,
			manager: manager as never,
			modelCatalog: ["m".repeat(4 * 1024 * 1024)],
			commandCatalog: ["c".repeat(2 * 1024 * 1024)],
		});
		const frame = encodeSessionPeerFrame({ type: "snapshot", protocolVersion: 2, revision: 1, snapshot });
		expect(frame.byteLength).toBeLessThanOrEqual(SESSION_PEER_MAX_SNAPSHOT_BYTES);
	});
	test("fits history page envelope inside the 4MiB host frame bound", () => {
		const state = fixture(Array.from({ length: 256 }, (_, index) => entry(`e${index}`, "history".repeat(1000))));
		const page = projectSessionHistory({
			endpointInstanceId: "endpoint",
			revision: 1,
			sessionGeneration: 1,
			sessionId: "session",
			manager: state.manager as never,
			limit: 256,
		});
		const frame = encodeSessionPeerFrame({
			type: "history_page",
			protocolVersion: 2,
			requestId: "r".repeat(256),
			chunkIndex: 0,
			final: page.final,
			entries: page.entries,
			...(page.cursor ? { cursor: page.cursor } : {}),
		});
		expect(frame.byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
	});
});
