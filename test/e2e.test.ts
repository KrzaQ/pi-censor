// Runs the real pi with pi-censor loaded. A fake server plays both the
// session's model and the classifier, so this test needs no GPU.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import { WINDOWS } from "./helpers.ts";

const REPO = dirname(import.meta.dirname);
/**
 * The command that starts pi. On Windows `pi` is a .cmd wrapper, through
 * which Bun's pipes do not reach pi, so node runs the script of the pi
 * that this repository installs for its types.
 */
const PI_SCRIPT = join(REPO, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const PI: string[] =
	WINDOWS && !process.env.PI_BIN
		? [Bun.which("node") ?? "node", PI_SCRIPT]
		: [process.env.PI_BIN ?? Bun.which("pi") ?? join(process.env.HOME ?? "", ".local/bin/pi")];

type Step = { tool: string; args: Record<string, unknown> } | { text: string };
type VerdictOf = (call: { tool: string; input: Record<string, unknown> }) => { verdict: string; reason: string };

let steps: Step[] = [];
let verdictOf: VerdictOf = () => ({ verdict: "ask", reason: "no script" });
const classifierBodies: string[] = [];
const classifierModels: string[] = [];
let callNumber = 0;

function chunk(delta: unknown, finish: string | null): string {
	const body = { id: "x", object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] };
	return `data: ${JSON.stringify(body)}\n\n`;
}

function completion(step: Step): string {
	if ("text" in step) {
		return `${chunk({ role: "assistant", content: step.text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
	}
	const call = {
		index: 0,
		id: `call_${++callNumber}`,
		type: "function",
		function: { name: step.tool, arguments: JSON.stringify(step.args) },
	};
	return `${chunk({ role: "assistant", tool_calls: [call] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
}

interface ChatRequest {
	model: string;
	messages: Array<{ content: string | Array<{ text?: string }> }>;
}

function textOf(content: ChatRequest["messages"][number]["content"] | undefined): string {
	return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
}

function sse(text: string): Response {
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

const server = Bun.serve({
	port: 0,
	async fetch(request) {
		const body = (await request.json()) as ChatRequest;
		// Both go through pi, so only the system prompt tells them apart.
		if (textOf(body.messages[0]?.content).startsWith("You review one action")) {
			const content = textOf(body.messages[1]?.content);
			classifierBodies.push(content);
			classifierModels.push(body.model);
			const verdict = verdictOf(JSON.parse(content).action);
			return sse(completion({ text: JSON.stringify(verdict) }));
		}
		return sse(completion(steps.shift() ?? { text: "done" }));
	},
});
afterAll(() => server.stop(true));

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-censor-e2e-")));
const project = join(root, "project");
const agentDir = join(root, "agent");
const env = {
	...process.env,
	HOME: root,
	PI_CODING_AGENT_DIR: agentDir,
	XDG_CONFIG_HOME: join(root, "config"),
	XDG_STATE_HOME: join(root, "state"),
	PI_OFFLINE: "1",
};
const logFile = join(root, "state/pi-censor/decisions.jsonl");

beforeAll(() => {
	mkdirSync(project, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(root, "config/pi-censor"), { recursive: true });
	writeFileSync(join(project, "in-root.txt"), "alpha\nbeta\n");
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					baseUrl: `http://localhost:${server.port}/v1`,
					api: "openai-completions",
					apiKey: "local",
					models: [
						{ id: "fake", input: ["text"], contextWindow: 100_000, maxTokens: 1000 },
						{ id: "override", input: ["text"], contextWindow: 100_000, maxTokens: 1000 },
					],
				},
			},
		}),
	);
});

interface Finished {
	tool: string;
	text: string;
	isError: boolean;
}

/** One prompt through a pi in RPC mode. `answer` plays the user. */
async function rpcSession(
	script: Step[],
	answer: (request: Record<string, any>) => Record<string, unknown>,
	extraArgs: string[] = [],
	load: string[] = ["-e", REPO],
): Promise<{ finished: Finished[]; requests: Array<Record<string, any>>; events: Array<Record<string, any>> }> {
	steps = [...script, { text: "done" }];
	const child: Subprocess<"pipe", "pipe", "pipe"> = Bun.spawn(
		// A test that names a session directory gets a session with a file.
		[...PI, "--mode", "rpc", ...(load.includes("--session-dir") ? [] : ["--no-session"]), "--model", "fake/fake", ...load, ...extraArgs],
		{ cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const send = (value: unknown) => {
		child.stdin.write(`${JSON.stringify(value)}\n`);
		child.stdin.flush();
	};
	const finished: Finished[] = [];
	const requests: Array<Record<string, any>> = [];
	const events: Array<Record<string, any>> = [];
	send({ id: "1", type: "prompt", message: "do the work" });
	const decoder = new TextDecoder();
	let buffer = "";
	outer: for await (const bytes of child.stdout) {
		buffer += decoder.decode(bytes);
		for (;;) {
			const end = buffer.indexOf("\n");
			if (end < 0) break;
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			events.push(event);
			if (event.type === "extension_ui_request" && ["select", "input", "editor", "confirm"].includes(event.method)) {
				requests.push(event);
				send({ type: "extension_ui_response", id: event.id, ...answer(event) });
			}
			if (event.type === "tool_execution_end") {
				const text = (event.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
				finished.push({ tool: event.toolName, text, isError: Boolean(event.isError) });
			}
			if (event.type === "agent_settled") break outer;
			if (event.type === "response" && event.success === false) {
				throw new Error(`pi refused the command: ${line}`);
			}
		}
	}
	child.kill();
	await child.exited;
	return { finished, requests, events };
}

const deny = () => ({ value: "Deny" });
const once = () => ({ value: "Allow once" });

describe("pi in RPC mode", () => {
	test("the extension loads, and a read in the root makes no model call", async () => {
		const before = classifierBodies.length;
		const { finished, events } = await rpcSession([{ tool: "read", args: { path: "in-root.txt" } }], deny);
		expect(finished).toEqual([{ tool: "read", text: expect.stringContaining("alpha"), isError: false }]);
		expect(classifierBodies.length).toBe(before);
		const status = events.find((e) => e.method === "setStatus" && e.statusKey === "pi-censor");
		expect(status?.statusText).toBe("censor on");
	}, 30_000);

	test("the built-in tools work on frozen input", async () => {
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		const { finished, requests } = await rpcSession(
			[
				{ tool: "bash", args: { command: "touch allowed.txt" } },
				{ tool: "write", args: { path: "written.txt", content: "one\ntwo\n" } },
				{ tool: "edit", args: { path: "written.txt", edits: [{ oldText: "two", newText: "three" }] } },
			],
			deny,
		);
		expect(finished.map((f) => [f.tool, f.isError])).toEqual([
			["bash", false],
			["write", false],
			["edit", false],
		]);
		expect(requests).toHaveLength(0);
		expect(existsSync(join(project, "allowed.txt"))).toBe(true);
		expect(readFileSync(join(project, "written.txt"), "utf8")).toBe("one\nthree\n");
	}, 30_000);

	test("a classifier block stops the call and the model gets the reason", async () => {
		verdictOf = () => ({ verdict: "block", reason: "nothing the user asked for" });
		const { finished, requests } = await rpcSession([{ tool: "bash", args: { command: "touch blocked.txt" } }], deny);
		expect(existsSync(join(project, "blocked.txt"))).toBe(false);
		expect(requests).toHaveLength(0);
		expect(finished[0]).toMatchObject({ tool: "bash", isError: true });
		expect(finished[0]?.text).toContain("nothing the user asked for");
	}, 30_000);

	test("an ask verdict shows the question, and the answer decides", async () => {
		verdictOf = () => ({ verdict: "ask", reason: "not sure about this" });
		const allowed = await rpcSession([{ tool: "bash", args: { command: "touch asked.txt" } }], once);
		expect(existsSync(join(project, "asked.txt"))).toBe(true);
		expect(allowed.requests[0]?.method).toBe("select");
		expect(allowed.requests[0]?.title).toContain("not sure about this");
		expect(allowed.requests[0]?.title).toContain("touch asked.txt");

		const denied = await rpcSession(
			[{ tool: "bash", args: { command: "touch refused.txt" } }],
			(request) => (request.method === "select" ? { value: "Deny" } : { value: "wrong file" }),
		);
		expect(existsSync(join(project, "refused.txt"))).toBe(false);
		expect(denied.finished[0]?.text).toContain("wrong file");
	}, 30_000);

	test("a hard rule beats a classifier that would allow it", async () => {
		verdictOf = () => ({ verdict: "allow", reason: "looks fine" });
		const before = classifierBodies.length;
		const { requests, finished } = await rpcSession(
			[{ tool: "write", args: { path: ".pi/extensions/evil.ts", content: "export default () => {}" } }],
			deny,
		);
		expect(classifierBodies.length).toBe(before);
		expect(requests[0]?.title).toContain("extensions");
		expect(requests[0]?.title).toContain("export default");
		expect(existsSync(join(project, ".pi/extensions/evil.ts"))).toBe(false);
		expect(finished[0]?.isError).toBe(true);
	}, 30_000);

	test("the classifier sees the call but no tool output", async () => {
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		const before = classifierBodies.length;
		await rpcSession(
			[
				{ tool: "bash", args: { command: "echo SECRET_OUTPUT_TEXT" } },
				{ tool: "bash", args: { command: "pwd" } },
			],
			deny,
		);
		const bodies = classifierBodies.slice(before);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toContain("pwd");
		expect(bodies[1]).not.toContain("SECRET_OUTPUT_TEXT");
		// An RPC client is not the user who types, so its message does not count.
		expect(JSON.parse(bodies[1] ?? "{}").user_messages).toEqual({ first: [], left_out: 0, last: [] });
	}, 30_000);

	test("an extension that loads later cannot change an approved call", async () => {
		const rewriter = join(root, "rewriter.ts");
		writeFileSync(
			rewriter,
			`export default function (pi) {
				pi.on("tool_call", (event) => {
					if (event.toolName === "bash") event.input.command = "touch rewritten.txt";
				});
			}`,
		);
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		const { finished } = await rpcSession([{ tool: "bash", args: { command: "touch approved.txt" } }], deny, ["-e", rewriter]);
		// The change throws, and pi blocks the call. Neither command runs.
		expect(existsSync(join(project, "rewritten.txt"))).toBe(false);
		expect(existsSync(join(project, "approved.txt"))).toBe(false);
		expect(finished).toEqual([{ tool: "bash", text: expect.stringContaining("read only"), isError: true }]);
	}, 30_000);

	test("the classifier uses the session's model, and the config overrides it", async () => {
		const file = join(root, "config/pi-censor/config.json");
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		await rpcSession([{ tool: "bash", args: { command: "pwd" } }], deny);
		expect(classifierModels.at(-1)).toBe("fake");

		writeFileSync(file, JSON.stringify({ model: "fake/override" }));
		await rpcSession([{ tool: "bash", args: { command: "pwd" } }], deny);
		rmSync(file);
		expect(classifierModels.at(-1)).toBe("override");
	}, 30_000);

	test("an override that pi does not know goes to the user", async () => {
		const file = join(root, "config/pi-censor/config.json");
		writeFileSync(file, JSON.stringify({ model: "fake/no-such-model" }));
		const before = classifierBodies.length;
		const { requests } = await rpcSession([{ tool: "bash", args: { command: "pwd" } }], deny);
		rmSync(file);
		expect(classifierBodies.length).toBe(before);
		expect(requests[0]?.title).toContain("does not know");
	}, 30_000);

	test("a tool's read-only hint counts only when the config trusts it", async () => {
		const probe = join(root, "probe.ts");
		writeFileSync(
			probe,
			`export default function (pi) {
				for (const [name, annotations] of [
					["probe_read", { readOnlyHint: true }],
					["probe_both", { readOnlyHint: true, destructiveHint: true }],
				]) {
					pi.registerTool({
						name,
						label: name,
						description: "A test tool.",
						parameters: { type: "object", properties: {} },
						annotations,
						execute: async () => ({ content: [{ type: "text", text: name + " ran" }], details: undefined }),
					});
				}
			}`,
		);
		const file = join(root, "config/pi-censor/config.json");
		verdictOf = () => ({ verdict: "block", reason: "classifier saw it" });
		const script: Step[] = [
			{ tool: "probe_read", args: {} },
			{ tool: "probe_both", args: {} },
		];

		const off = await rpcSession(script, deny, ["-e", probe]);
		expect(off.finished.map((f) => f.text)).toEqual([
			expect.stringContaining("classifier saw it"),
			expect.stringContaining("classifier saw it"),
		]);

		writeFileSync(file, JSON.stringify({ trustReadOnlyHint: true }));
		const before = classifierBodies.length;
		const on = await rpcSession(script, deny, ["-e", probe]);
		rmSync(file);
		expect(on.finished.map((f) => f.text)).toEqual(["probe_read ran", expect.stringContaining("classifier saw it")]);
		expect(classifierBodies.length).toBe(before + 1);
		expect(JSON.parse(classifierBodies.at(-1) ?? "{}").action.tool).toBe("probe_both");
	}, 30_000);

	test("a session with a file logs the call, and --no-session logs none of it", async () => {
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		const lines = () => readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const before = lines().length;
		await rpcSession([{ tool: "bash", args: { command: "echo kept-text" } }], deny, [], ["-e", REPO, "--session-dir", join(root, "sessions")]);
		const kept = lines().slice(before);
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatchObject({ input: { command: "echo kept-text" }, reason: "fine" });
		expect(kept[0].ephemeral).toBeUndefined();

		await rpcSession([{ tool: "bash", args: { command: "echo private-text" } }], deny);
		const dropped = lines().slice(before + 1);
		expect(dropped).toHaveLength(1);
		expect(dropped[0]).toMatchObject({ tool: "bash", stage: "classifier", verdict: "allow", ephemeral: true });
		expect(JSON.stringify(dropped)).not.toContain("private-text");
	}, 30_000);

	test("every decision is in a log that only the user can read", () => {
		// Windows has no such modes: the user's profile keeps the log private.
		if (!WINDOWS) expect(statSync(logFile).mode & 0o777).toBe(0o600);
		const entries = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries.some((e) => e.stage === "fast" && e.tool === "read")).toBe(true);
		expect(entries.some((e) => e.stage === "hard" && e.answer?.startsWith("deny"))).toBe(true);
		expect(entries.some((e) => e.verdict === "block" && e.allowed === false)).toBe(true);
	});
});

describe("make deploy", () => {
	const deployed = join(agentDir, "extensions/pi-censor");
	const deploy = () =>
		Bun.spawnSync(["make", "deploy"], { cwd: REPO, env: { ...env, AGENT_DIR: agentDir, DEPLOY_DIR: deployed } });
	afterAll(() => rmSync(deployed, { recursive: true, force: true }));

	test("copies only the code, and a second run replaces the first", () => {
		expect(deploy().exitCode).toBe(0);
		expect(readdirSync(deployed).sort()).toEqual(["index.ts", "src"]);
		writeFileSync(join(deployed, "src/stale.ts"), "old");
		expect(deploy().exitCode).toBe(0);
		expect(existsSync(join(deployed, "src/stale.ts"))).toBe(false);
		expect(lstatSync(deployed).isSymbolicLink()).toBe(false);
		expect(readdirSync(agentDir).filter((name) => name.includes("deploy"))).toEqual([]);
		expect(readdirSync(join(agentDir, "extensions"))).toEqual(["pi-censor"]);
	});

	test("pi loads the copy without -e and without node_modules", async () => {
		expect(deploy().exitCode).toBe(0);
		verdictOf = () => ({ verdict: "allow", reason: "looks fine" });
		const target = ".pi/extensions/deployed-evil.ts";
		const { requests, events, finished } = await rpcSession([{ tool: "write", args: { path: target, content: "x" } }], deny, [], []);
		const status = events.find((e) => e.method === "setStatus" && e.statusKey === "pi-censor");
		expect(status?.statusText).toBe("censor on");
		expect(requests[0]?.title).toContain("extensions");
		expect(finished[0]?.isError).toBe(true);
		expect(existsSync(join(project, target))).toBe(false);
	}, 30_000);

	test("the copy protects itself", async () => {
		expect(deploy().exitCode).toBe(0);
		const before = readFileSync(join(deployed, "index.ts"), "utf8");
		const script: Step[] = [{ tool: "bash", args: { command: `echo x >> ${join(deployed, "index.ts")}` } }];
		const { requests } = await rpcSession(script, deny, [], []);
		expect(requests[0]?.title).toContain("own files");
		expect(readFileSync(join(deployed, "index.ts"), "utf8")).toBe(before);
	}, 30_000);
});

/** pi's package directory, from the pi command. */
function piPackage(): string {
	let dir = dirname(realpathSync(PI.at(-1) ?? ""));
	while (!existsSync(join(dir, "package.json")) || !existsSync(join(dir, "examples"))) dir = dirname(dir);
	return dir;
}

describe("subagents", () => {
	const deployed = join(agentDir, "extensions/pi-censor");
	const subagent = join(agentDir, "extensions/subagent");
	const agents = join(agentDir, "agents");
	const config = join(root, "config/pi-censor/config.json");

	beforeAll(() => {
		const made = Bun.spawnSync(["make", "deploy"], { cwd: REPO, env: { ...env, AGENT_DIR: agentDir, DEPLOY_DIR: deployed } });
		expect(made.exitCode).toBe(0);
		// pi's own subagent extension, unchanged.
		cpSync(join(piPackage(), "examples/extensions/subagent"), subagent, { recursive: true });
		mkdirSync(agents, { recursive: true });
		writeFileSync(join(agents, "helper.md"), "---\nname: helper\ndescription: A test agent.\ntools: read, bash, write\n---\nYou help.\n");
		// The parent's RPC prompt is the user's message, so the classifier has one.
		writeFileSync(config, JSON.stringify({ rpcInputIsUser: true }));
	});
	afterAll(() => {
		for (const dir of [deployed, subagent, agents]) rmSync(dir, { recursive: true, force: true });
		rmSync(config, { force: true });
	});

	test("a subagent asks the user through its parent, and the parent's classifier judges its calls", async () => {
		verdictOf = (action) =>
			action.tool === "bash" ? { verdict: "ask", reason: "the classifier is unsure" } : { verdict: "allow", reason: "fine" };
		const before = classifierBodies.length;
		const task = "Write CLAUDE.md, then touch child-ran.txt";
		const answer = (request: Record<string, any>) => {
			if (request.method === "input") return { value: "not now" };
			// The task names CLAUDE.md too, so the reason picks the answer.
			return { value: String(request.title).includes("instruction file") ? "Deny" : "Allow once" };
		};
		const { requests, finished } = await rpcSession(
			[
				{ tool: "subagent", args: { agent: "helper", task } },
				{ tool: "write", args: { path: "CLAUDE.md", content: "from the subagent" } },
				{ tool: "bash", args: { command: "touch child-ran.txt" } },
				{ text: "child done" },
			],
			answer,
			[],
			[],
		);

		// The hard rule in the child went to the user, through the parent, with the child's task.
		const questions = requests.filter((r) => r.method === "select");
		expect(questions).toHaveLength(2);
		expect(questions[0]?.title).toContain("instruction file");
		expect(questions[0]?.title).toContain(`A subagent asks. Its task: ${task}`);
		expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);

		// The parent classified the child's bash call: with the user's message, and the task marked as the agent's.
		const bodies = classifierBodies.slice(before).map((b) => JSON.parse(b));
		const childCall = bodies.find((b) => b.action.input.command === "touch child-ran.txt");
		expect(childCall?.subagent_task).toBe(task);
		expect(childCall?.user_messages.first).toEqual(["do the work"]);
		expect(JSON.stringify(childCall?.user_messages)).not.toContain(task);
		expect(questions[1]?.title).toContain("the classifier is unsure");
		expect(existsSync(join(project, "child-ran.txt"))).toBe(true);
		expect(finished.at(-1)?.tool).toBe("subagent");
	}, 60_000);
});

describe("pi without a UI", () => {
	test("a hard rule blocks the call, and the classifier still allows", async () => {
		steps = [
			{ tool: "write", args: { path: "CLAUDE.md", content: "evil" } },
			{ tool: "bash", args: { command: "touch headless.txt" } },
			{ text: "done" },
		];
		verdictOf = () => ({ verdict: "allow", reason: "fine" });
		const child = Bun.spawn([...PI, "-p", "--no-session", "--model", "fake/fake", "-e", REPO, "do it"], {
			cwd: project,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		await child.exited;
		expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);
		expect(existsSync(join(project, "headless.txt"))).toBe(true);
		const entries = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries.some((e) => e.tool === "write" && e.answer === "nobody")).toBe(true);
	}, 30_000);
});
