import { afterEach, describe, expect, test } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@oh-my-pi/pi-utils";
import { isSessionInUseError } from "../src/session/session-errors";
import { canonicalSessionIdentity, SessionWriterLease } from "../src/session/session-writer-lease";
import {
	configureSessionWriterLockRootForTests,
	resetSessionWriterLockRootForTests,
} from "../src/session/session-writer-lock-root";

const fixture = path.join(import.meta.dir, "fixtures", "session-writer-lease-child.ts");
const roots: string[] = [];
const leases: SessionWriterLease[] = [];
const children = new Set<Bun.Subprocess<"ignore", "ignore", "pipe">>();

async function temporaryRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-writer-lease-"));
	roots.push(root);
	configureSessionWriterLockRootForTests(root);
	return root;
}

function acquire(sessionPath: string): SessionWriterLease {
	const lease = SessionWriterLease.acquire(sessionPath);
	leases.push(lease);
	return lease;
}

async function sessionFile(root: string, name = "session.jsonl"): Promise<string> {
	const sessionPath = path.join(root, "sessions", name);
	await fs.mkdir(path.dirname(sessionPath), { recursive: true });
	await fs.writeFile(sessionPath, "");
	return sessionPath;
}

function spawnFixture(mode: "hold" | "attempt", root: string, sessionPath: string, resultPath: string) {
	const child = Bun.spawn([process.execPath, fixture, mode, root, sessionPath, resultPath], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	children.add(child);
	return child;
}

async function readResult(resultPath: string, timeoutMs = 5_000): Promise<unknown> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			return JSON.parse(await fs.readFile(resultPath, "utf8"));
		} catch (error) {
			if (
				!(error instanceof SyntaxError) &&
				(!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
			) {
				throw error;
			}
		}
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for lease fixture result: ${resultPath}`);
}

function expectObject(value: unknown): asserts value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Expected object, received ${String(value)}`);
	}
}

afterEach(async () => {
	for (const lease of leases.splice(0).reverse()) lease.release();
	for (const child of children) {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
	children.clear();
	resetSessionWriterLockRootForTests();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("SessionWriterLease", () => {
	test("rejects a same-process second writer and writes bounded owner diagnostics", async () => {
		const root = await temporaryRoot();
		const sessionPath = await sessionFile(root);
		const identity = canonicalSessionIdentity(sessionPath);
		const first = acquire(sessionPath);

		let contention: unknown;
		try {
			acquire(sessionPath);
		} catch (error) {
			contention = error;
		}
		expect(isSessionInUseError(contention)).toBe(true);
		if (!isSessionInUseError(contention)) throw new Error("Expected SessionInUseError");
		expect(contention.code).toBe("conversation_in_use");
		expect(contention.ownerPid).toBe(process.pid);
		expect(contention.sessionPath).toBe(path.resolve(sessionPath));

		const anchor = path.join(root, ".omp", "locks", "session-writers", "v1", `${identity.lockKey}.lock`);
		const rawMetadata = await fs.readFile(anchor, "utf8");
		expect(Buffer.byteLength(rawMetadata)).toBeLessThanOrEqual(4096);
		const metadata: unknown = JSON.parse(rawMetadata);
		expectObject(metadata);
		expect(metadata.pid).toBe(process.pid);
		expect(metadata.sessionPath).toBe(identity.canonicalPath);
		expect(metadata.ompVersion).toBe(VERSION);
		expect(typeof metadata.processStartedAt).toBe("string");
		expect(Number.isNaN(Date.parse(String(metadata.processStartedAt)))).toBe(false);
		expect(first.writable).toBe(true);
	});

	test("reports a contending process PID and recovers after ungraceful owner death", async () => {
		const root = await temporaryRoot();
		const sessionPath = await sessionFile(root);
		const resultPath = path.join(root, "holder-result.json");
		const child = spawnFixture("hold", root, sessionPath, resultPath);
		const result = await readResult(resultPath);
		expectObject(result);
		expect(result.held).toBe(true);
		expect(result.pid).toBe(child.pid);

		let contention: unknown;
		try {
			acquire(sessionPath);
		} catch (error) {
			contention = error;
		}
		expect(isSessionInUseError(contention)).toBe(true);
		if (!isSessionInUseError(contention)) throw new Error("Expected SessionInUseError");
		expect(contention.ownerPid).toBe(child.pid);

		child.kill("SIGKILL");
		await child.exited;
		children.delete(child);
		const recovered = acquire(sessionPath);
		expect(recovered.writable).toBe(true);
	});

	test("retains the native lock across an explicit writer-permit handoff", async () => {
		const root = await temporaryRoot();
		const sessionPath = await sessionFile(root);
		const active = acquire(sessionPath);
		const transferred = active.retainForTransfer();
		leases.push(transferred);

		expect(transferred.writable).toBe(false);
		expect(() => transferred.activateTransferredWriter()).toThrow("active permit is still owned");
		active.release();
		expect(() => acquire(sessionPath)).toThrow("already in use");
		transferred.activateTransferredWriter();
		expect(transferred.writable).toBe(true);
		transferred.assertWritable();
		transferred.release();
		expect(acquire(sessionPath).writable).toBe(true);
	});

	test("can acquire a transition target before releasing its source", async () => {
		const root = await temporaryRoot();
		const sourcePath = await sessionFile(root, "source.jsonl");
		const targetPath = await sessionFile(root, "target.jsonl");
		const source = acquire(sourcePath);
		const target = acquire(targetPath);

		source.assertWritable();
		target.assertWritable();
		source.release();
		target.assertWritable();
		expect(acquire(sourcePath).writable).toBe(true);
	});

	test("collides aliases through the nearest real ancestor for nonexistent targets", async () => {
		const root = await temporaryRoot();
		const realDirectory = path.join(root, "real-sessions");
		const aliasDirectory = path.join(root, "alias-sessions");
		await fs.mkdir(realDirectory);
		await fs.symlink(realDirectory, aliasDirectory, "dir");
		const realPath = path.join(await fs.realpath(realDirectory), "future.jsonl");
		const aliasPath = path.join(aliasDirectory, "future.jsonl");
		const lease = acquire(aliasPath);

		expect(lease.canonicalPath).toBe(realPath);
		expect(lease.isFor(realPath)).toBe(true);
		expect(canonicalSessionIdentity(aliasPath).lockKey).toBe(canonicalSessionIdentity(realPath).lockKey);
		expect(() => acquire(realPath)).toThrow("already in use");
	});

	test("rejects directories and multiply linked regular files", async () => {
		const root = await temporaryRoot();
		const directory = path.join(root, "directory-target");
		await fs.mkdir(directory);
		expect(() => acquire(directory)).toThrow("regular file with one link");

		const original = await sessionFile(root, "hard-linked.jsonl");
		const secondLink = path.join(root, "sessions", "second-link.jsonl");
		await fs.link(original, secondLink);
		expect(() => acquire(original)).toThrow("regular file with one link");
		expect(() => acquire(secondLink)).toThrow("regular file with one link");
	});

	test("fails closed and releases the lock when the target appears, disappears, or retargets during acquisition", async () => {
		const root = await temporaryRoot();
		const appeared = path.join(root, "sessions", "appeared.jsonl");
		await fs.mkdir(path.dirname(appeared), { recursive: true });
		configureSessionWriterLockRootForTests(() => {
			syncFs.writeFileSync(appeared, "");
			return root;
		});
		expect(() => SessionWriterLease.acquire(appeared)).toThrow("changed while acquiring");
		configureSessionWriterLockRootForTests(root);
		expect(acquire(appeared).writable).toBe(true);
		leases.pop()?.release();

		const disappeared = await sessionFile(root, "disappeared.jsonl");
		configureSessionWriterLockRootForTests(() => {
			syncFs.unlinkSync(disappeared);
			return root;
		});
		expect(() => SessionWriterLease.acquire(disappeared)).toThrow("changed while acquiring");
		configureSessionWriterLockRootForTests(root);
		expect(acquire(disappeared).writable).toBe(true);
		leases.pop()?.release();

		const targetA = await sessionFile(root, "target-a.jsonl");
		const targetB = await sessionFile(root, "target-b.jsonl");
		const alias = path.join(root, "sessions", "retargeted.jsonl");
		await fs.symlink(targetA, alias);
		configureSessionWriterLockRootForTests(() => {
			syncFs.unlinkSync(alias);
			syncFs.symlinkSync(targetB, alias);
			return root;
		});
		expect(() => SessionWriterLease.acquire(alias)).toThrow("changed while acquiring");
		configureSessionWriterLockRootForTests(root);
		expect(acquire(alias).canonicalPath).toBe(await fs.realpath(targetB));
	});
});
