import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Process, PtySession } from "@oh-my-pi/pi-natives";
import {
	decodeHostToPeerFrame,
	encodeLengthPrefixedSessionPeerFrame,
	encodeSessionPeerFrame,
	SessionPeerStreamReassembler,
	type SessionPeerToHostFrame,
	type SessionPeerToHostReplyFrame,
} from "../src/session/session-peer-protocol";

const bootstrap = path.join(import.meta.dir, "fixtures", "session-peer-process-bootstrap.ts");
const extension = path.join(import.meta.dir, "fixtures", "session-peer-socket-extension.ts");
type RpcChild = Bun.Subprocess<"pipe", "pipe", "inherit">;
type TextReader = import("node:stream/web").ReadableStreamDefaultReader<string>;

const rpcChildren = new Set<RpcChild>();
const ptys = new Set<PtySession>();
const ptyRuns = new Set<Promise<unknown>>();
const sockets = new Set<net.Socket>();
const servers = new Set<net.Server>();
const roots: string[] = [];

function environment(overrides: Record<string, string>): Record<string, string> {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	return { ...inherited, ...overrides };
}

async function deadline<T>(promise: Promise<T>, label: string, ms = 15_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`deadline exceeded: ${label}`)), ms);
				timer.unref();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function jsonLineReader(child: RpcChild): TextReader {
	let buffer = "";
	return child.stdout
		.pipeThrough(new TextDecoderStream())
		.pipeThrough(
			new TransformStream<string, string>({
				transform(chunk, controller) {
					buffer += chunk;
					const parts = buffer.split("\n");
					buffer = parts.pop() ?? "";
					for (const part of parts) if (part.trim()) controller.enqueue(part);
				},
				flush(controller) {
					if (buffer.trim()) controller.enqueue(buffer);
				},
			}),
		)
		.getReader();
}

async function readJsonLine(reader: TextReader, label: string): Promise<Record<string, unknown>> {
	const result = await deadline(reader.read(), label);
	if (result.done) throw new Error(`${label}: process output ended`);
	return JSON.parse(result.value) as Record<string, unknown>;
}
async function readRpcMatch(
	reader: TextReader,
	predicate: (frame: Record<string, unknown>) => boolean,
	label: string,
	ms = 15_000,
): Promise<Record<string, unknown>> {
	const expires = Date.now() + ms;
	while (Date.now() < expires) {
		const remaining = Math.max(1, expires - Date.now());
		const result = await deadline(reader.read(), label, remaining);
		if (result.done) throw new Error(`${label}: process output ended`);
		const frame = JSON.parse(result.value) as Record<string, unknown>;
		if (predicate(frame)) return frame;
	}
	throw new Error(`deadline exceeded: ${label}`);
}

function spawnRpc(root: string, lockRoot: string, session: string, cwd: string): RpcChild {
	const child = Bun.spawn(
		[
			process.execPath,
			bootstrap,
			"--mode",
			"rpc",
			"--resume",
			session,
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd,
			env: environment({
				HOME: root,
				PI_CODING_AGENT_DIR: path.join(root, "agent"),
				SESSION_PEER_LOCK_ROOT: lockRoot,
				PI_NO_TITLE: "1",
				ANTHROPIC_API_KEY: "test-session-peer-smoke",
			}),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	rpcChildren.add(child);
	return child;
}

async function sendRpc(child: RpcChild, frame: Record<string, unknown>): Promise<void> {
	child.stdin.write(`${JSON.stringify(frame)}\n`);
	await child.stdin.flush();
}

async function waitForFrame(
	frames: readonly SessionPeerToHostReplyFrame[],
	predicate: (frame: SessionPeerToHostReplyFrame) => boolean,
	label: string,
	ms = 15_000,
): Promise<SessionPeerToHostReplyFrame> {
	const expires = Date.now() + ms;
	while (Date.now() < expires) {
		const frame = frames.find(predicate);
		if (frame) return frame;
		await Bun.sleep(10);
	}
	throw new Error(`deadline exceeded: ${label}`);
}

async function sendPeer(socket: net.Socket, frame: SessionPeerToHostFrame): Promise<void> {
	const bytes = encodeLengthPrefixedSessionPeerFrame(encodeSessionPeerFrame(frame));
	await new Promise<void>((resolve, reject) => {
		socket.write(bytes, error => (error ? reject(error) : resolve()));
	});
}

async function closeServer(server: net.Server): Promise<void> {
	if (!server.listening) return;
	await new Promise<void>(resolve => server.close(() => resolve()));
}

async function terminatePid(pid: number): Promise<void> {
	const processRef = Process.fromPid(pid);
	if (processRef) await processRef.terminate({ group: true, gracefulMs: 1_000, timeoutMs: 5_000 });
}

async function fixtureProcesses(root: string): Promise<Process[]> {
	return Process.fromPath(process.execPath).filter(candidate => {
		const args = candidate.args();
		return args.includes(bootstrap) && args.some(argument => argument.startsWith(root));
	});
}

async function waitForNoFixtureProcesses(root: string): Promise<void> {
	const expires = Date.now() + 5_000;
	while (Date.now() < expires) {
		if ((await fixtureProcesses(root)).length === 0) return;
		await Bun.sleep(25);
	}
	throw new Error(`fixture descendants survived cleanup: ${root}`);
}

async function createUnixListener(socketPath: string): Promise<{ server: net.Server; connected: Promise<net.Socket> }> {
	const server = net.createServer();
	servers.add(server);
	const connected = new Promise<net.Socket>((resolve, reject) => {
		server.once("connection", socket => {
			sockets.add(socket);
			resolve(socket);
		});
		server.once("error", reject);
	});
	await deadline(
		new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, resolve);
		}),
		"Unix listener",
	);
	return { server, connected };
}

function writeSessionHeader(file: string, cwd: string): Promise<void> {
	const timestamp = new Date().toISOString();
	return fs.writeFile(
		file,
		`${JSON.stringify({ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp, cwd })}\n`,
	);
}

describe("source exact-v2 SessionPeer process", () => {
	afterEach(async () => {
		for (const socket of sockets) socket.destroy();
		sockets.clear();
		for (const server of servers) await closeServer(server);
		servers.clear();

		for (const child of rpcChildren) {
			if (child.exitCode === null) await terminatePid(child.pid);
			await child.exited.catch(() => undefined);
		}
		rpcChildren.clear();
		for (const pty of ptys) {
			try {
				pty.kill();
			} catch {
				/* already exited */
			}
		}
		ptys.clear();
		await Promise.allSettled(ptyRuns);
		ptyRuns.clear();

		for (const root of roots) await waitForNoFixtureProcesses(root);
		for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	});

	test("proves writer exclusion, fixture attachment, command mutation, and stale-session fencing", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-peer-smoke-"));
		roots.push(root);
		const agentDir = path.join(root, "agent");
		const lockRoot = path.join(root, "locks");
		const sessions = path.join(root, "sessions");
		const projectDir = path.join(root, "project");
		const session = path.join(sessions, "fixture.jsonl");
		const switchTarget = path.join(sessions, "target.jsonl");
		const socketPath = path.join(root, "peer.sock");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(lockRoot, { recursive: true });
		await fs.mkdir(sessions, { recursive: true });
		await fs.mkdir(projectDir, { recursive: true });
		await fs.writeFile(session, "");
		await writeSessionHeader(switchTarget, projectDir);

		const a = spawnRpc(root, lockRoot, session, projectDir);
		const aLines = jsonLineReader(a);
		expect(await readJsonLine(aLines, "A ready")).toMatchObject({ type: "ready", protocolVersion: 2 });
		await sendRpc(a, { id: "a-state", type: "get_state" });
		expect(await readRpcMatch(aLines, frame => frame.id === "a-state", "A get_state")).toMatchObject({
			id: "a-state",
			type: "response",
			success: true,
		});

		const beforeB = await fs.readFile(session);
		const b = spawnRpc(root, lockRoot, session, projectDir);
		const bLines = jsonLineReader(b);
		expect(await readJsonLine(bLines, "B startup_error")).toMatchObject({
			type: "startup_error",
			protocolVersion: 2,
			error: { code: "conversation_in_use", sessionPath: path.resolve(session) },
		});
		expect(await deadline(b.exited, "B exit")).not.toBe(0);
		expect(await fs.readFile(session)).toEqual(beforeB);

		Process.fromPid(a.pid)?.killTree(9);
		expect(await deadline(a.exited, "A SIGKILL exit")).not.toBe(0);

		const c = spawnRpc(root, lockRoot, session, projectDir);
		const cLines = jsonLineReader(c);
		expect(await readJsonLine(cLines, "C ready")).toMatchObject({ type: "ready", protocolVersion: 2 });
		await sendRpc(c, { id: "c-state", type: "get_state" });
		expect(await readRpcMatch(cLines, frame => frame.id === "c-state", "C get_state")).toMatchObject({
			id: "c-state",
			type: "response",
			success: true,
		});
		c.stdin.end();
		expect(await deadline(c.exited, "C clean exit")).toBe(0);

		const { server, connected } = await createUnixListener(socketPath);
		const pty = new PtySession();
		ptys.add(pty);
		const started = Promise.withResolvers<number>();
		let terminalOutput = "";
		const visibleRun = pty.startArgv(
			{
				application: process.execPath,
				args: [
					bootstrap,
					"--resume",
					session,
					"--extension",
					extension,
					"--provider",
					"anthropic",
					"--model",
					"claude-sonnet-4-5",
				],
				cwd: projectDir,
				env: environment({
					HOME: root,
					PI_CODING_AGENT_DIR: agentDir,
					SESSION_PEER_LOCK_ROOT: lockRoot,
					SESSION_PEER_SOCKET: socketPath,
					PI_NO_TITLE: "1",
					ANTHROPIC_API_KEY: "test-session-peer-smoke",
					TERM: "xterm-256color",
				}),
				cols: 100,
				rows: 30,
			},
			(error, chunk) => {
				if (error) return;
				terminalOutput = `${terminalOutput}${chunk}`.slice(-64 * 1024);
			},
			(error, pid) => (error ? started.reject(error) : started.resolve(pid)),
		);
		ptyRuns.add(visibleRun);
		const visiblePid = await deadline(started.promise, "visible PTY start");
		const peerSocket = await deadline(
			Promise.race([
				connected,
				visibleRun.then(result => {
					throw new Error(
						`visible process exited before attachment: ${JSON.stringify(result)}\n${terminalOutput}`,
					);
				}),
			]),
			"extension connection",
			20_000,
		);

		const reassembler = new SessionPeerStreamReassembler();
		const frames: SessionPeerToHostReplyFrame[] = [];
		let streamError: unknown;
		peerSocket.on("data", chunk => {
			try {
				if (typeof chunk === "string") throw new Error("unexpected text socket chunk");
				for (const bytes of reassembler.push(chunk)) frames.push(decodeHostToPeerFrame(bytes));
			} catch (error) {
				streamError = error;
			}
		});
		await sendPeer(peerSocket, { type: "peer_hello", protocolVersion: 2, peerId: "peer-smoke" });
		const hello = await waitForFrame(frames, frame => frame.type === "host_hello", "host hello");
		expect(hello).toMatchObject({ type: "host_hello", protocolVersion: 2 });
		if (hello.type !== "host_hello") throw new Error("host hello narrowed incorrectly");
		const initial = await waitForFrame(frames, frame => frame.type === "snapshot", "initial snapshot");
		if (initial.type !== "snapshot") throw new Error("snapshot narrowed incorrectly");
		const catalog = initial.snapshot.commandCatalog as {
			id: string;
			commands: Array<{ id: string; label: string; invocation?: string }>;
		};
		const rename = catalog.commands.find(command => command.label === "rename" && command.invocation === "/rename");
		expect(rename).toBeDefined();

		await sendPeer(peerSocket, {
			type: "command",
			protocolVersion: 2,
			requestId: "rename-request",
			sessionId: hello.sessionId,
			sessionGeneration: hello.sessionGeneration,
			intentId: "rename-intent",
			command: {
				type: "invoke_command",
				commandCatalogId: catalog.id,
				commandId: rename!.id,
				arguments: "peer-smoke",
			},
		});
		const renamed = await waitForFrame(
			frames,
			frame => frame.type === "command_result" && frame.requestId === "rename-request",
			"rename result",
		);
		expect(renamed).toMatchObject({ type: "command_result", status: "applied", intentId: "rename-intent" });
		await waitForFrame(
			frames,
			frame =>
				frame.type === "events" &&
				frame.events.some(event => event.type === "command_applied" || event.type === "entry_appended"),
			"rename event",
		);
		const durableBytes = await deadline(
			(async () => {
				while (true) {
					const bytes = await fs.readFile(session, "utf8");
					if (bytes.includes("peer-smoke")) return bytes;
					await Bun.sleep(10);
				}
			})(),
			"durable rename",
		);
		expect(durableBytes).toContain("peer-smoke");

		await sendPeer(peerSocket, { type: "snapshot_request", protocolVersion: 2, requestId: "renamed-snapshot" });
		const renamedSnapshot = await waitForFrame(
			frames,
			frame => frame.type === "snapshot" && frame.requestId === "renamed-snapshot",
			"renamed snapshot",
		);
		if (renamedSnapshot.type !== "snapshot") throw new Error("renamed snapshot narrowed incorrectly");
		expect(renamedSnapshot.snapshot.name).toBe("peer-smoke");

		await sendPeer(peerSocket, {
			type: "command",
			protocolVersion: 2,
			requestId: "switch-request",
			sessionId: hello.sessionId,
			sessionGeneration: hello.sessionGeneration,
			intentId: "switch-intent",
			command: { type: "switch_session", sessionPath: switchTarget },
		});
		const switched = await waitForFrame(
			frames,
			frame => frame.type === "command_result" && frame.requestId === "switch-request",
			"switch result",
		);
		expect(switched).toMatchObject({ type: "command_result", status: "applied", intentId: "switch-intent" });
		await sendPeer(peerSocket, { type: "snapshot_request", protocolVersion: 2, requestId: "switched-snapshot" });
		const switchedSnapshot = await waitForFrame(
			frames,
			frame => frame.type === "snapshot" && frame.requestId === "switched-snapshot",
			"switched snapshot",
		);
		if (switchedSnapshot.type !== "snapshot") throw new Error("switched snapshot narrowed incorrectly");
		const newSessionId = String(switchedSnapshot.snapshot.sessionId);
		const newGeneration = Number(switchedSnapshot.snapshot.sessionGeneration);
		expect(newSessionId).not.toBe(hello.sessionId);
		expect(newGeneration).toBeGreaterThan(hello.sessionGeneration);

		await sendPeer(peerSocket, {
			type: "command",
			protocolVersion: 2,
			requestId: "stale-request",
			sessionId: hello.sessionId,
			sessionGeneration: hello.sessionGeneration,
			command: { type: "get_state" },
		});
		expect(
			await waitForFrame(
				frames,
				frame => frame.type === "command_result" && frame.requestId === "stale-request",
				"stale command result",
			),
		).toMatchObject({
			type: "command_result",
			status: "rejected",
			error: { code: "stale_session" },
		});
		expect(await fixtureProcesses(root)).toHaveLength(1);
		expect(streamError).toBeUndefined();

		peerSocket.destroy();
		await closeServer(server);
		await terminatePid(visiblePid);
		await deadline(visibleRun, "visible process exit");
		ptys.delete(pty);
		await waitForNoFixtureProcesses(root);
	}, 60_000);
});
