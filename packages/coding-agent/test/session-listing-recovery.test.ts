import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { recoverOrphanedBackups } from "../src/session/session-listing";
import { FileSessionStorage } from "../src/session/session-storage";
import { SessionWriterLease } from "../src/session/session-writer-lease";
import {
	configureSessionWriterLockRootForTests,
	resetSessionWriterLockRootForTests,
} from "../src/session/session-writer-lock-root";

const roots: string[] = [];
const leases: SessionWriterLease[] = [];

async function fixture(): Promise<{ dir: string; primary: string; backup: string; storage: FileSessionStorage }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-listing-recovery-"));
	roots.push(root);
	configureSessionWriterLockRootForTests(root);
	const dir = path.join(root, "sessions");
	await fs.mkdir(dir, { recursive: true });
	return {
		dir,
		primary: path.join(dir, "session.jsonl"),
		backup: path.join(dir, "session.jsonl.1234567890.bak"),
		storage: new FileSessionStorage(),
	};
}

async function writeBackup(backup: string, content = "backup\n"): Promise<void> {
	await fs.writeFile(backup, content, "utf8");
}

afterEach(async () => {
	for (const lease of leases.splice(0).reverse()) lease.release();
	resetSessionWriterLockRootForTests();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("orphaned session backup recovery", () => {
	it("does not promote a missing primary while another writer holds its lease", async () => {
		const { dir, primary, backup, storage } = await fixture();
		await writeBackup(backup);
		const owner = SessionWriterLease.acquire(primary);
		leases.push(owner);

		await recoverOrphanedBackups(dir, storage);

		expect(syncFs.existsSync(primary)).toBe(false);
		expect(syncFs.existsSync(backup)).toBe(true);
	});

	it("does not rename a backup while another writer holds its source lease", async () => {
		const { dir, primary, backup, storage } = await fixture();
		await writeBackup(backup);
		const owner = SessionWriterLease.acquire(backup);
		leases.push(owner);

		await recoverOrphanedBackups(dir, storage);

		expect(syncFs.existsSync(primary)).toBe(false);
		expect(syncFs.existsSync(backup)).toBe(true);
	});

	it("promotes an orphaned backup while holding an uncontented target lease", async () => {
		const { dir, primary, backup, storage } = await fixture();
		await writeBackup(backup, "owned backup\n");

		await recoverOrphanedBackups(dir, storage);

		expect(await fs.readFile(primary, "utf8")).toBe("owned backup\n");
		expect(syncFs.existsSync(backup)).toBe(false);
	});

	it("rechecks existence after acquiring the lease and leaves a raced-in primary untouched", async () => {
		const { dir, primary, backup, storage } = await fixture();
		await writeBackup(backup);
		let primaryChecks = 0;
		const existsSpy = spyOn(storage, "existsSync").mockImplementation(candidate => {
			if (candidate === primary && ++primaryChecks === 2) syncFs.writeFileSync(primary, "live writer\n");
			return syncFs.existsSync(candidate);
		});

		await recoverOrphanedBackups(dir, storage);

		expect(await fs.readFile(primary, "utf8")).toBe("live writer\n");
		expect(syncFs.existsSync(backup)).toBe(true);
		expect(existsSpy).toHaveBeenCalledTimes(2);
	});

	it("releases both source and target leases after rename success and failure", async () => {
		const success = await fixture();
		await writeBackup(success.backup);
		await recoverOrphanedBackups(success.dir, success.storage);
		const afterSuccess = SessionWriterLease.acquire(success.primary);
		const sourceAfterSuccess = SessionWriterLease.acquire(success.backup);
		afterSuccess.release();
		sourceAfterSuccess.release();

		const failure = await fixture();
		await writeBackup(failure.backup);
		spyOn(failure.storage, "rename").mockRejectedValueOnce(new Error("rename failed"));
		await recoverOrphanedBackups(failure.dir, failure.storage);
		const afterFailure = SessionWriterLease.acquire(failure.primary);
		const sourceAfterFailure = SessionWriterLease.acquire(failure.backup);
		afterFailure.release();
		sourceAfterFailure.release();
		expect(syncFs.existsSync(failure.primary)).toBe(false);
		expect(syncFs.existsSync(failure.backup)).toBe(true);
	});
});
