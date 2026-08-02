import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

class FailingRewriteStorage extends MemorySessionStorage {
	fail = false;
	override async writeTextAtomic(path: string, content: string): Promise<void> {
		if (this.fail) throw new Error("injected rewrite failure");
		await super.writeTextAtomic(path, content);
	}
}

describe("session transition failure rollback", () => {
	it("fork failure leaves the source identity writable", async () => {
		const storage = new FailingRewriteStorage();
		const manager = SessionManager.create("/workspace", "/sessions", storage);
		const source = manager.getSessionFile();
		expect(source).toBeString();
		storage.fail = true;
		await expect(manager.fork()).rejects.toThrow("injected rewrite failure");
		expect(manager.getSessionFile()).toBe(source);
		storage.fail = false;
		await expect(SessionManager.open(source!, "/sessions", storage)).rejects.toMatchObject({
			code: "conversation_in_use",
		});
		manager.appendCustomEntry("after-failure", { ok: true });
		await manager.flush();
		await manager.close();
		const reopened = await SessionManager.open(source!, "/sessions", storage);
		await reopened.close();
	});
	it("lazy move adopts target lease and releases source", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/workspace", "/sessions", storage);
		await manager.moveTo("/workspace-moved", "/moved-sessions");
		const target = manager.getSessionFile();
		expect(target).toBeString();
		if (!target) throw new Error("missing target path");
		await expect(SessionManager.open(target, "/moved-sessions", storage)).rejects.toMatchObject({
			code: "conversation_in_use",
		});
		manager.appendCustomEntry("after-lazy-move", { ok: true });
		await manager.flush();
		await manager.close();
	});
});
