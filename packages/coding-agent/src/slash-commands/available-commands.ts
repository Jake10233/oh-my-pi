import type { AvailableCommand } from "@agentclientprotocol/sdk";
import type { SkillsSettings } from "../config/settings";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { ExtensionRunner } from "../extensibility/extensions";
import { getSkillSlashCommandName, type Skill } from "../extensibility/skills";
import { type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { getAcpBuiltinReservedNames, isAcpBuiltinShadowedName } from "./acp-builtins";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "./builtin-registry";
import {
	buildSupportedCommandCatalog,
	FILE_COMMAND_REFRESH_MAX_CANDIDATES,
	FILE_COMMAND_REFRESH_TIMEOUT_MS,
	type SupportedCommandCatalog,
} from "./headless-dispatch";

export type AvailableSlashCommandSource = "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";

export interface InternalAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface AvailableCommandsSession {
	readonly extensionRunner?: ExtensionRunner;
	readonly customCommands: ReadonlyArray<LoadedCustomCommand>;
	readonly mcpPromptCommands?: ReadonlyArray<LoadedCustomCommand>;
	readonly skills: ReadonlyArray<Skill>;
	readonly skillsSettings?: SkillsSettings;
	setSlashCommands(slashCommands: FileSlashCommand[]): void;
	sessionManager: { getCwd(): string };
}

/** Builds command metadata synchronously from already-loaded session state. */
export function buildAvailableSlashCommandsFromLoaded(
	session: Omit<AvailableCommandsSession, "setSlashCommands" | "sessionManager">,
	fileCommands: readonly FileSlashCommand[] = [],
): InternalAvailableSlashCommand[] {
	const commands: InternalAvailableSlashCommand[] = [];
	const seenNames = new Set<string>();
	const appendCommand = (command: InternalAvailableSlashCommand): void => {
		if (seenNames.has(command.name)) return;
		seenNames.add(command.name);
		commands.push(command);
	};

	for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL) {
		if (!command.handle) continue;
		const hint = command.acpInputHint ?? command.inlineHint;
		appendCommand({
			name: command.name,
			aliases: command.aliases,
			description: command.acpDescription ?? command.description,
			input: hint ? { hint } : undefined,
			subcommands: command.subcommands,
			source: "builtin",
		});
	}
	if (session.skillsSettings?.enableSkillCommands) {
		for (const skill of session.skills) {
			appendCommand({
				name: getSkillSlashCommandName(skill),
				description: skill.description || `Run ${skill.name} skill`,
				input: { hint: "arguments" },
				source: "skill",
			});
		}
	}
	const runner = session.extensionRunner;
	if (runner && typeof runner.getRegisteredCommands === "function") {
		for (const command of runner.getRegisteredCommands(getAcpBuiltinReservedNames())) {
			if (isAcpBuiltinShadowedName(command.name)) continue;
			appendCommand({
				name: command.name,
				description: command.description ?? "(extension command)",
				input: { hint: "arguments" },
				source: "extension",
			});
		}
	}
	for (const command of session.customCommands) {
		const source: AvailableSlashCommandSource = command.path?.startsWith("mcp:") ? "mcp_prompt" : "custom";
		appendCommand({
			name: command.command.name,
			description: command.command.description,
			input: { hint: "arguments" },
			source,
		});
	}
	for (const command of fileCommands) {
		appendCommand({ name: command.name, description: command.description, source: "file" });
	}
	return commands;
}

/**
 * Legacy async loader. New snapshot/readiness paths should call the pure
 * builder with their already-loaded file command cache instead.
 */
export async function buildAvailableSlashCommands(
	session: AvailableCommandsSession,
	loadFileCommands: (cwd: string, signal?: AbortSignal) => Promise<FileSlashCommand[]> = cwd =>
		loadSlashCommands({ cwd }),
): Promise<InternalAvailableSlashCommand[]> {
	const fileCommands = await loadFileCommands(session.sessionManager.getCwd());
	session.setSlashCommands(fileCommands);
	return buildAvailableSlashCommandsFromLoaded(session, fileCommands);
}
export interface AvailableCommandsPublicCatalog {
	readonly id: string;
	readonly commands: readonly { id: string; label: string; description?: string; invocation?: string }[];
	readonly truncated: boolean;
}

export interface AvailableCommandsCatalog {
	readonly publicCatalog: AvailableCommandsPublicCatalog;
	readonly dispatchCatalog: SupportedCommandCatalog;
}

export interface AvailableCommandsCacheSnapshot {
	readonly cwd: string;
	readonly generation: number;
	readonly commands: readonly InternalAvailableSlashCommand[];
	readonly fileCommands: readonly FileSlashCommand[];
	readonly catalog: AvailableCommandsCatalog;
}

function buildCatalog(
	session: Omit<AvailableCommandsSession, "setSlashCommands" | "sessionManager">,
	fileCommands: readonly FileSlashCommand[],
	generation: number,
): AvailableCommandsCatalog {
	const dispatchCatalog = buildSupportedCommandCatalog({
		extensionRunner: session.extensionRunner,
		customCommands: session.customCommands,
		mcpPromptCommands: session.mcpPromptCommands,
		skills: session.skills,
		enableSkillCommands: session.skillsSettings?.enableSkillCommands,
		fileCommands,
		generation,
	});
	const publicCatalog = Object.freeze({
		id: dispatchCatalog.commandCatalogId,
		commands: Object.freeze(
			dispatchCatalog.commands.map(command =>
				Object.freeze({
					id: command.commandId,
					label: command.name,
					description: command.description,
					invocation: `/${command.name}`,
				}),
			),
		),
		truncated: dispatchCatalog.truncated,
	});
	return Object.freeze({ publicCatalog, dispatchCatalog });
}

/**
 * Owns the file-command refresh lifecycle while keeping catalog reads
 * synchronous. A newer cwd/generation supersedes older refresh completions.
 */
export type AvailableCommandsUpdatedListener = (snapshot: AvailableCommandsCacheSnapshot) => void | Promise<void>;
export class AvailableCommandsCache {
	#fileCommands: readonly FileSlashCommand[] = [];
	#cwd: string;
	#generation = 0;
	#refreshSerial = 0;
	#refreshPromise?: Promise<void>;
	#abort?: AbortController;
	#listeners = new Set<AvailableCommandsUpdatedListener>();
	#catalog?: AvailableCommandsCatalog;
	constructor(
		readonly session: AvailableCommandsSession,
		readonly loadFileCommands: (cwd: string, signal?: AbortSignal) => Promise<FileSlashCommand[]> = cwd =>
			loadSlashCommands({ cwd }),
	) {
		this.#cwd = session.sessionManager.getCwd();
	}

	getSnapshot(): AvailableCommandsCacheSnapshot {
		const commands = Object.freeze(buildAvailableSlashCommandsFromLoaded(this.session, this.#fileCommands));
		let catalog = this.#catalog;
		if (!catalog) {
			catalog = buildCatalog(this.session, this.#fileCommands, this.#generation);
			this.#catalog = catalog;
		}
		return Object.freeze({
			cwd: this.#cwd,
			generation: this.#generation,
			commands,
			fileCommands: this.#fileCommands,
			catalog,
		});
	}

	getCatalog(): AvailableCommandsCatalog {
		return this.getSnapshot().catalog;
	}

	subscribeUpdated(listener: AvailableCommandsUpdatedListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#publish(): void {
		const snapshot = this.getSnapshot();
		for (const listener of [...this.#listeners]) {
			try {
				const result = listener(snapshot);
				if (result && typeof (result as Promise<void>).then === "function")
					void (result as Promise<void>).catch(() => undefined);
			} catch {
				// Subscriber failures never affect cache ownership or other listeners.
			}
		}
	}

	setLoadedFileCommands(fileCommands: readonly FileSlashCommand[]): void {
		this.#fileCommands = Object.freeze([...fileCommands]);
		this.#catalog = undefined;
	}

	setSessionGeneration(cwd: string, generation: number): AvailableCommandsCacheSnapshot | undefined {
		this.#cwd = cwd;
		this.#generation = generation;
		this.#fileCommands = [];
		this.#catalog = undefined;
		this.#abort?.abort();
		this.session.setSlashCommands([]);
		// Session identity changes invalidate the catalog, but an unobserved cache
		// must remain lazy: extension command discovery can execute partial runner
		// fixtures and is unnecessary until a consumer asks for the catalog.
		if (this.#listeners.size === 0) return undefined;
		const snapshot = this.getSnapshot();
		this.#publish();
		return snapshot;
	}
	refresh(cwd = this.#cwd, generation = this.#generation): Promise<void> {
		this.#cwd = cwd;
		this.#generation = generation;
		const serial = ++this.#refreshSerial;
		this.#abort?.abort();
		const abort = new AbortController();
		this.#abort = abort;
		let timeoutReject!: (reason: Error) => void;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeoutReject = reject;
		});
		const timeout = setTimeout(
			() => timeoutReject(new Error("file command refresh timed out")),
			FILE_COMMAND_REFRESH_TIMEOUT_MS,
		);
		timeout.unref?.();
		const load = Promise.race([
			Promise.resolve().then(() => this.loadFileCommands(cwd, abort.signal)),
			timeoutPromise,
		]);
		const promise = load
			.then(fileCommands => {
				if (
					abort.signal.aborted ||
					serial !== this.#refreshSerial ||
					generation !== this.#generation ||
					cwd !== this.#cwd
				)
					return;
				if (fileCommands.length > FILE_COMMAND_REFRESH_MAX_CANDIDATES) return;
				this.#fileCommands = Object.freeze([...fileCommands]);
				this.#catalog = undefined;
				this.session.setSlashCommands([...fileCommands]);
				this.#publish();
			})
			.catch(() => undefined)
			.finally(() => {
				clearTimeout(timeout);
				if (this.#refreshPromise === promise) this.#refreshPromise = undefined;
			});
		this.#refreshPromise = promise;
		return promise;
	}

	dispose(): void {
		this.#abort?.abort();
		this.#refreshSerial++;
		this.#refreshPromise = undefined;
	}
}

export function toAcpAvailableCommands(commands: readonly InternalAvailableSlashCommand[]): AvailableCommand[] {
	return commands.map(command => ({
		name: command.name,
		description: command.description ?? "",
		input: command.input,
	}));
}
