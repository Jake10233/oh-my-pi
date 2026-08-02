import { afterEach, describe, expect, it } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AdvisoryFileLock, effectiveUserHomeDir } from "../native/index.js";

type LockProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

const fixture = path.join(import.meta.dir, "fixtures", "advisory-file-lock-child.js");
const anchor = path.join(".omp", "locks", "session-writers", "v1", "fixture.lock");
const activeProcesses = new Set<LockProcess>();
const extraChildPids = new Set<number>();
const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-advisory-lock-"));
	await fs.chmod(root, 0o700);
	roots.push(root);
	return root;
}
async function prepareResultFile(root: string): Promise<string> {
	const resultPath = path.join(root, `result-${crypto.randomUUID()}.json`);
	await fs.writeFile(resultPath, "");
	return resultPath;
}

function spawnFixture(
	mode: string,
	args: string[],
	resultPath: string,
	env: Record<string, string | undefined> = {},
): LockProcess {
	const child = Bun.spawn([process.execPath, fixture, mode, ...args], {
		env: { ...Bun.env, OMP_ADVISORY_LOCK_RESULT: resultPath, ...env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	activeProcesses.add(child);
	return child;
}

// This is a hard safety deadline around a real child process. Fake timers cannot
// advance filesystem notifications, and the process-smoke contract requires bounded waits.
async function readJsonResult<T>(resultPath: string, timeoutMs = 5_000): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const signal = AbortSignal.timeout(timeoutMs);
	let settled = false;
	const settle = (action: () => void): void => {
		if (settled) return;
		settled = true;
		action();
	};
	const readResult = async (): Promise<void> => {
		try {
			const text = await fs.readFile(resultPath, "utf8");
			if (!text) return;
			const value = JSON.parse(text) as T;
			settle(() => resolve(value));
		} catch (error) {
			settle(() => reject(error));
		}
	};
	const watcher = syncFs.watch(resultPath, () => void readResult());
	const onAbort = (): void =>
		settle(() => reject(new Error(`timed out waiting for advisory lock fixture result ${resultPath}`)));
	signal.addEventListener("abort", onAbort, { once: true });
	void readResult();
	try {
		return await promise;
	} finally {
		signal.removeEventListener("abort", onAbort);
		watcher.close();
	}
}

async function terminate(child: LockProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
	try {
		child.stdin.end();
	} catch {
		// Already closed.
	}
	try {
		child.kill(signal);
	} catch {
		// Already exited.
	}
	await Promise.race([child.exited, Bun.sleep(2_000)]);
	activeProcesses.delete(child);
}

function killVerifiedChild(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already exited.
	}
	extraChildPids.delete(pid);
}

afterEach(async () => {
	for (const child of activeProcesses) await terminate(child);
	for (const pid of extraChildPids) killVerifiedChild(pid);
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const unixIt = process.platform === "win32" ? it.skip : it;

describe("AdvisoryFileLock", () => {
	unixIt("acquires once, reports bounded owner metadata, and releases idempotently", async () => {
		const root = await temporaryRoot();
		const metadata = JSON.stringify({ pid: process.pid, sessionPath: "/tmp/example.jsonl" });
		const first = AdvisoryFileLock.tryAcquire(root, anchor, metadata);
		expect(first.held).toBe(true);
		expect(first.contentionOwnerMetadata).toBeUndefined();

		const contender = AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: 1 }));
		expect(contender.held).toBe(false);
		expect(contender.contentionOwnerMetadata).toBe(metadata);
		expect(Buffer.byteLength(contender.contentionOwnerMetadata ?? "")).toBeLessThanOrEqual(4 * 1024);

		first.release();
		first.release();
		const replacement = AdvisoryFileLock.tryAcquire(root, anchor);
		expect(replacement.held).toBe(true);
		replacement.release();
	});

	unixIt("releases on SIGKILL without deleting the persistent anchor", async () => {
		const root = await temporaryRoot();
		const resultPath = await prepareResultFile(root);
		const holder = spawnFixture("hold", [root, anchor, JSON.stringify({ pid: "holder" })], resultPath);
		expect(await readJsonResult<{ held: boolean }>(resultPath)).toEqual(expect.objectContaining({ held: true }));
		const contender = AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: "contender" }));
		expect(contender.held).toBe(false);
		expect(contender.contentionOwnerMetadata).toBe(JSON.stringify({ pid: "holder" }));

		await terminate(holder, "SIGKILL");
		const replacement = AdvisoryFileLock.tryAcquire(root, anchor);
		expect(replacement.held).toBe(true);
		replacement.release();
		expect((await fs.stat(path.join(root, anchor))).isFile()).toBe(true);
	});

	unixIt("marks the descriptor close-on-exec so a holder child cannot retain ownership", async () => {
		const root = await temporaryRoot();
		const resultPath = await prepareResultFile(root);
		const holder = spawnFixture("hold-with-child", [root, anchor, JSON.stringify({ pid: "holder" })], resultPath);
		const frame = await readJsonResult<{ held: boolean; childPid: number }>(resultPath);
		expect(frame.held).toBe(true);
		extraChildPids.add(frame.childPid);

		await terminate(holder, "SIGKILL");
		expect(process.kill(frame.childPid, 0)).toBe(true);
		const replacement = AdvisoryFileLock.tryAcquire(root, anchor);
		expect(replacement.held).toBe(true);
		replacement.release();
		killVerifiedChild(frame.childPid);
	});

	unixIt("creates private directories and an owner-only anchor", async () => {
		const root = await temporaryRoot();
		const lock = AdvisoryFileLock.tryAcquire(root, anchor);
		const paths = [".omp", ".omp/locks", ".omp/locks/session-writers", ".omp/locks/session-writers/v1"];
		for (const relative of paths) {
			expect((await fs.stat(path.join(root, relative))).mode & 0o777).toBe(0o700);
		}
		expect((await fs.stat(path.join(root, anchor))).mode & 0o777).toBe(0o600);
		lock.release();
	});

	unixIt("rejects link and non-regular aliases before changing referenced bytes", async () => {
		const root = await temporaryRoot();
		const outside = path.join(root, "outside");
		await fs.mkdir(outside);
		const sentinel = path.join(outside, "sentinel");
		await fs.writeFile(sentinel, "unchanged");
		await fs.symlink(outside, path.join(root, ".omp"));
		expect(() => AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: 1 }))).toThrow();
		expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged");

		await fs.unlink(path.join(root, ".omp"));
		const anchorDirectory = path.dirname(path.join(root, anchor));
		await fs.mkdir(anchorDirectory, { recursive: true });
		await fs.symlink(sentinel, path.join(root, anchor));
		expect(() => AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: 1 }))).toThrow();
		expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged");

		await fs.unlink(path.join(root, anchor));
		await fs.link(sentinel, path.join(root, anchor));
		expect(() => AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: 1 }))).toThrow();
		expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged");

		await fs.unlink(path.join(root, anchor));
		await fs.mkdir(path.join(root, anchor));
		expect(() => AdvisoryFileLock.tryAcquire(root, anchor, JSON.stringify({ pid: 1 }))).toThrow();
	});

	unixIt("propagates non-contention I/O and metadata errors without retaining a lock", async () => {
		const root = await temporaryRoot();
		const rootFile = path.join(root, "not-a-directory");
		await fs.writeFile(rootFile, "unchanged");
		expect(() => AdvisoryFileLock.tryAcquire(rootFile, anchor)).toThrow();
		expect(await fs.readFile(rootFile, "utf8")).toBe("unchanged");

		expect(() => AdvisoryFileLock.tryAcquire(root, anchor, "not-json")).toThrow(/valid JSON/);
		const replacement = AdvisoryFileLock.tryAcquire(root, anchor);
		expect(replacement.held).toBe(true);
		replacement.release();
	});

	unixIt("resolves the effective account home independently of HOME", async () => {
		const root = await temporaryRoot();
		const fakeHome = path.join(root, "fake-home");
		await fs.mkdir(fakeHome);
		const resultPath = await prepareResultFile(root);
		const child = spawnFixture("home", [], resultPath, { HOME: fakeHome, USERPROFILE: fakeHome });
		const frame = await readJsonResult<{ home: string }>(resultPath);
		expect(frame.home).toBe(effectiveUserHomeDir());
		await terminate(child, "SIGTERM");
	});
});
