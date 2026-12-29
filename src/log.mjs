// Plain JavaScript because the CLI client runs outside Pi's TypeScript loader.
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export function logPath() {
	const state = process.env.XDG_STATE_HOME;
	return join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "pi-review", "runs.jsonl");
}

// Return the failure instead of throwing: logging must never stop a review.
export function logRun(entry) {
	try {
		const path = logPath();
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
	} catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}
