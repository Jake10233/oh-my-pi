import { describe, expect, test } from "bun:test";
import {
	buildSupportedCommandCatalog,
	dispatchHeadlessCommand,
	dispatchHeadlessPrompt,
	type HeadlessDispatchSession,
} from "@oh-my-pi/pi-coding-agent/slash-commands/headless-dispatch";

const fileCommand = (name: string) => ({
	name,
	description: `${name} command`,
	content: "body",
	source: "test",
});

function catalog(generation = 1) {
	return buildSupportedCommandCatalog({
		generation,
		customCommands: [],
		mcpPromptCommands: [],
		skills: [],
		fileCommands: [fileCommand("fixture-deploy")],
	});
}

const runtime = {} as never;

describe("headless slash-command dispatcher", () => {
	test("projects loaded file commands and dispatches the exact captured definition", async () => {
		const current = catalog();
		const selected = current.commands.find(command => command.source === "file" && command.name === "fixture-deploy");
		if (!selected) throw new Error("file command was not projected");
		let observed: unknown;
		const session: HeadlessDispatchSession = {
			skills: [],
			dispatchSlashCommand: async (_catalogId, commandId, args, token) => {
				observed = { commandId, args, token };
				return false;
			},
			prompt: async () => true,
			promptCustomMessage: async () => {},
		};
		const result = await dispatchHeadlessCommand({
			session,
			runtime,
			catalog: current,
			commandCatalogId: current.commandCatalogId,
			commandId: selected.commandId,
			arguments: "--environment staging",
		});
		expect(result).toEqual({ consumed: true, agentInvoked: false });
		expect(observed).toMatchObject({ commandId: selected.commandId, args: "--environment staging" });
		expect((observed as { token: { name: string } }).token.name).toBe("fixture-deploy");
	});

	test("rejects stale catalogs before invoking a replaced same-name command", async () => {
		const oldCatalog = catalog(1);
		const replacement = catalog(2);
		const oldCommand = oldCatalog.commands.find(
			command => command.source === "file" && command.name === "fixture-deploy",
		);
		if (!oldCommand) throw new Error("old file command was not projected");
		let invoked = false;
		const session: HeadlessDispatchSession = {
			skills: [],
			dispatchSlashCommand: async () => {
				invoked = true;
				return true;
			},
			prompt: async () => true,
			promptCustomMessage: async () => {},
		};
		const result = await dispatchHeadlessCommand({
			session,
			runtime,
			catalog: replacement,
			commandCatalogId: oldCatalog.commandCatalogId,
			commandId: oldCommand.commandId,
			arguments: "x",
		});
		expect(result.rejected).toBe("stale_catalog");
		expect(invoked).toBe(false);
	});

	test("keeps exact-v2 prompt input literal", async () => {
		let received = "";
		await dispatchHeadlessPrompt(
			{
				prompt: async text => {
					received = text;
					return true;
				},
			},
			"/deploy --environment staging",
		);
		expect(received).toBe("/deploy --environment staging");
	});
	test("keeps deterministic source priority when custom and file names collide", () => {
		const command = {
			name: "same-name",
			description: "custom",
			execute: () => undefined,
		};
		const current = buildSupportedCommandCatalog({
			customCommands: [{ path: "test", resolvedPath: "test", source: "project", command }],
			skills: [],
			fileCommands: [fileCommand("same-name")],
		});
		const selected = current.commands.find(item => item.name === "same-name");
		expect(selected?.source).toBe("custom");
	});
});
