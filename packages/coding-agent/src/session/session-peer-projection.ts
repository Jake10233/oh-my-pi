import type { AgentSession } from "./agent-session";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { SESSION_PEER_MAX_HOST_FRAME_BYTES, SESSION_PEER_MAX_SNAPSHOT_BYTES } from "./session-peer-protocol";

export const SESSION_PEER_HISTORY_MAX_ENTRIES = 256;
export const SESSION_PEER_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
export const SESSION_PEER_VISIT_MAX = 8192;
const CURSOR_VERSION = 1;
const encoder = new TextEncoder();
type JsonObject = Record<string, unknown>;

export interface SessionPeerPendingUiRequest {
	readonly request: {
		readonly id: string;
		readonly method: string;
		readonly originSessionId: string;
		readonly generation: number;
		readonly deadline?: number;
		readonly payload: unknown;
	};
}
export interface SessionPeerProjectionOptions {
	readonly endpointInstanceId: string;
	readonly revision: number;
	readonly sessionGeneration: number;
	readonly session: AgentSession;
	readonly manager: SessionManager;
	readonly capabilities?: unknown;
	readonly commandCatalog?: unknown;
	readonly modelCatalog?: unknown;
	readonly pendingUiRequests?: readonly SessionPeerPendingUiRequest[];
	readonly intentPersistence?: unknown;
	readonly intentSummaries?: readonly unknown[];
	readonly subagents?: unknown;
	readonly livePartial?: unknown;
	readonly historyLimit?: number;
}
export interface SessionPeerHistoryOptions {
	readonly endpointInstanceId: string;
	readonly revision: number;
	readonly sessionGeneration: number;
	readonly sessionId: string;
	readonly manager: SessionManager;
	readonly cursor?: string;
	readonly limit: number;
}
export interface SessionPeerHistoryPage {
	readonly entries: readonly JsonObject[];
	readonly cursor?: string;
	readonly chunkIndex: 0;
	readonly final: boolean;
	readonly truncated?: boolean;
	readonly leafId: string | null;
}

function object(value: unknown): JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}
function text(value: unknown, maxBytes: number): string {
	const source = typeof value === "string" ? value : String(value ?? "");
	if (encoder.encode(source).byteLength <= maxBytes) return source;
	let low = 0;
	let high = Math.min(source.length, maxBytes);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (encoder.encode(source.slice(0, middle)).byteLength <= maxBytes) low = middle;
		else high = middle - 1;
	}
	if (low > 0 && source.charCodeAt(low - 1) >= 0xd800 && source.charCodeAt(low - 1) <= 0xdbff) {
		low--;
	}
	return source.slice(0, low);
}
function sanitize(
	value: unknown,
	budget: number,
	depth = 0,
	seen = new WeakSet<object>(),
	visits = { count: 0 },
): unknown {
	visits.count++;
	if (visits.count > SESSION_PEER_VISIT_MAX) return { truncated: true, reason: "visit_cap" };
	if (budget <= 0) return { truncated: true };
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "bigint") return text(`${value}n`, Math.min(64, budget));
	if (typeof value === "number") return Number.isFinite(value) ? value : { truncated: true, reason: "non_finite" };
	if (typeof value === "string") return text(value, Math.min(64 * 1024, budget));
	if (typeof value !== "object") return undefined;
	if (seen.has(value)) return { truncated: true, reason: "cycle" };
	seen.add(value);
	try {
		if (depth > 16) return { truncated: true };
		if (Array.isArray(value)) {
			const result: unknown[] = [];
			let used = 2;
			for (let index = 0; index < Math.min(value.length, 4096); index++) {
				let item: unknown;
				try {
					item = value[index];
				} catch {
					item = { truncated: true, reason: "getter_error" };
				}
				const projected = sanitize(item, Math.max(64, budget - used - 32), depth + 1, seen, visits);
				const itemBytes = encodedSize(projected) + (result.length ? 1 : 0);
				if (used + itemBytes > budget) {
					result.push({ truncated: true });
					break;
				}
				result.push(projected);
				used += itemBytes;
			}
			if (value.length > result.length) result.push({ truncated: true });
			return result;
		}
		const result: JsonObject = {};
		let used = 2;
		let count = 0;
		try {
			for (const key in value) {
				let own = false;
				try {
					own = Object.hasOwn(value, key);
				} catch {
					result.truncated = true;
					break;
				}
				if (!own) continue;
				count++;
				if (count > 256) {
					result.truncated = true;
					break;
				}
				let item: unknown;
				try {
					item = (value as JsonObject)[key];
				} catch {
					item = { truncated: true, reason: "getter_error" };
				}
				if (key === "customType" && item === "session-peer-intent") return undefined;
				let safeKey = text(key, 4096);
				if (Object.hasOwn(result, safeKey)) {
					let suffix = 2;
					while (Object.hasOwn(result, `${safeKey}#${suffix}`)) suffix++;
					safeKey = `${safeKey}#${suffix}`;
				}
				const projected = sanitize(item, Math.max(64, budget - used - 32), depth + 1, seen, visits);
				const itemBytes = encodedSize(safeKey) + 1 + encodedSize(projected) + (used > 2 ? 1 : 0);
				if (used + itemBytes > budget) {
					result.truncated = true;
					break;
				}
				result[safeKey] = projected;
				used += itemBytes;
			}
		} catch {
			result.truncated = true;
		}
		return result;
	} finally {
		seen.delete(value);
	}
}
function encodedSize(value: unknown): number {
	try {
		return encoder.encode(JSON.stringify(value)).byteLength;
	} catch {
		return Number.MAX_SAFE_INTEGER;
	}
}
function bounded(value: unknown, budget: number): unknown {
	const projected = sanitize(value, budget);
	return projected === undefined ? { truncated: true, reason: "reserved_intent" } : projected;
}
export function projectSessionPeerEvent(value: unknown): JsonObject {
	const projected = bounded(value, SESSION_PEER_MAX_HOST_FRAME_BYTES - 256);
	if (projected && typeof projected === "object" && !Array.isArray(projected)) return projected as JsonObject;
	return { type: "event_truncated", truncated: true };
}
function sessionIdentity(manager: SessionManager): { sessionId: string; path?: string; leafId: string | null } {
	return manager.getSessionIdentityDescriptor();
}
function readSession(session: AgentSession): JsonObject {
	const model = session.model;
	return {
		model: model
			? bounded(
					{
						provider: model.provider,
						id: model.id,
						name: model.name,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						reasoning: model.reasoning,
					},
					128 * 1024,
				)
			: null,
		thinking: session.thinkingLevel ?? null,
		streaming: session.isStreaming,
		aborting: session.isAborting,
		compacting: session.isCompacting,
		queuedMessageCount: session.queuedMessageCount,
		modes: {
			steering: session.steeringMode,
			followUp: session.followUpMode,
			interrupt: session.interruptMode,
		},
		context: bounded(session.getContextUsage(), 128 * 1024),
	};
}
function isIntentEntry(entry: SessionEntry): boolean {
	const value = entry as unknown as JsonObject;
	return (
		value.customType === "session-peer-intent" ||
		(value.type === "custom" && object(value.data).customType === "session-peer-intent")
	);
}
function boundedPending(requests: readonly SessionPeerPendingUiRequest[]): readonly unknown[] {
	const result: unknown[] = [];
	let used = 2;
	for (const request of requests) {
		const projected = bounded(request, 256 * 1024);
		const bytes = encodedSize(projected) + (result.length ? 1 : 0);
		if (used + bytes > 4 * 1024 * 1024) {
			result.push({ truncated: true, reason: "pending_ui_budget" });
			break;
		}
		result.push(projected);
		used += bytes;
	}
	return result;
}
function catalog(value: unknown, budget: number): unknown {
	return bounded(value ?? [], budget);
}
/** Synchronously projects already-loaded state. It never opens or walks a journal. */
export function projectSessionSnapshot(options: SessionPeerProjectionOptions): JsonObject {
	const identity = sessionIdentity(options.manager);
	const pending = boundedPending(options.pendingUiRequests ?? []);
	const snapshot: JsonObject = {
		endpointInstanceId: options.endpointInstanceId,
		revision: options.revision,
		sessionGeneration: options.sessionGeneration,
		sessionId: text(identity.sessionId, 4096),
		sessionPath: identity.path ? text(identity.path, 4096) : undefined,
		cwd: text(options.manager.getCwd(), 4096),
		name: text(options.manager.getSessionName(), 4096),
		header: bounded(options.manager.getHeader(), 256 * 1024),
		leafId: identity.leafId,
		state: readSession(options.session),
		intentPersistence: bounded(options.intentPersistence ?? "process_lifetime", 64 * 1024),
		partial: bounded(options.livePartial, 512 * 1024),
		queue: bounded(options.session.getQueuedMessages(), 256 * 1024),
		pendingUiRequests: pending,
		capabilities: bounded(options.capabilities ?? {}, 256 * 1024),
		intentSummaries: bounded((options.intentSummaries ?? []).slice(0, 256), 512 * 1024),
		subagents: bounded(options.subagents ?? [], 1024 * 1024),
		commandCatalog: catalog(options.commandCatalog, 1024 * 1024),
		modelCatalog: catalog(options.modelCatalog, 3 * 1024 * 1024),
		history: { entries: [], truncated: false },
		truncation: {},
	};
	const historyLimit = Math.max(1, Math.min(50, Math.trunc(options.historyLimit ?? 50)));
	const page = options.manager.getActiveBranchPage({ limit: historyLimit });
	const projected = projectEntries(page.entries, 2 * 1024 * 1024);
	const nextBeforeEntryId = projected.truncated ? projected.oldestEntryId : page.nextBeforeEntryId;
	snapshot.history = { entries: projected.entries, truncated: page.truncated || projected.truncated };
	snapshot.historyCursor = makeHistoryCursor({
		v: CURSOR_VERSION,
		endpointInstanceId: options.endpointInstanceId,
		sessionId: identity.sessionId,
		sessionGeneration: options.sessionGeneration,
		issuanceRevision: options.revision,
		leafId: page.leafId,
		beforeEntryId: nextBeforeEntryId,
	});
	return fitSnapshot(snapshot, SESSION_PEER_MAX_SNAPSHOT_BYTES - 1024);
}
interface ProjectedEntries {
	readonly entries: readonly JsonObject[];
	readonly truncated: boolean;
	readonly oldestEntryId?: string;
}
function projectEntries(entries: readonly SessionEntry[], budget: number): ProjectedEntries {
	const visible = entries.filter(entry => !isIntentEntry(entry));
	const output: JsonObject[] = [];
	let used = 32;
	let truncated = false;
	for (const entry of visible) {
		if (containsOversizedText(entry) && output.length === 0 && budget <= SESSION_PEER_HISTORY_MAX_BYTES) {
			output.push({ id: entry.id, type: "truncated", truncated: true });
			truncated = true;
			break;
		}
		const projected = bounded(entry, Math.max(1024, budget - used - 64));
		const value = object(projected);
		const bytes = encodedSize(value) + 1;
		if (used + bytes > budget) {
			truncated = true;
			if (output.length === 0) output.push({ id: entry.id, type: "truncated", truncated: true });
			break;
		}
		output.push(value);
		used += bytes;
	}
	if (output.length < visible.length) truncated = true;
	return {
		entries: output,
		truncated,
		oldestEntryId: typeof output.at(-1)?.id === "string" ? (output.at(-1)?.id as string) : undefined,
	};
}
function containsOversizedText(
	value: unknown,
	seen = new WeakSet<object>(),
	depth = 0,
	visits = { count: 0 },
): boolean {
	visits.count++;
	if (visits.count > SESSION_PEER_VISIT_MAX || depth > 16) return true;
	if (typeof value === "string") return encoder.encode(value).byteLength > 64 * 1024;
	if (!value || typeof value !== "object" || seen.has(value)) return false;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			for (const item of value) if (containsOversizedText(item, seen, depth + 1, visits)) return true;
			return false;
		}
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			try {
				if (containsOversizedText((value as JsonObject)[key], seen, depth + 1, visits)) return true;
			} catch {
				return true;
			}
		}
		return false;
	} finally {
		seen.delete(value);
	}
}
function fitSnapshot(snapshot: JsonObject, max: number): JsonObject {
	if (encodedSize(snapshot) <= max) return snapshot;
	const truncation = object(snapshot.truncation);
	for (const [key, flag] of [
		["history", "history"],
		["modelCatalog", "modelCatalog"],
		["commandCatalog", "commandCatalog"],
		["subagents", "subagents"],
		["intentSummaries", "intentSummaries"],
		["partial", "partial"],
		["queue", "queue"],
	] as const) {
		snapshot[key] = { truncated: true };
		truncation[flag] = true;
		snapshot.truncation = truncation;
		if (encodedSize(snapshot) <= max) return snapshot;
	}
	snapshot.truncation = truncation;
	if (encodedSize(snapshot) <= max) return snapshot;
	const minimal: JsonObject = {
		endpointInstanceId: text(snapshot.endpointInstanceId, 4096),
		revision: snapshot.revision,
		sessionGeneration: snapshot.sessionGeneration,
		sessionId: text(snapshot.sessionId, 4096),
		sessionPath: text(snapshot.sessionPath, 4096),
		cwd: text(snapshot.cwd, 4096),
		name: text(snapshot.name, 4096),
		leafId: snapshot.leafId,
		pendingUiRequests: boundedPending(
			(snapshot.pendingUiRequests as readonly SessionPeerPendingUiRequest[] | undefined) ?? [],
		),
		truncation: { snapshot: true },
	};
	return encodedSize(minimal) <= max
		? minimal
		: { sessionId: text(snapshot.sessionId, 1024), revision: snapshot.revision, truncation: { snapshot: true } };
}

interface Cursor {
	v: number;
	endpointInstanceId: string;
	sessionId: string;
	sessionGeneration: number;
	issuanceRevision: number;
	leafId: string | null;
	beforeEntryId?: string;
}
function makeHistoryCursor(cursor: Cursor): string | undefined {
	if (!cursor.beforeEntryId) return undefined;
	return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}
function parseCursor(raw: string): Cursor {
	try {
		if (raw.length < 1 || raw.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error();
		const decoded = Buffer.from(raw, "base64url");
		if (decoded.byteLength > 4096) throw new Error();
		const parsed: unknown = JSON.parse(decoded.toString("utf8"));
		const value = object(parsed);
		const allowed = new Set([
			"v",
			"endpointInstanceId",
			"sessionId",
			"sessionGeneration",
			"issuanceRevision",
			"leafId",
			"beforeEntryId",
		]);
		if (Object.keys(value).some(key => !allowed.has(key))) throw new Error();
		if (
			value.v !== CURSOR_VERSION ||
			typeof value.endpointInstanceId !== "string" ||
			typeof value.sessionId !== "string" ||
			!Number.isSafeInteger(value.sessionGeneration) ||
			(value.sessionGeneration as number) < 0 ||
			!Number.isSafeInteger(value.issuanceRevision) ||
			(value.issuanceRevision as number) < 0 ||
			(typeof value.leafId !== "string" && value.leafId !== null) ||
			(value.beforeEntryId !== undefined && typeof value.beforeEntryId !== "string")
		)
			throw new Error();
		return value as unknown as Cursor;
	} catch {
		throw new SessionPeerProjectionError("invalid_request", "malformed history cursor");
	}
}
export type SessionPeerProjectionErrorCode = "invalid_request" | "stale_session" | "stale_revision";
export class SessionPeerProjectionError extends Error {
	readonly code: SessionPeerProjectionErrorCode;
	constructor(code: SessionPeerProjectionErrorCode, message: string) {
		super(message);
		this.name = "SessionPeerProjectionError";
		this.code = code;
	}
}

/** Reads only SessionManager's bounded active-branch page accessor. */
export function projectSessionHistory(options: SessionPeerHistoryOptions): SessionPeerHistoryPage {
	const identity = sessionIdentity(options.manager);
	if (identity.sessionId !== options.sessionId) {
		throw new SessionPeerProjectionError("stale_session", "history request belongs to another session");
	}
	let beforeEntryId: string | undefined;
	if (options.cursor) {
		const cursor = parseCursor(options.cursor);
		if (
			cursor.endpointInstanceId !== options.endpointInstanceId ||
			cursor.sessionId !== options.sessionId ||
			cursor.sessionGeneration !== options.sessionGeneration
		) {
			throw new SessionPeerProjectionError("stale_session", "history cursor belongs to another session");
		}
		if (cursor.issuanceRevision > options.revision) {
			throw new SessionPeerProjectionError("stale_revision", "history cursor is from the future");
		}
		if (cursor.leafId !== identity.leafId) {
			if (!cursor.leafId) throw new SessionPeerProjectionError("stale_revision", "history cursor leaf diverged");
			try {
				options.manager.getActiveBranchPage({ beforeEntryId: cursor.leafId, limit: 1 });
			} catch {
				throw new SessionPeerProjectionError("stale_revision", "history cursor leaf diverged");
			}
		}
		beforeEntryId = cursor.beforeEntryId;
	}
	let page: ReturnType<SessionManager["getActiveBranchPage"]>;
	try {
		page = options.manager.getActiveBranchPage({
			beforeEntryId,
			limit: Math.min(SESSION_PEER_HISTORY_MAX_ENTRIES, Math.max(1, Math.trunc(options.limit))),
		});
	} catch {
		throw new SessionPeerProjectionError("invalid_request", "history cursor is not on the active branch");
	}
	const after = sessionIdentity(options.manager);
	if (after.sessionId !== identity.sessionId || after.leafId !== page.leafId) {
		throw new SessionPeerProjectionError("stale_revision", "active leaf changed");
	}
	const projected = projectEntries(page.entries, SESSION_PEER_HISTORY_MAX_BYTES - 16 * 1024);
	const nextBeforeEntryId = projected.truncated ? projected.oldestEntryId : page.nextBeforeEntryId;
	const cursor = makeHistoryCursor({
		v: CURSOR_VERSION,
		endpointInstanceId: options.endpointInstanceId,
		sessionId: options.sessionId,
		sessionGeneration: options.sessionGeneration,
		issuanceRevision: options.revision,
		leafId: page.leafId,
		beforeEntryId: nextBeforeEntryId,
	});
	return {
		entries: projected.entries,
		chunkIndex: 0,
		final: true,
		leafId: page.leafId,
		truncated: page.truncated || projected.truncated,
		cursor,
	};
}

export const encodeSessionPeerHistoryCursor = makeHistoryCursor;
