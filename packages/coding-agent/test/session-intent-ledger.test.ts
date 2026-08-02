import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	canonicalizeIntentCommand,
	fingerprintIntentCommand,
	SESSION_PEER_INTENT_CUSTOM_TYPE,
	SessionIntentIndex,
	SessionIntentLedger,
	type SessionPeerIntentData,
} from "../src/session/session-intent-ledger";
import { lookupSessionIntentReadOnly } from "../src/session/session-loader";

const fp = "a".repeat(64);
function input(overrides: Partial<Omit<SessionPeerIntentData, "status">> = {}): Omit<SessionPeerIntentData, "status"> {
	return { v: 1, intentId: "intent-1", originSessionId: "origin-1", fingerprint: fp, command: "switch", ...overrides };
}
function marker(data: SessionPeerIntentData, extra = ""): string {
	return JSON.stringify({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data }) + extra;
}
const roots: string[] = [];
async function fixture(lines: string[], terminate = true): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-intent-ledger-"));
	roots.push(dir);
	const file = path.join(dir, "session.jsonl");
	await fs.writeFile(file, lines.join("\n") + (terminate ? "\n" : ""));
	return file;
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("intent fingerprinting", () => {
	test("canonicalizes key ordering and omits transport defaults", () => {
		const first = {
			command: "switch",
			target: { id: 3, enabled: true },
			requestId: "one",
			resumeCursor: 0,
			expectedRevision: 1,
		};
		const second = {
			expectedRevision: 99,
			target: { enabled: true, id: 3 },
			command: "switch",
			requestId: "two",
			resumeCursor: 44,
		};
		expect(canonicalizeIntentCommand(first)).toBe(canonicalizeIntentCommand(second));
		expect(fingerprintIntentCommand(first)).toBe(fingerprintIntentCommand(second));
	});

	test("changes fingerprint for every semantic field and preserves array order", () => {
		const base = {
			command: "switch",
			targetSessionId: "target",
			targetSessionPath: "/tmp/a",
			mode: "live",
			count: 1,
			enabled: true,
			args: ["a", "b"],
		};
		const variants = [
			{ ...base, command: "branch" },
			{ ...base, targetSessionId: "other" },
			{ ...base, targetSessionPath: "/tmp/b" },
			{ ...base, mode: "history" },
			{ ...base, count: 2 },
			{ ...base, enabled: false },
			{ ...base, args: ["b", "a"] },
		];
		const fingerprints = new Set(variants.map(variant => fingerprintIntentCommand(variant)));
		expect(fingerprints.size).toBe(variants.length);
	});
});

describe("SessionIntentIndex state machine", () => {
	test("duplicates are idempotent, conflicts poison, and accepted is never executable", () => {
		const index = new SessionIntentIndex();
		const accepted = {
			type: "custom",
			customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
			data: { ...input(), status: "accepted" },
		};
		expect(index.add(accepted)).toBe("added");
		expect(index.add(accepted)).toBe("added");
		expect(index.lookup("origin-1", "intent-1")).toMatchObject({ status: "accepted" });
		expect(index.add({ ...accepted, data: { ...accepted.data, command: "different" } })).toBe("poisoned");
		expect(index.lookup("origin-1", "intent-1")).toMatchObject({ status: "unknown", poisoned: true });
	});
	test("same fingerprint with any changed semantic target field is a conflict", () => {
		const index = new SessionIntentIndex();
		const accepted = {
			type: "custom",
			customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
			data: {
				...input({ targetSessionId: "target-a", targetSessionPath: "/sessions/a" }),
				status: "accepted" as const,
			},
		};
		expect(index.add(accepted)).toBe("added");
		expect(index.add({ ...accepted, data: { ...accepted.data, targetSessionId: "target-b" } })).toBe("poisoned");
		expect(index.lookup("origin-1", "intent-1")).toMatchObject({ status: "unknown", poisoned: true });
	});

	test("duplicate source/target preparation is accepted, terminal disagreement/regression poisons", () => {
		const index = new SessionIntentIndex();
		const accepted = (status: SessionPeerIntentData["status"]) => ({
			type: "custom",
			customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
			data: { ...input({ targetSessionId: "target-1" }), status },
		});
		expect(index.add(accepted("accepted"))).toBe("added");
		expect(index.add(accepted("accepted"))).toBe("added");
		expect(index.add(accepted("applied"))).toBe("added");
		expect(index.add(accepted("accepted"))).toBe("poisoned");
		expect(index.lookup("origin-1", "intent-1")).toMatchObject({ status: "unknown", poisoned: true });
	});

	test("malformed reserved markers degrade globally while unrelated entries are ignored", () => {
		const index = new SessionIntentIndex();
		expect(index.add({ type: "message", text: "session-peer-intent" })).toBe("ignored");
		expect(index.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: { v: 1 } })).toBe(
			"poisoned",
		);
		expect(index.isPoisoned()).toBe(true);
	});
});

describe("SessionIntentLedger durability", () => {
	test("flushes accepted before effect and terminal after effect", async () => {
		const events: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				events.push(`append:${data.status}`);
			},
			flushDurable: async () => {
				events.push("flush");
			},
		});
		const outcome = await ledger.admit(input(), async () => {
			events.push("effect");
			return "applied" as const;
		});
		expect(outcome.status).toBe("applied");
		expect(events).toEqual(["append:accepted", "flush", "effect", "append:applied", "flush"]);
	});

	test("applied and failed terminal outcomes persist, but an effect failure is unknown", async () => {
		const appended: string[] = [];
		const ledger = new SessionIntentLedger({
			append: d => {
				appended.push(d.status);
			},
			flushDurable: async () => {},
		});
		expect((await ledger.admit(input(), () => "failed")).status).toBe("failed");
		expect(
			(
				await ledger.admit(input({ intentId: "intent-2" }), async () => {
					throw new Error("ambiguous");
				})
			).status,
		).toBe("unknown");
		expect(appended).toEqual(["accepted", "failed", "accepted"]);
	});

	test("append/flush failure is indeterminate, degraded, and never retries", async () => {
		let calls = 0;
		const ledger = new SessionIntentLedger({
			append: () => {
				calls++;
				throw new Error("disk");
			},
			flushDurable: async () => {},
		});
		expect((await ledger.admit(input(), () => "applied")).status).toBe("unknown");
		expect(ledger.degraded).toBe(true);
		expect((await ledger.admit(input({ intentId: "later" }), () => "applied")).status).toBe("unknown");
		expect(calls).toBe(1);
	});
	test("terminal flush failure is indeterminate, degrades, and blocks late terminal writes", async () => {
		let flushes = 0;
		const appended: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				appended.push(data.status);
			},
			flushDurable: async () => {
				flushes++;
				if (flushes === 2) throw new Error("terminal fsync");
			},
		});
		expect((await ledger.admit(input())).status).toBe("accepted");
		const terminal = await ledger.recordTerminal(input(), "applied");
		expect(terminal).toMatchObject({ status: "unknown", poisoned: true });
		expect(ledger.degraded).toBe(true);
		expect(appended).toEqual(["accepted", "applied"]);
		expect((await ledger.recordTerminal(input(), "failed")).status).toBe("unknown");
		expect(appended).toEqual(["accepted", "applied"]);
	});
	test("accepted flush failure never invokes the effect or exposes an optimistic terminal event", async () => {
		const events: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				events.push(`append:${data.status}`);
			},
			flushDurable: async () => {
				throw new Error("fsync");
			},
		});
		let effects = 0;
		expect(
			(
				await ledger.admit(input(), () => {
					effects++;
					return "applied";
				})
			).status,
		).toBe("unknown");
		expect(effects).toBe(0);
		expect(events).toEqual(["append:accepted"]);
	});
	test("lifecycle epoch changes after acceptance prevent invoking the effect", async () => {
		let epoch = 1;
		let releaseFlush!: () => void;
		const flush = new Promise<void>(resolve => {
			releaseFlush = resolve;
		});
		const events: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				events.push(data.status);
			},
			flushDurable: () => flush,
			captureLifecycleEpoch: () => epoch,
			beginEffect: (_input, expected) =>
				expected === epoch ? { markInvoked: () => true, release() {} } : undefined,
		});
		let effects = 0;
		const pending = ledger.admit(input(), () => {
			effects++;
			return "applied";
		});
		await Promise.resolve();
		epoch = 2;
		releaseFlush();
		const outcome = await pending;
		expect(outcome).toMatchObject({ status: "unknown", poisoned: true });
		expect(effects).toBe(0);
		expect(events).toEqual(["accepted"]);
	});

	test("same-ledger nested transition completes without deadlock or duplicate terminals", async () => {
		vi.useFakeTimers();
		try {
			const appended: string[] = [];
			const ledger = new SessionIntentLedger({
				append: data => {
					appended.push(`${data.intentId}:${data.status}`);
				},
				flushDurable: async () => {},
			});
			const nested = ledger.admit(input({ intentId: "nested" }), () => "applied");
			const outer = ledger.admit(input({ intentId: "outer" }), async () => {
				await nested;
				return "applied" as const;
			});
			const result = await Promise.race([
				outer,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("nested transition deadlock")), 50)),
			]);
			expect(result.status).toBe("applied");
			expect(appended.filter(entry => entry.endsWith(":applied"))).toHaveLength(2);
		} finally {
			vi.runAllTimers();
			vi.useRealTimers();
		}
	});

	test("coalesces same-key dormant lookup and backpressures a different key", async () => {
		let calls = 0;
		let release!: (value: undefined) => void;
		const pending = new Promise<undefined>(resolve => {
			release = resolve;
		});
		const ledger = new SessionIntentLedger({
			append: () => {},
			flushDurable: async () => {},
			dormantLookup: async () => {
				calls++;
				return pending;
			},
		});
		const first = ledger.lookupWithRecovery("origin-1", "dormant");
		const second = ledger.lookupWithRecovery("origin-1", "dormant");
		await expect(ledger.lookupWithRecovery("origin-1", "other")).resolves.toMatchObject({
			status: "unknown",
			errorCode: "backpressure",
		});
		expect(calls).toBe(1);
		release(undefined);
		await expect(first).resolves.toBeUndefined();
		await expect(second).resolves.toBeUndefined();
	});

	test("dormant lookup rejection is explicit unknown", async () => {
		const ledger = new SessionIntentLedger({
			append: () => {},
			flushDurable: async () => {},
			dormantLookup: async () => {
				throw new Error("read failed");
			},
		});
		await expect(ledger.lookupWithRecovery("origin-1", "missing")).resolves.toMatchObject({
			status: "unknown",
			errorCode: "dormant_lookup",
		});
	});

	test("close drains a quick invoked effect through its terminal marker", async () => {
		let resolveEffect!: (status: "applied") => void;
		const effect = new Promise<"applied">(resolve => {
			resolveEffect = resolve;
		});
		const appended: string[] = [];
		let invokedResolve!: () => void;
		const invoked = new Promise<void>(resolve => {
			invokedResolve = resolve;
		});
		const ledger = new SessionIntentLedger({
			append: data => {
				appended.push(data.status);
			},
			flushDurable: async () => {},
		});
		const admitted = ledger.admit(input(), () => {
			invokedResolve();
			return effect;
		});
		await invoked;
		resolveEffect("applied");
		await ledger.close(100);
		await expect(admitted).resolves.toMatchObject({ status: "applied" });
		expect(appended).toEqual(["accepted", "applied"]);
	});

	test("close timeout leaves accepted-only unknown and late effect cannot append terminal", async () => {
		let resolveEffect!: (status: "applied") => void;
		const effect = new Promise<"applied">(resolve => {
			resolveEffect = resolve;
		});
		const appended: string[] = [];
		let acceptedResolve!: () => void;
		const accepted = new Promise<void>(resolve => {
			acceptedResolve = resolve;
		});
		const ledger = new SessionIntentLedger({
			append: data => {
				appended.push(data.status);
				if (data.status === "accepted") acceptedResolve();
			},
			flushDurable: async () => {},
		});
		const admitted = ledger.admit(input(), () => effect);
		await accepted;
		await ledger.close(5);
		resolveEffect("applied");
		await expect(admitted).resolves.toMatchObject({ status: "unknown" });
		expect(appended).toEqual(["accepted"]);
		expect(ledger.lookup("origin-1", "intent-1")).toMatchObject({ status: "unknown" });
	});

	test("close started during accepted flush waits barrier and never invokes effect", async () => {
		let releaseFlush!: () => void;
		const flush = new Promise<void>(resolve => {
			releaseFlush = resolve;
		});
		const appended: string[] = [];
		const ledger = new SessionIntentLedger({
			append: data => {
				appended.push(data.status);
			},
			flushDurable: () => flush,
		});
		let effects = 0;
		const admitted = ledger.admit(input(), () => {
			effects++;
			return "applied";
		});
		await Promise.resolve();
		let closed = false;
		const closing = ledger.close(100).then(() => {
			closed = true;
		});
		await Promise.resolve();
		expect(closed).toBe(false);
		releaseFlush();
		await closing;
		await expect(admitted).resolves.toMatchObject({ status: "unknown" });
		expect(effects).toBe(0);
		expect(appended).toEqual(["accepted"]);
	});

	test("target preparation and rollback markers preserve the exact target identity", async () => {
		const index = new SessionIntentIndex();
		const preparation = {
			...input({ targetSessionId: "target-a", targetSessionPath: "/sessions/a" }),
			status: "accepted" as const,
		};
		const rollback = { ...preparation, status: "failed" as const, errorCode: "transition_rollback" };
		expect(index.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: preparation })).toBe(
			"added",
		);
		expect(index.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: rollback })).toBe("added");
		expect(index.lookup("origin-1", "intent-1")).toMatchObject({
			status: "failed",
			targetSessionId: "target-a",
			targetSessionPath: "/sessions/a",
			errorCode: "transition_rollback",
		});
	});

	test("accepted-only recovery remains unknown to execution and memory classification is explicit", async () => {
		const persisted: SessionPeerIntentData[] = [];
		const ledger = new SessionIntentLedger({
			persistence: "process_lifetime",
			append: d => {
				persisted.push(d);
			},
			flushDurable: async () => {},
		});
		expect(ledger.persistence).toBe("process_lifetime");
		expect((await ledger.admit(input())).status).toBe("accepted");
		const recovered = new SessionIntentIndex();
		recovered.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: persisted[0] });
		expect(recovered.lookup("origin-1", "intent-1")).toMatchObject({ status: "accepted" });
		let effects = 0;
		const recoveredLedger = new SessionIntentLedger({
			index: recovered,
			append: () => {},
			flushDurable: async () => {},
		});
		expect(
			(
				await recoveredLedger.admit(input(), () => {
					effects++;
					return "applied" as const;
				})
			).status,
		).toBe("unknown");
		expect(effects).toBe(0);
	});
	test("snapshot summaries expose only bounded safe fields", async () => {
		const ledger = new SessionIntentLedger({ append: () => {}, flushDurable: async () => {} });
		await ledger.admit(input({ targetSessionId: "secret-target", targetSessionPath: "/secret/path" }));
		const summary = ledger.snapshotSummaries(256)[0]!;
		expect(Object.keys(summary).sort()).toEqual(["command", "intentId", "originSessionId", "status"]);
		expect(summary).not.toHaveProperty("fingerprint");
		expect(summary).not.toHaveProperty("targetSessionId");
		expect(summary).not.toHaveProperty("targetSessionPath");
	});
});

describe("read-only intent lookup scanner", () => {
	test("finds escaped-equivalent customType/key names and ignores raw substring matches", async () => {
		const data = { ...input(), status: "accepted" as const };
		const escaped = `{"type":"custom","customType":"session-peer-\\u0069ntent","data":${JSON.stringify(data)}}`;
		const file = await fixture([JSON.stringify({ type: "message", text: "session-peer-intent intent-1" }), escaped]);
		const outcome = await lookupSessionIntentReadOnly(file, { originSessionId: "origin-1", intentId: "intent-1" });
		expect(outcome).toMatchObject({ status: "accepted" });
	});

	test("partial final lines are ignored, duplicate relevant keys poison, and malformed reserved candidates are unknown", async () => {
		const data = { ...input(), status: "accepted" as const };
		const duplicate = `{"type":"custom","customType":"${SESSION_PEER_INTENT_CUSTOM_TYPE}","customType":"${SESSION_PEER_INTENT_CUSTOM_TYPE}","data":${JSON.stringify(data)}}`;
		const file = await fixture(
			[marker(data), duplicate, '{"type":"custom","customType":"session-peer-intent"', "partial"],
			false,
		);
		await expect(
			lookupSessionIntentReadOnly(file, { originSessionId: "origin-1", intentId: "intent-1" }),
		).resolves.toMatchObject({ status: "unknown", poisoned: true });
	});
	test("unterminated complete-looking candidates cannot authorize or poison", async () => {
		const data = { ...input(), status: "accepted" as const };
		const file = await fixture([marker(data)], false);
		await expect(
			lookupSessionIntentReadOnly(file, { originSessionId: "origin-1", intentId: "intent-1" }),
		).resolves.toMatchObject({ status: "unknown" });
		await expect(
			lookupSessionIntentReadOnly(file, { originSessionId: "other", intentId: "other" }),
		).resolves.not.toHaveProperty("poisoned");
	});

	test("oversized reserved candidates never authorize", async () => {
		const data = { ...input(), status: "accepted" as const };
		const oversized =
			JSON.stringify({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data }) +
			" " +
			"x".repeat(256 * 1024);
		const file = await fixture([oversized]);
		await expect(
			lookupSessionIntentReadOnly(file, { originSessionId: "origin-1", intentId: "intent-1" }),
		).resolves.toMatchObject({ status: "unknown" });
	});

	test("captured files over the 2GiB cap never authorize", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-intent-cap-"));
		roots.push(dir);
		const file = path.join(dir, "session.jsonl");
		await fs.writeFile(file, "");
		await fs.truncate(file, 2 * 1024 * 1024 * 1024 + 1);
		await expect(
			lookupSessionIntentReadOnly(file, { originSessionId: "origin-1", intentId: "intent-1" }),
		).resolves.toMatchObject({ status: "unknown" });
	});

	test("abort signal is observed", async () => {
		const file = await fixture(["x".repeat(1024)]);
		const controller = new AbortController();
		controller.abort();
		await expect(
			lookupSessionIntentReadOnly(
				file,
				{ originSessionId: "origin-1", intentId: "intent-1" },
				{ signal: controller.signal },
			),
		).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("ledger regression bounds", () => {
	test("fast conflicting retry is unknown rather than prior terminal", async () => {
		const ledger = new SessionIntentLedger({ append: async () => {}, flushDurable: async () => {} });
		await expect(ledger.admit(input(), () => "applied" as const)).resolves.toMatchObject({ status: "applied" });
		await expect(
			ledger.admit(input({ fingerprint: "b".repeat(64) }), () => "applied" as const),
		).resolves.toMatchObject({ status: "unknown", errorCode: "intent_conflict" });
	});
	test("semantic nested ids and sparse arrays are distinct/rejected", () => {
		expect(fingerprintIntentCommand({ target: { id: "a" } })).not.toBe(
			fingerprintIntentCommand({ target: { id: "b" } }),
		);
		const sparse: string[] = [];
		sparse.length = 2;
		expect(() => fingerprintIntentCommand(sparse)).toThrow();
	});
	test("summaries remain bounded for large indexes", () => {
		const index = new SessionIntentIndex();
		for (let i = 0; i < 50_000; i++)
			index.add({
				type: "custom",
				customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
				data: { ...input({ intentId: `i-${i}` }), status: "accepted" },
			});
		expect(index.summaries(256)).toHaveLength(256);
	});
	test("duplicate returns while owned admission cap is saturated", async () => {
		const ledger = new SessionIntentLedger({ append: async () => {}, flushDurable: async () => {} });
		const pending: Promise<unknown>[] = [];
		for (let i = 0; i < 256; i++) pending.push(ledger.admit(input({ intentId: `busy-${i}` })));
		await Promise.all(pending);
		await expect(ledger.admit(input({ intentId: "busy-0" }))).resolves.toMatchObject({ status: "accepted" });
	});
	test("1000 duplicate callers do not invoke effect fanout", async () => {
		let effects = 0;
		const ledger = new SessionIntentLedger({ append: async () => {}, flushDurable: async () => {} });
		const outcomes = await Promise.all(
			Array.from({ length: 1000 }, () =>
				ledger.admit(input(), async () => {
					effects++;
					return "applied" as const;
				}),
			),
		);
		expect(effects).toBe(1);
		expect(outcomes.filter(outcome => outcome.status === "applied")).toHaveLength(1);
	});
	test("prepare target does not double-count manager-preindexed accepted", async () => {
		const index = new SessionIntentIndex();
		const data = input({ intentId: "target" });
		index.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: { ...data, status: "accepted" } });
		const ledger = new SessionIntentLedger({ index, append: async () => {}, flushDurable: async () => {} });
		await expect(
			ledger.prepareTarget(
				data,
				async () => {},
				async () => {},
			),
		).resolves.toMatchObject({ status: "accepted" });
		expect(index.lookup(data.originSessionId, data.intentId)).toMatchObject({ status: "accepted" });
	});
});
