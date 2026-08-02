import * as fs from "node:fs";
import { SessionWriterLease } from "../../src/session/session-writer-lease";
import { configureSessionWriterLockRootForTests } from "../../src/session/session-writer-lock-root";

const mode = process.argv[2];
const lockRoot = process.argv[3];
const sessionPath = process.argv[4];
const resultPath = process.argv[5];

if (!mode || !lockRoot || !sessionPath || !resultPath) {
	throw new Error("mode, lock root, session path, and result path are required");
}

function report(value: unknown): void {
	fs.writeFileSync(resultPath, JSON.stringify(value));
}

configureSessionWriterLockRootForTests(lockRoot);

if (mode === "hold") {
	const lease = SessionWriterLease.acquire(sessionPath);
	report({ held: lease.writable, pid: process.pid, canonicalPath: lease.canonicalPath });
	const { promise, resolve } = Promise.withResolvers<void>();
	process.once("SIGTERM", () => {
		lease.release();
		resolve();
	});
	await promise;
} else if (mode === "attempt") {
	try {
		const lease = SessionWriterLease.acquire(sessionPath);
		report({ held: lease.writable });
		lease.release();
	} catch (error) {
		report({
			held: false,
			code: typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
			ownerPid: typeof error === "object" && error !== null && "ownerPid" in error ? error.ownerPid : undefined,
		});
	}
} else {
	throw new Error(`unknown lease fixture mode: ${mode}`);
}
