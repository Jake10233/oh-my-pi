export class SessionInUseError extends Error {
	readonly code = "conversation_in_use" as const;

	constructor(
		readonly sessionPath: string,
		readonly ownerPid?: number,
	) {
		super(`Conversation is already in use: ${sessionPath}`);
		this.name = "SessionInUseError";
	}
}
export class SessionBusyError extends Error {
	readonly code = "session_busy" as const;

	constructor(action = "transition session") {
		super(`Cannot ${action}: session has an invoked mutation in progress.`);
		this.name = "SessionBusyError";
	}
}

export class SessionReadSnapshotChangedError extends Error {
	readonly code = "session_snapshot_changed" as const;

	constructor(readonly sessionPath: string) {
		super(`Session changed while it was being read: ${sessionPath}`);
		this.name = "SessionReadSnapshotChangedError";
	}
}

export class SessionReadTooLargeError extends Error {
	readonly code = "session_too_large" as const;

	constructor(
		readonly sessionPath: string,
		readonly sizeBytes: number,
	) {
		super(`Session is too large to read: ${sessionPath}`);
		this.name = "SessionReadTooLargeError";
	}
}

export function isSessionInUseError(error: unknown): error is SessionInUseError {
	return (
		error instanceof SessionInUseError ||
		(typeof error === "object" && error !== null && "code" in error && error.code === "conversation_in_use")
	);
}

export function isSessionReadSnapshotChangedError(error: unknown): error is SessionReadSnapshotChangedError {
	return (
		error instanceof SessionReadSnapshotChangedError ||
		(typeof error === "object" && error !== null && "code" in error && error.code === "session_snapshot_changed")
	);
}

export function isSessionReadTooLargeError(error: unknown): error is SessionReadTooLargeError {
	return (
		error instanceof SessionReadTooLargeError ||
		(typeof error === "object" && error !== null && "code" in error && error.code === "session_too_large")
	);
}
