import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findingStats } from "./findings.ts";
import { atomic } from "./history.ts";
import type { Result } from "./schema.ts";

function guidance(result: Result) {
	return (result.warnings ? "Check warnings: your latest changes may not have been reviewed. " : "") + "Fix blocking findings even if low. Advisories are optional. " + (result.blocked
		? "Blocked: another review can't cover the gaps in limits until they are resolved. If you can't resolve them, check them yourself and list anything still unchecked in your final summary; this is not a clean review."
			+ (result.rereview ? " Re-review after fixes and unblocking." : "")
		: result.rereview ? "Re-review after fixes or unblocking."
		: "Verify locally; don't re-review. If checks pass, proceed with authorized delivery.");
}

// Keep model-facing JSON below Bash and Codemode output limits. Never send partial findings.
export function reviewReplies(lifetime: AbortSignal) {
	const saved = new Set<string>();
	let directory: string | undefined;
	lifetime.addEventListener("abort", () => {
		for (const file of saved) {
			try { unlinkSync(file); } catch { /* Already removed or inaccessible. */ }
		}
		if (directory) {
			try { rmdirSync(directory); } catch { /* Never remove other files. */ }
		}
	}, { once: true });

	return (result: Result, file?: string) => {
		lifetime.throwIfAborted();
		const full = { ...result, guidance: guidance(result) };
		if (Buffer.byteLength(JSON.stringify(full)) <= 32 * 1024) return full;
		// The CLI already has a private socket directory. Direct calls only need one on overflow.
		file ??= join(directory ??= mkdtempSync(join(tmpdir(), "pi-review-")), `${saved.size}.json`);
		atomic(file, JSON.stringify(full, null, 2) + "\n");
		saved.add(file);
		const { status, outcome, rereview, blocked, base, head, warnings } = result;
		return { status, outcome, rereview, blocked, base, head, warnings, ...findingStats(result.findings), limitCount: result.limits.length,
			fullResult: file, guidance: "Read fullResult in full before acting. " + full.guidance };
	};
}
