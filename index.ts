// pi-censor: decides about every tool call in a pi session.

import { rmSync } from "node:fs";
import type { Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type CallContext, Censor } from "./src/censor.ts";
import { type ClassifierRequest, classify, USAGE_ENTRY } from "./src/classifier.ts";
import { configDir, loadConfig, logDir } from "./src/config.ts";
import { fileLog, type Log } from "./src/log.ts";
import { followLinks } from "./src/paths.ts";
import { ask } from "./src/question.ts";
import {
	asAnswer,
	asVerdict,
	findParent,
	listen,
	type RelayHandlers,
	request,
	runDir,
	endpointPath,
} from "./src/relay.ts";

/** A handler that loads after pi-censor must not change an approved call. */
function deepFreeze(value: unknown): void {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
	Object.freeze(value);
	for (const child of Object.values(value)) deepFreeze(child);
}

/** How much longer than its own classifier timeout a child waits for its parent. */
const RELAY_MARGIN_MS = 5_000;

export default function (pi: ExtensionAPI) {
	const home = followLinks(homedir());
	const protection = {
		home,
		agentDir: followLinks(getAgentDir()),
		ownDir: followLinks(dirname(fileURLToPath(import.meta.url))),
		configDir: followLinks(configDir(process.env, home)),
		logDir: followLinks(logDir(process.env, home)),
	};
	const { config, error: configError } = loadConfig(join(protection.configDir, "config.json"));
	const writeLog = fileLog(protection.logDir);
	const relayDir = runDir(protection.logDir);
	// A subagent's parent pi session, when that session can answer.
	const parent = findParent(relayDir);

	let notify: ExtensionContext["ui"]["notify"] | undefined;
	let logFailed = false;
	const log: Log = (entry) => {
		try {
			writeLog(entry);
		} catch (error) {
			if (logFailed) return;
			logFailed = true;
			notify?.(`pi-censor cannot write its log: ${String(error)}`, "error");
		}
	};

	const censor = new Censor({
		protection,
		maxBlocks: config.maxBlocks,
		userMessages: config.userMessages,
		rpcInputIsUser: config.rpcInputIsUser,
		log,
	});

	// The context of the latest event, for the questions and classifier calls of subagents.
	let current: ExtensionContext | undefined;
	// In a subagent: its task, which the session's agent wrote, and whether the parent keeps a session file.
	let task: string | undefined;
	let parentEphemeral: boolean | undefined;
	let server: Server | undefined;

	const classifyHere = (ctx: ExtensionContext, tool: string, classifierRequest: ClassifierRequest, signal?: AbortSignal) => {
		if (configError) throw new Error(configError);
		// The usage goes into the session as a custom entry: pi keeps it with the
		// session, and `pi --mode json` sends it to the program that runs pi.
		return classify(config, ctx.modelRegistry, ctx.model, classifierRequest, signal, (usage) =>
			pi.appendEntry(USAGE_ENTRY, { tool, ...usage }),
		);
	};

	/** A session with a UI answers its subagents itself. */
	const answerHere: RelayHandlers = {
		hello: async () => ({ ephemeral: current?.sessionManager.getSessionFile() === undefined }),
		classify: async (relayed, childTask, signal) => {
			if (!current) throw new Error("the session is not ready");
			const full = { ...relayed, userMessages: censor.userMessageView(), subagentTask: childTask };
			return classifyHere(current, relayed.tool, full, signal);
		},
		ask: async (question, childTask, signal) => {
			const ctx = current;
			if (!ctx?.hasUI) throw new Error("nobody can approve it here");
			return censor.queueQuestion(() => ask(ctx.ui, { ...question, home, task: childTask }, signal));
		},
	};

	/** A subagent that starts subagents of its own passes their requests on to its parent. */
	const passUp = (path: string): RelayHandlers => ({
		hello: async () => ({ ephemeral: asEphemeral(await request(path, { op: "hello" })) }),
		classify: async (relayed, childTask, signal) =>
			asVerdict(await request(path, { op: "classify", request: relayed, task: childTask }, signal)),
		ask: async (question, childTask, signal) =>
			asAnswer(await request(path, { op: "ask", question, task: childTask }, signal)),
	});

	pi.on("session_start", async (_event, ctx) => {
		current = ctx;
		notify = (message, type) => ctx.ui.notify(message, type);
		if (parent) {
			// A parent that cannot say counts as one without a session file: the log then keeps less.
			parentEphemeral = await request(parent, { op: "hello" }, undefined, 5_000).then(asEphemeral, () => true);
		}
		const handlers = ctx.hasUI ? answerHere : parent ? passUp(parent) : undefined;
		if (handlers) {
			try {
				server = await listen(relayDir, handlers);
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`pi-censor cannot answer for subagents: ${String(error)}`, "warning");
			}
		}
		if (!ctx.hasUI) return;
		ctx.ui.setStatus("pi-censor", "censor on");
		if (configError) ctx.ui.notify(`pi-censor: ${configError}. Every classifier call goes to you.`, "error");
	});

	pi.on("session_shutdown", () => {
		server?.close();
		server = undefined;
		rmSync(endpointPath(relayDir, process.pid), { force: true });
	});

	pi.on("input", (event) => {
		// In a subagent, the prompt is the task that the session's agent wrote. It is not the user's.
		if (parent) task = event.text.replace(/^Task: /, "");
		else censor.onInput(event.text, event.source);
		return { action: "continue" };
	});

	pi.on("tool_call", async (event, ctx) => {
		current = ctx;
		const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
		const local: Pick<CallContext, "classify" | "ask"> = {
			classify: (classifierRequest, signal) => classifyHere(ctx, event.toolName, classifierRequest, signal),
			ask: ctx.hasUI
				? ({ call, parentTool, reason, cwd }) =>
						ask(ctx.ui, { tool: call.tool, input: call.input, parentTool, reason, cwd, home }, ctx.signal)
				: undefined,
		};
		// A subagent without a UI asks its parent, and the parent's classifier judges with the user's messages.
		const relayed: Pick<CallContext, "classify" | "ask"> | undefined =
			parent && !ctx.hasUI
				? {
						classify: async ({ userMessages: _mine, subagentTask: _task, ...classifierRequest }, signal) =>
							asVerdict(
								await request(
									parent,
									{ op: "classify", request: classifierRequest, task },
									signal,
									config.timeoutMs + RELAY_MARGIN_MS,
								),
							),
						ask: async ({ call, parentTool, reason, cwd }) =>
							asAnswer(
								await request(
									parent,
									{ op: "ask", question: { tool: call.tool, input: call.input, parentTool, reason, cwd }, task },
									ctx.signal,
								),
							),
					}
				: undefined;
		const decision = await censor.decide(
			{
				id: event.toolCallId,
				parentId: event.parentToolCallId,
				tool: event.toolName,
				input: event.input,
			},
			{
				cwd: ctx.cwd,
				session: ctx.sessionManager.getSessionId(),
				ephemeral: parentEphemeral ?? ctx.sessionManager.getSessionFile() === undefined,
				builtin: tool?.sourceInfo.source === "builtin",
				hints: tool?.annotations,
				// A tool that claims both read-only and destructive gets no trust.
				readOnly:
					config.trustReadOnlyHint &&
					tool?.annotations?.readOnlyHint === true &&
					tool.annotations.destructiveHint !== true,
				signal: ctx.signal,
				...(relayed ?? local),
			},
		);
		if (decision.block) return decision;
		deepFreeze(event.input);
		return undefined;
	});
}

function asEphemeral(value: unknown): boolean {
	return (value as { ephemeral?: unknown } | undefined)?.ephemeral !== false;
}
