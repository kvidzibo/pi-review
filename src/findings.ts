import type { Progress, Result } from "./schema.ts";

type Findings = Result["findings"];

export function disposition(f: Findings[number]) {
	return f.disposition ?? "blocking";
}

export function isBlocking(f: Findings[number]) {
	return disposition(f) === "blocking";
}

// Don't let optional suggestions push defects out of short previews.
export function previewFindings(findings: Findings, limit: number) {
	return findings.toSorted((a, b) => Number(isBlocking(b)) - Number(isBlocking(a))).slice(0, limit);
}

export function findingStats(findings: Findings) {
	return { count: findings.length, advisoryCount: findings.filter(f => !isBlocking(f)).length };
}

export function findingCount(input: Findings | Pick<Progress, "count" | "advisoryCount">) {
	const { count, advisoryCount = 0 } = Array.isArray(input) ? findingStats(input) : input;
	if (!advisoryCount) return count ? `${count} blocking` : "0 findings";
	const blocking = count - advisoryCount;
	return (blocking ? `${blocking} blocking · ` : "") + `${advisoryCount} ${advisoryCount === 1 ? "advisory" : "advisories"}`;
}
