import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalSessionIdentity, SessionWriterLease } from "./session-writer-lease";

const MAX_TREE_ENTRIES = 8192;
const MAX_TREE_DEPTH = 64;
function lstatSafe(filePath: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
export function discoverSessionTreeJournalPaths(rootSessionPath: string): string[] {
	const root = path.resolve(rootSessionPath),
		found: string[] = [],
		rs = lstatSafe(root);
	if (rs?.isSymbolicLink()) throw new Error(`Session tree contains a symbolic link: ${root}`);
	if (rs?.isFile()) {
		if (root.endsWith(".jsonl")) found.push(root);
	} else if (rs && !rs.isDirectory()) throw new Error(`Session tree root is not a directory: ${root}`);
	const artifact = root.endsWith(".jsonl") ? root.slice(0, -6) : root,
		as = lstatSafe(artifact);
	if (!as) return found;
	if (as.isSymbolicLink()) throw new Error(`Session tree contains a symbolic link: ${artifact}`);
	if (!as.isDirectory()) throw new Error(`Session artifact root is not a directory: ${artifact}`);
	const stack = [{ dir: artifact, depth: 0 }];
	let count = 0;
	while (stack.length) {
		const cur = stack.pop()!;
		if (cur.depth > MAX_TREE_DEPTH) throw new Error("Session tree exceeds maximum depth");
		for (const ent of fs.readdirSync(cur.dir, { withFileTypes: true })) {
			if (++count > MAX_TREE_ENTRIES) throw new Error("Session tree exceeds maximum entries");
			const child = path.join(cur.dir, ent.name);
			if (ent.isSymbolicLink()) throw new Error(`Session tree contains a symbolic link: ${child}`);
			if (ent.isDirectory()) stack.push({ dir: child, depth: cur.depth + 1 });
			else if (ent.isFile() && child.endsWith(".jsonl")) found.push(child);
			else if (!ent.isFile()) throw new Error(`Session tree contains a non-regular entry: ${child}`);
		}
	}
	return found;
}
export function sessionTreeNamespacePath(rootSessionPath: string): string {
	return `${path.resolve(rootSessionPath)}.tree-namespace.jsonl`;
}
export function sessionTreeRootForPath(sessionPath: string): string {
	let candidate = path.resolve(sessionPath);
	for (let depth = 0; depth < MAX_TREE_DEPTH; depth++) {
		const parent = path.dirname(candidate),
			parentJournal = `${parent}.jsonl`,
			stat = lstatSafe(parentJournal);
		if (stat?.isFile()) {
			candidate = parentJournal;
			continue;
		}
		return candidate;
	}
	throw new Error("Session tree ancestry exceeds maximum depth");
}
export function acquireSessionTreeCreationLease(rootSessionPath: string): SessionWriterLease {
	return SessionWriterLease.acquire(sessionTreeNamespacePath(rootSessionPath));
}
export class SessionTreeLeaseSet {
	#released = false;
	readonly #leases: SessionWriterLease[];
	readonly #owned: SessionWriterLease[];
	constructor(leases: SessionWriterLease[], owned: SessionWriterLease[]) {
		this.#leases = leases;
		this.#owned = owned;
	}
	assertOwned(sessionPath: string): void {
		if (this.#released) throw new Error("Session tree lease set has been released");
		const id = canonicalSessionIdentity(sessionPath),
			lease = this.#leases.find(item => item.canonicalPath === id.canonicalPath);
		if (!lease) throw new Error(`Session tree mutation is not leased: ${sessionPath}`);
		lease.assertWritable();
	}
	release(): void {
		if (this.#released) return;
		this.#released = true;
		for (let i = this.#owned.length - 1; i >= 0; i--) this.#owned[i].release();
	}
}
export function acquireSessionTreeLeases(
	sourceSessionPath: string,
	destinationSessionPath?: string,
	existingLeases: readonly SessionWriterLease[] = [],
): SessionTreeLeaseSet {
	const sourceRoot = path.resolve(sourceSessionPath),
		target = destinationSessionPath ? path.resolve(destinationSessionPath) : undefined;
	const ns = [
		...new Set(
			[sessionTreeNamespacePath(sourceRoot), ...(target ? [sessionTreeNamespacePath(target)] : [])].map(
				item => canonicalSessionIdentity(item).canonicalPath,
			),
		),
	].sort();
	const leases: SessionWriterLease[] = [];
	const owned: SessionWriterLease[] = [];
	try {
		for (const np of ns) {
			const existing = existingLeases.find(x => x.isFor(np)),
				lease = existing ?? SessionWriterLease.acquire(np);
			lease.assertWritable();
			leases.push(lease);
			if (!existing) owned.push(lease);
		}
		const source = discoverSessionTreeJournalPaths(sourceRoot),
			sourceArtifact = sourceRoot.endsWith(".jsonl") ? sourceRoot.slice(0, -6) : sourceRoot,
			targetArtifact = target?.endsWith(".jsonl") ? target.slice(0, -6) : target,
			all = new Set<string>([sourceRoot, ...source]);
		if (target && targetArtifact) {
			all.add(target);
			for (const journal of source)
				if (journal.startsWith(`${sourceArtifact}${path.sep}`))
					all.add(path.join(targetArtifact, path.relative(sourceArtifact, journal)));
			for (const journal of discoverSessionTreeJournalPaths(target)) all.add(journal);
		}
		const ids = [...all]
			.map(x => canonicalSessionIdentity(x))
			.sort((a, b) => (a.canonicalPath < b.canonicalPath ? -1 : a.canonicalPath > b.canonicalPath ? 1 : 0));
		for (const id of ids) {
			const existing = existingLeases.find(x => x.canonicalPath === id.canonicalPath);
			if (existing) {
				existing.assertWritable();
				leases.push(existing);
				continue;
			}
			if (leases.some(x => x.canonicalPath === id.canonicalPath)) continue;
			const lease = SessionWriterLease.acquire(id.canonicalPath);
			leases.push(lease);
			owned.push(lease);
		}
		return new SessionTreeLeaseSet(leases, owned);
	} catch (error) {
		for (let i = owned.length - 1; i >= 0; i--) owned[i].release();
		throw error;
	}
}
