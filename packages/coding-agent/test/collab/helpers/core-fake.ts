import type { SessionPeerCoreConsumer } from "../../../src/session/session-peer-host";
import type { SessionPeerToHostFrame } from "../../../src/session/session-peer-protocol";

export function attachCollabCore(
	session: Record<string, unknown>,
	snapshot: Record<string, unknown>,
	handlers: { prompt?: (text: string) => Promise<void>; abort?: () => Promise<void>; stateAfterPrompt?: unknown } = {},
): void {
	session.attachSessionPeerCoreConsumer = (consumer: SessionPeerCoreConsumer) => ({
		async dispatch(frame: SessionPeerToHostFrame): Promise<void> {
			if (frame.type === "snapshot_request") {
				await consumer.send({
					type: "snapshot",
					protocolVersion: 2,
					requestId: frame.requestId,
					revision: 0,
					snapshot,
				});
			} else if (frame.type === "command") {
				if (frame.command.type === "prompt") {
					await handlers.prompt?.(frame.command.text);
					if (handlers.stateAfterPrompt !== undefined)
						await consumer.send({
							type: "events",
							protocolVersion: 2,
							fromRevision: 0,
							toRevision: 1,
							events: [{ type: "session_state", state: handlers.stateAfterPrompt }],
						});
				}
				if (frame.command.type === "abort") await handlers.abort?.();
				await consumer.send({
					type: "command_result",
					protocolVersion: 2,
					requestId: frame.requestId,
					status: "applied",
					...(frame.intentId ? { intentId: frame.intentId } : {}),
					revision: 0,
				});
			}
		},
		dispose() {},
	});
}
