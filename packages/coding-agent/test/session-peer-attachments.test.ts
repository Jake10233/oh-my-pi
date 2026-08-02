import { describe, expect, it } from "bun:test";
import {
	type SessionPeerAttachmentContext,
	SessionPeerAttachmentEngine,
} from "../src/session/session-peer-attachments";
import {
	decodeHostToPeerFrame,
	encodeSessionPeerFrame,
	type SessionPeerTransport,
} from "../src/session/session-peer-protocol";

const wait = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
function transport(send: (bytes: Uint8Array) => Promise<void> = async () => {}): {
	value: SessionPeerTransport;
	sent: unknown[];
	frame: (bytes: Uint8Array) => void;
	closed: string[];
} {
	let handlers: { frame(frame: Uint8Array): void; close(reason?: string): void } | undefined;
	const sent: unknown[] = [],
		closed: string[] = [];
	const value: SessionPeerTransport = {
		send: async bytes => {
			sent.push(decodeHostToPeerFrame(bytes));
			return send(bytes);
		},
		subscribe: next => {
			handlers = next;
			return () => {
				handlers = undefined;
			};
		},
		close: reason => {
			if (reason) closed.push(reason);
			handlers?.close(reason);
		},
	};
	return { value, sent, frame: bytes => handlers?.frame(bytes), closed };
}
function options(overrides: Partial<ConstructorParameters<typeof SessionPeerAttachmentEngine>[0]> = {}) {
	return {
		endpointInstanceId: "endpoint",
		hostHello: () => ({ sessionId: "s", sessionGeneration: 1, capabilities: { commands: [] } }),
		captureSnapshot: () => ({ type: "snapshot" as const, protocolVersion: 2 as const, revision: 0, snapshot: {} }),
		onFrame: () => {},
		...overrides,
	};
}
function hello(peerId: string, extra: Record<string, unknown> = {}) {
	return encodeSessionPeerFrame({ type: "peer_hello", protocolVersion: 2, peerId, ...extra } as never);
}

describe("SessionPeerAttachmentEngine", () => {
	it("limits handshake candidates to four", () => {
		const engine = new SessionPeerAttachmentEngine(options());
		for (let i = 0; i < 4; i++) engine.attach(transport().value);
		expect(() => engine.attach(transport().value)).toThrow("backpressure");
		engine.dispose();
	});
	it("proves host hello before establishment and rejects nonhello/mismatch", async () => {
		let established = 0;
		const t = transport();
		const engine = new SessionPeerAttachmentEngine(
			options({
				onEstablished: () => {
					established++;
				},
			}),
		);
		engine.attach(t.value);
		t.frame(encodeSessionPeerFrame({ type: "snapshot_request", protocolVersion: 2, requestId: "r" }));
		await wait();
		expect(established).toBe(0);
		expect(t.closed).toContain("invalid_frame");
		const bad = transport();
		engine.attach(bad.value);
		bad.frame(
			encodeSessionPeerFrame({
				type: "peer_hello",
				protocolVersion: 2,
				peerId: "bad",
				endpointInstanceId: "other",
			} as never),
		);
		await wait();
		expect(engine.establishedCount).toBe(1);
		expect((bad.sent as Array<{ type: string }>).some(frame => frame.type === "snapshot")).toBe(true);
		engine.dispose();
	});
	it("atomically hands over only after hello send settles", async () => {
		let fail = true;
		const old = transport();
		const engine = new SessionPeerAttachmentEngine(options());
		engine.attach(old.value);
		old.frame(hello("p"));
		await wait();
		expect(engine.establishedCount).toBe(1);
		const failed = transport(async () => {
			if (fail) throw new Error("send failed");
		});
		engine.attach(failed.value);
		failed.frame(hello("p"));
		await wait(20);
		expect(engine.establishedCount).toBe(1);
		expect(failed.closed).toContain("timeout");
		fail = false;
		const next = transport();
		engine.attach(next.value);
		next.frame(hello("p"));
		await wait();
		expect(engine.establishedCount).toBe(1);
		expect(old.closed).toContain("replaced");
		engine.dispose();
	});
	it("replays contiguous history and snapshots future or evicted cursors", async () => {
		const snapshots: number[] = [];
		const engine = new SessionPeerAttachmentEngine(
			options({
				captureSnapshot: () => {
					snapshots.push(engine.currentRevision);
					return { type: "snapshot", protocolVersion: 2, revision: engine.currentRevision, snapshot: {} };
				},
			}),
		);
		engine.publish({ n: 1 });
		engine.publish({ n: 2 });
		const t = transport();
		engine.attach(t.value);
		t.frame(hello("p", { endpointInstanceId: "endpoint", lastRevision: 1 }));
		await wait(20);
		expect((t.sent as Array<{ type: string }>).some(frame => frame.type === "events")).toBe(true);
		const future = transport();
		engine.attach(future.value);
		future.frame(hello("future", { lastRevision: 99 }));
		await wait(20);
		expect(snapshots.length).toBeGreaterThan(0);
		expect((future.sent as Array<{ type: string }>).some(frame => frame.type === "snapshot")).toBe(true);
		engine.dispose();
	});
	it("keeps ingress ordered and rejects send timeout", async () => {
		const seen: string[] = [];
		const t = transport();
		const engine = new SessionPeerAttachmentEngine(
			options({
				onFrame: (_ctx, frame) => {
					if (frame.type === "command") seen.push(frame.requestId);
				},
			}),
		);
		engine.attach(t.value);
		t.frame(hello("p"));
		await wait();
		const command = (id: string) =>
			encodeSessionPeerFrame({
				type: "command",
				protocolVersion: 2,
				requestId: id,
				sessionId: "s",
				sessionGeneration: 1,
				command: { type: "get_state" },
			});
		t.frame(command("a"));
		t.frame(command("b"));
		await wait();
		expect(seen).toEqual(["a", "b"]);
		let sends = 0;
		const blocked = transport(async () => {
			if (++sends > 1) throw new Error("closed");
		});
		const blockedEngine = new SessionPeerAttachmentEngine(options());
		blockedEngine.attach(blocked.value);
		blocked.frame(hello("blocked", { lastRevision: 0 }));
		await wait(50);
		const blockedCtx: SessionPeerAttachmentContext = {
			peerId: "blocked",
			generation: 1,
			kind: "wire",
			isCurrent: () => true,
			send: () => Promise.resolve(false),
		};
		const pending = blockedEngine.send(blockedCtx, {
			type: "events",
			protocolVersion: 2,
			fromRevision: 1,
			toRevision: 1,
			events: [{}],
		});
		expect(await pending).toBe(false);
		engine.dispose();
		blockedEngine.dispose();
	});
	it("enforces active/recent and reserved request budgets", async () => {
		let ctx!: SessionPeerAttachmentContext;
		const engine = new SessionPeerAttachmentEngine(
			options({
				onEstablished: peer => {
					ctx = peer;
				},
			}),
		);
		const t = transport();
		engine.attach(t.value);
		t.frame(hello("p"));
		await wait();
		const one = engine.beginRequest(ctx, { requestId: "r", bytes: 1, build: () => ({}) });
		expect(one.accepted).toBe(true);
		expect(engine.beginRequest(ctx, { requestId: "r", bytes: 1, build: () => ({}) }).accepted).toBe(false);
		one.settle();
		expect(engine.beginRequest(ctx, { requestId: "r", bytes: 1, build: () => ({}) }).accepted).toBe(false);
		for (let i = 0; i < 8; i++)
			expect(
				engine.beginRequest(ctx, { requestId: `x${i}`, bytes: 1, reserved: true, build: () => ({}) }).accepted,
			).toBe(true);
		expect(engine.beginRequest(ctx, { requestId: "x9", bytes: 1, reserved: true, build: () => ({}) }).accepted).toBe(
			false,
		);
		engine.dispose();
	});
	it("uses typed direct core consumer without wire codec", async () => {
		const received: unknown[] = [];
		const core = {
			send: async (frame: unknown) => {
				received.push(frame);
			},
			close: () => {},
		};
		const engine = new SessionPeerAttachmentEngine(options());
		const attachment = engine.attachCore(core);
		await attachment.ready;
		await engine.send(attachment.context, {
			type: "events",
			protocolVersion: 2,
			fromRevision: 1,
			toRevision: 1,
			events: [{ ok: true }],
		});
		expect((received as Array<{ type: string }>).some(frame => frame.type === "snapshot")).toBe(true);
		expect((received as Array<{ type: string }>).some(frame => frame.type === "events")).toBe(true);
		engine.dispose();
	});
	it("evicts old replay revisions while retaining the recent contiguous suffix", async () => {
		const engine = new SessionPeerAttachmentEngine(options());
		for (let i = 0; i < 2049; i++) engine.publish({ n: i });
		const t = transport();
		engine.attach(t.value);
		t.frame(hello("old", { endpointInstanceId: "endpoint", lastRevision: 0 }));
		await wait(30);
		expect((t.sent as Array<{ type: string }>).some(frame => frame.type === "snapshot")).toBe(true);
		engine.dispose();
	});
	it("evicts replay by encoded bytes as well as count", async () => {
		const engine = new SessionPeerAttachmentEngine(options());
		const payload = "x".repeat(900_000);
		for (let i = 0; i < 10; i++) engine.publish({ i, payload });
		const t = transport();
		engine.attach(t.value);
		t.frame(hello("bytes", { endpointInstanceId: "endpoint", lastRevision: 0 }));
		await wait(30);
		expect((t.sent as Array<{ type: string }>).some(frame => frame.type === "snapshot")).toBe(true);
		engine.dispose();
	});
	it("fences revisions published during delayed snapshot capture", async () => {
		let release!: () => void;
		const snapshot = new Promise<{
			type: "snapshot";
			protocolVersion: 2;
			revision: number;
			snapshot: Record<string, unknown>;
		}>(resolve => {
			release = () => resolve({ type: "snapshot", protocolVersion: 2, revision: 0, snapshot: {} });
		});
		const engine = new SessionPeerAttachmentEngine(options({ captureSnapshot: () => snapshot }));
		const t = transport();
		engine.attach(t.value);
		t.frame(hello("delayed"));
		await wait();
		engine.publish({ n: 1 });
		engine.publish({ n: 2 });
		release();
		await wait(30);
		const frames = t.sent as Array<{ type: string; fromRevision?: number; toRevision?: number }>;
		expect(frames.findIndex(frame => frame.type === "snapshot")).toBeGreaterThanOrEqual(0);
		expect(
			frames.filter(frame => frame.type === "events").map(frame => [frame.fromRevision, frame.toRevision]),
		).toEqual([
			[1, 1],
			[2, 2],
		]);
		engine.dispose();
	});
	it("isolates ordinary quotas per logical peer", async () => {
		const contexts = new Map<string, SessionPeerAttachmentContext>();
		const engine = new SessionPeerAttachmentEngine(
			options({
				onEstablished: peer => {
					contexts.set(peer.peerId, peer);
				},
			}),
		);
		const a = transport(),
			b = transport();
		engine.attach(a.value);
		engine.attach(b.value);
		a.frame(hello("a", { lastRevision: 0 }));
		b.frame(hello("b", { lastRevision: 0 }));
		await wait();
		const ca = contexts.get("a")!,
			cb = contexts.get("b")!;
		const leases = [];
		for (let i = 0; i < 24; i++)
			leases.push(engine.beginRequest(ca, { requestId: `a${i}`, bytes: 1, build: () => ({}) }));
		expect(leases.every(lease => lease.accepted)).toBe(true);
		expect(engine.beginRequest(ca, { requestId: "a24", bytes: 1, build: () => ({}) }).accepted).toBe(false);
		expect(engine.beginRequest(cb, { requestId: "b0", bytes: 1, build: () => ({}) }).accepted).toBe(true);
		for (const lease of leases) lease.settle();
		engine.dispose();
	});
});
