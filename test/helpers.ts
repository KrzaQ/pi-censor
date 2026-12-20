import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Protection } from "../src/rules.ts";

export const WINDOWS = process.platform === "win32";

/**
 * Whether this process may make symbolic links. Windows allows that only
 * in developer mode or to an administrator; tests of links skip otherwise.
 */
export const CAN_LINK = (() => {
	const dir = mkdtempSync(join(tmpdir(), "pi-censor-link-"));
	try {
		symlinkSync(join(dir, "target"), join(dir, "link"));
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
})();

export interface Sandbox {
	base: string;
	cwd: string;
	protection: Protection;
}

/** A fake home with a project in it. Nothing touches the real home. */
export function sandbox(): Sandbox {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-censor-test-")));
	const home = join(base, "home");
	const cwd = join(home, "project");
	mkdirSync(join(cwd, "src"), { recursive: true });
	const protection: Protection = {
		home,
		agentDir: join(home, ".pi", "agent"),
		ownDir: join(home, "tools", "pi-censor"),
		configDir: join(home, ".config", "pi-censor"),
		logDir: join(home, ".local", "state", "pi-censor"),
	};
	mkdirSync(protection.agentDir, { recursive: true });
	mkdirSync(protection.ownDir, { recursive: true });
	return { base, cwd, protection };
}
