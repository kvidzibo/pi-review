import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";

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
const smallerRequest = /(?:fewer|lower|reduce|decrease|smaller) (?:your |the )?(?:max[_ ]?)?(?:tokens?|request)\b/i;
const shortWindow = /(?:per[ _-]?|\/\s*)(?:minute|second|(?:min|sec)s?\b)|\b(?:rpm|tpm)\b/i;
const invalidRequest = /context[_ ]length|invalid[_ ]request|invalid[_ ]api[_ ]key|authentication failed|content[_ ]filter/i;
const unavailable = /model_not_found|unknown (?:provider|model)|provider is not configured|no api key found|\bmodel\b(?: \S+)? (?:is )?(?:unavailable|not (?:found|available|supported)|does not exist|has been retired)/i;

export function shortThrottle(message: string) {
	return /quota|usage[ _-]?limit/i.test(message) && shortWindow.test(message);
}

export function providerFailure(answer: AssistantMessage) {
	if (answer.stopReason !== "error" && answer.stopReason !== "aborted") return;
	const message = answer.errorMessage || "Reviewer stopped: " + answer.stopReason;
	if (answer.stopReason === "aborted" || isContextOverflow(answer)) return new Error(message);
	if (shortThrottle(message)) return new ProviderFailure(message, "provider retries exhausted");
	// Repeating this request won't help, but a later, smaller review may still fit.
	if (/\b402\b/.test(message)) {
		const affordable = /\bafford (?:up to )?(\d+)/i.exec(message);
		if (affordable ? Number(affordable[1]) > 0 : smallerRequest.test(message)) {
			return new ProviderFailure(message, "request exceeds available credits");
		}
	}
	if (limits.some(pattern => pattern.test(message))) return new ProviderFailure(message, quota);
	if (unavailable.test(message) || (/not_found_error/i.test(message) && /\bmodel:\s*\S/i.test(message))) {
		return new ProviderFailure(message, "model unavailable");
	}
	// Only switch for transient errors if Pi exits without recovering.
	return !invalidRequest.test(message) && isRetryableAssistantError(answer)
		? new ProviderFailure(message, "provider retries exhausted") : new Error(message);
}
