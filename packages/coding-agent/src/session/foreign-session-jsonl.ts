import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isRecord } from "@oh-my-pi/pi-utils";

/** One readable object record from a foreign JSONL transcript. */
export interface ForeignJsonRecord {
	readonly value: Record<string, unknown>;
	readonly line: number;
}

export interface ForeignJsonReadOptions {
	readonly signal?: AbortSignal;
	readonly maxBytes?: number;
	readonly maxLines?: number;
	readonly maxRecordBytes?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_LINES = 100_000;
const DEFAULT_MAX_RECORD_BYTES = 256 * 1024;
const MAX_STABILITY_ATTEMPTS = 3;
const READ_CHUNK_BYTES = 64 * 1024;

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function readStableLfBytes(filePath: string, options: ForeignJsonReadOptions): Promise<Uint8Array> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	for (let attempt = 0; attempt < MAX_STABILITY_ATTEMPTS; attempt += 1) {
		throwIfAborted(options.signal);
		const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1) throw new Error("foreign transcript is not a regular file");
			if (stat.size > maxBytes) throw new Error("foreign transcript exceeds size limit");
			const size = stat.size;
			const first = new Uint8Array(size);
			for (let offset = 0; offset < size; ) {
				throwIfAborted(options.signal);
				const { bytesRead } = await handle.read(first, offset, Math.min(READ_CHUNK_BYTES, size - offset), offset);
				if (bytesRead === 0) throw new Error("foreign transcript changed during read");
				offset += bytesRead;
			}
			let offset = 0;
			const probe = new Uint8Array(Math.min(READ_CHUNK_BYTES, size));
			while (offset < size) {
				throwIfAborted(options.signal);
				const length = Math.min(probe.length, size - offset);
				const { bytesRead } = await handle.read(probe, 0, length, offset);
				if (
					bytesRead !== length ||
					!probe.subarray(0, length).every((byte, index) => byte === first[offset + index])
				) {
					throw new Error("foreign transcript changed during read");
				}
				offset += length;
			}
			return first;
		} catch (error) {
			if (attempt + 1 >= MAX_STABILITY_ATTEMPTS) throw error;
		} finally {
			await handle.close();
		}
	}
	throw new Error("foreign transcript could not be read coherently");
}
/** Stream parsed values from complete LF-terminated lines. */
export async function* readForeignJsonLines(
	filePath: string,
	options: ForeignJsonReadOptions = {},
): AsyncGenerator<{ value: unknown; line: number }> {
	const bytes = await readStableLfBytes(filePath, options);
	const decoder = new TextDecoder();
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
	let start = 0;
	let line = 0;
	for (let index = 0; index < bytes.length; index += 1) {
		if (bytes[index] !== 0x0a) continue;
		line += 1;
		if (line > maxLines) return;
		const raw = bytes.subarray(start, index);
		start = index + 1;
		if (raw.byteLength > maxRecordBytes) continue;
		throwIfAborted(options.signal);
		try {
			yield { value: JSON.parse(decoder.decode(raw)), line };
		} catch {
			// Malformed complete records are ignored.
		}
	}
}

/** Stream valid object records from complete LF-terminated lines only. */
export async function* readForeignJsonRecords(
	filePath: string,
	options: ForeignJsonReadOptions = {},
): AsyncGenerator<ForeignJsonRecord> {
	for await (const record of readForeignJsonLines(filePath, options)) {
		if (isRecord(record.value)) yield { value: record.value, line: record.line };
	}
}

/** Read bounded valid object records from complete LF-terminated lines only. */
export async function collectForeignJsonRecords(
	filePath: string,
	options: ForeignJsonReadOptions = {},
): Promise<ForeignJsonRecord[]> {
	const records: ForeignJsonRecord[] = [];
	for await (const record of readForeignJsonRecords(filePath, options)) records.push(record);
	return records;
}
