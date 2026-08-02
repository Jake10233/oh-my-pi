import type { ExtensionAskDialogResult } from "../extensibility/extensions/types";
import { fingerprintIntentCommand } from "./session-intent-ledger";

export type SessionPeerUiMethod = "select" | "editor" | "input" | "confirm" | "askDialog";
export type SessionPeerUiCancel = { readonly kind: "cancel" };
export type SessionPeerUiValue = string | boolean | ExtensionAskDialogResult | SessionPeerUiCancel | undefined;
export interface SessionPeerUiRequest {
	readonly id: string;
	readonly method: SessionPeerUiMethod;
	readonly originSessionId: string;
	readonly generation: number;
	readonly deadline?: number;
	readonly payload: Readonly<Record<string, unknown>>;
}
export interface SessionPeerUiResponse {
	readonly responseId: string;
	readonly requestId: string;
	readonly peerId: string;
	readonly sessionId: string;
	readonly generation: number;
	readonly value?: unknown;
}
export type SessionPeerUiTerminalReason =
	| "answered"
	| "cancelled"
	| "deadline"
	| "unavailable"
	| "session_busy"
	| "stale_session"
	| "unknown";
export interface SessionPeerUiOutcome {
	readonly requestId: string;
	readonly reason: SessionPeerUiTerminalReason;
	readonly winner?: "mac" | string;
	readonly responseId?: string;
	readonly value?: SessionPeerUiValue;
}
export interface SessionPeerUiPending {
	readonly request: Readonly<SessionPeerUiRequest>;
}
export interface SessionPeerUiResponder {
	readonly peerId: string;
	readonly writable?: boolean;
	send(request: Readonly<SessionPeerUiRequest>): void | Promise<void>;
	onOutcome?(outcome: Readonly<SessionPeerUiOutcome>): void | Promise<void>;
}
export type SessionPeerUiEvent =
	| { readonly type: "ui_request"; readonly request: Readonly<SessionPeerUiRequest> }
	| { readonly type: "ui_request_end"; readonly outcome: Readonly<SessionPeerUiOutcome> }
	| { readonly type: "transition"; readonly generation: number; readonly originSessionId: string };
export interface SessionPeerUiBrokerOptions {
	readonly originSessionId?: string;
	readonly generation?: number;
	onEvent?: (event: SessionPeerUiEvent) => void;
	onError?: (error: unknown, operation: string) => void;
}
export interface SessionPeerUiRequestOptions {
	readonly signal?: AbortSignal;
	readonly deadline?: number;
	readonly originSessionId?: string;
	readonly generation?: number;
	readonly local?: (signal: AbortSignal) => Promise<unknown>;
	readonly ownerKey?: string;
}
export type SessionPeerUiAnswerResult =
	| "accepted"
	| "duplicate"
	| "intent_conflict"
	| "stale_session"
	| "unknown"
	| "malformed";
export interface SessionPeerUiTransitionToken {
	readonly generation: number;
	readonly originSessionId: string;
	readonly admittedRequestIds: readonly string[];
	readonly ownerKey?: string;
	readonly fromGeneration: number;
	readonly fromOriginSessionId: string;
}
export type SessionPeerUiTransitionPreflight =
	| { readonly ok: true; readonly token: SessionPeerUiTransitionToken }
	| { readonly ok: false; readonly reason: "session_busy" };
const MAX_REQUESTS = 64,
	MAX_REQUEST_BYTES = 256 * 1024,
	MAX_TOTAL_BYTES = 4 * 1024 * 1024,
	MAX_OUTCOMES = 256,
	MAX_OUTCOME_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const sizeOf = (value: unknown): number => {
	try {
		return encoder.encode(JSON.stringify(value) ?? "null").byteLength;
	} catch {
		return MAX_REQUEST_BYTES + 1;
	}
};
const hasOnlyKeys = (value: object, keys: readonly string[]): boolean => {
	const allowed = new Set(keys);
	return Object.keys(value).every(key => allowed.has(key));
};
const isNonemptyId = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= 256;
const validMethod = (value: unknown): value is SessionPeerUiMethod =>
	value === "select" || value === "editor" || value === "input" || value === "confirm" || value === "askDialog";
const isCancel = (value: unknown): value is SessionPeerUiCancel => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as { readonly kind?: unknown };
	return candidate.kind === "cancel" && Object.keys(value).length === 1;
};
const isStringArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(item => typeof item === "string");
const isAskDialogValue = (value: unknown): value is ExtensionAskDialogResult => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as { readonly kind?: unknown; readonly results?: unknown };
	if (candidate.kind === "chat") return Object.keys(value).length === 1;
	if (candidate.kind !== "submit" || !hasOnlyKeys(value, ["kind", "results"]) || !Array.isArray(candidate.results))
		return false;
	return candidate.results.every(valueItem => {
		if (typeof valueItem !== "object" || valueItem === null || Array.isArray(valueItem)) return false;
		if (
			!hasOnlyKeys(valueItem, [
				"id",
				"question",
				"options",
				"multi",
				"selectedOptions",
				"customInput",
				"note",
				"timedOut",
			])
		)
			return false;
		const item = valueItem as {
			readonly id?: unknown;
			readonly question?: unknown;
			readonly options?: unknown;
			readonly multi?: unknown;
			readonly selectedOptions?: unknown;
			readonly customInput?: unknown;
			readonly note?: unknown;
			readonly timedOut?: unknown;
		};
		if (typeof item.id !== "string" || typeof item.question !== "string" || !isStringArray(item.options))
			return false;
		if (typeof item.multi !== "boolean" || !isStringArray(item.selectedOptions)) return false;
		if (item.customInput !== undefined && typeof item.customInput !== "string") return false;
		if (item.note !== undefined && typeof item.note !== "string") return false;
		return item.timedOut === undefined || typeof item.timedOut === "boolean";
	});
};
const validLocalValue = (method: SessionPeerUiMethod, value: unknown): value is SessionPeerUiValue => {
	if (method === "confirm") return typeof value === "boolean";
	if (method === "askDialog") return value === undefined || isCancel(value) || isAskDialogValue(value);
	return value === undefined || typeof value === "string" || isCancel(value);
};
const validPeerValue = (method: SessionPeerUiMethod, value: unknown): value is SessionPeerUiValue => {
	if (method === "confirm") return typeof value === "boolean";
	if (method === "askDialog") return isCancel(value) || isAskDialogValue(value);
	return typeof value === "string" || isCancel(value);
};
const validRequest = (value: unknown): value is SessionPeerUiRequest => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	if (!hasOnlyKeys(value, ["id", "method", "originSessionId", "generation", "deadline", "payload"])) return false;
	const candidate = value as {
		readonly id?: unknown;
		readonly method?: unknown;
		readonly originSessionId?: unknown;
		readonly generation?: unknown;
		readonly deadline?: unknown;
		readonly payload?: unknown;
	};
	if (!isNonemptyId(candidate.id) || !validMethod(candidate.method) || !isNonemptyId(candidate.originSessionId))
		return false;
	if (!Number.isSafeInteger(candidate.generation) || Number(candidate.generation) < 0) return false;
	if (typeof candidate.payload !== "object" || candidate.payload === null || Array.isArray(candidate.payload))
		return false;
	if (!validPayload(candidate.method as SessionPeerUiMethod, candidate.payload as Record<string, unknown>))
		return false;
	return (
		candidate.deadline === undefined ||
		(typeof candidate.deadline === "number" && Number.isFinite(candidate.deadline))
	);
};
const validPayload = (method: SessionPeerUiMethod, payload: Record<string, unknown>): boolean => {
	const keys = (value: Record<string, unknown>, allowed: readonly string[]) => hasOnlyKeys(value, allowed);
	const text = (value: unknown, max = MAX_REQUEST_BYTES) =>
		typeof value === "string" && encoder.encode(value).byteLength <= max;
	const optionalText = (key: string) => payload[key] === undefined || text(payload[key]);
	if (method === "select") {
		if (
			!keys(payload, [
				"title",
				"options",
				"initialIndex",
				"selectionMarker",
				"checkedIndices",
				"markableCount",
				"helpText",
			]) ||
			!optionalText("title") ||
			!optionalText("helpText")
		)
			return false;
		return (
			Array.isArray(payload.options) &&
			payload.options.length <= 256 &&
			payload.options.every(option => text(option, 4096))
		);
	}
	if (method === "askDialog") {
		if (!keys(payload, ["questions"]) || !Array.isArray(payload.questions) || payload.questions.length > 64)
			return false;
		return payload.questions.every(question => {
			if (typeof question !== "object" || question === null || Array.isArray(question)) return false;
			const item = question as Record<string, unknown>;
			if (
				!keys(item, ["id", "question", "header", "options", "multi", "recommended"]) ||
				!text(item.question) ||
				(item.id !== undefined && !text(item.id, 256)) ||
				(item.header !== undefined && !text(item.header, 4096))
			)
				return false;
			if (item.options === undefined) return true;
			if (!Array.isArray(item.options) || item.options.length > 256) return false;
			return item.options.every(option => {
				if (typeof option !== "object" || option === null || Array.isArray(option)) return false;
				const choice = option as Record<string, unknown>;
				return (
					keys(choice, ["label", "description", "preview"]) &&
					text(choice.label, 4096) &&
					(choice.description === undefined || text(choice.description, 4096)) &&
					(choice.preview === undefined || text(choice.preview, 64 * 1024))
				);
			});
		});
	}
	const allowed = method === "confirm" ? ["title", "message"] : ["title", "prefill", "placeholder", "helpText"];
	if (
		!keys(payload, allowed) ||
		!optionalText("title") ||
		!optionalText("message") ||
		!optionalText("prefill") ||
		!optionalText("placeholder") ||
		!optionalText("helpText")
	)
		return false;
	return true;
};
const validResponse = (value: unknown): value is SessionPeerUiResponse => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	if (!hasOnlyKeys(value, ["responseId", "requestId", "peerId", "sessionId", "generation", "value"])) return false;
	const candidate = value as {
		readonly responseId?: unknown;
		readonly requestId?: unknown;
		readonly peerId?: unknown;
		readonly sessionId?: unknown;
		readonly generation?: unknown;
	};
	if (!isNonemptyId(candidate.responseId) || !isNonemptyId(candidate.requestId)) return false;
	if (!isNonemptyId(candidate.peerId) || !isNonemptyId(candidate.sessionId)) return false;
	return Number.isSafeInteger(candidate.generation) && Number(candidate.generation) >= 0;
};
interface Pending {
	readonly request: SessionPeerUiRequest;
	readonly bytes: number;
	readonly resolve: (outcome: SessionPeerUiOutcome) => void;
	readonly signal?: AbortSignal;
	readonly onAbort: () => void;
	readonly presentation: AbortController;
	readonly localActive: boolean;
	readonly ownerKey?: string;
	timer?: ReturnType<typeof setTimeout>;
}
interface Cached {
	readonly fingerprint: string;
	readonly bytes: number;
}
export class SessionPeerUiBroker {
	readonly #responders = new Map<string, SessionPeerUiResponder>();
	readonly #pending = new Map<string, Pending>();
	readonly #transitionTokens = new WeakSet<object>();
	#transitionFence: SessionPeerUiTransitionToken | undefined;
	readonly #listeners = new Set<(event: SessionPeerUiEvent) => void>();
	readonly #outcomes = new Map<string, Cached>();
	#outcomeBytes = 0;
	#originSessionId: string;
	#generation: number;
	readonly #onError?: (error: unknown, operation: string) => void;
	#seq = 0;
	#total = 0;
	#disposed = false;

	constructor(options: SessionPeerUiBrokerOptions = {}) {
		this.#originSessionId = options.originSessionId ?? "session";
		this.#generation = options.generation ?? 0;
		this.#onError = options.onError;
		if (options.onEvent) this.#listeners.add(options.onEvent);
	}
	subscribe(listener: (event: SessionPeerUiEvent) => void): () => void {
		if (this.#disposed) return () => {};
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	get generation(): number {
		return this.#generation;
	}

	get originSessionId(): string {
		return this.#originSessionId;
	}

	get pending(): readonly SessionPeerUiPending[] {
		return this.pendingSnapshot;
	}

	get pendingSnapshot(): readonly SessionPeerUiPending[] {
		return [...this.#pending.values()]
			.filter(pending => pending.request.generation === this.#generation)
			.map(pending => ({ request: this.#copyRequest(pending.request) }));
	}

	registerResponder(responder: SessionPeerUiResponder): () => void {
		if (this.#disposed || !isNonemptyId(responder.peerId)) return () => undefined;
		this.#responders.set(responder.peerId, responder);
		if (responder.writable !== false) {
			for (const pending of this.#pending.values()) {
				if (pending.request.generation === this.#generation) this.#sendRequest(responder, pending.request);
			}
		}
		return () => {
			if (this.#responders.get(responder.peerId) === responder) this.#responders.delete(responder.peerId);
		};
	}

	addResponder(responder: SessionPeerUiResponder): () => void {
		return this.registerResponder(responder);
	}

	request(
		input: Omit<SessionPeerUiRequest, "id" | "originSessionId" | "generation">,
		options: SessionPeerUiRequestOptions = {},
	): Promise<SessionPeerUiOutcome> {
		const deadline = options.deadline ?? input.deadline;
		const request: SessionPeerUiRequest = {
			...input,
			id: `ui-${++this.#seq}`,
			originSessionId: options.originSessionId ?? this.#originSessionId,
			generation: options.generation ?? this.#generation,
			...(deadline === undefined ? {} : { deadline }),
			payload: structuredClone(input.payload),
		};
		const requestId = request.id;
		if (!validRequest(request)) return Promise.resolve({ requestId, reason: "unavailable" });
		const bytes = sizeOf(request);

		if (
			this.#disposed ||
			this.#transitionFence !== undefined ||
			request.generation !== this.#generation ||
			bytes > MAX_REQUEST_BYTES ||
			this.#pending.size >= MAX_REQUESTS ||
			this.#total + bytes > MAX_TOTAL_BYTES
		) {
			return this.#localOnly(request, options);
		}

		const deferred = Promise.withResolvers<SessionPeerUiOutcome>();
		const presentation = new AbortController();
		const onAbort = () => {
			this.#finish(request.id, { requestId: request.id, reason: "cancelled" });
		};
		const pending: Pending = {
			request,
			bytes,
			resolve: deferred.resolve,
			signal: options.signal,
			onAbort,
			presentation,
			localActive: options.local !== undefined,
			ownerKey: options.ownerKey,
		};
		this.#pending.set(request.id, pending);
		this.#total += bytes;

		if (options.signal?.aborted) {
			onAbort();
			return deferred.promise;
		}
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (deadline !== undefined) {
			if (deadline <= Date.now()) {
				this.#finish(request.id, { requestId: request.id, reason: "deadline" });
				return deferred.promise;
			}
			pending.timer = setTimeout(
				() => this.#finish(request.id, { requestId: request.id, reason: "deadline" }),
				deadline - Date.now(),
			);
			pending.timer.unref();
		}

		this.#emit({ type: "ui_request", request: this.#copyRequest(request) });
		for (const responder of this.#responders.values()) {
			if (responder.writable !== false) this.#sendRequest(responder, request);
		}
		if (options.local) this.#runLocal(request.id, request.method, options.local, presentation.signal);
		return deferred.promise;
	}

	answerLocal(requestId: string, value?: unknown): boolean {
		const pending = this.#pending.get(requestId);
		return (
			pending !== undefined &&
			validLocalValue(pending.request.method, value) &&
			this.#finish(requestId, { requestId, reason: "answered", winner: "mac", value })
		);
	}

	answerPeer(response: SessionPeerUiResponse): SessionPeerUiAnswerResult {
		if (!validResponse(response)) return "malformed";
		const key = `${response.peerId}\0${response.sessionId}\0${response.generation}\0${response.responseId}`;
		const fingerprint = this.#fingerprint(response.requestId, response.value);
		if (!fingerprint) return "malformed";
		const cached = this.#outcomes.get(key);
		if (cached) return cached.fingerprint === fingerprint ? "duplicate" : "intent_conflict";
		if (response.sessionId !== this.#originSessionId || response.generation !== this.#generation)
			return "stale_session";
		const pending = this.#pending.get(response.requestId);
		if (!pending) return "unknown";
		if (!validPeerValue(pending.request.method, response.value)) return "malformed";
		const outcome: SessionPeerUiOutcome = {
			requestId: response.requestId,
			reason: "answered",
			winner: response.peerId,
			responseId: response.responseId,
			value: response.value,
		};
		this.#remember(key, fingerprint);
		this.#finish(response.requestId, outcome);
		return "accepted";
	}

	respond(response: SessionPeerUiResponse): SessionPeerUiAnswerResult {
		return this.answerPeer(response);
	}
	preflightTransition(
		generation: number,
		originSessionId: string,
		admittedRequestIds: readonly string[] = [],
		ownerKey?: string,
	): SessionPeerUiTransitionPreflight {
		const admitted = new Set(admittedRequestIds);
		for (const pending of this.#pending.values()) {
			if (admitted.has(pending.request.id) || (ownerKey !== undefined && pending.ownerKey === ownerKey))
				return { ok: false, reason: "session_busy" };
		}
		const token: SessionPeerUiTransitionToken = {
			generation,
			originSessionId,
			admittedRequestIds: [...admitted],
			...(ownerKey === undefined ? {} : { ownerKey }),
			fromGeneration: this.#generation,
			fromOriginSessionId: this.#originSessionId,
		};
		this.#transitionTokens.add(token);
		this.#transitionFence = token;
		return { ok: true, token };
	}

	commitTransition(
		token: SessionPeerUiTransitionToken,
		target: Pick<SessionPeerUiTransitionToken, "generation" | "originSessionId"> = token,
	): boolean {
		if (
			this.#disposed ||
			!this.#transitionTokens.has(token) ||
			token.fromGeneration !== this.#generation ||
			token.fromOriginSessionId !== this.#originSessionId
		) {
			return false;
		}
		this.#transitionTokens.delete(token);
		if (this.#transitionFence === token) this.#transitionFence = undefined;
		for (const requestId of [...this.#pending.keys()]) {
			if (!token.admittedRequestIds.includes(requestId))
				this.#finish(requestId, { requestId, reason: "unavailable" });
		}
		this.#generation = target.generation;
		this.#originSessionId = target.originSessionId;
		this.#emit({
			type: "transition",
			generation: target.generation,
			originSessionId: target.originSessionId,
		});
		return true;
	}
	rollbackTransition(token: SessionPeerUiTransitionToken): boolean {
		if (!this.#transitionTokens.has(token) || this.#transitionFence !== token) return false;
		this.#transitionTokens.delete(token);
		this.#transitionFence = undefined;
		return true;
	}

	transition(
		generation: number,
		sessionId = this.#originSessionId,
		admittedRequestIds: readonly string[] = [],
		ownerKey?: string,
	): SessionPeerUiTransitionPreflight {
		const preflight = this.preflightTransition(generation, sessionId, admittedRequestIds, ownerKey);
		if (preflight.ok) this.commitTransition(preflight.token);
		return preflight;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const [requestId, pending] of this.#pending) {
			if (!pending.localActive) this.#finish(requestId, { requestId, reason: "unavailable" });
		}
		this.#responders.clear();
		this.#listeners.clear();
	}

	hardAbort(): void {
		this.#disposed = true;
		for (const requestId of [...this.#pending.keys()]) this.#finish(requestId, { requestId, reason: "unavailable" });
		this.#responders.clear();
		this.#listeners.clear();
	}

	#runLocal(
		requestId: string,
		method: SessionPeerUiMethod,
		local: (signal: AbortSignal) => Promise<unknown>,
		signal: AbortSignal,
	): void {
		let result: Promise<unknown>;
		try {
			result = local(signal);
		} catch (error) {
			this.#report(error, "local");
			this.#finish(requestId, { requestId, reason: signal.aborted ? "cancelled" : "unavailable" });
			return;
		}
		void result.then(
			value => {
				if (!this.#pending.has(requestId)) return;
				if (validLocalValue(method, value)) this.answerLocal(requestId, value);
				else this.#finish(requestId, { requestId, reason: "unavailable" });
			},
			error => {
				if (!this.#pending.has(requestId)) return;
				this.#report(error, "local");
				this.#finish(requestId, { requestId, reason: signal.aborted ? "cancelled" : "unavailable" });
			},
		);
	}

	#localOnly(request: SessionPeerUiRequest, options: SessionPeerUiRequestOptions): Promise<SessionPeerUiOutcome> {
		if (!options.local) return Promise.resolve({ requestId: request.id, reason: "unavailable" });
		const presentation = new AbortController();
		const deferred = Promise.withResolvers<SessionPeerUiOutcome>();
		let settled = false;
		let timer: Timer | undefined;
		const finish = (outcome: SessionPeerUiOutcome) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			deferred.resolve(outcome);
		};
		const onAbort = () => {
			presentation.abort();
			finish({ requestId: request.id, reason: "cancelled" });
		};
		if (options.signal?.aborted) {
			onAbort();
			return deferred.promise;
		}
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const deadline = options.deadline ?? request.deadline;
		if (deadline !== undefined) {
			if (deadline <= Date.now()) {
				presentation.abort();
				finish({ requestId: request.id, reason: "deadline" });
				return deferred.promise;
			}
			timer = setTimeout(() => {
				presentation.abort();
				finish({ requestId: request.id, reason: "deadline" });
			}, deadline - Date.now());
			timer.unref();
		}
		let localResult: Promise<unknown>;
		try {
			localResult = options.local(presentation.signal);
		} catch (error) {
			this.#report(error, "local");
			finish({ requestId: request.id, reason: "unavailable" });
			return deferred.promise;
		}
		void localResult.then(
			value => {
				if (settled) return;
				if (validLocalValue(request.method, value)) {
					finish({ requestId: request.id, reason: "answered", winner: "mac", value });
				} else {
					finish({ requestId: request.id, reason: "unavailable" });
				}
			},
			error => {
				if (settled) return;
				this.#report(error, "local");
				finish({ requestId: request.id, reason: "unavailable" });
			},
		);
		return deferred.promise;
	}

	#finish(requestId: string, outcome: SessionPeerUiOutcome): boolean {
		const pending = this.#pending.get(requestId);
		if (!pending) return false;
		this.#pending.delete(requestId);
		this.#total -= pending.bytes;
		if (pending.timer) clearTimeout(pending.timer);
		pending.signal?.removeEventListener("abort", pending.onAbort);
		pending.presentation.abort();
		pending.resolve(outcome);

		const { value: _privateValue, ...publicOutcome } = outcome;
		this.#emit({ type: "ui_request_end", outcome: publicOutcome });
		for (const responder of this.#responders.values()) {
			if (responder.onOutcome) {
				this.#safeInvoke(() => responder.onOutcome?.(publicOutcome), "outcome");
			}
		}
		return true;
	}

	#fingerprint(requestId: string, value: unknown): string | undefined {
		try {
			return fingerprintIntentCommand({ requestId, value }, new Set());
		} catch {
			return undefined;
		}
	}

	#remember(key: string, fingerprint: string): void {
		const bytes = sizeOf({ key, fingerprint });
		this.#outcomes.set(key, { fingerprint, bytes });
		this.#outcomeBytes += bytes;
		while (this.#outcomes.size > MAX_OUTCOMES || this.#outcomeBytes > MAX_OUTCOME_BYTES) {
			const first = this.#outcomes.keys().next();
			if (first.done) break;
			const cached = this.#outcomes.get(first.value);
			if (cached) this.#outcomeBytes -= cached.bytes;
			this.#outcomes.delete(first.value);
		}
	}

	#sendRequest(responder: SessionPeerUiResponder, request: SessionPeerUiRequest): void {
		this.#safeInvoke(() => responder.send(this.#copyRequest(request)), "send");
	}

	#copyRequest(request: SessionPeerUiRequest): SessionPeerUiRequest {
		const clone = structuredClone(request) as SessionPeerUiRequest;
		const freeze = (value: object): void => {
			for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child);
			Object.freeze(value);
		};
		freeze(clone);
		return clone;
	}

	#emit(event: SessionPeerUiEvent): void {
		for (const listener of [...this.#listeners]) this.#safeInvoke(() => listener(event), "onEvent");
	}
	#safeInvoke(operation: () => void | Promise<void>, label: string): void {
		try {
			const result = operation();
			if (result && typeof result === "object" && "then" in result) {
				const then = Reflect.get(result, "then");
				if (typeof then === "function") void Promise.resolve(result).catch(error => this.#report(error, label));
			}
		} catch (error) {
			this.#report(error, label);
		}
	}

	#report(error: unknown, operation: string): void {
		try {
			this.#onError?.(error, operation);
		} catch {
			// Error reporting must not affect arbitration.
		}
	}
}
export const SESSION_PEER_UI_CAPS = {
	maxRequests: MAX_REQUESTS,
	maxRequestBytes: MAX_REQUEST_BYTES,
	maxTotalBytes: MAX_TOTAL_BYTES,
	maxOutcomes: MAX_OUTCOMES,
	maxOutcomeBytes: MAX_OUTCOME_BYTES,
} as const;
export const isSessionPeerUiRequest = validRequest;
export const isSessionPeerUiResponse = validResponse;
export const isSessionPeerUiValue = validPeerValue;
