import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { writeRpcStartupError } from "../src/main";
import { SessionInUseError } from "../src/session/session-errors";

const startupFixture = path.join(import.meta.dir, "fixtures", "startup-error-rpc-agent.ts");

describe("RpcClient.start", () => {
	test("rejects when RPC process exits immediately", async () => {
		using client = new RpcClient({
			cliPath: path.join(import.meta.dir, "..", "src", "cli.ts"),
			cwd: path.join(import.meta.dir, ".."),
			provider: "__missing_provider__",
			model: "claude-sonnet-4-5",
			env: { PI_NO_TITLE: "1" },
		});

		await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);
	});
	test("rejects typed SessionInUseError and reaps the startup child", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rpc-start-"));
		const pidFile = path.join(root, "pid");
		using client = new RpcClient({
			cliPath: startupFixture,
			env: {
				MOCK_RPC_PID_FILE: pidFile,
				MOCK_RPC_SESSION_PATH: "/tmp/held-session.jsonl",
				MOCK_RPC_OWNER_PID: "4242",
			},
		});

		const startup = client.start();
		const error = await startup.catch(cause => cause);
		expect(error).toBeInstanceOf(SessionInUseError);
		if (error instanceof SessionInUseError) {
			expect(error.sessionPath).toBe("/tmp/held-session.jsonl");
			expect(error.ownerPid).toBe(4242);
		}
		const pid = Number(await fs.promises.readFile(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).toThrow();
		await fs.promises.rm(root, { recursive: true, force: true });
	});
	test("writes exactly one id-less startup_error JSON line", async () => {
		const originalWrite = process.stdout.write;
		const chunks: string[] = [];
		process.stdout.write = ((chunk: string | Uint8Array, callback?: (error?: Error) => void) => {
			chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			callback?.();
			return true;
		}) as typeof process.stdout.write;
		try {
			await writeRpcStartupError({ sessionPath: "/tmp/held.jsonl", ownerPid: 123, message: "held" });
		} finally {
			process.stdout.write = originalWrite;
		}
		expect(chunks).toHaveLength(1);
		expect(chunks[0]?.endsWith("\n")).toBe(true);
		const frame = JSON.parse(chunks[0]!) as Record<string, any>;
		expect(frame).toEqual({
			type: "startup_error",
			protocolVersion: 2,
			error: { code: "conversation_in_use", message: "held", sessionPath: "/tmp/held.jsonl", ownerPid: 123 },
		});
		expect(frame.id).toBeUndefined();
	});
});
