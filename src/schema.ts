import { StringEnum as enumSchema } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const StringEnum = <T extends readonly string[]>(values: T) => Type.Unsafe<T[number]>(enumSchema(values));
const strict = { additionalProperties: false };
export const text = (maxLength = 4096) => Type.String({ pattern: "\\S", maxLength });
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const modelPin = Type.String({ pattern: "^[^/\\s]+/\\S+$" });
const cwd = Type.Optional(Type.String({ pattern: "\\S" }));
export const input = Type.Object({
	cwd,
	base: Type.Optional(Type.String({ pattern: "\\S" })),
	files: Type.Optional(Type.Array(text(4096), { minItems: 1, maxItems: 20 })),
	requirements: Type.Optional(text(16000)),
	reviewer: Type.Optional(Type.Object({
		model: modelPin,
		thinking: StringEnum(thinkingLevels),
	}, strict)),
}, strict);
export type Input = Static<typeof input>;

export function validateInput(args: unknown): Input {
	if (Value.Check(input, args)) {
		if (args.files && args.base !== undefined) throw new Error("Use either base or files, not both.");
		return args;
	}
	const [error] = Value.Errors(input, args);
	throw new Error(`${error.instancePath} ${error.message}`);
}

// Worst first.
export const severities = ["critical", "high", "medium", "low"] as const;
export const issue = Type.Object({
	disposition: StringEnum(["blocking", "advisory"] as const),
	severity: StringEnum(severities),
	title: text(180), evidence: text(6000), file: Type.Optional(text(1024)), line: Type.Optional(Type.Integer({ minimum: 1 })),
}, strict);
const sessionId = Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$" }));
const fallback = Type.Optional(Type.Object({ from: Type.String(), reason: Type.String(), sessionId }, strict));
// Saved reports and session entries predate disposition. Missing means blocking.
const finding = Type.Object({
	...issue.properties, disposition: Type.Optional(issue.properties.disposition), id: text(64), resolution: Type.Optional(text()),
}, strict);
export type Issue = Omit<Static<typeof finding>, "id" | "resolution">;
export const result = Type.Object({
	round: Type.Integer(), scope: StringEnum(["full", "fix"] as const),
	status: StringEnum(["completed", "failed", "cancelled"] as const),
	outcome: StringEnum(["clean", "changes_required", "incomplete", "failed"] as const),
	rereview: Type.Boolean(), blocked: Type.Optional(Type.Boolean()), base: Type.String(), head: Type.String(),
	sessionId, fallback,
	model: Type.String(), summary: Type.String(), findings: Type.Array(finding), limits: Type.Array(Type.String()), warnings: Type.Optional(Type.Array(Type.String())), report: Type.String(),
}, strict);
export type Result = Static<typeof result>;

// Absent while pending or in older sessions; null when totals are unavailable.
const diffSize = Type.Optional(Type.Union([Type.Null(), Type.Object({
	files: Type.Integer(), added: Type.Integer(), removed: Type.Integer(),
}, strict)]));

// Why adaptive review chose its model. Absent in older sessions and without adaptive switching.
const pace = Type.Optional(Type.Object({ usage: Type.String(), saving: Type.Boolean(), reason: Type.String() }, strict));

// The names a review of files was given. Absent in older sessions.
const files = Type.Optional(Type.Array(Type.String()));

// The worktree root, which finding paths are relative to. Session entries store it beside the result.
const root = Type.Optional(Type.String());

// Older sessions have no thinking level; don't infer one from current settings.
export const cardResult = Type.Object({ ...result.properties, cwd: root, diffSize, pace, files, cost: Type.Optional(Type.Number({ minimum: 0 })), thinking: Type.Optional(Type.String()) }, strict);
export type CardResult = Static<typeof cardResult>;
export const sessionReview = Type.Object({
	parentId: Type.String(), cwd: Type.String(), durationMs: Type.Number({ minimum: 0 }), result: cardResult,
	attempt: Type.Optional(Type.Integer({ minimum: 1 })), diffSize, cli: Type.Optional(Type.Boolean()),
	manual: Type.Optional(Type.Boolean()),
	// Groups rounds in the after-task recap. Absent in older sessions and outside Pi's terminal.
	task: Type.Optional(Type.Object({ cycle: Type.Integer(), target: Type.String(), files: Type.Optional(Type.String()) })),
});
export type SessionReview = Static<typeof sessionReview>;

// What a worktree committed after its last review. No count after an amend, rebase or switch: the reviewed commit is no longer below HEAD.
const since = Type.Object({ count: Type.Optional(Type.Integer({ minimum: 1 })), latest: Type.String() });
export type Since = Static<typeof since>;
// Outlives the worktree. Without `since`, HEAD is back at the reviewed commit.
export const sessionSince = Type.Object({ cwd: Type.String(), head: Type.String(), since: Type.Optional(since) });

const reviewGroup = Type.Object({
	cwd: Type.String(), target: Type.String(),
	files: Type.Optional(Type.String()), // Identifies the reviewed file set. Its verdict says nothing about code or other files.
	rounds: Type.Array(Type.Object({ r: cardResult, durationMs: Type.Number() }), { minItems: 1 }),
	since: Type.Optional(since), // After the last round.
});
export type ReviewGroup = Static<typeof reviewGroup>;
export const progress = Type.Object({
	cwd: root, diffSize, pace, files, cost: cardResult.properties.cost,
	status: Type.Literal("running"), round: result.properties.round, scope: result.properties.scope,
	head: Type.String(), model: Type.String(), fallback, thinking: Type.String(), count: Type.Integer(),
	advisoryCount: Type.Optional(Type.Integer({ minimum: 0 })), toolCalls: Type.Integer(), elapsed: Type.String(),
}, strict);
export type Progress = Static<typeof progress>;

// Older history entries may contain parent checks. Never carry them into new reviews.
export const legacyValidation = Type.Array(Type.Object({
	check: text(256), result: StringEnum(["passed", "failed", "inconclusive"] as const), details: Type.Optional(Type.String({ maxLength: 4096 })),
}, strict), { maxItems: 64 });

export interface Run extends Omit<CardResult, "report" | "diffSize" | "files" | "cwd"> {
	reportFailed?: boolean;
	interruptedFindings?: Result["findings"];
	branch: string;
	target: string;
	tip: string;
	cycle: number;
	requirements: string;
	validation?: Static<typeof legacyValidation>;
	mergeBase: string;
	partial: boolean;
	durationMs: number;
	thinking: string;
}

export const agentInterfaces = ["cli", "tools"] as const;
export const summaryModes = ["compact", "detailed", "issues", "off"] as const;
export const sessionRecap = Type.Object({
	groups: Type.Array(reviewGroup, { minItems: 1 }), mode: StringEnum(summaryModes),
	short: Type.Boolean(), // Taller than the window when it was saved.
});
export type SessionRecap = Static<typeof sessionRecap>;
export const adaptiveDefaults = { enabled: false, switchAt: 15, returnAt: 5 };
export const settingsSchema = Type.Object({
	agentInterface: StringEnum(agentInterfaces),
	contextPreset: Type.Optional(Type.String({ pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$" })),
	providerExtensions: Type.Optional(Type.Array(Type.String({ pattern: "^[^=/\\s]+=.+$" }))),
	adaptive: Type.Optional(Type.Refine(Type.Object({
		enabled: Type.Boolean(),
		savingModel: Type.Optional(Type.String({ pattern: "^claude-bridge/\\S+$" })),
		switchAt: Type.Integer({ minimum: 1, maximum: 100 }),
		returnAt: Type.Integer({ minimum: 0, maximum: 99 }),
	}, strict), value => value.returnAt < value.switchAt)),
	taskSummary: StringEnum(summaryModes),
	statusIcon: Type.Optional(Type.Boolean()),
	bottomBar: Type.Optional(Type.Partial(Type.Object({
		short: Type.Boolean(), round: Type.Boolean(), elapsed: Type.Boolean(), findings: Type.Boolean(),
		result: Type.Boolean(), runs: Type.Boolean(), total: Type.Boolean(), cost: Type.Boolean(),
	}), strict)),
	model: Type.Optional(modelPin),
	fallbackModel: Type.Optional(modelPin),
	thinking: Type.Optional(StringEnum(thinkingLevels)),
	fallbackThinking: Type.Optional(StringEnum(["session", ...thinkingLevels] as const)),
	fullRounds: Type.Integer({ minimum: 1, maximum: 100 }),
	mediumLimit: Type.Integer({ minimum: 0, maximum: 100 }),
	highOnlyFrom: Type.Integer({ minimum: 1, maximum: 100 }),
	timeLimitMinutes: Type.Integer({ minimum: 1, maximum: 1440 }),
}, strict);
export type Settings = Static<typeof settingsSchema>;
// The default time limit is far above normal reviews: the longest of 929 finished in about
// 8 minutes, and 60 turns at the 99th percentile response time (39s) would still fit.
export const defaults: Settings = { agentInterface: "cli", fullRounds: 9, mediumLimit: 2, highOnlyFrom: 3, timeLimitMinutes: 60, taskSummary: "compact" };
