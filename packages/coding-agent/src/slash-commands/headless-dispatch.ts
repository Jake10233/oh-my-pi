import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { LoadedCustomCommand } from "../extensibility/custom-commands/types";
import type { ExtensionRunner } from "../extensibility/extensions/runner";
import {
	buildSkillPromptMessage,
	getSkillSlashCommandName,
	parseSkillInvocation,
	type Skill,
} from "../extensibility/skills";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import { resolveToCwd } from "../tools/path-utils";
import { getAcpBuiltinReservedNames, isAcpBuiltinShadowedName } from "./acp-builtins";
import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "./builtin-registry";
import { parseSlashCommand } from "./helpers/parse";
import type { ParsedSlashCommand, SlashCommandRuntime } from "./types";

export const SUPPORTED_COMMAND_CATALOG_MAX_ENTRIES = 4096;
export const SUPPORTED_COMMAND_CATALOG_MAX_BYTES = 1024 * 1024;
export const SUPPORTED_COMMAND_ARGUMENT_MAX_BYTES = 1024 * 1024;
export const FILE_COMMAND_REFRESH_MAX_CANDIDATES = 50_000;
export const FILE_COMMAND_REFRESH_TIMEOUT_MS = 5_000;

export type SupportedCommandSource = "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";

export interface SupportedCommand {
	readonly commandId: string;
	readonly name: string;
	readonly description: string;
	readonly source: SupportedCommandSource;
	readonly inputHint?: string;
}

export interface SupportedCommandCatalog {
	readonly commandCatalogId: string;
	readonly commands: readonly SupportedCommand[];
	readonly truncated: boolean;
}

type SelectedCommandToken =
	| { readonly source: "skill"; readonly definition: Skill }
	| { readonly source: "extension"; readonly definition: unknown }
	| { readonly source: "custom" | "mcp_prompt"; readonly definition: LoadedCustomCommand }
	| { readonly source: "file"; readonly definition: FileSlashCommand };
const selectedDefinitions = new WeakMap<SupportedCommandCatalog, ReadonlyMap<string, SelectedCommandToken>>();

export interface SupportedCommandCatalogInput {
	readonly extensionRunner?: Pick<ExtensionRunner, "getRegisteredCommands">;
	readonly customCommands: readonly LoadedCustomCommand[];
	readonly mcpPromptCommands?: readonly LoadedCustomCommand[];
	readonly skills: readonly Skill[];
	readonly enableSkillCommands?: boolean;
	readonly fileCommands: readonly FileSlashCommand[];
	/** Session/cwd generation; changing it intentionally invalidates old IDs. */
	readonly generation?: number;
}

function commandId(source: SupportedCommandSource, name: string): string {
	return `${source}:${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
}

/** Builds the public command list synchronously from already-loaded state. */
export function buildSupportedCommandCatalog(input: SupportedCommandCatalogInput): SupportedCommandCatalog {
	const commands: SupportedCommand[] = [];
	const seen = new Set<string>();
	const definitions = new Map<string, SelectedCommandToken>();
	const hash = createHash("sha256").update(`{"generation":${input.generation ?? 0},"commands":[`);
	let usedBytes = 256;
	let truncated = false;
	const append = (
		source: SupportedCommandSource,
		name: string,
		description: string,
		inputHint?: string,
		definition?: SelectedCommandToken,
	): void => {
		if (seen.has(name)) return;
		if (commands.length >= SUPPORTED_COMMAND_CATALOG_MAX_ENTRIES) {
			truncated = true;
			return;
		}
		const command = Object.freeze({
			commandId: commandId(source, String(name).slice(0, 16_384)),
			name: String(name).slice(0, 16_384),
			description: String(description).slice(0, 16_384),
			source,
			...(inputHint === undefined ? {} : { inputHint: String(inputHint).slice(0, 16_384) }),
		});
		const encoded = JSON.stringify(command);
		const bytes = Buffer.byteLength(encoded, "utf8") + (commands.length ? 1 : 0);
		if (usedBytes + bytes > SUPPORTED_COMMAND_CATALOG_MAX_BYTES) {
			truncated = true;
			return;
		}
		usedBytes += bytes;
		hash.update(commands.length ? "," : "").update(encoded);
		seen.add(name);
		commands.push(command);
		if (definition) definitions.set(command.commandId, definition);
	};
	for (const source of ["builtin", "skill", "extension", "custom", "mcp_prompt", "file"] as const) {
		if (source === "builtin") {
			for (const item of BUILTIN_SLASH_COMMANDS_INTERNAL)
				if (item.handle)
					append(source, item.name, item.acpDescription ?? item.description, item.acpInputHint ?? item.inlineHint);
		} else if (source === "skill" && input.enableSkillCommands) {
			for (const skill of input.skills)
				append(
					source,
					getSkillSlashCommandName(skill),
					skill.description || `Run ${skill.name} skill`,
					"arguments",
					{ source, definition: skill },
				);
		} else if (source === "extension" && input.extensionRunner) {
			for (const item of input.extensionRunner.getRegisteredCommands(getAcpBuiltinReservedNames()))
				if (!isAcpBuiltinShadowedName(item.name))
					append(source, item.name, item.description ?? "(extension command)", "arguments", {
						source,
						definition: item,
					});
		} else if (source === "custom" || source === "mcp_prompt") {
			for (const item of source === "custom" ? input.customCommands : (input.mcpPromptCommands ?? []))
				append(source, item.command.name, item.command.description, "arguments", { source, definition: item });
		} else if (source === "file") {
			for (const item of input.fileCommands)
				append(source, item.name, item.description, "arguments", { source, definition: item });
		}
	}
	hash.update(`],"truncated":${truncated ? "true" : "false"}}`);
	const commandCatalogId = hash.digest("hex").slice(0, 32);
	const catalog = Object.freeze({ commandCatalogId, commands: Object.freeze(commands), truncated });
	selectedDefinitions.set(catalog, definitions);
	return catalog;
}

export interface HeadlessDispatchSession {
	prompt(text: string, options?: { images?: unknown[]; streamingBehavior?: "steer" | "followUp" }): Promise<boolean>;
	promptCustomMessage(message: unknown, options?: { streamingBehavior?: "steer" | "followUp" }): Promise<void>;
	readonly skills: readonly Skill[];
	dispatchSlashCommand?(
		catalogId: string,
		commandId: string,
		rawArguments: string,
		token: unknown,
		options?: { streamingBehavior?: "steer" | "followUp" },
	): Promise<boolean>;
	readonly skillsSettings?: { enableSkillCommands?: boolean };
}

export interface HeadlessDispatchOptions {
	readonly session: HeadlessDispatchSession;
	readonly runtime: SlashCommandRuntime;
	readonly catalog: SupportedCommandCatalog;
	readonly commandCatalogId?: string;
	readonly commandId?: string;
	readonly arguments?: string;
	readonly streamingBehavior?: "steer" | "followUp";
}
export type HeadlessDispatchResult = {
	consumed: boolean;
	agentInvoked: boolean;
	rejected?: "stale_catalog" | "not_found" | "capability_unavailable" | "invalid_request";
};

export type HeadlessCommandPreflight =
	| { readonly kind: "none" }
	| { readonly kind: "move_session"; readonly cwd: string }
	| { readonly kind: "rejected"; readonly rejected: "stale_catalog" | "not_found" | "invalid_request" };

export async function preflightHeadlessCommand(options: {
	readonly catalog: SupportedCommandCatalog;
	readonly commandCatalogId: string;
	readonly commandId: string;
	readonly arguments: string;
	readonly cwd: string;
}): Promise<HeadlessCommandPreflight> {
	if (options.commandCatalogId !== options.catalog.commandCatalogId)
		return { kind: "rejected", rejected: "stale_catalog" };
	if (Buffer.byteLength(options.arguments, "utf8") > SUPPORTED_COMMAND_ARGUMENT_MAX_BYTES)
		return { kind: "rejected", rejected: "invalid_request" };
	const selected = options.catalog.commands.find(command => command.commandId === options.commandId);
	if (!selected) return { kind: "rejected", rejected: "not_found" };
	if (selected.source !== "builtin" || selected.name !== "move") return { kind: "none" };
	const parsed = parseSlashCommand(`/move${options.arguments ? ` ${options.arguments}` : ""}`);
	if (parsed?.name !== "move" || !parsed.args) return { kind: "rejected", rejected: "invalid_request" };
	const cwd = resolveToCwd(parsed.args, options.cwd);
	try {
		if (!(await stat(cwd)).isDirectory()) return { kind: "rejected", rejected: "invalid_request" };
	} catch {
		return { kind: "rejected", rejected: "invalid_request" };
	}
	return { kind: "move_session", cwd };
}

/** Dispatches an advertised command. It never reparses an arbitrary prompt as a command. */
export async function dispatchHeadlessCommand(options: HeadlessDispatchOptions): Promise<HeadlessDispatchResult> {
	if (!options.commandCatalogId || options.commandCatalogId !== options.catalog.commandCatalogId)
		return { consumed: false, agentInvoked: false, rejected: "stale_catalog" };
	const selected = options.catalog.commands.find(item => item.commandId === options.commandId);
	const args = options.arguments ?? "";
	if (Buffer.byteLength(args, "utf8") > SUPPORTED_COMMAND_ARGUMENT_MAX_BYTES)
		return { consumed: false, agentInvoked: false, rejected: "invalid_request" };
	if (!selected) return { consumed: false, agentInvoked: false, rejected: "not_found" };
	if (selected.source === "skill") {
		const token = selectedDefinitions.get(options.catalog)?.get(selected.commandId);
		const skill = token?.source === "skill" ? token.definition : undefined;
		if (!skill || !options.session.skillsSettings?.enableSkillCommands)
			return { consumed: false, agentInvoked: false, rejected: "not_found" };
		const built = await buildSkillPromptMessage(skill, args, "user");
		await options.session.promptCustomMessage(
			{ customType: "skill", content: built.message, display: true, details: built.details, attribution: "user" },
			{ streamingBehavior: options.streamingBehavior },
		);
		return { consumed: true, agentInvoked: true };
	}
	const text = `/${selected.name}${args ? ` ${args}` : ""}`;
	const builtin = selected.source === "builtin" ? lookupBuiltinSlashCommand(selected.name) : undefined;
	if (builtin?.handle) {
		const parsed = parseSlashCommand(text) as ParsedSlashCommand;
		const result = await builtin.handle(parsed, options.runtime);
		if (result && "prompt" in result)
			return {
				consumed: true,
				agentInvoked: await options.session.prompt(result.prompt, { streamingBehavior: options.streamingBehavior }),
			};
		return { consumed: true, agentInvoked: false };
	}
	const token = selectedDefinitions.get(options.catalog)?.get(selected.commandId);
	if (!token || !options.session.dispatchSlashCommand)
		return { consumed: false, agentInvoked: false, rejected: "capability_unavailable" };
	return {
		consumed: true,
		agentInvoked: await options.session.dispatchSlashCommand(
			options.catalog.commandCatalogId,
			selected.commandId,
			args,
			token.definition,
			{ streamingBehavior: options.streamingBehavior },
		),
	};
}

/** Exact-v2 prompt path: prompt text is always literal agent input. */
export function dispatchHeadlessPrompt(
	session: Pick<HeadlessDispatchSession, "prompt">,
	text: string,
	options?: { images?: unknown[]; streamingBehavior?: "steer" | "followUp" },
): Promise<boolean> {
	return session.prompt(text, options);
}

/** Executes the legacy ACP text pipeline, retained as a protocol-specific entrypoint. */
export async function executeHeadlessText(
	text: string,
	runtime: SlashCommandRuntime,
	session: HeadlessDispatchSession,
	streamingBehavior?: "steer" | "followUp",
): Promise<HeadlessDispatchResult> {
	if (session.skillsSettings?.enableSkillCommands) {
		const parsed = parseSkillInvocation(text);
		const skill = parsed && session.skills.find(item => item.name === parsed.name);
		if (parsed && skill) {
			const built = await buildSkillPromptMessage(skill, parsed.args, "user");
			await session.promptCustomMessage(
				{ customType: "skill", content: built.message, display: true, details: built.details, attribution: "user" },
				{ streamingBehavior },
			);
			return { consumed: true, agentInvoked: true };
		}
	}
	const parsed = parseSlashCommand(text);
	if (parsed) {
		const builtin = lookupBuiltinSlashCommand(parsed.name);
		if (builtin?.handle) {
			const result = await builtin.handle(parsed, runtime);
			if (result && "prompt" in result)
				return { consumed: true, agentInvoked: await session.prompt(result.prompt, { streamingBehavior }) };
			return { consumed: true, agentInvoked: false };
		}
	}
	return { consumed: true, agentInvoked: await session.prompt(text, { streamingBehavior }) };
}
