import { describe, expect, it, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import { ExtensionRunner, emitSessionShutdownEvent } from "../src/extensibility/extensions/runner";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import type { SessionPeerTransport } from "../src/session/session-peer-protocol";

const transport = {} as SessionPeerTransport;

describe("extension session peer lifecycle", () => {
	it("late-binds, tracks, isolates disposal failures, and rejects after shutdown", async () => {
		const dir = TempDir.createSync("@peer-lifecycle-");
		const auth = await AuthStorage.create(dir.join("auth.db"));
		const registry = new ModelRegistry(auth);
		const manager = SessionManager.inMemory();
		const firstDispose = vi.fn(() => {
			throw new Error("first dispose failed");
		});
		const secondDispose = vi.fn();
		const runner = new ExtensionRunner([], new ExtensionRuntime(), dir.path(), manager, registry);
		expect(() => runner.createContext().attachSessionPeer(transport)).toThrow(
			expect.objectContaining({ code: "capability_unavailable" }),
		);
		let attachmentCount = 0;
		runner.initialize({} as never, {
			getModel: () => undefined,
			isIdle: () => true,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: async () => {},
			getSystemPrompt: () => [],
			attachSessionPeer: () => {
				attachmentCount++;
				return attachmentCount === 1 ? { id: "one", dispose: firstDispose } : { id: "two", dispose: secondDispose };
			},
		});
		runner.createContext().attachSessionPeer(transport);
		runner.createContext().attachSessionPeer(transport);
		expect(attachmentCount).toBe(2);
		expect(await emitSessionShutdownEvent(runner)).toBe(false);
		expect(firstDispose).toHaveBeenCalledTimes(1);
		expect(secondDispose).toHaveBeenCalledTimes(1);
		expect(() => runner.createContext().attachSessionPeer(transport)).toThrow(
			expect.objectContaining({ code: "capability_unavailable" }),
		);
		runner.disposeSessionPeerAttachments();
		expect(firstDispose).toHaveBeenCalledTimes(1);
		expect(secondDispose).toHaveBeenCalledTimes(1);
		auth.close();
		dir.removeSync();
	});
});
