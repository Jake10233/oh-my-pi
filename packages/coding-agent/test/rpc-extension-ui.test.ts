import { describe, expect, it, vi } from "bun:test";
import { requestRpcDialog } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionPeerUiBroker } from "@oh-my-pi/pi-coding-agent/session/session-peer-ui";

describe("RPC extension UI", () => {
	it("closes the broker request when its signal aborts without aborting the caller", async () => {
		const broker = new SessionPeerUiBroker({ originSessionId: "rpc-session", generation: 0 });
		const output = vi.fn<(frame: object) => void>();
		broker.registerResponder({
			peerId: "rpc-ui",
			send: request =>
				output({ type: "extension_ui_request", id: request.id, method: request.method, ...request.payload }),
		});
		const controller = new AbortController();
		const result = requestRpcDialog(
			broker,
			output,
			{ signal: controller.signal },
			false,
			{ method: "confirm", title: "High-risk command", message: "Allow this command?" },
			response => ("confirmed" in response ? response.confirmed : false),
		);
		await new Promise<void>(resolve => setImmediate(resolve));
		const request = broker.pendingSnapshot[0]?.request;
		if (!request) throw new Error("Expected pending broker request");
		controller.abort();
		expect(await result).toBe(false);
		expect(request.method).toBe("confirm");
	});

	it("accepts a response through the broker and ignores a duplicate", async () => {
		const broker = new SessionPeerUiBroker({ originSessionId: "rpc-session", generation: 0 });
		const output = vi.fn<(frame: object) => void>();
		broker.registerResponder({
			peerId: "rpc-ui",
			send: request =>
				output({ type: "extension_ui_request", id: request.id, method: request.method, ...request.payload }),
		});
		const result = requestRpcDialog(
			broker,
			output,
			undefined,
			false,
			{ method: "confirm", title: "Confirm", message: "Proceed?" },
			response => ("confirmed" in response ? response.confirmed : false),
		);
		await new Promise<void>(resolve => setImmediate(resolve));
		const request = broker.pendingSnapshot[0]?.request;
		if (!request) throw new Error("Expected pending broker request");
		const frame = {
			responseId: request.id,
			requestId: request.id,
			peerId: "rpc-ui",
			sessionId: "rpc-session",
			generation: 0,
			value: true,
		};
		expect(broker.answerPeer(frame)).toBe("accepted");
		expect(await result).toBe(true);
		expect(broker.answerPeer(frame)).toBe("duplicate");
	});
});
