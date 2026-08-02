import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBlobsDir, isEnoent, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { BlobStore, isBlobRef, resolveImageData, resolveImageDataUrl } from "./blob-store";
import { buildSessionContext } from "./session-context";
import {
	type FileEntry,
	type RawFileEntry,
	SESSION_TITLE_SLOT_BYTES,
	type SessionEntry,
	type SessionHeader,
	type SessionTitleSlotEntry,
} from "./session-entries";
import { SessionReadSnapshotChangedError, SessionReadTooLargeError } from "./session-errors";
import { migrateToCurrentVersion } from "./session-migrations";
import { isImageBlock, isImageDataPayload } from "./session-persistence";
import { FileSessionStorage, type SessionStorage } from "./session-storage";
import {
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { canonicalSessionIdentity } from "./session-writer-lease";

const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const READ_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;
const READ_SNAPSHOT_CHUNK_BYTES = 64 * 1024;
const READ_REDUCER_MAX_RECORD_BYTES = 4 * 1024 * 1024;
const intentScanPoisonByEntries = new WeakMap<object, boolean>();

export function hasPoisonedSessionIntentMarkers(entries: FileEntry[]): boolean {
	return intentScanPoisonByEntries.get(entries) === true;
}

function splitTitleSlot(content: string): { body: string; slot: SessionTitleUpdate | undefined } {
	const slot = titleUpdateFromSlot(parseTitleSlotFromContent(content));
	if (!slot) return { body: content, slot: undefined };
	const newlineIndex = content.indexOf("\n");
	return { body: content.slice(newlineIndex + 1), slot };
}

function foldTitleSlot(entries: FileEntry[], slot: SessionTitleUpdate | undefined): FileEntry[] {
	if (!slot || entries.length === 0) return entries;
	const header = entries[0] as SessionHeader;
	if (header.type !== "session" || typeof header.id !== "string") return entries;
	if (slot.title && slot.title.length > 0) {
		header.title = slot.title;
	} else {
		delete header.title;
	}
	if (slot.source) {
		header.titleSource = slot.source;
	} else {
		delete header.titleSource;
	}
	return entries;
}

/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string): {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	intentScanPoisoned: boolean;
} {
	const { body, slot } = splitTitleSlot(content);
	const entries = parseJsonlLenient<RawFileEntry>(body) as FileEntry[];
	return {
		entries: foldTitleSlot(entries, slot),
		titleSlot: slot,
		intentScanPoisoned: scanIntentPoisoning(body),
	};
}

/** Parse session JSONL and visit each entry without retaining prior entries. */
export async function visitEntriesFromFileStream(
	filePath: string,
	visit: (entry: FileEntry) => void,
	onIntentScan?: (poisoned: boolean) => void,
): Promise<SessionTitleUpdate | undefined> {
	let titleSlot: SessionTitleUpdate | undefined;
	let intentScanPoisoned = false;
	let sawFirstLine = false;
	let visitorThrew = false;
	// Byte buffer (NOT a decoded string): multibyte UTF-8 sequences that straddle
	// a stream-chunk boundary stay intact, and Bun.JSONL.parseChunk accepts typed
	// arrays directly. Only the unconsumed remainder is held (≤ one record + a
	// chunk), so the ≥8MiB memory guard is preserved (the file is never fully
	// loaded into memory).
	let buffer: Uint8Array = new Uint8Array();
	const decoder = new TextDecoder();
	const intentDecoder = new TextDecoder();
	let intentCarry = "";
	const scanChunk = (chunk: Uint8Array, final = false): void => {
		intentCarry += intentDecoder.decode(chunk, { stream: !final });
		for (;;) {
			const newline = intentCarry.indexOf("\n");
			if (newline < 0) break;
			intentScanPoisoned ||= scanIntentPoisoning(intentCarry.slice(0, newline));
			intentCarry = intentCarry.slice(newline + 1);
		}
		if (final && intentCarry) {
			intentScanPoisoned ||= scanIntentPoisoning(intentCarry);
			intentCarry = "";
		}
	};

	const drain = () => {
		while (buffer.length > 0) {
			const { values, error, read, done } = Bun.JSONL.parseChunk(buffer);
			for (const value of values) {
				try {
					visit(value as FileEntry);
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
			}
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				buffer = buffer.subarray(nextNewline + 1);
				continue;
			}
			if (read === 0) break; // incomplete record awaiting more data
			buffer = buffer.subarray(read);
			if (done) {
				buffer = new Uint8Array();
				break;
			}
		}
	};

	try {
		for await (const chunk of Bun.file(filePath).stream()) {
			scanChunk(chunk);
			buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
			// The optional fixed-width title slot is a physical first line that is
			// NOT JSON; peel it before the parser would (correctly) reject it. The
			// first line ends at a '\n' byte, so it is a complete UTF-8 sequence and
			// safe to decode. A non-slot first line is a real entry and is left for
			// the parser; a blank first line is left for the parser to skip.
			if (!sawFirstLine) {
				const newline = buffer.indexOf(0x0a);
				if (newline !== -1) {
					sawFirstLine = true;
					const firstLine = decoder.decode(buffer.subarray(0, newline)).trim();
					if (firstLine) {
						const slot = parseTitleSlotLine(firstLine);
						if (slot) {
							titleSlot = titleUpdateFromSlot(slot);
							buffer = buffer.subarray(newline + 1);
						}
					}
				}
			}
			drain();
		}
		// A trailing record without a final newline: terminate it so the parser
		// can complete it (readline yielded it; parseChunk needs the delimiter).
		if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) {
			buffer = Buffer.concat([buffer, new Uint8Array([0x0a])]);
		}
		scanChunk(new Uint8Array(), true);
		onIntentScan?.(intentScanPoisoned);
		drain();
	} catch (err) {
		if (visitorThrew) throw err;
		if (isEnoent(err)) return undefined;
		throw err;
	}

	return titleSlot;
}
/** Exported for testing — the ≥8MiB streaming path (works on any file size). */
export async function loadEntriesFromFileStream(filePath: string): Promise<{
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	intentScanPoisoned: boolean;
}> {
	const entries: FileEntry[] = [];
	let intentScanPoisoned = false;
	const titleSlot = await visitEntriesFromFileStream(
		filePath,
		entry => entries.push(entry),
		poisoned => {
			intentScanPoisoned = poisoned;
		},
	);
	return { entries: foldTitleSlot(entries, titleSlot), titleSlot, intentScanPoisoned };
}

/** Read only the fixed-size head window to detect a physical title slot. */
export async function readTitleSlotFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<SessionTitleSlotEntry | undefined> {
	let head: string;
	try {
		[head] = await storage.readTextSlices(filePath, SESSION_TITLE_SLOT_BYTES, 0);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	const newlineIndex = head.indexOf("\n");
	if (newlineIndex < 0) return undefined;
	return parseTitleSlotLine(head.slice(0, newlineIndex));
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}

export async function loadEntriesFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<FileEntry[]> {
	let loaded: { entries: FileEntry[]; titleSlot: SessionTitleUpdate | undefined; intentScanPoisoned?: boolean };
	try {
		const stat = storage.statSync(filePath);
		loaded =
			storage instanceof FileSessionStorage && stat.size >= STREAM_LOAD_THRESHOLD_BYTES
				? await loadEntriesFromFileStream(filePath)
				: parseSessionContent(await storage.readText(filePath));
		intentScanPoisonByEntries.set(loaded.entries, loaded.intentScanPoisoned === true);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const { entries } = loaded;

	// Validate session header
	if (entries.length === 0) return entries;
	const header = entries[0] as SessionHeader;
	if (header.type !== "session" || typeof header.id !== "string") {
		return [];
	}

	return entries;
}

/**
 * Resolve blob references in loaded entries, restoring both session image blocks and persisted
 * provider image URLs back to the inline data expected by downstream transports. Mutates entries in place.
 */
function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

function shouldResolveImagePayload(value: unknown, key: string | undefined): value is { data: string } {
	if (!isImageDataPayload(value) || !isBlobRef(value.data)) return false;
	return (key === "content" && isImageBlock(value)) || key === "images";
}

async function resolvePersistedBlobRefs(value: unknown, blobStore: BlobStore, key?: string): Promise<void> {
	if (shouldResolveImagePayload(value, key)) {
		value.data = await resolveImageData(blobStore, value.data);
		return;
	}

	if (Array.isArray(value)) {
		await Promise.all(value.map(item => resolvePersistedBlobRefs(item, blobStore, key)));
		return;
	}

	if (typeof value !== "object" || value === null) return;
	if (
		"type" in value &&
		value.type === "image_generation_call" &&
		"result" in value &&
		typeof value.result === "string" &&
		isBlobRef(value.result)
	) {
		value.result = await resolveImageData(blobStore, value.result);
	}

	if (hasImageUrl(value) && isBlobRef(value.image_url)) {
		value.image_url = await resolveImageDataUrl(blobStore, value.image_url);
	}

	await Promise.all(
		Object.entries(value).map(([childKey, item]) => resolvePersistedBlobRefs(item, blobStore, childKey)),
	);
}

/**
 * Cheap synchronous precheck: does this value's tree contain any `blob:sha256:` string?
 * Early-exits on the first hit and allocates no promises, so blob-free entries skip the
 * async {@link resolvePersistedBlobRefs} descent entirely. Conservative — a blob ref in a
 * non-resolved position still returns true, which only costs an extra (no-op) walk.
 */
function containsBlobRef(value: unknown): boolean {
	if (typeof value === "string") return isBlobRef(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsBlobRef(item)) return true;
		}
		return false;
	}
	if (typeof value !== "object" || value === null) return false;
	for (const key in value) {
		if (containsBlobRef((value as Record<string, unknown>)[key])) return true;
	}
	return false;
}

export async function resolveBlobRefsInEntries(entries: FileEntry[], blobStore: BlobStore): Promise<void> {
	const pending: Promise<void>[] = [];
	// Interleave precheck + initiation per entry so a positive entry begins resolution at the same
	// relative point as the old filter+map schedule (no scan-all-first pass that could observe a
	// later entry before an earlier resolution mutates it).
	for (const entry of entries) {
		if (entry.type === "session") continue;
		if (!containsBlobRef(entry)) continue;
		pending.push(resolvePersistedBlobRefs(entry, blobStore));
	}

	await Promise.all(pending);
}
/**
 * Synchronously read a bounded, coherent read-only session prefix for
 * immediate transcript rendering. This intentionally mirrors the async
 * descriptor snapshot contract but does not expose a writer or retain a
 * manager. Only one captured byte buffer is allocated; the second pass
 * compares chunks from the same descriptor in place.
 */
export function readSessionContentReadOnlySync(sessionPath: string): string {
	const canonicalPath = canonicalSessionIdentity(sessionPath).canonicalPath;
	const flags = readOnlyFlags();
	for (let attempt = 0; attempt < 3; attempt++) {
		let fd: number | undefined;
		try {
			fd = fs.openSync(canonicalPath, flags);
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1) {
				throw new Error(`Session path must be a regular file with one link: ${sessionPath}`);
			}
			if (stat.size > READ_SNAPSHOT_MAX_BYTES) throw new SessionReadTooLargeError(sessionPath, stat.size);
			const size = stat.size;
			const content = Buffer.allocUnsafe(size);
			let offset = 0;
			while (offset < size) {
				const read = fs.readSync(fd, content, offset, size - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			if (offset !== size) continue;
			const verify = Buffer.allocUnsafe(Math.min(READ_SNAPSHOT_CHUNK_BYTES, Math.max(1, size)));
			let verified = true;
			for (let position = 0; position < size; ) {
				const wanted = Math.min(verify.length, size - position);
				const read = fs.readSync(fd, verify, 0, wanted, position);
				if (read !== wanted || !verify.subarray(0, read).equals(content.subarray(position, position + read))) {
					verified = false;
					break;
				}
				position += read;
			}
			if (!verified) continue;
			const text = content.toString("utf8");
			const lastNewline = text.lastIndexOf("\n");
			return lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	}
	throw new SessionReadSnapshotChangedError(sessionPath);
}
export interface ReadonlySessionSnapshot {
	readonly header: Readonly<SessionHeader>;
	readonly entries: readonly SessionEntry[];
	readonly activeLeafId: string | null;
}

function throwIfReadAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function readOnlyFlags(): number {
	const noFollow = fs.constants.O_NOFOLLOW;
	if (typeof noFollow !== "number" || noFollow === 0) throw new Error("Read-only session access requires O_NOFOLLOW");
	return fs.constants.O_RDONLY | noFollow;
}

async function openReadOnlyDescriptor(path: string): Promise<FileHandle> {
	return fs.promises.open(path, readOnlyFlags());
}

function rejectSymlinkLeaf(sessionPath: string): void {
	const stat = fs.lstatSync(sessionPath);
	if (stat.isSymbolicLink()) throw new Error(`Session path must not be a symlink: ${sessionPath}`);
}

function validateCompleteJsonLines(content: string): void {
	const { body } = splitTitleSlot(content);
	for (const line of body.split("\n").slice(0, -1)) if (line.trim()) JSON.parse(line);
}

export interface ReadonlyRangeOptions {
	readonly signal?: AbortSignal;
	readonly maxBytes?: number;
	readonly chunkBytes?: number;
	/** Reset consumer state before each coherent retry. */
	readonly onAttempt?: () => void;
}

/** Read a fixed descriptor range, then hash/length-verify the same descriptor. */
export async function withCoherentReadOnlyRange(
	sessionPath: string,
	consume: (chunk: Buffer, offset: number, size: number) => Promise<void> | void,
	options: ReadonlyRangeOptions = {},
): Promise<void> {
	const maxBytes = options.maxBytes ?? READ_SNAPSHOT_MAX_BYTES;
	const chunkBytes = options.chunkBytes ?? READ_SNAPSHOT_CHUNK_BYTES;
	for (let attempt = 0; attempt < 3; attempt++) {
		options.onAttempt?.();
		throwIfReadAborted(options.signal);
		const handle = await openReadOnlyDescriptor(sessionPath);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1)
				throw new Error(`Session path must be a regular file with one link: ${sessionPath}`);
			if (stat.size > maxBytes) throw new SessionReadTooLargeError(sessionPath, stat.size);
			const size = stat.size;
			const firstHash = createHash("sha256");
			const chunk = Buffer.allocUnsafe(Math.max(1, chunkBytes));
			let offset = 0;
			let consumeError: unknown;
			while (offset < size) {
				throwIfReadAborted(options.signal);
				const wanted = Math.min(chunk.length, size - offset);
				const { bytesRead } = await handle.read(chunk, 0, wanted, offset);
				if (bytesRead !== wanted) break;
				firstHash.update(chunk.subarray(0, bytesRead));
				if (!consumeError) {
					try {
						await consume(chunk.subarray(0, bytesRead), offset, size);
					} catch (error) {
						consumeError = error;
					}
				}
				offset += bytesRead;
				await Bun.sleep(0);
			}
			if (offset !== size) continue;
			const secondHash = createHash("sha256");
			offset = 0;
			while (offset < size) {
				throwIfReadAborted(options.signal);
				const wanted = Math.min(chunk.length, size - offset);
				const { bytesRead } = await handle.read(chunk, 0, wanted, offset);
				if (bytesRead !== wanted) break;
				secondHash.update(chunk.subarray(0, bytesRead));
				offset += bytesRead;
				await Bun.sleep(0);
			}
			const after = await handle.stat();
			const coherent =
				offset === size &&
				after.size >= size &&
				after.ino === stat.ino &&
				firstHash.digest("hex") === secondHash.digest("hex");
			if (coherent) {
				if (consumeError) throw consumeError;
				return;
			}
		} finally {
			await handle.close();
		}
	}
	throw new SessionReadSnapshotChangedError(sessionPath);
}

async function readFixedDescriptorSnapshot(
	sessionPath: string,
	displayPath: string,
	signal?: AbortSignal,
): Promise<string> {
	for (let attempt = 0; attempt < 3; attempt++) {
		throwIfReadAborted(signal);
		let handle: FileHandle | undefined;
		try {
			handle = await openReadOnlyDescriptor(sessionPath);
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1)
				throw new Error(`Session path must be a regular file with one link: ${displayPath}`);
			if (stat.size > READ_SNAPSHOT_MAX_BYTES) throw new SessionReadTooLargeError(displayPath, stat.size);
			const size = stat.size;
			const first = Buffer.allocUnsafe(size);
			let offset = 0;
			while (offset < size) {
				throwIfReadAborted(signal);
				const bytesRead = fs.readSync(
					handle.fd,
					first,
					offset,
					Math.min(READ_SNAPSHOT_CHUNK_BYTES, size - offset),
					offset,
				);
				if (!bytesRead) break;
				offset += bytesRead;
				await Bun.sleep(0);
			}
			if (offset !== size) continue;
			const second = Buffer.allocUnsafe(READ_SNAPSHOT_CHUNK_BYTES);
			let secondOffset = 0;
			let unchanged = true;
			while (secondOffset < size) {
				throwIfReadAborted(signal);
				const wanted = Math.min(second.length, size - secondOffset);
				const bytesRead = fs.readSync(handle.fd, second, 0, wanted, secondOffset);
				if (
					bytesRead !== wanted ||
					!second.subarray(0, bytesRead).equals(first.subarray(secondOffset, secondOffset + bytesRead))
				) {
					unchanged = false;
					break;
				}
				secondOffset += bytesRead;
				await Bun.sleep(0);
			}
			const after = await handle.stat();
			if (after.size < size || after.ino !== stat.ino || (after.size === size && after.mtimeMs !== stat.mtimeMs))
				unchanged = false;
			if (unchanged && secondOffset === size) {
				const lastLf = first.lastIndexOf(0x0a);
				if (lastLf < 0) return "";
				return new TextDecoder("utf-8", { fatal: true }).decode(first.subarray(0, lastLf + 1));
			}
		} finally {
			await handle?.close();
		}
	}
	throw new SessionReadSnapshotChangedError(displayPath);
}

/** Read a coherent bounded JSONL prefix without opening a writable manager. */
export async function readSessionContentReadOnly(sessionPath: string, signal?: AbortSignal): Promise<string> {
	return readFixedDescriptorSnapshot(canonicalSessionIdentity(sessionPath).canonicalPath, sessionPath, signal);
}

export async function reduceEntriesReadOnly<T>(
	sessionPath: string,
	create: () => T,
	reduce: (state: T, entry: FileEntry) => void,
	options?: { signal?: AbortSignal },
): Promise<T> {
	const canonicalPath = canonicalSessionIdentity(sessionPath).canonicalPath;
	let state = create();
	let carry = "";
	let decoder = new TextDecoder();
	let firstLine = true;
	await withCoherentReadOnlyRange(
		canonicalPath,
		async chunk => {
			carry += decoder.decode(chunk, { stream: true });
			if (Buffer.byteLength(carry) > READ_REDUCER_MAX_RECORD_BYTES)
				throw new SessionReadTooLargeError(sessionPath, 0);
			let nl = carry.indexOf("\n");
			while (nl >= 0) {
				const line = carry.slice(0, nl);
				carry = carry.slice(nl + 1);
				if (firstLine && parseTitleSlotLine(line.trim())) firstLine = false;
				else {
					firstLine = false;
					if (line.trim()) {
						let entry: FileEntry | undefined;
						try {
							entry = JSON.parse(line) as FileEntry;
						} catch {
							// Preserve the established JSONL parser contract: malformed complete records are ignored.
						}
						if (entry) reduce(state, entry);
					}
				}
				nl = carry.indexOf("\n");
			}
		},
		{
			signal: options?.signal,
			maxBytes: INTENT_SCAN_MAX_BYTES,
			onAttempt: () => {
				state = create();
				carry = "";
				decoder = new TextDecoder();
			},
		},
	);
	decoder.decode();
	return state;
}

/** Load a parsed session snapshot without creating a manager or taking a writer lease. */
export async function loadSessionReadOnly(
	sessionPath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options?: { signal?: AbortSignal },
): Promise<ReadonlySessionSnapshot> {
	if (storage instanceof FileSessionStorage) {
		try {
			rejectSymlinkLeaf(sessionPath);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	const { canonicalPath } = canonicalSessionIdentity(sessionPath);
	throwIfReadAborted(options?.signal);
	let content = "";
	if (storage instanceof FileSessionStorage) {
		let lastError: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				content = await readFixedDescriptorSnapshot(canonicalPath, sessionPath, options?.signal);
				lastError = undefined;
				break;
			} catch (error) {
				lastError = error;
				if (!isEnoent(error) || attempt === 2) throw error;
				await Bun.sleep(10);
			}
		}
		if (lastError) throw lastError;
	} else {
		content = await storage.readText(canonicalPath);
		throwIfReadAborted(options?.signal);
	}
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(content));
	} catch {
		throw new Error(`Invalid UTF-8 session content: ${sessionPath}`);
	}
	const lastNewline = content.lastIndexOf("\n");
	content = lastNewline >= 0 ? content.slice(0, lastNewline + 1) : "";
	validateCompleteJsonLines(content);
	const { entries } = parseSessionContent(content);
	if (entries.length === 0 || entries[0].type !== "session" || typeof entries[0].id !== "string") {
		throw new Error(`Invalid session header: ${sessionPath}`);
	}
	migrateToCurrentVersion(entries);
	await resolveBlobRefsInEntries(entries, new BlobStore(getBlobsDir()));
	const header = entries[0] as SessionHeader;
	const sessionEntries = entries.slice(1) as SessionEntry[];
	return {
		header,
		entries: sessionEntries,
		activeLeafId: sessionEntries.length > 0 ? sessionEntries[sessionEntries.length - 1].id : null,
	};
}

import {
	type IntentOutcome,
	isSessionPeerIntentEntry,
	SESSION_PEER_INTENT_CUSTOM_TYPE,
	SessionIntentIndex,
} from "./session-intent-ledger";

const INTENT_SCAN_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const INTENT_CANDIDATE_MAX_BYTES = 256 * 1024;

function inspectJsonStructure(text: string): {
	duplicate: boolean;
	duplicateRelevant: boolean;
	reserved: boolean;
	malformed: boolean;
} {
	let i = 0;
	let duplicate = false;
	let duplicateRelevant = false;
	let reserved = false;
	const ws = () => {
		while (i < text.length && /\s/.test(text[i]!)) i++;
	};
	const string = (): string => {
		const start = i;
		if (text[i++] !== '"') throw new Error("string");
		let escaped = false;
		while (i < text.length) {
			const c = text[i++]!;
			if (escaped) {
				escaped = false;
				continue;
			}
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === '"') return JSON.parse(text.slice(start, i)) as string;
		}
		throw new Error("unterminated string");
	};
	const value = (depth = 0): unknown => {
		if (depth > 64) throw new Error("depth");
		ws();
		if (text[i] === "{") {
			i++;
			const keys = new Set<string>();
			ws();
			if (text[i] === "}") {
				i++;
				return {};
			}
			for (;;) {
				ws();
				const key = string();
				if (keys.has(key)) {
					duplicate = true;
					if (key === "customType" || key === "data") duplicateRelevant = true;
				}
				keys.add(key);
				ws();
				if (text[i++] !== ":") throw new Error("colon");
				const child = value(depth + 1);
				if (key === "customType" && child === SESSION_PEER_INTENT_CUSTOM_TYPE) reserved = true;
				ws();
				if (text[i] === "}") {
					i++;
					return {};
				}
				if (text[i++] !== ",") throw new Error("comma");
			}
		}
		if (text[i] === "[") {
			i++;
			ws();
			if (text[i] === "]") {
				i++;
				return [];
			}
			for (;;) {
				value(depth + 1);
				ws();
				if (text[i] === "]") {
					i++;
					return [];
				}
				if (text[i++] !== ",") throw new Error("comma");
			}
		}
		if (text[i] === '"') return string();
		const start = i;
		while (i < text.length && !/[\s,\]}]/.test(text[i]!)) i++;
		if (i === start) throw new Error("value");
		return text.slice(start, i) === "null" ? null : undefined;
	};
	try {
		value();
		ws();
		if (i !== text.length) throw new Error("trailing");
		return { duplicate, duplicateRelevant, reserved, malformed: false };
	} catch {
		return { duplicate, duplicateRelevant, reserved, malformed: true };
	}
}

function scanIntentPoisoning(content: string): boolean {
	for (const raw of content.split("\n")) {
		if (!raw) continue;
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		const structure = inspectJsonStructure(line);
		if (Buffer.byteLength(line) > INTENT_CANDIDATE_MAX_BYTES) {
			if (structure.reserved) return true;
			continue;
		}
		if (structure.reserved && (structure.malformed || structure.duplicate)) return true;
	}
	return false;
}
export async function lookupSessionIntentReadOnly(
	sessionPath: string,
	key: { originSessionId: string; intentId: string },
	options?: { signal?: AbortSignal },
): Promise<IntentOutcome> {
	const canonicalPath = canonicalSessionIdentity(sessionPath).canonicalPath;
	const unknown = (poisoned = false): IntentOutcome => ({
		v: 1,
		originSessionId: key.originSessionId,
		intentId: key.intentId,
		fingerprint: "",
		command: "",
		status: "unknown",
		...(poisoned ? { poisoned: true } : {}),
	});
	let index = new SessionIntentIndex();
	let poisoned = false;
	let carry = "";
	let decoder = new TextDecoder();
	let discarding = false;
	const inspect = (raw: string): void => {
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (!line.trim()) return;
		try {
			const structure = inspectJsonStructure(line);
			if (Buffer.byteLength(line) > INTENT_CANDIDATE_MAX_BYTES || (structure.duplicate && structure.reserved)) {
				poisoned = true;
				return;
			}
			const parsed = JSON.parse(line);
			if (!isSessionPeerIntentEntry(parsed) || parsed.customType !== SESSION_PEER_INTENT_CUSTOM_TYPE) return;
			if (index.add(parsed) === "poisoned") poisoned = true;
		} catch {
			if (inspectJsonStructure(line).reserved) poisoned = true;
		}
	};
	try {
		await withCoherentReadOnlyRange(
			canonicalPath,
			async chunk => {
				carry += decoder.decode(chunk, { stream: true });
				for (;;) {
					const nl = carry.indexOf("\n");
					if (nl < 0) break;
					const line = carry.slice(0, nl);
					carry = carry.slice(nl + 1);
					if (discarding) {
						discarding = false;
						continue;
					}
					if (Buffer.byteLength(line) > INTENT_CANDIDATE_MAX_BYTES) {
						if (inspectJsonStructure(line).reserved) poisoned = true;
						discarding = false;
						continue;
					}
					inspect(line);
				}
				if (Buffer.byteLength(carry) > INTENT_CANDIDATE_MAX_BYTES) {
					if (inspectJsonStructure(carry).reserved) poisoned = true;
					carry = "";
					discarding = true;
				}
				await Bun.sleep(0);
			},
			{
				signal: options?.signal,
				maxBytes: INTENT_SCAN_MAX_BYTES,
				chunkBytes: 64 * 1024,
				onAttempt: () => {
					index = new SessionIntentIndex();
					poisoned = false;
					carry = "";
					decoder = new TextDecoder();
					discarding = false;
				},
			},
		);
	} catch (error) {
		if (error instanceof SessionReadTooLargeError) return unknown();
		throw error;
	}
	// An unterminated final physical line is deliberately ignored.
	return poisoned || index.isPoisoned(key.originSessionId, key.intentId)
		? unknown(true)
		: (index.lookup(key.originSessionId, key.intentId) ?? unknown());
}

/**
 * Read-only transcript view of a session file: load entries, migrate to the
 * current version, resolve blob refs, and build the display transcript along
 * the persisted leaf path (last entry). Uses transcript mode (collapsed to the
 * latest compaction) so failed/aborted tail turns stay visible, unlike the
 * provider-context builder which drops them. Does NOT create a writer or take
 * the session lock — safe to call against a file another session is writing.
 */
export async function loadSessionMessagesReadOnly(filePath: string): Promise<AgentMessage[]> {
	let snapshot: ReadonlySessionSnapshot;
	try {
		snapshot = await loadSessionReadOnly(filePath);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	return buildSessionContext([...snapshot.entries], undefined, undefined, {
		transcript: true,
		collapseCompactedHistory: true,
	}).messages;
}
