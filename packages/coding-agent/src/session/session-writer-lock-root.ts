import { effectiveUserHomeDir } from "@oh-my-pi/pi-natives";

let testRootResolver: (() => string) | undefined;

/**
 * Resolve the namespace root for session writer locks. Production always uses
 * the native effective-account home; the setter is intentionally package
 * private and exists only for the repository's pre-import test bootstrap.
 */
export function resolveSessionWriterLockRoot(): string {
	return testRootResolver?.() ?? effectiveUserHomeDir();
}

/** @internal Test preload only; call before importing SessionManager. */
export function configureSessionWriterLockRootForTests(root: string | (() => string)): void {
	testRootResolver = typeof root === "function" ? root : () => root;
}

/** @internal Test cleanup only. */
export function resetSessionWriterLockRootForTests(): void {
	testRootResolver = undefined;
}
