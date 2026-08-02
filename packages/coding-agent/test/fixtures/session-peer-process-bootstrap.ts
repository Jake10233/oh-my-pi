import { configureSessionWriterLockRootForTests } from "../../src/session/session-writer-lock-root";

const lockRoot = process.env.SESSION_PEER_LOCK_ROOT;
if (!lockRoot) throw new Error("SESSION_PEER_LOCK_ROOT is required");
configureSessionWriterLockRootForTests(lockRoot);
const { runCli } = await import("../../src/cli");
await runCli(process.argv.slice(2));
