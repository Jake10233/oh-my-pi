import { AsyncLocalStorage } from "node:async_hooks";
import type { CustomEntry } from "./session-entries";

const intentEffectContext = new AsyncLocalStorage<Omit<SessionPeerIntentData, "status">>();
export function currentSessionPeerIntent(): Omit<SessionPeerIntentData, "status"> | undefined {
	return intentEffectContext.getStore();
}
type IntentLedgerContext = { ledger: SessionIntentLedger; token: { active: boolean } };
const intentLedgerContext = new AsyncLocalStorage<IntentLedgerContext>();
export function currentSessionPeerIntentLedger(): SessionIntentLedger | undefined {
	const context = intentLedgerContext.getStore();
	return context?.ledger;
}

export const SESSION_PEER_INTENT_CUSTOM_TYPE = "session-peer-intent" as const;
export type SessionPeerIntentStatus = "accepted" | "applied" | "failed";
export type IntentPersistence = "durable" | "process_lifetime" | "degraded";
export interface SessionPeerIntentData {
	v: 1;
	intentId: string;
	originSessionId: string;
	fingerprint: string;
	command: string;
	targetSessionId?: string;
	targetSessionPath?: string;
	status: SessionPeerIntentStatus;
	errorCode?: string;
}
export interface IntentSummary {
	intentId: string;
	originSessionId: string;
	command: string;
	status: SessionPeerIntentStatus | "unknown";
	errorCode?: string;
}
export interface IntentOutcome extends Omit<SessionPeerIntentData, "status"> {
	status: SessionPeerIntentStatus | "unknown";
	poisoned?: boolean;
}
export type IntentLookupKind = "absent" | "conflict" | "unknown_poison" | "accepted_only" | "terminal";
export interface IntentLookup {
	kind: IntentLookupKind;
	outcome?: IntentOutcome;
}

const ID = /^[A-Za-z0-9._:-]{1,256}$/;
const HASH = /^[0-9a-f]{64}$/;
const COMMAND = /^[^\u0000\r\n]{1,256}$/;
const DEFAULT_EXCLUDED_KEYS = new Set([
	"requestId",
	"resumeCursor",
	"expectedRevision",
	"id",
	"intentId",
	"protocolVersion",
]);
const record = (value: object): Record<string, unknown> => Object.fromEntries(Object.entries(value));

export function validateSessionPeerIntentData(value: unknown): SessionPeerIntentData | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const d = record(value);
	const allowed = new Set([
		"v",
		"intentId",
		"originSessionId",
		"fingerprint",
		"command",
		"targetSessionId",
		"targetSessionPath",
		"status",
		"errorCode",
	]);
	if (Object.keys(d).some(key => !allowed.has(key))) return undefined;
	const { v, intentId, originSessionId, fingerprint, command, status } = d;
	if (
		v !== 1 ||
		typeof intentId !== "string" ||
		!ID.test(intentId) ||
		typeof originSessionId !== "string" ||
		!ID.test(originSessionId)
	)
		return undefined;
	if (
		typeof fingerprint !== "string" ||
		!HASH.test(fingerprint) ||
		typeof command !== "string" ||
		!COMMAND.test(command)
	)
		return undefined;
	if (status !== "accepted" && status !== "applied" && status !== "failed") return undefined;
	const targetSessionId = d.targetSessionId;
	const targetSessionPath = d.targetSessionPath;
	const errorCode = d.errorCode;
	if (
		(targetSessionId !== undefined && typeof targetSessionId !== "string") ||
		(targetSessionPath !== undefined && typeof targetSessionPath !== "string") ||
		(errorCode !== undefined && typeof errorCode !== "string")
	)
		return undefined;
	if (targetSessionId !== undefined && !ID.test(targetSessionId)) return undefined;
	if (
		targetSessionPath !== undefined &&
		(targetSessionPath.length === 0 ||
			new TextEncoder().encode(targetSessionPath).byteLength > 4096 ||
			/[\u0000-\u001f\u007f]/.test(targetSessionPath))
	)
		return undefined;
	if (
		errorCode !== undefined &&
		(!ID.test(errorCode) || new TextEncoder().encode(errorCode).byteLength > 256 || status !== "failed")
	)
		return undefined;
	const result: SessionPeerIntentData = { v: 1, intentId, originSessionId, fingerprint, command, status };
	if (targetSessionId !== undefined) result.targetSessionId = targetSessionId;
	if (targetSessionPath !== undefined) result.targetSessionPath = targetSessionPath;
	if (errorCode !== undefined) result.errorCode = errorCode;
	return result;
}

export function isSessionPeerIntentEntry(entry: unknown): entry is CustomEntry<SessionPeerIntentData> {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
	const e = record(entry);
	return e.type === "custom" && e.customType === SESSION_PEER_INTENT_CUSTOM_TYPE;
}

function streamCanonical(
	value: unknown,
	excluded: ReadonlySet<string>,
	emit: (chunk: string) => void,
	seen = new Set<object>(),
	depth = 0,
): void {
	if (depth > 64) throw new TypeError("intent command exceeds nesting limit");
	if (value === null) return emit("null");
	if (typeof value === "string") return emit(JSON.stringify(value));
	if (typeof value === "boolean") return emit(value ? "true" : "false");
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("intent command contains non-finite number");
		return emit(Object.is(value, -0) ? "0" : JSON.stringify(value));
	}
	if (typeof value !== "object" || value === undefined)
		throw new TypeError("intent command contains unsupported value");
	if (seen.has(value)) throw new TypeError("intent command contains cycle");
	seen.add(value);
	if (Array.isArray(value)) {
		if (value.length > 100_000) throw new RangeError("intent command exceeds item limit");
		emit("[");
		for (let index = 0; index < value.length; index++) {
			if (index) emit(",");
			if (!Object.hasOwn(value, index)) throw new TypeError("intent command contains sparse array");
			streamCanonical(value[index], excluded, emit, seen, depth + 1);
		}
		emit("]");
	} else {
		const entries = Object.keys(value)
			.filter(key => depth !== 0 || !excluded.has(key))
			.sort();
		emit("{");
		entries.forEach((key, index) => {
			if (index) emit(",");
			emit(JSON.stringify(key));
			emit(":");
			streamCanonical(Reflect.get(value, key), excluded, emit, seen, depth + 1);
		});
		emit("}");
	}
	seen.delete(value);
}

export function canonicalizeIntentCommand(
	value: unknown,
	excludedKeys: ReadonlySet<string> = DEFAULT_EXCLUDED_KEYS,
): string {
	let result = "";
	streamCanonical(value, excludedKeys, chunk => {
		result += chunk;
		if (result.length > 2 * 1024 * 1024) throw new RangeError("intent command exceeds canonicalization limit");
	});
	return result;
}

export function fingerprintIntentCommand(
	value: unknown,
	excludedKeys: ReadonlySet<string> = DEFAULT_EXCLUDED_KEYS,
): string {
	const hash = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	streamCanonical(value, excludedKeys, chunk => {
		bytes += Buffer.byteLength(chunk);
		if (bytes > 2 * 1024 * 1024) throw new RangeError("intent command exceeds canonicalization limit");
		hash.update(chunk);
	});
	return hash.digest("hex");
}

interface IndexedState extends IntentOutcome {
	acceptedCount: number;
	terminal?: "applied" | "failed";
	poisoned?: boolean;
}
export class SessionIntentIndex {
	readonly #states = new Map<string, IndexedState>();
	readonly #poisoned = new Set<string>();
	readonly #summaryKeys: string[] = [];
	readonly #key = (origin: string, id: string): string => `${origin}\0${id}`;
	get size(): number {
		return this.#states.size;
	}
	clear(): void {
		this.#states.clear();
		this.#poisoned.clear();
		this.#summaryKeys.length = 0;
	}
	add(entry: unknown): "ignored" | "added" | "poisoned" {
		if (!isSessionPeerIntentEntry(entry)) return "ignored";
		const data = validateSessionPeerIntentData(record(entry).data);
		if (!data) {
			this.#poisoned.add("*");
			return "poisoned";
		}
		const key = this.#key(data.originSessionId, data.intentId);
		this.#rememberSummary(key);
		const prior = this.#states.get(key);
		if (!prior) {
			if (data.status !== "accepted") {
				this.#poisoned.add(key);
				return "poisoned";
			}
			this.#states.set(key, { ...data, acceptedCount: 1 });
			return "added";
		}
		if (
			prior.fingerprint !== data.fingerprint ||
			prior.command !== data.command ||
			prior.targetSessionId !== data.targetSessionId ||
			prior.targetSessionPath !== data.targetSessionPath
		)
			return this.#poison(key, prior);
		if (data.status === "accepted") {
			if (prior.terminal) return this.#poison(key, prior);
			prior.acceptedCount++;
			return "added";
		}
		if (prior.terminal) return this.#poison(key, prior);
		prior.terminal = data.status;
		prior.status = data.status;
		if (data.errorCode !== undefined) prior.errorCode = data.errorCode;
		return "added";
	}
	#poison(key: string, state?: IndexedState): "poisoned" {
		this.#poisoned.add(key);
		if (state) state.poisoned = true;
		return "poisoned";
	}
	poison(originSessionId: string, intentId: string): void {
		const key = this.#key(originSessionId, intentId);
		this.#poison(key, this.#states.get(key));
	}
	lookup(originSessionId: string, intentId: string, fingerprint?: string): IntentOutcome | undefined {
		const key = this.#key(originSessionId, intentId);
		const state = this.#states.get(key);
		if (!state) return undefined;
		if (this.#poisoned.has("*") || this.#poisoned.has(key)) return { ...state, status: "unknown", poisoned: true };
		if (fingerprint !== undefined && state.fingerprint !== fingerprint)
			return { ...state, status: "unknown", errorCode: "intent_conflict" };
		return { ...state };
	}
	exactLookup(originSessionId: string, intentId: string, fingerprint?: string): IntentLookup {
		const key = this.#key(originSessionId, intentId);
		const state = this.#states.get(key);
		if (this.#poisoned.has("*") || this.#poisoned.has(key)) {
			return {
				kind: "unknown_poison",
				...(state ? { outcome: { ...state, status: "unknown", poisoned: true } } : {}),
			};
		}
		if (!state) return { kind: "absent" };
		if (fingerprint !== undefined && state.fingerprint !== fingerprint)
			return { kind: "conflict", outcome: { ...state } };
		return { kind: state.status === "accepted" ? "accepted_only" : "terminal", outcome: { ...state } };
	}
	isPoisoned(originSessionId?: string, intentId?: string): boolean {
		return (
			this.#poisoned.has("*") ||
			(originSessionId !== undefined &&
				intentId !== undefined &&
				this.#poisoned.has(this.#key(originSessionId, intentId)))
		);
	}
	summaries(limit = 256): readonly IntentSummary[] {
		const bounded = Math.max(0, Math.min(256, limit));
		return this.#summaryKeys
			.slice(-bounded)
			.map(key => {
				const state = this.#states.get(key);
				return state
					? {
							intentId: state.intentId,
							originSessionId: state.originSessionId,
							command: state.command,
							status: state.status,
							...(state.errorCode ? { errorCode: state.errorCode } : {}),
						}
					: undefined;
			})
			.filter((state): state is IntentSummary => state !== undefined);
	}
	#rememberSummary(key: string): void {
		const prior = this.#summaryKeys.indexOf(key);
		if (prior >= 0) this.#summaryKeys.splice(prior, 1);
		this.#summaryKeys.push(key);
		if (this.#summaryKeys.length > 256) this.#summaryKeys.shift();
	}
}

export interface SessionIntentLedgerOptions {
	index?: SessionIntentIndex;
	append: (data: SessionPeerIntentData) => Promise<void> | void;
	flushDurable: () => Promise<void>;
	persistence?: IntentPersistence;
	beforeInvoke?: (input: Omit<SessionPeerIntentData, "status">) => Promise<boolean> | boolean;
	captureLifecycleEpoch?: () => unknown;
	beginEffect?: (
		input: Omit<SessionPeerIntentData, "status">,
		expectedEpoch: unknown,
	) => Promise<SessionIntentEffectToken | undefined> | SessionIntentEffectToken | undefined;
	dormantLookup?: (
		originSessionId: string,
		intentId: string,
		signal: AbortSignal,
	) => Promise<IntentOutcome | undefined>;
}
export interface SessionIntentEffectToken {
	markInvoked(): boolean;
	release(): void;
}
export interface SessionIntentStatusEvent {
	readonly data: SessionPeerIntentData;
}
export interface SessionIntentAdmitOptions {
	readonly preAccept?: () => boolean;
}
export class SessionIntentLedger {
	readonly index: SessionIntentIndex;
	#append: SessionIntentLedgerOptions["append"];
	readonly #basePersistence: Exclude<IntentPersistence, "degraded">;
	#flush: () => Promise<void>;
	#captureLifecycleEpoch?: SessionIntentLedgerOptions["captureLifecycleEpoch"];
	#beginEffect?: SessionIntentLedgerOptions["beginEffect"];
	#beforeInvoke?: SessionIntentLedgerOptions["beforeInvoke"];
	#dormantLookup?: SessionIntentLedgerOptions["dormantLookup"];
	#dormantKey: string | undefined;
	#dormantPromise: Promise<IntentOutcome | undefined> | undefined;
	#degraded = false;
	#closing = false;
	#lane: Promise<void> = Promise.resolve();
	readonly #inflight = new Map<string, number>();
	readonly #owned = new Set<Promise<void>>();
	readonly #statusListeners = new Set<(event: SessionIntentStatusEvent) => void>();
	#dormantController?: AbortController;
	constructor(options: SessionIntentLedgerOptions) {
		this.index = options.index ?? new SessionIntentIndex();
		this.#append = options.append;
		this.#beginEffect = options.beginEffect;
		this.#captureLifecycleEpoch = options.captureLifecycleEpoch;
		this.#dormantLookup = options.dormantLookup;
		this.#flush = options.flushDurable;
		this.#beforeInvoke = options.beforeInvoke;
		this.#basePersistence = options.persistence === "process_lifetime" ? "process_lifetime" : "durable";
		this.#degraded = options.persistence === "degraded";
	}
	get degraded(): boolean {
		return this.#degraded || this.index.isPoisoned();
	}
	beginDispose(): void {
		this.#closing = true;
	}
	isDisposing(): boolean {
		return this.#closing;
	}
	subscribeStatus(listener: (event: SessionIntentStatusEvent) => void): () => void {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	}
	#publishStatus(data: SessionPeerIntentData): void {
		const event = Object.freeze({ data: Object.freeze({ ...data }) });
		for (const listener of [...this.#statusListeners]) {
			try {
				Promise.resolve(listener(event)).catch(() => undefined);
			} catch {}
		}
	}
	/**
	 * Persists the accepted marker in a predeclared transition target before
	 * the caller commits the identity change.
	 */
	async prepareTarget(
		input: Omit<SessionPeerIntentData, "status">,
		appendTarget: (data: SessionPeerIntentData) => unknown,
		flushTarget: () => unknown,
	): Promise<IntentOutcome> {
		if (this.#closing || this.degraded) return { ...input, status: "unknown", poisoned: true };
		const marker: SessionPeerIntentData = { ...input, status: "accepted" };
		try {
			await appendTarget(marker);
			await flushTarget();
			const existing = this.index.exactLookup(marker.originSessionId, marker.intentId, marker.fingerprint);
			if (existing.kind === "absent") {
				if (
					this.index.add({ type: "custom", customType: SESSION_PEER_INTENT_CUSTOM_TYPE, data: marker }) ===
					"poisoned"
				) {
					this.#degraded = true;
					return { ...input, status: "unknown", poisoned: true };
				}
			} else if (existing.kind !== "accepted_only") {
				this.#degraded = true;
				return { ...input, status: "unknown", poisoned: true };
			}
			this.#publishStatus(marker);
			return marker;
		} catch (error) {
			this.#degraded = true;
			return {
				...input,
				status: "unknown",
				poisoned: true,
				errorCode: error instanceof Error ? error.name : "persistence",
			};
		}
	}

	/** Stops new work and waits at most the bounded drain window for admitted work. */
	async close(timeoutMs = 15_000): Promise<void> {
		this.beginDispose();
		this.#dormantController?.abort();
		const pending = [...this.#owned];
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (pending.length > 0) {
				await Promise.race([
					Promise.allSettled(pending).then(() => undefined),
					new Promise<void>(resolve => {
						timer = setTimeout(resolve, Math.max(0, timeoutMs));
						timer.unref?.();
					}),
				]);
			}
		} finally {
			if (timer) clearTimeout(timer);
			this.#owned.clear();
			this.#inflight.clear();
		}
	}
	get persistence(): IntentPersistence {
		return this.degraded ? "degraded" : this.#basePersistence;
	}
	lookupExact(origin: string, id: string, fingerprint?: string): IntentLookup {
		const exact = this.index.exactLookup(origin, id, fingerprint);
		if (exact.kind === "accepted_only" && !this.#inflight.has(`${origin}\0${id}`))
			return {
				kind: "unknown_poison",
				outcome: {
					...(exact.outcome ?? {
						v: 1,
						originSessionId: origin,
						intentId: id,
						fingerprint: fingerprint ?? "",
						command: "",
					}),
					status: "unknown",
					poisoned: true,
				},
			};
		return exact;
	}
	lookup(origin: string, id: string, fingerprint?: string): IntentOutcome | undefined {
		const outcome = this.index.lookup(origin, id, fingerprint);
		if (!outcome) return undefined;
		if (this.#degraded) return { ...outcome, status: "unknown", poisoned: true };
		if (outcome.status === "accepted" && !this.#inflight.has(`${origin}\0${id}`)) {
			return { ...outcome, status: "unknown" };
		}
		return outcome;
	}
	snapshotSummaries(limit = 256): readonly IntentSummary[] {
		const summaries = this.index.summaries(limit);
		return summaries.map(summary =>
			this.#degraded ||
			(summary.status === "accepted" && !this.#inflight.has(`${summary.originSessionId}\0${summary.intentId}`))
				? { ...summary, status: "unknown" as const }
				: summary,
		);
	}
	async lookupWithRecovery(
		originSessionId: string,
		intentId: string,
		signal?: AbortSignal,
	): Promise<IntentOutcome | undefined> {
		const local = this.lookup(originSessionId, intentId);
		const lookupDormant = this.#dormantLookup;
		if (local || !lookupDormant) return local;
		const key = `${originSessionId}\0${intentId}`;
		if (this.#dormantKey && this.#dormantKey !== key)
			return {
				v: 1,
				originSessionId,
				intentId,
				fingerprint: "",
				command: "",
				status: "unknown",
				errorCode: "backpressure",
			};
		if (!this.#dormantPromise) {
			this.#dormantKey = key;
			const controller = new AbortController();
			this.#dormantController = controller;
			const timer = setTimeout(() => controller.abort(), 5000);
			timer.unref?.();
			const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<IntentOutcome>((_, reject) => {
				timeoutTimer = setTimeout(() => reject(new Error("dormant lookup timeout")), 5000);
				timeoutTimer.unref?.();
			});
			this.#dormantPromise = Promise.race([
				Promise.resolve(lookupDormant(originSessionId, intentId, combined)),
				timeout,
			])
				.catch(() => ({
					v: 1 as const,
					originSessionId,
					intentId,
					fingerprint: "",
					command: "",
					status: "unknown" as const,
					errorCode: "dormant_lookup",
				}))
				.finally(() => {
					clearTimeout(timer);
					if (timeoutTimer) clearTimeout(timeoutTimer);
					this.#dormantController = undefined;
					this.#dormantPromise = undefined;
					this.#dormantKey = undefined;
				});
		}
		return this.#dormantPromise;
	}
	async admit(
		input: Omit<SessionPeerIntentData, "status">,
		effect?: () => Promise<"applied" | "failed"> | "applied" | "failed",
		options: SessionIntentAdmitOptions = {},
	): Promise<IntentOutcome> {
		const immediate = this.index.exactLookup(input.originSessionId, input.intentId, input.fingerprint);
		if (immediate.kind === "conflict") return { ...input, status: "unknown", errorCode: "intent_conflict" };
		if (immediate.kind === "accepted_only" && !this.#inflight.has(`${input.originSessionId}\0${input.intentId}`))
			return { ...input, status: "unknown", poisoned: true };
		if (immediate.kind !== "absent") return immediate.outcome ?? { ...input, status: "unknown", poisoned: true };
		if (this.#owned.size >= 256) return { ...input, status: "unknown", errorCode: "backpressure" };
		const owned = Promise.withResolvers<void>();
		this.#owned.add(owned.promise);
		try {
			const expectedEpoch = this.#captureLifecycleEpoch?.();
			const key = `${input.originSessionId}\0${input.intentId}`;
			let accepted = false;
			const admission: IntentOutcome = await this.#serialize<IntentOutcome>(async (): Promise<IntentOutcome> => {
				if (this.#closing || this.degraded) return { ...input, status: "unknown" as const, poisoned: true };
				const prior = this.index.exactLookup(input.originSessionId, input.intentId, input.fingerprint);
				if (prior.kind === "conflict")
					return { ...input, status: "unknown" as const, errorCode: "intent_conflict" };
				if (prior.kind !== "absent")
					return prior.outcome ?? { ...input, status: "unknown" as const, poisoned: true };
				if (this.#owned.size >= 256 || this.#inflight.size >= 256)
					return { ...input, status: "unknown" as const, errorCode: "backpressure" };
				const { errorCode: _errorCode, ...markerInput } = input;
				const marker: SessionPeerIntentData = { ...markerInput, status: "accepted" };
				if (options.preAccept && !options.preAccept())
					return { ...input, status: "unknown", errorCode: "cancelled" };
				try {
					await this.#append(marker);
					await this.#flush();
					const indexed = this.index.exactLookup(marker.originSessionId, marker.intentId, marker.fingerprint);
					if (indexed.kind === "absent") {
						const result = this.index.add({
							type: "custom",
							customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
							data: marker,
						});
						if (result === "poisoned") throw new Error("intent index poisoned");
					} else if (indexed.kind === "conflict" || indexed.kind === "unknown_poison")
						throw new Error("intent index conflict");
					this.#inflight.set(key, Date.now());
					this.#publishStatus(marker);
					accepted = true;
					return marker;
				} catch (error) {
					this.#degraded = true;
					return {
						...input,
						status: "unknown" as const,
						poisoned: true,
						errorCode: error instanceof Error ? error.name : "persistence",
					};
				}
			});
			if (!accepted || !effect || admission.status !== "accepted") {
				if (accepted && !effect) this.#inflight.delete(key);
				return admission;
			}
			if (this.#closing) {
				this.#inflight.delete(key);
				return { ...input, status: "unknown", poisoned: true };
			}
			let status: "applied" | "failed";
			let token: SessionIntentEffectToken | undefined;
			try {
				if (this.#beforeInvoke && !(await this.#beforeInvoke(input))) throw new Error("intent admission changed");
				token = this.#beginEffect
					? await this.#beginEffect(input, expectedEpoch)
					: { markInvoked: () => true, release() {} };
				if (!token?.markInvoked()) throw new Error("intent effect gate rejected");
				const context = { ledger: this, token: { active: true } };
				try {
					status = await intentEffectContext.run(input, () => intentLedgerContext.run(context, () => effect()));
				} finally {
					context.token.active = false;
				}
			} catch (error) {
				token?.release();
				this.#inflight.delete(key);
				if (error instanceof Error && error.message === "intent admission changed") {
					return await this.recordTerminal(input, "failed");
				}
				this.index.poison(input.originSessionId, input.intentId);
				return { ...input, status: "unknown", poisoned: true };
			}
			try {
				return await this.recordTerminal(input, status);
			} finally {
				token?.release();
			}
		} finally {
			owned.resolve();
			this.#owned.delete(owned.promise);
		}
	}
	async recordTerminal(
		input: Omit<SessionPeerIntentData, "status">,
		status: "applied" | "failed",
	): Promise<IntentOutcome> {
		const key = `${input.originSessionId}\0${input.intentId}`;
		return this.#serialize(async () => {
			if ((this.#closing && !this.#inflight.has(key)) || this.degraded)
				return { ...input, status: "unknown", poisoned: true };
			const prior = this.index.exactLookup(input.originSessionId, input.intentId, input.fingerprint);
			if (prior.kind === "conflict") return { ...input, status: "unknown", errorCode: "intent_conflict" };
			if (prior.kind !== "accepted_only") return prior.outcome ?? { ...input, status: "unknown", poisoned: true };
			const { errorCode, ...markerInput } = input;
			const marker: SessionPeerIntentData =
				status === "failed"
					? { ...markerInput, status, errorCode: errorCode ?? "failed" }
					: { ...markerInput, status };
			try {
				await this.#append(marker);
				await this.#flush();
				const indexed = this.index.exactLookup(marker.originSessionId, marker.intentId, marker.fingerprint);
				if (indexed.kind === "accepted_only") {
					const result = this.index.add({
						type: "custom",
						customType: SESSION_PEER_INTENT_CUSTOM_TYPE,
						data: marker,
					});
					if (result === "poisoned") throw new Error("intent index poisoned");
				} else if (indexed.kind !== "terminal" || indexed.outcome?.status !== marker.status) {
					throw new Error("intent index conflict");
				}
				this.#inflight.delete(key);
				this.#publishStatus(marker);
				return marker;
			} catch (error) {
				this.#degraded = true;
				this.#inflight.delete(key);
				return {
					...input,
					status: "unknown",
					poisoned: true,
					errorCode: error instanceof Error ? error.name : "persistence",
				};
			}
		});
	}
	#serialize<T>(task: () => Promise<T>): Promise<T> {
		const context = intentLedgerContext.getStore();
		if (context?.ledger === this && context.token.active) return task();
		const next = this.#lane.then(task, task);
		this.#lane = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
}
