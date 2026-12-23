import { setTimeout as sleep } from "node:timers/promises";
import { isContextOverflow, isRetryableAssistantError, retryDelayMs, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, RetrySettings } from "@earendil-works/pi-coding-agent";

// Only errors at the provider boundary can trigger a second review. In particular,
// never match these strings against Git, tool, persistence or validation errors.
export class ProviderFailure extends Error {
	reason: string;
	constructor(message: string, reason: string) {
		super(message);
		this.reason = reason;
	}
}

export const quota = "quota exhausted";
const limits = [
	/insufficient[_ ](?:quota|credits?|balance|funds)|out of (?:credits?|budget)|credit balance is too low|payment required|\b402\b.*credits?|not enough credits?/i,
	/(?:credits?|quota|billing hard limit|usage limit|allowance) (?:is |has been )?(?:exhausted|exceeded|depleted|reached)/i,
	/(?:hit|reached|exceeded) (?:your |the )?(?:current |chatgpt |monthly |daily |weekly )?(?:usage limit|quota|allowance)/i,
	/usage_limit_(?:reached|exceeded)|billing_hard_limit_reached|(?:Go|Free)UsageLimitError/i,
];
const shortWindow = /per[ _-]?(?:minute|second)|\b(?:rpm|tpm)\b/i;
const invalidRequest = /context[_ ]length|invalid[_ ]request|invalid[_ ]api[_ ]key|authentication failed|content[_ ]filter/i;
const unavailable = /model_not_found|unknown (?:provider|model)|provider is not configured|no api key found|\bmodel\b(?: \S+)? (?:is )?(?:unavailable|not (?:found|available|supported)|does not exist|has been retired)/i;

function transient(answer: AssistantMessage) {
	const message = answer.errorMessage;
	if (answer.stopReason !== "error" || !message || isContextOverflow(answer)) return false;
	// Minute/second quotas are throttles even when the same error mentions billing.
	if (/quota/i.test(message) && shortWindow.test(message)) return true;
	if (limits.some(pattern => pattern.test(message))) throw new ProviderFailure(message, quota);
	// Anthropic reports missing models as a not_found_error with "model: <id>".
	if (unavailable.test(message) || (/not_found_error/i.test(message) && /\bmodel:\s*\S/i.test(message))) {
		throw new ProviderFailure(message, "model unavailable");
	}
	return !invalidRequest.test(message) && isRetryableAssistantError(answer);
}

// The registry normally returns an error message even for setup failures. Normalize
// exceptions from custom streams too, without inventing billable usage or tool calls.
export async function providerCall(request: () => Promise<AssistantMessage>, record: (answer: AssistantMessage) => void,
	model: NonNullable<ExtensionContext["model"]>, retry: RetrySettings | undefined, signal: AbortSignal) {
	// streamSimple is outside Pi's agent loop. Retry only the failed turn, never
	// previous tool calls. Hard account limits sometimes arrive as HTTP 429 too.
	const maxRetries = retry?.enabled === false ? 0 : retry?.maxRetries ?? 3;
	const policy = { baseDelayMs: retry?.baseDelayMs ?? 2000, maxAgentDelayMs: retry?.maxAgentDelayMs };
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const response = await request().then(answer => {
			record(answer);
			return answer;
		}, (error): AssistantMessage => {
			if (error instanceof Error && error.name === "AbortError") throw error;
			return { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
				stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		});
		signal.throwIfAborted();
		if (!transient(response)) return response;
		if (attempt >= maxRetries) throw new ProviderFailure(response.errorMessage!, "provider retries exhausted");
		await sleep(retryDelayMs(policy, attempt + 1), undefined, { signal });
	}
}
