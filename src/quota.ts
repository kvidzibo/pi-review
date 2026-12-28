import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { aborted } from "node:util";

type Window = { utilization: number | null; resets_at: string | null };
type Usage = {
	rate_limits_available: boolean;
	rate_limits: { five_hour?: Window | null; seven_day?: Window | null } | null;
};
type Account = { apiProvider?: string; tokenSource?: string; apiKeySource?: string };

export type UsageFailure = "timed out" | "not signed in";

// Reuse the npm Bridge's SDK, never a dependency of the reviewed repo.
// Failures are fixed categories, so SDK errors and account details never reach saved reviews.
export async function refreshUsage(agentDir: string, signal: AbortSignal): Promise<{ headers: Record<string, string> } | UsageFailure | undefined> {
	const modules = realpathSync(join(agentDir, "npm", "node_modules"));
	const bridge = join(modules, "pi-claude-bridge", "package.json");
	if (!existsSync(bridge)) return;
	const require = createRequire(bridge);
	const path = require.resolve("@anthropic-ai/claude-agent-sdk");
	if (!path.startsWith(modules + sep)) return;
	const config = join(agentDir, "claude-bridge.json");
	const executable = existsSync(config) ? JSON.parse(readFileSync(config, "utf8"))?.provider?.pathToClaudeCodeExecutable : undefined;
	if (executable && (typeof executable !== "string" || !isAbsolute(executable))) return;
	const { query } = require(path);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-quota-"));
	const controller = new AbortController();
	// Keep the control channel open without ever sending a prompt.
	async function* input() { await aborted(controller.signal, controller); }
	try {
		const session = query({ prompt: input(), options: {
			cwd, abortController: controller, persistSession: false, tools: [], settingSources: [], strictMcpConfig: true,
			...(executable && { pathToClaudeCodeExecutable: executable }),
			settings: { disableAllHooks: true, syncClaudeAiPlugins: false, syncClaudeAiSkills: false, autoMemoryEnabled: false },
			// Blanket nonessential-traffic suppression also disables the usage endpoint.
			env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "0", DISABLE_AUTOUPDATER: "1",
				DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
		} });
		try {
			const request: Promise<Usage> = session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
			// aborted() resolves with the event, so map it to one value.
			const expired = aborted(deadline, session).then(() => "timed out" as const);
			const usage = await Promise.race([request, expired]);
			if (usage === "timed out") return usage;
			if (!usage?.rate_limits_available) {
				// API keys and cloud providers have no plan limits either; only an absent login is "not signed in".
				const request: Promise<Account> = session.accountInfo();
				const account = await Promise.race([request, expired]);
				if (account === "timed out") return account;
				return account.apiProvider === "firstParty" && account.tokenSource === "none" && !account.apiKeySource ? "not signed in" : undefined;
			}
			if (!usage.rate_limits) return;
			const headers: Record<string, string> = {};
			for (const [key, window] of [["5h", usage.rate_limits.five_hour], ["7d", usage.rate_limits.seven_day]] as const) {
				if (typeof window?.utilization !== "number" || typeof window.resets_at !== "string") continue;
				const prefix = `anthropic-ratelimit-unified-${key}-`;
				headers[prefix + "utilization"] = String(window.utilization / 100);
				headers[prefix + "reset"] = String(Math.floor(Date.parse(window.resets_at) / 1000));
			}
			return { headers };
		} finally { session.close(); }
	} finally {
		controller.abort();
		// Windows may lock the cwd until the SDK child finishes exiting.
		void rm(cwd, { recursive: true, force: true, maxRetries: 12 }).catch(() => {});
	}
}
