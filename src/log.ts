// The decision log: one JSON line for each decision. It holds commands and
// file contents, so only the user can read it.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface LogEntry {
	at: string;
	session: string;
	callId: string;
	parent?: string;
	tool: string;
	/** Left out for an ephemeral session. */
	input?: unknown;
	/** The step that decided: `session`, `fast`, `hint`, `hard`, `classifier`, `blocks` or `failure`. */
	stage: string;
	verdict?: string;
	reason?: string;
	classifierMs?: number;
	/** The user's answer: `once`, `session`, `deny` or `nobody`. */
	answer?: string;
	allowed: boolean;
	/** The session keeps no file, so the entry keeps nothing from the call. */
	ephemeral?: boolean;
}

/**
 * The decision without what the call held, for a session that keeps no
 * file. The input holds the call itself. The classifier's reason can quote
 * it, and a denial can carry the user's own words.
 */
export function withoutContent(entry: LogEntry): LogEntry {
	const { input: _input, reason: _reason, ...rest } = entry;
	const answer = entry.answer?.startsWith("deny") ? "deny" : entry.answer;
	return { ...rest, answer, ephemeral: true };
}

export type Log = (entry: LogEntry) => void;

export function fileLog(dir: string): Log {
	const file = join(dir, "decisions.jsonl");
	return (entry) => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	};
}
