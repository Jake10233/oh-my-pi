import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	SESSION_PEER_UI_CAPS,
	SessionPeerUiBroker,
	type SessionPeerUiRequest,
	type SessionPeerUiResponder,
	type SessionPeerUiResponse,
} from "../src/session/session-peer-ui";

type TestBroker = SessionPeerUiBroker & {
	hardAbort?: () => void;
};

const request = (method: string, payload: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) =>
	({
		method,
		payload,
		...envelope,
	}) as unknown as Omit<SessionPeerUiRequest, "id" | "originSessionId" | "generation">;

let responseSequence = 0;

const response = (requestId: string, value: unknown, extra: Record<string, unknown> = {}) =>
	({
		requestId,
		responseId: `response-${++responseSequence}`,
		peerId: "phone",
		sessionId: "session-a",
		generation: 1,
		value,
		...extra,
	}) as unknown as SessionPeerUiResponse;

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

let broker: TestBroker;
beforeEach(() => {
	broker = new SessionPeerUiBroker({ originSessionId: "session-a", generation: 1 }) as TestBroker;
});
afterEach(() => {
	vi.useRealTimers();
});

function pendingId(): string {
	const id = broker.pendingSnapshot[0]?.request.id;
	if (!id) throw new Error("expected pending request");
	return id;
}

function writable(peerId = "phone") {
	const sent: unknown[] = [];
	const responder: SessionPeerUiResponder & { sent: unknown[] } = {
		peerId,
		writable: true,
		sent,
		send: (value: Readonly<SessionPeerUiRequest>) => void sent.push(value),
	};
	return responder;
}

describe("SessionPeerUiBroker", () => {
	it("accepts the first Mac answer and ignores a late peer", async () => {
		const peer = writable();
		broker.registerResponder(peer);
		const pending = broker.request(request("select", { options: ["one", "two"] }));
		const id = pendingId();
		expect(broker.answerLocal(id, "one")).toBe(true);
		expect(await pending).toMatchObject({ reason: "answered", winner: "mac", value: "one" });
		expect(broker.answerPeer(response(id, "two"))).toBe("unknown");
	});

	it("aborts only derived local presentation when a peer wins", async () => {
		const caller = new AbortController();
		const local = deferred<string | undefined>();
		let presentationSignal!: AbortSignal;
		const pending = broker.request(request("input"), {
			signal: caller.signal,
			local: signal => {
				presentationSignal = signal;
				return local.promise;
			},
		});
		const id = pendingId();
		expect(broker.answerPeer(response(id, "remote"))).toBe("accepted");
		expect(await pending).toMatchObject({ winner: "phone", value: "remote" });
		expect(presentationSignal.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		local.reject(new Error("dismissed"));
	});

	it("rejects malformed method responses without consuming the request", async () => {
		const pending = broker.request(request("confirm"));
		const id = pendingId();
		expect(broker.answerPeer(response(id, "not a boolean"))).toBe("malformed");
		expect(broker.pendingSnapshot).toHaveLength(1);
		broker.answerLocal(id, true);
		expect((await pending).value).toBe(true);
	});

	it("keeps local presentation active after peer disconnect and sends pending to a new writable responder", async () => {
		const first = writable("first");
		const remove = broker.registerResponder(first);
		const local = deferred<Record<string, unknown> | undefined>();
		let signal!: AbortSignal;
		const pending = broker.request(request("askDialog", { questions: [{ id: "q", question: "Continue?" }] }), {
			local: s => {
				signal = s;
				return local.promise;
			},
		});
		remove();
		expect(signal.aborted).toBe(false);
		const second = writable("second");
		broker.registerResponder(second);
		expect(second.sent).toHaveLength(1);
		const sentRequest = second.sent[0];
		expect(sentRequest && typeof sentRequest === "object" && "id" in sentRequest ? sentRequest.id : undefined).toBe(
			pendingId(),
		);
		local.resolve({ kind: "submit", results: [] });
		expect(await pending).toMatchObject({ winner: "mac", value: { kind: "submit", results: [] } });
	});

	it("does not send pending requests to read-only responders", () => {
		const readOnly = { ...writable("read-only"), writable: false };
		broker.registerResponder(readOnly);
		broker.request(request("select", { options: ["x"] }));
		expect(readOnly.sent).toHaveLength(0);
	});

	it("honors the original abort signal and deadline", async () => {
		const abort = new AbortController();
		const aborted = broker.request(request("confirm"), { signal: abort.signal });
		abort.abort();
		expect(await aborted).toMatchObject({ reason: "cancelled" });
		vi.useFakeTimers();
		const deadline = broker.request(request("input", {}, { deadline: Date.now() + 25 }));
		vi.advanceTimersByTime(30);
		expect(await deadline).toMatchObject({ reason: "deadline" });
	});

	it("keeps over-cap requests Mac-only and reports unavailable without local presentation", async () => {
		const local = deferred<string | undefined>();
		const oversized = broker.request(
			request("editor", { prefill: "x".repeat(SESSION_PEER_UI_CAPS.maxRequestBytes) }),
			{ local: () => local.promise },
		);
		expect(broker.pendingSnapshot).toHaveLength(0);
		local.resolve("large-local");
		expect(await oversized).toMatchObject({ winner: "mac", value: "large-local" });
		expect(
			await broker.request(request("editor", { prefill: "x".repeat(SESSION_PEER_UI_CAPS.maxRequestBytes) })),
		).toMatchObject({ reason: "unavailable" });
	});

	it("exposes only current-generation pending requests after transition", async () => {
		const pending = broker.request(request("confirm"));
		const id = pendingId();
		broker.transition(2, "session-b");
		expect(broker.pendingSnapshot).toHaveLength(0);
		expect(await pending).toMatchObject({ requestId: id, reason: "unavailable" });
		const next = broker.request(request("confirm"));
		expect(broker.pendingSnapshot[0]?.request.generation).toBe(2);
		broker.answerLocal(pendingId(), false);
		expect((await next).value).toBe(false);
	});
	it("reports session_busy during preflight for admitted work, then commits unrelated closure", async () => {
		const busy = broker.request(request("confirm"));
		const unrelated = broker.request(request("input"));
		const busyId = broker.pendingSnapshot[0].request.id;
		const rejected = broker.preflightTransition(2, "session-b", [busyId]);
		expect(rejected).toEqual({ ok: false, reason: "session_busy" });
		const prepared = broker.preflightTransition(2, "session-b", []);
		expect(prepared.ok).toBe(true);
		if (prepared.ok) {
			expect(broker.commitTransition(prepared.token, { generation: 3, originSessionId: "session-c" })).toBe(true);
		}
		expect(broker.generation).toBe(3);
		expect(broker.originSessionId).toBe("session-c");
		expect(await busy).toMatchObject({ reason: "unavailable" });
		expect(await unrelated).toMatchObject({ reason: "unavailable" });
	});

	it("rejects stale, duplicate, and conflicting response IDs", async () => {
		const pending = broker.request(request("select", { options: ["a"] }));
		const id = pendingId();
		const accepted = response(id, "a", { responseId: "r-1" });
		expect(broker.answerPeer(accepted)).toBe("accepted");
		expect(await pending).toMatchObject({ responseId: "r-1" });
		expect(broker.answerPeer(accepted)).toBe("duplicate");
		expect(broker.answerPeer({ ...accepted, value: "b" })).toBe("intent_conflict");
		expect(broker.answerPeer({ ...accepted, responseId: "r-2", generation: 0 })).toBe("stale_session");
	});

	it("returns unknown for an uncached closed same-generation request", async () => {
		const pending = broker.request(request("confirm"));
		const id = pendingId();
		broker.answerLocal(id, true);
		await pending;
		expect(broker.answerPeer(response(id, false, { responseId: "uncached" }))).toBe("unknown");
	});

	it("bounds the process-lifetime response cache", async () => {
		for (let i = 0; i < SESSION_PEER_UI_CAPS.maxOutcomes + 1; i++) {
			const pending = broker.request(request("confirm"));
			const id = pendingId();
			const answer = response(id, i % 2 === 0, { responseId: `bound-r-${i}` });
			broker.answerPeer(answer);
			await pending;
		}
		const first = response("ui-1", true, { responseId: "bound-r-0" });
		expect(broker.answerPeer(first)).toBe("unknown");
	});

	it("scopes response IDs to each broker instance", async () => {
		const first = broker.request(request("input"));
		const id = pendingId();
		expect(broker.answerPeer(response(id, "first", { responseId: "same-id" }))).toBe("accepted");
		await first;
		const secondBroker = new SessionPeerUiBroker({ originSessionId: "session-a", generation: 1 });
		const second = secondBroker.request(request("input"));
		const secondId = secondBroker.pendingSnapshot[0].request.id;
		expect(secondBroker.answerPeer(response(secondId, "second", { responseId: "same-id" }))).toBe("accepted");
		expect((await second).value).toBe("second");
	});

	it("freezes nested request payload snapshots", () => {
		const payload = {
			questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes", description: "affirmative" }] }],
		};
		broker.request(request("askDialog", payload));
		payload.questions[0].options[0].description = "mutated";
		const snapshot = broker.pendingSnapshot[0].request;
		expect(snapshot.payload.questions).toEqual([
			{ id: "q", question: "Continue?", options: [{ label: "Yes", description: "affirmative" }] },
		]);
	});
	it("soft-disposes remote waiters while local UI continues, and hard abort settles it", async () => {
		const local = deferred<string | undefined>();
		const caller = new AbortController();
		let presentation!: AbortSignal;
		const pending = broker.request(request("input"), {
			signal: caller.signal,
			local: signal => {
				presentation = signal;
				return local.promise;
			},
		});
		broker.dispose();
		expect(presentation.aborted).toBe(false);
		expect(caller.signal.aborted).toBe(false);
		local.resolve("still local");
		expect(await pending).toMatchObject({ winner: "mac", value: "still local" });

		const hardBroker = new SessionPeerUiBroker({ originSessionId: "session-a", generation: 1 });
		const hardLocal = deferred<string | undefined>();
		let hardPresentation!: AbortSignal;
		const hard = hardBroker.request(request("input"), {
			local: signal => {
				hardPresentation = signal;
				return hardLocal.promise;
			},
		});
		hardBroker.hardAbort();
		expect(hardPresentation.aborted).toBe(true);
		expect(await hard).toMatchObject({ reason: "unavailable" });
		hardLocal.resolve("late");
	});
});
