import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isSessionInUseError } from "../src/session/session-errors";
import { MemorySessionStorage, type SessionStorageWriter } from "../src/session/session-storage";
import { canonicalSessionIdentity } from "../src/session/session-writer-lease";
import {
	configureSessionWriterLockRootForTests,
	resetSessionWriterLockRootForTests,
} from "../src/session/session-writer-lock-root";

const fixture = path.join(import.meta.dir, "fixtures", "session-writer-lease-child.ts");
const lockRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-manager-ownership-locks-"));
configureSessionWriterLockRootForTests(lockRoot);
// The resolver must be configured before loading SessionManager: its module initializes
// path-dependent ownership state, so this test intentionally crosses the import boundary.
const { SessionManager } = await import("../src/session/session-manager");
const roots: string[] = [];
const managers: Array<{ close(): Promise<void> }> = [];
const children = new Set<Bun.Subprocess<"ignore", "ignore", "pipe">>();

async function workspace(): Promise<{ root: string; sessions: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-manager-ownership-"));
	roots.push(root);
	const sessions = path.join(root, "sessions");
	await fs.mkdir(sessions, { recursive: true });
	return { root, sessions };
}

async function sessionFile(sessions: string, name: string): Promise<string> {
	const file = path.join(sessions, name);
	await fs.writeFile(file, "");
	return file;
}

function holdInChild(sessionPath: string, root: string, resultPath: string) {
	const child = Bun.spawn([process.execPath, fixture, "hold", root, sessionPath, resultPath], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	children.add(child);
	return child;
}

async function resultAt(file: string): Promise<Record<string, unknown>> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		try {
			return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
				await Bun.sleep(10);
				continue;
			}
			throw error;
		}
	}
	throw new Error(`timed out waiting for ${file}`);
}

async function closeManagers(): Promise<void> {
	for (const manager of managers.splice(0).reverse()) await manager.close();
}

beforeAll(() => configureSessionWriterLockRootForTests(lockRoot));
afterEach(async () => {
	await closeManagers();
	for (const child of children) {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
	children.clear();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
afterAll(async () => {
	resetSessionWriterLockRootForTests();
	await fs.rm(lockRoot, { recursive: true, force: true });
});

class ReadGatedStorage extends MemorySessionStorage {
	readonly readStarted = Promise.withResolvers<void>();
	readonly allowRead = Promise.withResolvers<void>();
	readonly closeStarted = Promise.withResolvers<void>();
	readonly allowClose = Promise.withResolvers<void>();
	#gatePath?: string;
	#gateClose = false;

	gate(path: string): void {
		this.#gatePath = path;
	}

	gateWriterClose(): void {
		this.#gateClose = true;
	}

	override async readText(filePath: string): Promise<string> {
		if (
			this.#gatePath &&
			canonicalSessionIdentity(this.#gatePath).lockKey === canonicalSessionIdentity(filePath).lockKey
		) {
			this.readStarted.resolve();
			await this.allowRead.promise;
			this.#gatePath = undefined;
		}
		return super.readText(filePath);
	}

	override openWriter(
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(path, options);
		if (!this.#gateClose) return writer;
		return {
			append: line => writer.append(line),
			flush: () => writer.flush(),
			isOpen: () => writer.isOpen(),
			getError: () => writer.getError(),
			close: async () => {
				this.closeStarted.resolve();
				await this.allowClose.promise;
				this.#gateClose = false;
				return writer.close();
			},
		};
	}
}

describe("SessionManager writer ownership", () => {
	test("target remains contended until delayed close settles", async () => {
		const { sessions } = await workspace();
		const storage = new ReadGatedStorage();
		const owner = SessionManager.create(sessions, sessions, storage);
		const target = owner.getSessionFile();
		if (!target) throw new Error("expected target path");
		await owner.ensureOnDisk();
		const closing = owner.close();
		await expect(SessionManager.open(target, sessions, storage)).rejects.toMatchObject({
			code: "conversation_in_use",
		});
		await closing;
		const reopened = await SessionManager.open(target, sessions, storage);
		managers.push(reopened);
	});
	test("close invalidates a paused target transition and does not resurrect its writer", async () => {
		const { sessions } = await workspace();
		const storage = new ReadGatedStorage();
		const targetManager = SessionManager.create(sessions, sessions, storage);
		const target = targetManager.getSessionFile();
		if (!target) throw new Error("expected target path");
		await targetManager.ensureOnDisk();
		await targetManager.close();
		const source = SessionManager.create(sessions, sessions, storage);
		managers.push(source);
		storage.gate(target);
		const transition = source.setSessionFile(target);
		await storage.readStarted.promise;
		await source.close();
		managers.splice(managers.indexOf(source), 1);
		storage.allowRead.resolve();
		await expect(transition).rejects.toThrow();
		const reopened = await SessionManager.open(target, sessions, storage);
		managers.push(reopened);
	});

	test("open is writable and reports the owning process across a kernel lease", async () => {
		const { root, sessions } = await workspace();
		const source = await sessionFile(sessions, "source.jsonl");
		const result = path.join(root, "child.json");
		const child = holdInChild(source, lockRoot, result);
		const held = await resultAt(result);
		expect(held.held).toBe(true);
		expect(held.pid).toBe(child.pid);

		let error: unknown;
		try {
			await SessionManager.open(source, sessions);
		} catch (caught) {
			error = caught;
		}
		expect(isSessionInUseError(error)).toBe(true);
		if (!isSessionInUseError(error)) throw new Error("expected conversation_in_use");
		expect(error.ownerPid).toBe(child.pid);
		expect(error.sessionPath).toBe(source);
	});

	test("same-canonical reload reuses the manager lease", async () => {
		const { sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const current = manager.getSessionFile();
		expect(current).toBeString();
		if (!current) throw new Error("expected a new session path");
		await manager.setSessionFile(path.join(path.dirname(current), ".", path.basename(current)));
		const competing = path.join(sessions, "competing.jsonl");
		await fs.writeFile(competing, "");
		await expect(SessionManager.open(current, sessions)).rejects.toMatchObject({ code: "conversation_in_use" });
	});

	test("failed target acquisition leaves source current and writable", async () => {
		const { root, sessions } = await workspace();
		const source = SessionManager.create(sessions, sessions);
		managers.push(source);
		const sourceFile = source.getSessionFile();
		if (!sourceFile) throw new Error("expected source path");
		const target = await sessionFile(sessions, "target.jsonl");
		const result = path.join(root, "target-owner.json");
		const child = holdInChild(target, lockRoot, result);
		const held = await resultAt(result);
		expect(held.pid).toBe(child.pid);

		await expect(source.setSessionFile(target)).rejects.toMatchObject({ code: "conversation_in_use" });
		expect(source.getSessionFile()).toBe(sourceFile);
		await expect(SessionManager.open(sourceFile, sessions)).rejects.toMatchObject({ code: "conversation_in_use" });
	});

	test("dropSession and static deletion contend without stealing another writer", async () => {
		const { root, sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const source = manager.getSessionFile();
		if (!source) throw new Error("expected source path");
		const target = await sessionFile(sessions, "locked.jsonl");
		const result = path.join(root, "delete-owner.json");
		const child = holdInChild(target, lockRoot, result);
		const held = await resultAt(result);
		expect(held.pid).toBe(child.pid);
		await expect(manager.dropSession(target)).rejects.toMatchObject({ code: "conversation_in_use" });
		expect(manager.getSessionFile()).toBe(source);
		await expect(SessionManager.deletePersistedSession(target)).rejects.toMatchObject({
			code: "conversation_in_use",
		});

		child.kill("SIGKILL");
		await child.exited;
		children.delete(child);
		await SessionManager.deletePersistedSession(target);
		expect(await fs.stat(target).catch(() => undefined)).toBeUndefined();
	});
	test("capture/restore snapshots are single-consume and close cleans retained ownership", async () => {
		const { sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const current = manager.getSessionFile();
		if (!current) throw new Error("expected current path");
		const snapshot = manager.captureState();
		await manager.close();
		managers.splice(managers.indexOf(manager), 1);
		expect(() => manager.discardStateSnapshot(snapshot)).toThrow();
		const reopened = await SessionManager.open(current, sessions);
		managers.push(reopened);
		const secondSnapshot = reopened.captureState();
		reopened.discardStateSnapshot(secondSnapshot);
		expect(() => reopened.discardStateSnapshot(secondSnapshot)).toThrow();
	});
	test("fork and move retain only the committed target lease and release both on close", async () => {
		const { root, sessions } = await workspace();
		const cwd = path.join(root, "project");
		const nextCwd = path.join(root, "next-project");
		const nextSessions = path.join(root, "next-sessions");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(nextCwd, { recursive: true });
		await fs.mkdir(nextSessions, { recursive: true });
		const manager = SessionManager.create(cwd, sessions);
		managers.push(manager);
		const original = manager.getSessionFile();
		if (!original) throw new Error("expected original path");
		const forked = await manager.fork();
		expect(forked).toBeDefined();
		if (!forked) throw new Error("expected fork result");
		expect(forked.newSessionFile).not.toBe(original);
		await manager.moveTo(nextCwd, nextSessions);
		const moved = manager.getSessionFile();
		expect(moved).toBeString();
		if (!moved) throw new Error("expected moved path");
		await manager.close();
		managers.splice(managers.indexOf(manager), 1);
		const reopenedOriginal = await SessionManager.open(original, sessions);
		managers.push(reopenedOriginal);
		const reopenedMoved = await SessionManager.open(moved, nextSessions);
		managers.push(reopenedMoved);
	});
	test("branched session persists the accepted branch marker on the target", async () => {
		const { sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const source = manager.getSessionFile();
		if (!source) throw new Error("expected source path");
		const entryId = manager.appendMessage({ role: "user", content: "branch me", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const before = await fs.readFile(source, "utf8");
		const target = await manager.createBranchedSession(entryId);
		expect(target).toBeString();
		if (!target) throw new Error("expected target path");
		expect(await fs.readFile(source, "utf8")).toBe(before);
		expect(await fs.readFile(target, "utf8")).toContain(`"parentSession"`);
	});

	test("undiscarded snapshots release their retained lock during close", async () => {
		const { sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const source = manager.getSessionFile();
		if (!source) throw new Error("expected source path");
		manager.captureState();
		await manager.close();
		managers.splice(managers.indexOf(manager), 1);
		const reopened = await SessionManager.open(source, sessions);
		managers.push(reopened);
	});
	test("persistCopy returns an independently leased target and releases it on close", async () => {
		const { sessions } = await workspace();
		const source = SessionManager.create(sessions, sessions);
		managers.push(source);
		const copy = await source.persistCopy({ sessionDir: sessions });
		managers.push(copy);
		const copyPath = copy.getSessionFile();
		expect(copyPath).toBeString();
		if (!copyPath) throw new Error("expected copy path");
		await copy.close();
		managers.splice(managers.indexOf(copy), 1);
		const reopened = await SessionManager.open(copyPath, sessions);
		managers.push(reopened);
	});

	test("capture/restore snapshots are single-consume and close cleans retained ownership", async () => {
		const { sessions } = await workspace();
		const manager = SessionManager.create(sessions, sessions);
		managers.push(manager);
		const snapshot = manager.captureState();
		manager.discardStateSnapshot(snapshot);
		expect(() => manager.discardStateSnapshot(snapshot)).toThrow();
		await manager.close();
		managers.splice(managers.indexOf(manager), 1);
	});
	test("persisted clone remains a dormant lease handoff until the source commits away", async () => {
		const { sessions } = await workspace();
		const source = SessionManager.create(sessions, sessions);
		managers.push(source);
		const sourceFile = source.getSessionFile();
		if (!sourceFile) throw new Error("expected source path");
		const clone = source.cloneCurrentSession({ persist: true });
		managers.push(clone);
		expect(() => clone.activateTransferredWriterLease()).toThrow(/active permit is still owned/);
		await source.newSession();
		clone.activateTransferredWriterLease();
		clone.appendMessage({ role: "user", content: "late append", timestamp: Date.now() });
		await clone.flush();
		expect(
			clone
				.getBranch()
				.some(entry => entry.type === "message" && JSON.stringify(entry.message).includes("late append")),
		).toBe(true);
		await clone.close();
		managers.splice(managers.indexOf(clone), 1);
		const reopened = await SessionManager.open(sourceFile, sessions);
		managers.push(reopened);
	});
});
