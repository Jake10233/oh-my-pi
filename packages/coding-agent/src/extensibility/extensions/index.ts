/**
 * Extension system for lifecycle events and custom tools.
 */

export type {
	SessionPeerAttachErrorCode,
	SessionPeerAttachment,
	SessionPeerCapabilities,
	SessionPeerCapability,
	SessionPeerCommand,
	SessionPeerCommandCatalog,
	SessionPeerCommandCatalogEntry,
	SessionPeerError,
	SessionPeerErrorCode,
	SessionPeerFrame,
	SessionPeerMedia,
	SessionPeerTransport,
} from "../../session/session-peer-protocol";
export { SessionPeerAttachError } from "../../session/session-peer-protocol";
export type { SlashCommandInfo, SlashCommandLocation, SlashCommandSource } from "../slash-commands";
export {
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	ExtensionRuntimeNotInitializedError,
	loadExtensionFromFactory,
	loadExtensions,
} from "./loader";
export * from "./runner";
// Type guards
export * from "./types";
export * from "./wrapper";
