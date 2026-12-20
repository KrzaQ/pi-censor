// The relay between a pi session and the subagents it starts.
//
// pi's subagent extension starts each subagent as a direct child process
// (`pi --mode json -p --no-session`). The child has no UI, so on its own
// pi-censor blocks every call there that needs the user. With the relay, the
// child sends such a question, and its classifier calls, to its parent.
//
// The parent listens on `<run dir>/<its pid>.sock`, and the child looks for
// `<run dir>/<its parent's pid>.sock`. Nothing comes from the environment, so
// a process cannot point a child at a fake parent through it. The run dir is
// in pi-censor's log directory, which the hard rules protect: a tool call
// that would create a fake parent there goes to the user first.
//
// Windows has no sockets in the file system: Node listens on a named pipe
// there, in one namespace for the whole machine. The parent picks a pipe
// name with a random part and writes it to `<run dir>/<its pid>.pipe`, and
// the child reads it from there. A process that does not read the run dir
// cannot guess the name, and Node opens the pipe as its first instance, so
// nobody can take the name before the parent does.

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ClassifierRequest, Verdict } from "./classifier.ts";
import type { Answer } from "./question.ts";

/** One request or reply is one line of JSON. Anything longer is refused. */
const MAX_MESSAGE_BYTES = 1 << 20;

/** What a child asks the user, through its parent. */
export interface RelayQuestion {
	tool: string;
	input: Record<string, unknown>;
	parentTool?: string;
	reason: string;
	cwd: string;
}

/** A classifier request without the user's messages: the parent adds its own. */
export type RelayClassifierRequest = Omit<ClassifierRequest, "userMessages" | "subagentTask">;

export type RelayRequest =
	| { op: "hello" }
	| { op: "classify"; request: RelayClassifierRequest; task?: string }
	| { op: "ask"; question: RelayQuestion; task?: string };

/** What the parent does for its children. `task` is the child's task, which the session's agent wrote. */
export interface RelayHandlers {
	hello(): Promise<{ ephemeral: boolean }>;
	classify(request: RelayClassifierRequest, task: string | undefined, signal: AbortSignal): Promise<Verdict>;
	ask(question: RelayQuestion, task: string | undefined, signal: AbortSignal): Promise<Answer>;
}

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

export function runDir(logDir: string): string {
	return join(logDir, "run");
}

export function socketPath(dir: string, pid: number): string {
	return join(dir, `${pid}.sock`);
}

/** The file in the run dir that a process with this pid leaves: its socket, or on Windows its pipe's name. */
export function endpointPath(dir: string, pid: number, platform: string = process.platform): string {
	return platform === "win32" ? join(dir, `${pid}.pipe`) : socketPath(dir, pid);
}

/** A pipe name that a parent with this pid chose. Nothing else counts. */
function isPipeName(name: string, pid: number): boolean {
	return new RegExp(String.raw`^\\\\\.\\pipe\\pi-censor-${pid}-[0-9a-f]{32}$`).test(name);
}

/**
 * The socket of this process's parent, or undefined when the parent cannot
 * answer. The run dir must be a private directory of this user, and the
 * socket must be a socket, not a link to one. On Windows: the pipe name
 * in the parent's file, which must be a plain file.
 */
export function findParent(
	dir: string,
	ppid = process.ppid,
	uid = process.getuid?.(),
	platform: string = process.platform,
): string | undefined {
	if (platform === "win32") {
		try {
			const path = endpointPath(dir, ppid, platform);
			if (!lstatSync(path).isFile()) return undefined;
			const name = readFileSync(path, "utf8").trim();
			return isPipeName(name, ppid) ? name : undefined;
		} catch {
			return undefined;
		}
	}
	try {
		const stat = lstatSync(dir);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) return undefined;
		const path = socketPath(dir, ppid);
		const socket = lstatSync(path);
		if (!socket.isSocket() || (uid !== undefined && socket.uid !== uid)) return undefined;
		return path;
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Read one line. The promise rejects when the other side closes before the line ends. */
function readLine(socket: Socket): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const onData = (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			const end = buffer.indexOf("\n");
			if (end >= 0) {
				socket.off("data", onData);
				resolve(buffer.slice(0, end));
			} else if (buffer.length > MAX_MESSAGE_BYTES) {
				socket.off("data", onData);
				reject(new Error("the message is too long"));
			}
		};
		socket.on("data", onData);
		socket.once("end", () => reject(new Error("the other side closed the connection")));
		socket.once("error", reject);
	});
}

async function dispatch(request: RelayRequest, handlers: RelayHandlers, signal: AbortSignal): Promise<unknown> {
	switch (request?.op) {
		case "hello":
			return handlers.hello();
		case "classify":
			return handlers.classify(request.request, request.task, signal);
		case "ask":
			return handlers.ask(request.question, request.task, signal);
		default:
			throw new Error("unknown request");
	}
}

/** Serve one request. A child that disconnects cancels its question or classifier call. */
function serve(socket: Socket, handlers: RelayHandlers): void {
	const controller = new AbortController();
	socket.on("close", () => controller.abort());
	socket.on("error", () => controller.abort());
	readLine(socket).then(
		async (line) => {
			let reply: Reply;
			try {
				reply = { ok: true, value: await dispatch(JSON.parse(line) as RelayRequest, handlers, controller.signal) };
			} catch (error) {
				reply = { ok: false, error: errorText(error) };
			}
			if (!socket.destroyed) socket.end(`${JSON.stringify(reply)}\n`);
		},
		() => socket.destroy(),
	);
}

/**
 * Listen for this process's children. A socket (or pipe file) that an
 * earlier process with the same pid left is removed first. On Windows the
 * pipe's name goes to the file only once the pipe listens.
 */
export function listen(
	dir: string,
	handlers: RelayHandlers,
	pid = process.pid,
	platform: string = process.platform,
): Promise<Server> {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const file = endpointPath(dir, pid, platform);
	rmSync(file, { force: true });
	const windows = platform === "win32";
	const address = windows ? `${String.raw`\\.\pipe\pi-censor-`}${pid}-${randomBytes(16).toString("hex")}` : file;
	const server = createServer((socket) => serve(socket, handlers));
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(address, () => {
			server.off("error", reject);
			try {
				if (windows) writeFileSync(file, address, { mode: 0o600 });
			} catch (error) {
				server.close();
				reject(error);
				return;
			}
			resolve(server);
		});
	});
}

/** Send one request to the parent. Every failure rejects, and the caller blocks the call. */
export function request(path: string, message: RelayRequest, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("cancelled"));
			return;
		}
		const socket = createConnection(path);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const fail = (error: Error) => {
			clearTimeout(timer);
			socket.destroy();
			reject(error);
		};
		if (timeoutMs !== undefined) {
			timer = setTimeout(() => fail(new Error("the parent session did not answer in time")), timeoutMs);
		}
		signal?.addEventListener("abort", () => fail(new Error("cancelled")), { once: true });
		socket.once("error", (error) => fail(new Error(`cannot reach the parent session: ${error.message}`)));
		socket.once("connect", () => socket.write(`${JSON.stringify(message)}\n`));
		readLine(socket).then((line) => {
			clearTimeout(timer);
			socket.end();
			try {
				const reply = JSON.parse(line) as Reply;
				if (reply.ok) resolve(reply.value);
				else reject(new Error(`the parent session: ${reply.error}`));
			} catch {
				reject(new Error("the parent session sent no valid reply"));
			}
		}, (error) => fail(new Error(`the parent session: ${errorText(error)}`)));
	});
}

/** A verdict from the parent, checked: anything else throws. */
export function asVerdict(value: unknown): Verdict {
	const { verdict, reason } = (value ?? {}) as { verdict?: unknown; reason?: unknown };
	if (verdict !== "allow" && verdict !== "block" && verdict !== "ask") throw new Error("the parent session sent no verdict");
	return { verdict, reason: typeof reason === "string" ? reason : "" };
}

/** An answer from the parent, checked: anything else throws. */
export function asAnswer(value: unknown): Answer {
	const { answer, reason } = (value ?? {}) as { answer?: unknown; reason?: unknown };
	if (answer === "once" || answer === "session") return { answer };
	if (answer === "deny") return typeof reason === "string" && reason ? { answer, reason } : { answer };
	throw new Error("the parent session sent no answer");
}
