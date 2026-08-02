const pidFile = Bun.env.MOCK_RPC_PID_FILE;
if (pidFile) await Bun.write(pidFile, String(process.pid));
process.stdout.write(
	`${JSON.stringify({
		type: "startup_error",
		protocolVersion: 2,
		error: {
			code: "conversation_in_use",
			message: "Conversation is in use",
			sessionPath: Bun.env.MOCK_RPC_SESSION_PATH ?? "/tmp/session.jsonl",
			ownerPid: Number(Bun.env.MOCK_RPC_OWNER_PID ?? process.pid),
		},
	})}\n`,
);
// Remain alive until the client reaps us after observing startup_error.
await new Promise<void>(resolve => process.once("SIGTERM", resolve));
