import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { exportFromFile } from "../src/export/html/index";
import { isSessionReadSnapshotChangedError, isSessionReadTooLargeError } from "../src/session/session-errors";
import { loadSessionReadOnly, parseSessionContent } from "../src/session/session-loader";
import { SessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";
import {
	configureSessionWriterLockRootForTests,
	resetSessionWriterLockRootForTests,
} from "../src/session/session-writer-lock-root";

const lockRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-loader-locks-"));
const roots: string[] = [];

beforeAll(() => configureSessionWriterLockRootForTests(lockRoot));
afterEach(async () => {
	for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true });
});
afterAll(async () => {
	resetSessionWriterLockRootForTests();
	await fsp.rm(lockRoot, { recursive: true, force: true });
});

async function workspace(): Promise<{ root: string; file: string }> {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-loader-"));
	roots.push(root);
	return { root, file: path.join(root, "session.jsonl") };
}

function header(version = 3): string {
	return JSON.stringify({
		type: "session",
		version,
		id: "session-1",
		timestamp: "2025-01-01T00:00:00Z",
		cwd: "/work",
	});
}

function entry(id: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "custom",
		customType: "fixture",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:01Z",
		data: { id },
	});
}

async function write(file: string, content: string): Promise<void> {
	await fsp.writeFile(file, content, "utf8");
}

describe("loadSessionReadOnly", () => {
	test("reads a live writer's file without taking or contending on a writer lease", async () => {
		const { root } = await workspace();
		const sessionDir = path.join(root, "sessions");
		await fsp.mkdir(sessionDir, { recursive: true });
		const manager = SessionManager.create(root, sessionDir);
		try {
			manager.appendCustomEntry("fixture", { live: true });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("manager did not create a session file");
			const snapshot = await loadSessionReadOnly(sessionFile);
			expect(snapshot.header.type).toBe("session");
			expect(snapshot.entries.at(-1)).toMatchObject({ type: "custom", customType: "fixture" });
		} finally {
			await manager.close();
		}
	});
	test("exports a live session without opening a second writable manager", async () => {
		const { root } = await workspace();
		const sessionDir = path.join(root, "sessions");
		await fsp.mkdir(sessionDir, { recursive: true });
		const manager = SessionManager.create(root, sessionDir);
		try {
			manager.appendCustomEntry("fixture", { exportable: true });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("manager did not create a session file");
			const output = path.join(root, "export.html");
			await exportFromFile(sessionFile, { outputPath: output, includeSubSessions: false });
			expect((await fsp.stat(output)).isFile()).toBe(true);
		} finally {
			await manager.close();
		}
	});

	test("migrates a legacy header and resolves the active leaf", async () => {
		const { file } = await workspace();
		await write(
			file,
			`${header(1)}\n${JSON.stringify({ type: "custom", customType: "legacy", timestamp: "2025-01-01T00:00:01Z", data: 1 })}\n`,
		);
		const snapshot = await loadSessionReadOnly(file);
		expect(snapshot.header.version).toBe(3);
		expect(snapshot.entries).toHaveLength(1);
		expect(snapshot.entries[0]).toMatchObject({ type: "custom", customType: "legacy", parentId: null });
		expect(snapshot.activeLeafId).toBe(snapshot.entries[0].id);
	});

	test("accepts only an unterminated final fragment, not malformed complete lines", async () => {
		const { file } = await workspace();
		await write(file, `${header()}\n${entry("leaf")}\n{"type":"custom"`);
		const snapshot = await loadSessionReadOnly(file);
		expect(snapshot.activeLeafId).toBe("leaf");

		await write(file, `${header()}\nnot-json\n`);
		await expect(loadSessionReadOnly(file)).rejects.toThrow();
		await write(file, `not-a-session-header\n`);
		await expect(loadSessionReadOnly(file)).rejects.toThrow();
	});

	test("rejects symlinks, directories, and multiply-linked session targets", async () => {
		const { root, file } = await workspace();
		const target = path.join(root, "target.jsonl");
		await write(target, `${header()}\n`);
		await fsp.symlink(target, file);
		await expect(loadSessionReadOnly(file)).rejects.toThrow();
		await fsp.unlink(file);
		await fsp.mkdir(file);
		await expect(loadSessionReadOnly(file)).rejects.toThrow();
		await fsp.rm(file, { recursive: true });
		await write(file, `${header()}\n`);
		const hardlink = path.join(root, "hardlink.jsonl");
		await fsp.link(file, hardlink);
		await expect(loadSessionReadOnly(file)).rejects.toThrow();
	});

	test("returns a typed too-large error for a sparse file without allocating its contents", async () => {
		const { file } = await workspace();
		const fd = await fsp.open(file, "w");
		try {
			await fd.truncate(2 * 1024 * 1024 * 1024 + 1);
		} finally {
			await fd.close();
		}
		let caught: unknown;
		try {
			await loadSessionReadOnly(file);
		} catch (error) {
			caught = error;
		}
		expect(isSessionReadTooLargeError(caught)).toBe(true);
		if (isSessionReadTooLargeError(caught)) {
			expect(caught.code).toBe("session_too_large");
			expect(caught.sessionPath).toBe(file);
			expect(caught.sizeBytes).toBe(2 * 1024 * 1024 * 1024 + 1);
		}
	});

	test("honors abort before reading and between descriptor chunks", async () => {
		const { file } = await workspace();
		await write(file, `${header()}\n${entry("leaf")}\n${"x".repeat(128 * 1024)}`);
		const before = new AbortController();
		before.abort(new Error("before"));
		await expect(loadSessionReadOnly(file, undefined, { signal: before.signal })).rejects.toThrow("before");
		const signal = new AbortController();

		const originalRead = fs.readSync;
		const readSpy = spyOn(fs, "readSync").mockImplementation(
			(
				fd: number,
				buffer: NodeJS.ArrayBufferView,
				offsetOrOptions?: number | { offset?: number; length?: number; position?: number | bigint | null },
				length?: number,
				position?: number | bigint | null,
			) => {
				if (typeof offsetOrOptions !== "number") return originalRead(fd, buffer, offsetOrOptions);
				if (length === undefined) throw new Error("readSync test wrapper requires length");
				const result = originalRead(fd, buffer, offsetOrOptions, length, position ?? null);
				signal.abort(new Error("between chunks"));
				return result;
			},
		);
		try {
			await expect(loadSessionReadOnly(file, undefined, { signal: signal.signal })).rejects.toThrow(
				"between chunks",
			);
		} finally {
			readSpy.mockRestore();
		}
	});

	test("detects deterministic in-place mutation on every descriptor verification pass", async () => {
		const { file } = await workspace();
		await write(file, `${header()}\n${entry("old")}\n`);
		let reads = 0;
		const originalRead = fs.readSync;
		const readSpy = spyOn(fs, "readSync").mockImplementation(
			(
				fd: number,
				buffer: NodeJS.ArrayBufferView,
				offsetOrOptions?: number | { offset?: number; length?: number; position?: number | bigint | null },
				length?: number,
				position?: number | bigint | null,
			) => {
				if (typeof offsetOrOptions !== "number") return originalRead(fd, buffer, offsetOrOptions);
				if (length === undefined) throw new Error("readSync test wrapper requires length");
				reads++;
				if (reads % 2 === 0) fs.writeFileSync(file, `${header()}\n${entry("new")}\n`);
				return originalRead(fd, buffer, offsetOrOptions, length, position ?? null);
			},
		);
		let caught: unknown;
		try {
			await loadSessionReadOnly(file);
		} catch (error) {
			caught = error;
		} finally {
			readSpy.mockRestore();
		}
		expect(isSessionReadSnapshotChangedError(caught)).toBe(true);
		if (isSessionReadSnapshotChangedError(caught)) {
			expect(caught.code).toBe("session_snapshot_changed");
			expect(caught.sessionPath).toBe(file);
		}
	});

	test("keeps the opened descriptor's snapshot when the pathname is replaced", async () => {
		const { root, file } = await workspace();
		const replacement = path.join(root, "replacement.jsonl");
		await write(file, `${header()}\n${entry("original")}\n`);
		await write(replacement, `${header()}\n${entry("replacement")}\n`);
		let swapped = false;
		const originalRead = fs.readSync;
		const readSpy = spyOn(fs, "readSync").mockImplementation(
			(
				fd: number,
				buffer: NodeJS.ArrayBufferView,
				offsetOrOptions?: number | { offset?: number; length?: number; position?: number | bigint | null },
				length?: number,
				position?: number | bigint | null,
			) => {
				if (typeof offsetOrOptions !== "number") return originalRead(fd, buffer, offsetOrOptions);
				if (length === undefined) throw new Error("readSync test wrapper requires length");
				const result = originalRead(fd, buffer, offsetOrOptions, length, position ?? null);
				if (!swapped) {
					swapped = true;
					fs.renameSync(replacement, file);
				}
				return result;
			},
		);
		try {
			const snapshot = await loadSessionReadOnly(file);
			expect(snapshot.activeLeafId).toBe("original");
		} finally {
			readSpy.mockRestore();
		}
	});

	test("supports non-file storage without opening a writer", async () => {
		const storage = new MemorySessionStorage();
		const file = "/virtual/read-only.jsonl";
		storage.writeTextSync(file, `${header()}\n${entry("memory")}\n`);
		const snapshot = await loadSessionReadOnly(file, storage);
		expect(snapshot.activeLeafId).toBe("memory");
	});

	test("parseSessionContent preserves valid entries while exposing no writer behavior", () => {
		const parsed = parseSessionContent(`${header()}\n${entry("one")}\n`);
		expect(parsed.entries.map(item => item.id)).toEqual(["session-1", "one"]);
	});
});
