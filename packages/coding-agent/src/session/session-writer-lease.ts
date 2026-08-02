import * as fs from "node:fs";
import * as path from "node:path";
import { AdvisoryFileLock } from "@oh-my-pi/pi-natives";
import { VERSION } from "@oh-my-pi/pi-utils";
import { SessionInUseError } from "./session-errors";
import { resolveSessionWriterLockRoot } from "./session-writer-lock-root";

const LOCK_DIRECTORY = ".omp/locks/session-writers/v1";
const MAX_METADATA_BYTES = 4096;
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

type NativeLockEntry = {
	native: AdvisoryFileLock;
	canonicalPath: string;
	refs: number;
	active: SessionWriterLease | undefined;
};

const registry = new Map<string, NativeLockEntry>();

export type CanonicalSessionIdentity = { canonicalPath: string; lockKey: string };
type CanonicalSessionIdentityDetails = CanonicalSessionIdentity & { targetExists: boolean };

function invariant(message: string): never {
	throw new Error(`SessionWriterLease invariant violated: ${message}`);
}

function existingPath(pathname: string): boolean {
	try {
		fs.lstatSync(pathname);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function canonicalizePath(input: string): string {
	const absolute = path.resolve(input);
	if (existingPath(absolute)) return fs.realpathSync.native(absolute);

	let ancestor = absolute;
	const remainder: string[] = [];
	while (!existingPath(ancestor)) {
		const parent = path.dirname(ancestor);
		if (parent === ancestor) break;
		remainder.unshift(path.basename(ancestor));
		ancestor = parent;
	}
	const resolvedAncestor = fs.realpathSync.native(ancestor);
	return path.join(resolvedAncestor, ...remainder);
}

function validateFinalTarget(canonicalPath: string): void {
	if (!existingPath(canonicalPath)) return;
	const stat = fs.statSync(canonicalPath);
	if (!stat.isFile() || stat.nlink !== 1) {
		throw new Error(`Session path must be a regular file with one link: ${canonicalPath}`);
	}
}

function inspectCanonicalSessionIdentity(sessionPath: string): CanonicalSessionIdentityDetails {
	const canonicalPath = canonicalizePath(sessionPath);
	const targetExists = existingPath(canonicalPath);
	validateFinalTarget(canonicalPath);
	let lockIdentity = canonicalPath;
	if (process.platform === "darwin" || process.platform === "win32") {
		lockIdentity = lockIdentity.normalize("NFC").toLocaleLowerCase("en-US");
		if (process.platform === "win32") {
			lockIdentity = lockIdentity.replaceAll("\\", "/");
			if (/^[a-z]:/.test(lockIdentity)) lockIdentity = `${lockIdentity[0].toUpperCase()}${lockIdentity.slice(1)}`;
		}
	}
	const lockKey = new Bun.CryptoHasher("sha256").update(lockIdentity).digest("hex");
	return { canonicalPath, lockKey, targetExists };
}

export function canonicalSessionIdentity(sessionPath: string): CanonicalSessionIdentity {
	const { canonicalPath, lockKey } = inspectCanonicalSessionIdentity(sessionPath);
	return { canonicalPath, lockKey };
}

function ownerMetadata(canonicalPath: string): string {
	const metadata = JSON.stringify({
		pid: process.pid,
		sessionPath: canonicalPath,
		processStartedAt: PROCESS_STARTED_AT,
		ompVersion: VERSION,
	});
	if (Buffer.byteLength(metadata, "utf8") <= MAX_METADATA_BYTES) return metadata;
	const compact = JSON.stringify({
		pid: process.pid,
		processStartedAt: PROCESS_STARTED_AT,
		ompVersion: VERSION,
	});
	if (Buffer.byteLength(compact, "utf8") > MAX_METADATA_BYTES) invariant("owner metadata exceeds native limit");
	return compact;
}

function contentionOwnerPid(native: AdvisoryFileLock): number | undefined {
	const text = native.contentionOwnerMetadata;
	if (!text) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || !("pid" in parsed)) return undefined;
		const pid = parsed.pid;
		return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

export class SessionWriterLease {
	readonly canonicalPath: string;
	readonly #lockKey: string;
	readonly #entry: NativeLockEntry;
	#writable: boolean;
	#released = false;

	private constructor(identity: CanonicalSessionIdentity, entry: NativeLockEntry, writable: boolean) {
		this.canonicalPath = identity.canonicalPath;
		this.#lockKey = identity.lockKey;
		this.#entry = entry;
		this.#writable = writable;
	}

	static acquire(sessionPath: string): SessionWriterLease {
		const identity = inspectCanonicalSessionIdentity(sessionPath);
		if (registry.has(identity.lockKey)) {
			throw new SessionInUseError(path.resolve(sessionPath), process.pid);
		}
		const native = AdvisoryFileLock.tryAcquire(
			resolveSessionWriterLockRoot(),
			path.join(LOCK_DIRECTORY, `${identity.lockKey}.lock`),
			ownerMetadata(identity.canonicalPath),
		);
		if (!native.held) {
			const error = new SessionInUseError(path.resolve(sessionPath), contentionOwnerPid(native));
			native.release();
			throw error;
		}
		try {
			const after = inspectCanonicalSessionIdentity(sessionPath);
			if (
				after.lockKey !== identity.lockKey ||
				after.canonicalPath !== identity.canonicalPath ||
				after.targetExists !== identity.targetExists
			) {
				throw new Error(`Session path changed while acquiring writer lease: ${sessionPath}`);
			}
			const entry: NativeLockEntry = {
				native,
				canonicalPath: after.canonicalPath,
				refs: 1,
				active: undefined,
			};
			const lease = new SessionWriterLease(after, entry, true);
			entry.active = lease;
			registry.set(after.lockKey, entry);
			return lease;
		} catch (error) {
			native.release();
			throw error;
		}
	}

	get writable(): boolean {
		return this.#writable && !this.#released && this.#entry.active === this && this.#entry.native.held;
	}

	retainForTransfer(): SessionWriterLease {
		this.assertWritable();
		this.#entry.refs += 1;
		return new SessionWriterLease({ canonicalPath: this.canonicalPath, lockKey: this.#lockKey }, this.#entry, false);
	}

	activateTransferredWriter(): void {
		if (this.#released) invariant("cannot activate a released handle");
		if (this.#writable) invariant("handle is already active");
		if (this.#entry.active) invariant("active permit is still owned");
		if (!this.#entry.native.held) invariant("native writer lock is not held");
		const identity = canonicalSessionIdentity(this.canonicalPath);
		if (identity.canonicalPath !== this.canonicalPath || identity.lockKey !== this.#lockKey) {
			invariant("session identity changed");
		}
		this.#entry.active = this;
		this.#writable = true;
	}

	assertWritable(): void {
		if (this.#released) invariant("released handle used for writing");
		if (!this.#writable || this.#entry.active !== this || !this.#entry.native.held)
			invariant("writer permit is not active");
		const identity = canonicalSessionIdentity(this.canonicalPath);
		if (identity.canonicalPath !== this.canonicalPath || identity.lockKey !== this.#lockKey)
			invariant("session identity changed");
	}

	isFor(sessionPath: string): boolean {
		if (this.#released) return false;
		try {
			const identity = canonicalSessionIdentity(sessionPath);
			return identity.canonicalPath === this.canonicalPath && identity.lockKey === this.#lockKey;
		} catch {
			return false;
		}
	}

	release(): void {
		if (this.#released) return;
		if (registry.get(this.#lockKey) !== this.#entry) invariant("registry entry missing");
		if (this.#writable && this.#entry.active !== this) invariant("active permit belongs to another handle");
		this.#released = true;
		if (this.#entry.active === this) this.#entry.active = undefined;
		this.#writable = false;
		this.#entry.refs -= 1;
		if (this.#entry.refs < 0) invariant("reference count underflow");
		if (this.#entry.refs === 0) {
			if (this.#entry.active) invariant("active permit outlived its native reference");
			registry.delete(this.#lockKey);
			this.#entry.native.release();
		}
	}
}
