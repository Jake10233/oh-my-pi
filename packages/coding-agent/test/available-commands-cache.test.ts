import { describe, expect, test } from "bun:test";
import {
	AvailableCommandsCache,
	type AvailableCommandsCacheSnapshot,
	type AvailableCommandsSession,
} from "../src/slash-commands/available-commands";

function session(cwd = "/tmp/project") {
	return {
		extensionRunner: undefined,
		customCommands: [],
		mcpPromptCommands: [],
		skills: [],
		skillsSettings: { enableSkillCommands: false },
		sessionManager: { getCwd: () => cwd },
		setSlashCommands: () => undefined,
	} as unknown as AvailableCommandsSession;
}

describe("AvailableCommandsCache", () => {
	test("catalog reads are synchronous and stable", () => {
		const cache = new AvailableCommandsCache(session());
		const first = cache.getCatalog();
		const second = cache.getCatalog();
		expect(first.publicCatalog.id).toBe(first.dispatchCatalog.commandCatalogId);
		expect(first.publicCatalog.id).toBe(second.publicCatalog.id);
		expect(first.dispatchCatalog.commands.every(command => /^[A-Za-z0-9._:-]{1,256}$/.test(command.commandId))).toBe(
			true,
		);
		cache.dispose();
	});

	test("stale refresh completion cannot publish after generation change", async () => {
		let resolve!: (value: never[]) => void;
		const updates: AvailableCommandsCacheSnapshot[] = [];
		const cache = new AvailableCommandsCache(
			session(),
			() =>
				new Promise<never[]>(r => {
					resolve = r;
				}),
		);
		cache.subscribeUpdated((snapshot: AvailableCommandsCacheSnapshot) => {
			updates.push(snapshot);
		});
		void cache.refresh("/old", 0);
		await Promise.resolve();
		cache.setSessionGeneration("/new", 1);
		resolve([]);
		expect(updates.every(snapshot => snapshot.cwd !== "/old")).toBe(true);
		cache.dispose();
	});

	test("subscriber failures are isolated", () => {
		const cache = new AvailableCommandsCache(session());
		let delivered = 0;
		cache.subscribeUpdated(() => {
			throw new Error("observer failure");
		});
		cache.subscribeUpdated(() => {
			delivered++;
		});
		cache.setSessionGeneration("/next", 1);
		expect(delivered).toBe(1);
		cache.dispose();
	});
});
