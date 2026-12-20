import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	asAnswer,
	asVerdict,
	endpointPath,
	findParent,
	listen,
	type RelayHandlers,
	request,
	socketPath,
} from "../src/relay.ts";
import { CAN_LINK, WINDOWS } from "./helpers.ts";

const base = mkdtempSync(join(tmpdir(), "pi-censor-relay-"));
const dir = join(base, "run");
const servers: Server[] = [];
afterAll(() => {
	for (const server of servers) server.close();
});

interface Seen {
	op: string;
	task?: string;
	signal?: AbortSignal;
	value?: unknown;
}

function handlers(seen: Seen[], overrides: Partial<RelayHandlers> = {}): RelayHandlers {
	return {
		hello: async () => ({ ephemeral: false }),
		classify: async (classifierRequest, task, signal) => {
			seen.push({ op: "classify", task, signal, value: classifierRequest });
			return { verdict: "allow", reason: "fine" };
		},
		ask: async (question, task, signal) => {
			seen.push({ op: "ask", task, signal, value: question });
			return { answer: "deny", reason: "no" };
		},
		...overrides,
	};
}

let nextPid = 900_001;
async function start(seen: Seen[], overrides: Partial<RelayHandlers> = {}) {
	const pid = nextPid++;
	const server = await listen(dir, handlers(seen, overrides), pid);
	servers.push(server);
	// A socket's path, or on Windows the pipe's name.
	return { pid, path: server.address() as string };
}

const question = { tool: "bash", input: { command: "sudo id" }, reason: "it uses sudo", cwd: "/p" };
const classifierRequest = { tool: "bash", input: { command: "ls" }, plain: true, cwd: "/p" };

describe("relay", () => {
	test("a child finds its parent by its parent's pid", async () => {
		const { pid, path } = await start([]);
		expect(findParent(dir, pid)).toBe(path);
		expect(findParent(dir, pid + 1000)).toBeUndefined();
	});

	// Windows has no such modes: the user's profile keeps the run dir private.
	test.skipIf(WINDOWS)("the run dir is private", async () => {
		await start([]);
		const { statSync } = await import("node:fs");
		expect(statSync(dir).mode & 0o777).toBe(0o700);
	});

	test("requests reach the parent with the child's task", async () => {
		const seen: Seen[] = [];
		const { path } = await start(seen);
		expect(await request(path, { op: "hello" })).toEqual({ ephemeral: false });
		expect(asVerdict(await request(path, { op: "classify", request: classifierRequest, task: "find games" }))).toEqual({
			verdict: "allow",
			reason: "fine",
		});
		expect(asAnswer(await request(path, { op: "ask", question, task: "find games" }))).toEqual({
			answer: "deny",
			reason: "no",
		});
		expect(seen.map((s) => [s.op, s.task])).toEqual([
			["classify", "find games"],
			["ask", "find games"],
		]);
		expect(seen[1]?.value).toEqual(question);
	});

	test("a child that gives up cancels its question in the parent", async () => {
		const seen: Seen[] = [];
		let cancelled: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			cancelled = resolve;
		});
		const { path } = await start(seen, {
			ask: (_question, _task, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						cancelled();
						reject(new Error("cancelled"));
					});
				}),
		});
		const controller = new AbortController();
		const pending = request(path, { op: "ask", question }, controller.signal);
		await Bun.sleep(20);
		controller.abort();
		await expect(pending).rejects.toThrow("cancelled");
		await done;
	});

	test("an error in the parent reaches the child", async () => {
		const { path } = await start([], {
			ask: async () => {
				throw new Error("nobody can approve it here");
			},
		});
		await expect(request(path, { op: "ask", question })).rejects.toThrow("nobody can approve it here");
		await expect(request(path, { op: "nonsense" } as never)).rejects.toThrow("unknown request");
	});

	test("a slow parent times out", async () => {
		const { path } = await start([], { classify: () => new Promise(() => {}) });
		const slow = request(path, { op: "classify", request: classifierRequest }, undefined, 50);
		await expect(slow).rejects.toThrow("in time");
	});

	test("a parent that is gone blocks, it does not allow", async () => {
		const { pid, path } = await start([]);
		servers.at(-1)?.close();
		await Bun.sleep(20);
		const dead = findParent(dir, pid) ?? path;
		await expect(request(dead, { op: "ask", question })).rejects.toThrow("cannot reach the parent session");
	});

	test("a socket that an earlier process left is replaced", async () => {
		const pid = nextPid++;
		const first = await listen(dir, handlers([]), pid);
		first.close();
		servers.push(await listen(dir, handlers([]), pid));
		const path = findParent(dir, pid);
		expect(path).toBeString();
		expect(await request(path ?? "", { op: "hello" })).toEqual({ ephemeral: false });
	});
});

describe("a fake parent", () => {
	test.skipIf(WINDOWS)("is not found in a run dir that others can read", async () => {
		const open = join(base, "open");
		const pid = nextPid++;
		const server = await listen(open, handlers([]), pid);
		servers.push(server);
		chmodSync(open, 0o755);
		expect(findParent(open, pid)).toBeUndefined();
	});

	test.skipIf(WINDOWS || !CAN_LINK)("is not found as a link or a plain file", async () => {
		const other = join(base, "other");
		const pid = nextPid++;
		servers.push(await listen(other, handlers([]), pid));
		const linkDir = join(base, "links");
		mkdirSync(linkDir, { mode: 0o700 });
		symlinkSync(socketPath(other, pid), socketPath(linkDir, pid));
		expect(findParent(linkDir, pid)).toBeUndefined();
		writeFileSync(socketPath(linkDir, pid + 1), "x");
		expect(findParent(linkDir, pid + 1)).toBeUndefined();
	});

	test.skipIf(!WINDOWS)("on Windows, is found only by the name its parent wrote", async () => {
		const pipes = join(base, "pipes");
		const pid = nextPid++;
		const server = await listen(pipes, handlers([]), pid);
		servers.push(server);
		const name = server.address() as string;
		expect(name.startsWith(String.raw`\\.\pipe\pi-censor-${pid}-`)).toBe(true);
		expect(name).toMatch(/-[0-9a-f]{32}$/);
		expect(findParent(pipes, pid)).toBe(name);
		// Another pid's name, a name without the random part, a folder.
		writeFileSync(endpointPath(pipes, pid + 1), name);
		expect(findParent(pipes, pid + 1)).toBeUndefined();
		writeFileSync(endpointPath(pipes, pid + 2), String.raw`\\.\pipe\pi-censor-${pid + 2}`);
		expect(findParent(pipes, pid + 2)).toBeUndefined();
		mkdirSync(endpointPath(pipes, pid + 3));
		expect(findParent(pipes, pid + 3)).toBeUndefined();
	});

	test("cannot send a reply that is not a verdict or an answer", () => {
		expect(() => asVerdict({ verdict: "yes" })).toThrow("no verdict");
		expect(() => asAnswer({ answer: "allow" })).toThrow("no answer");
		expect(() => asAnswer(null)).toThrow("no answer");
		expect(asAnswer({ answer: "session", reason: "ignored" })).toEqual({ answer: "session" });
	});
});
