import * as fs from "node:fs";
import { AdvisoryFileLock, effectiveUserHomeDir } from "../../native/index.js";

const mode = process.argv[2];
const rootDirectory = process.argv[3];
const relativeAnchorPath = process.argv[4];
const ownerMetadata = process.argv[5];
const resultPath = process.env.OMP_ADVISORY_LOCK_RESULT;

function send(value) {
	if (!resultPath) throw new Error("OMP_ADVISORY_LOCK_RESULT is required");
	fs.writeFileSync(resultPath, JSON.stringify(value));
}

async function waitForTerminationSignal() {
	const { promise, resolve } = Promise.withResolvers();
	process.once("SIGTERM", resolve);
	await promise;
}

async function waitUntilTerminated(lock) {
	const { promise, resolve } = Promise.withResolvers();
	process.once("SIGTERM", () => {
		lock?.release();
		resolve();
	});
	await promise;
}

switch (mode) {
	case "attempt": {
		const lock = AdvisoryFileLock.tryAcquire(rootDirectory, relativeAnchorPath, ownerMetadata);
		send({ held: lock.held, contentionOwnerMetadata: lock.contentionOwnerMetadata });
		lock.release();
		break;
	}
	case "hold": {
		const lock = AdvisoryFileLock.tryAcquire(rootDirectory, relativeAnchorPath, ownerMetadata);
		send({ held: lock.held, pid: process.pid });
		if (!lock.held) process.exit(2);
		await waitUntilTerminated(lock);
		break;
	}
	case "hold-with-child": {
		const lock = AdvisoryFileLock.tryAcquire(rootDirectory, relativeAnchorPath, ownerMetadata);
		const child = Bun.spawn([process.execPath, import.meta.path, "idle"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		send({ held: lock.held, pid: process.pid, childPid: child.pid });
		if (!lock.held) process.exit(2);
		await waitUntilTerminated(lock);
		break;
	}
	case "home":
		send({ home: effectiveUserHomeDir() });
		await waitForTerminationSignal();
		break;
	case "idle":
		await waitForTerminationSignal();
		break;
	default:
		throw new Error(`unknown advisory lock fixture mode: ${mode}`);
}
