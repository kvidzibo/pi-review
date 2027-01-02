import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, Container, parseColor, stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { overview, type Finished } from "../src/overview.ts";
import { type Progress, type Result } from "../src/schema.ts";
import { showReviews } from "../src/reviews.ts";
import { registerReviews } from "../src/index.ts";
import { fallbackReview, reviewScreen, savedRecaps, taskSummary, testTheme, theme, cardOptions, call, mockProvider, featureRepo, finishReview, manualReview, entryCard, reviewDiff } from "./extension-helpers.ts";

test("one recap per worktree keeps the latest verdict separate from earlier gaps", () => {
	const attempt = (base: string, head: string, seconds: number, limits: string[] = [], round = 1) => ({
		durationMs: seconds * 1000,
		r: { base, head, limits, status: "completed", outcome: limits.length ? "incomplete" : "clean", rereview: !!limits.length,
			round, scope: "full", model: "test/model", summary: `Reviewed ${head}`, report: "comment.md", findings: [] } satisfies Result,
	});
	const cwd = "/tmp/example";
	const first = attempt("base1", "head1", 143, ["Missing Codemode"]);
	const retry = attempt("base1", "head1", 99, ["Missing Codemode", "Missing pi-tui"], 2);
	const groups = [
		{ cwd, target: "base1", rounds: [first, retry] },
		{ cwd: "/tmp/other", target: "main", rounds: [attempt("main", "other", 50)] },
		{ cwd, target: "base2", rounds: [attempt("base2", "head2", 145, [], 3)] },
		{ cwd, target: "base3", rounds: [attempt("base3", "head3", 100, [], 4)] },
	];
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const text = stripTerminalSequences(taskSummary(groups, mode, theme));
		assert.equal(text.match(/\[review summary\]/g)?.length, mode === "issues" ? 1 : 2);
		if (mode === "detailed") {
			assert.match(text, /\[review summary\]\s+4 reviews · 8m 7s\s+\/tmp\/example\s+Cycle 1 · vs base1\s+Round 1 · Incomplete/s);
			assert.match(text, /Reviewed head1.*Missing Codemode.*Round 2 \(retry\) · Incomplete.*Reviewed head1.*Missing pi-tui.*Cycle 2 · vs base2\s+Round 3 · ✓ Clean.*Reviewed head2/s);
			assert.match(text, /Cycle 3 · vs base3\s+Round 4 · ✓ Clean.*0 findings.*base3…head3.*Reviewed head3.*Earlier coverage gaps · resolution unconfirmed/s);
		} else {
			assert.match(text, /\[review summary\] ✓ Clean +4 reviews · 8m 7s.*Reviewed head3/s);
			assert.match(text, /Rounds 1–2 +base1…head1 +Incomplete +↻ Re-review required\s+Round 3 +base2…head2 +✓ Clean +Re-review not required\s+Round 4 +base3…head3 +✓ Clean +Re-review not required/);
			assert.match(text, /Earlier coverage gaps · resolution unconfirmed.*Missing Codemode.*Missing pi-tui/s);
			assert.equal(text.match(/Missing Codemode/g)?.length, 1);
		}
		assert.doesNotMatch(text, /comment\.md/);
	}
	// Attempt 2 was a manual review and isn't part of this task.
	const skipped = { ...groups[0], rounds: [first, { ...retry, r: { ...retry.r, round: 3 } }] };
	const timeline = stripTerminalSequences(taskSummary([skipped, groups[3]], "compact", theme));
	assert.match(timeline, /Round 1 .*Incomplete.*Round 3 \(retry\) .*Incomplete/s);
	assert.doesNotMatch(timeline, /Rounds 1–3|Round 2/);
	const short = stripTerminalSequences(taskSummary(groups, "detailed", theme, 26));
	assert.match(short, /4 reviews · 8m 7s.*✓ Clean +base3…head3 · Round 4 · full · 0 findings.*Earlier coverage gaps.*Missing Codemode.*\/review recap/s);
	assert.doesNotMatch(short, /Reviewed head1|\/review recap.*\/review recap/s);
	assert.match(short, /Round 1 · ✓ Clean.*Reviewed other/s);
	assert.match(short, /1 of 2: Missing Codemode/);
	const multiple = { ...groups[0], rounds: [first, { ...retry, r: { ...retry.r, limits: ["A", "B", "C"] } }] };
	const height = taskSummary([multiple], "detailed", theme).split("\n").length + 8;
	assert.doesNotMatch(taskSummary([multiple], "detailed", theme, height), /\/review recap/);
	const combined = stripTerminalSequences(taskSummary([multiple, { ...multiple, cwd: "/tmp/second" }], "detailed", theme, height));
	assert.equal(combined.match(/\/review recap/g)?.length, 2);
	assert.equal(combined.match(/Limit: 1 of 3: A/g)?.length, 2);
	const failed = { ...first, r: { ...first.r, status: "failed" as const, outcome: "failed" as const, limits: [] } };
	const issues = stripTerminalSequences(taskSummary([{ cwd, target: "base1", rounds: [failed] }, groups[2]], "issues", theme, 12));
	assert.match(issues, /✓ Clean.*Earlier cycle · Round 1 · × Failed · base1…head1/s);
	const oneCycle = (base: string, head: string) => stripTerminalSequences(taskSummary([
		{ cwd, target: "main", rounds: [first, attempt(base, head, 2)] },
	], "issues", theme));
	assert.equal(oneCycle("base1", "head1"), "");
	assert.match(oneCycle("base2", "head1"), /resolution unconfirmed/);
	assert.match(oneCycle("base1", "head2"), /resolution unconfirmed/);

	const blocked = { ...first, r: { ...first.r, round: 2, blocked: true, rereview: false } };
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const repeated = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [first, blocked] }], mode, theme));
		if (mode === "detailed") assert.match(repeated, /Round 2 \(retry\) · Incomplete.*Coverage limit\s+Missing Codemode.*Next +Blocked/s);
		else assert.match(repeated, /Blocked.*Limit: Missing Codemode/s);
		assert.match(repeated.replace(/\s+/g, " "), /Blocked · resolve before retrying · No re-review requested/);
		assert.doesNotMatch(repeated, /Earlier limit|resolution unconfirmed|Re-review not required/);
		assert.equal(repeated.match(/Missing Codemode/g)?.length, mode === "detailed" ? 2 : 1);
	}
	const mixed = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [retry, blocked] }], "compact", theme));
	assert.equal(mixed.match(/Missing Codemode/g)?.length, 1);
	assert.match(mixed, /resolution unconfirmed\s+• Missing pi-tui/);
});

test("every result view shows warnings without changing a clean verdict", () => {
	const r: Result = { status: "completed", outcome: "clean", rereview: false, round: 1, scope: "full", base: "base", head: "head",
		model: "fake/test", summary: "Checked", findings: [], limits: [], warnings: ["HEAD moved"], report: "" };
	const groups = [{ cwd: "/tmp/tree", target: "main", rounds: [{ r, durationMs: 1000 }] }];
	const views = [reviewCard(r, theme, { expanded: false, outputPad: 0, key: "" }).render(80).join("\n"),
		taskSummary(groups, "compact", theme), taskSummary(groups, "detailed", theme)];
	for (const view of views) assert.match(stripTerminalSequences(view), /Clean.*Warning: HEAD moved/s);
});

test("summaries distinguish required fixes from a required re-review", async () => {
	const r: Result = {
		status: "completed", outcome: "changes_required", rereview: false, round: 2, scope: "full",
		base: "a", head: "b", model: "test/model", report: "", summary: "Checked fixes", limits: [],
		findings: [{ id: "R2-F1", severity: "low", disposition: "blocking", title: "Wrong label", evidence: "Incorrect units" }],
	};
	const rounds = [{ r: { ...r, round: 1, rereview: true }, durationMs: 100 }, { r, durationMs: 100 }];
	const groups = [{ cwd: "/tmp/tree", target: "main", rounds }];
	const screen = await reviewScreen({}, ctx => showReviews(ctx, [{ cwd: "/tmp/tree", result: r }]));
	for (const summary of [screen.text(80).replace(/^.*?\[review details\]/s, ""), taskSummary(groups, "detailed", theme, 12),
		...(["compact", "issues", "detailed"] as const).map(mode => taskSummary(groups, mode, theme))]) {
		const text = stripTerminalSequences(summary);
		assert.match(text, /Changes required/);
		assert.equal(text.match(/Re-review not required/g)?.length, 1);
		assert.doesNotMatch(text, /Re-review after fixes/);
	}
	// Each round keeps its own answer, including a review run when none was required.
	const third = { r: { ...r, round: 3, rereview: true }, durationMs: 100 };
	const every = [{ ...groups[0], rounds: [...rounds, third] }];
	assert.match(stripTerminalSequences(taskSummary(every, "compact", theme)),
		/Round 1  1 blocking  ↻ Re-review required +\n +Round 2  1 blocking    Re-review not required +\n +Round 3  1 blocking  ↻ Re-review required/);
	assert.match(stripTerminalSequences(taskSummary(every, "detailed", theme)),
		/Round 1 ·.*↻ Re-review required.*Round 2 ·.*Re-review not required.*Round 3 ·.*Next +↻ Re-review after fixes/s);
	const narrow = stripTerminalSequences(taskSummary(every, "compact", theme, undefined, 32));
	assert.match(narrow, /Round 1  1 blocking +\n +↻ Re-review required +\n +Round 2  1 blocking +\n +Re-review not required/);
});

test("detailed recap gives each round its own verdict and evidence in chronological order", () => {
	const r: Result = {
		status: "completed", outcome: "changes_required", rereview: true, round: 1, scope: "full",
		base: "base", head: "first", model: "test/model", report: "comment.md", summary: "First pass", limits: [],
		findings: Array.from({ length: 5 }, (_, i) => ({
			id: `R1-F${i + 1}`, severity: "high", title: `Issue ${i + 1}`, evidence: `Evidence ${i + 1}`, file: "code.ts", line: i + 1,
		})),
	};
	const latest = { ...r, round: 2, head: "second", summary: "Checked fixes", findings: [{ ...r.findings[0], id: "R2-F1" }] };
	const render = (last: Result) => stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }, { r: last, durationMs: 57000 }],
	}], "detailed", theme));
	const overview = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }, { r: latest, durationMs: 57000 }],
	}], "detailed", theme, 26));
	assert.match(overview, /Round 2 · full · 1 blocking.*R2-F1.*Re-review after fixes.*\/review recap/s);
	assert.doesNotMatch(overview, /Evidence 1|R1-F5/);
	const text = render(latest);
	assert.match(text, /\[review summary\]\s+2 reviews · 2m 22s\s+\/tmp\/tree vs main\s+Round 1 · Changes required +─+ +5 blocking/);
	assert.match(text, /base…first · full · test\/model · 1m 25s\s+↻ Re-review required\s+First pass.*R1-F5.*code.ts:5\s+Evidence 5\s+Round 2 · Changes required +─+ +1 blocking/s);
	assert.match(text, /base…second · full · test\/model · 57s\s+Checked fixes.*R2-F1.*Evidence 1\s+Next +↻ Re-review after fixes/s);
	assert.equal(text.match(/Next/g)?.length, 1);
	assert.doesNotMatch(text, /Cycle|Not reported again|comment\.md/);
	const clean: Result = { ...latest, outcome: "clean", rereview: false, findings: [] };
	const resolved = render(clean);
	assert.match(resolved, /Round 1 · Changes required.*R1-F5.*Evidence 5\s+Round 2 · ✓ Clean.*Checked fixes/s);
	assert.match(resolved, /Re-review not required/);
	assert.doesNotMatch(resolved, /Next|Re-review after fixes|Not reported again/);
	assert.doesNotMatch(render({ ...clean, scope: "fix" }), /Not reported again/);
	const failed: Result = { ...r, status: "failed", outcome: "failed" };
	const retry = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r: failed, durationMs: 500 }, { r: clean, durationMs: 57000 }],
	}], "detailed", theme));
	assert.match(retry, /Round 1 · × Failed.*5 blocking.*First pass.*Evidence 5\s+Round 2 \(retry\) · ✓ Clean.*Checked fixes/s);
	const single = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }],
	}], "detailed", theme));
	assert.match(single, /Round 1 · Changes required.*R1-F5.*code.ts:5\s+Evidence 5/s);
	assert.doesNotMatch(single, /Earlier reviews|Cycle/);
});

test("review overview aligns live and finished stats and wraps within Pi Child’s reading width", () => {
	const terminal = { rows: 200 };
	let widget!: Component;
	const ui = {
		theme, onTerminalInput: () => () => {},
		setWidget(_key: string, factory: (tui: { terminal: typeof terminal }) => Component) { widget = factory({ terminal }); },
	};
	const progress = { status: "running", round: 11, scope: "fix", head: "abcdef", model: "test", thinking: "high",
		elapsed: "8s", count: 0, toolCalls: 1, pace: { usage: "62%", saving: true, reason: "Saving quota" } } as const;
	const live = { cwd: "/tmp/live", result: { ...progress, elapsed: "8s" } };
	const path = "/tmp/" + "界".repeat(80);
	const file = "long/".repeat(30) + "end.ts";
	const finished: Finished = { cwd: path, attempt: 9, durationMs: 72000, diffSize: { files: 137, added: 12846, removed: 3992 }, result: {
		status: "completed", round: 9, scope: "full", head: "1234", base: "0123", model: "test", summary: "", report: "",
		outcome: "changes_required", rereview: true, limits: [], fallback: { from: "primary", reason: "unavailable" },
		findings: [{ id: "R9-F1", severity: "high", title: "Retry ".repeat(28) + "timeout", file, line: 42, evidence: "" }],
	} };
	const history = [finished];
	overview(ui as any, new Set([live]), () => history).toggle();
	for (const [width, inner] of [[78, 76], [142, 140], [283, 140]]) {
		const raw = widget.render(width);
		const lines = raw.map(stripTerminalSequences);
		assert.equal(lines[0], "─".repeat(width));
		assert.equal(visibleWidth(lines[1]), inner + 1);
		assert.match(lines[1], /^ Reviews  2 +1 running · 1 finished +Esc  close$/);
		assert.equal(lines[2], "");
		assert.ok(lines.includes(" " + "─".repeat(inner)));
		assert.ok(lines.slice(1).every(line => visibleWidth(line) <= inner + 1));
		assert.ok(raw[4].includes(theme.bold(live.cwd)));
		const past = lines.find(line => line.includes("Changes required"))!;
		assert.match(lines[3], /^ R11 +● Running +· +8s +· +0 findings +· +1 tool call$/);
		assert.match(past, /^ R9 +Changes required +· +1m 12s +· +1 blocking +· +↻ Re-review/);
		const totals = "Diff: 137 files +12,846 −3,992";
		if (width === 78) assert.equal(lines[lines.indexOf(past) + 1].trim(), totals);
		else assert.ok(past.endsWith("·  " + totals));
		assert.equal(lines[3].indexOf("·"), past.indexOf("·"));
		assert.equal(lines[3].lastIndexOf("0 findings"), past.indexOf("1 blocking"));
		assert.match(lines.join("\n"), /62% · Saving quota.*Fallback from primary: unavailable.*R9-F1 +blocking +high +Retry/s);
		const compact = lines.join("").replaceAll(" ", "");
		for (const text of [path, "Retry".repeat(28) + "timeout", file + ":42"]) assert.ok(compact.includes(text));
	}
	history.push({ ...finished, result: { ...finished.result, rereview: false } });
	assert.equal(widget.render(142).filter(line => line.includes("↻")).length, 1);
	history.pop();
	live.result.elapsed = "1h 12m 15s";
	const updated = widget.render(283).map(stripTerminalSequences);
	assert.equal(updated[3].indexOf("0 findings"), updated.find(line => line.includes("Changes required"))!.indexOf("1 blocking"));
	for (const width of [1, 2, 3, 4, 12, 24, 38]) {
		const lines = widget.render(width).map(stripTerminalSequences);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		if (width >= 12) assert.match(lines[1], /Esc  close$/);
		if (width === 38) assert.match(lines.slice(3).join("\n"), /R11 +● Running\n +1h 12m 15s +0 findings +1 tool call/);
	}
	terminal.rows = 26;
	const before = widget.render(78);
	assert.equal(before.length, 13);
	assert.match(stripTerminalSequences(before[1]), /↕/);
	widget.handleMouse!({ type: "wheel", wheelDelta: 1 } as TuiMouseEvent);
	const after = widget.render(78);
	assert.deepEqual(after.slice(0, 7), before.slice(0, 7)); // Pinned live progress and its divider.
	assert.deepEqual(after.slice(7, -1), before.slice(8));
});

test("review renderer adapts to terminal width, expansion and review policy", async () => {
	const result: Result = {
		status: "completed", outcome: "changes_required", rereview: true, round: 3, scope: "fix",
		base: "a".repeat(40), head: "b".repeat(40), model: "test/model", summary: "Summary", report: "comment.md", limits: [],
		findings: Array.from({ length: 5 }, (_, i) => ({
			id: `R3-F${i + 1}`, severity: i ? "high" : "medium", title: "Session 界 expired", evidence: "Evidence",
			file: "src/auth.ts", line: 42,
		})),
	};
	const card = (details: Result, expanded = false): Component =>
		reviewCard(details, theme, { ...cardOptions, expanded });
	const view = (component: Component, width = 86) => component.render(width).map(stripTerminalSequences).join("\n");
	const collapsed = card(result);
	const groups = [{ cwd: "/tmp/sample", target: "main", rounds: [{ r: result, durationMs: 100 }] }];
	for (const [appearance, background, label] of [["dark", "#162e56", "#b0ccfa"], ["light", "#e7effb", "#2457ad"]] as const) {
		const palette = testTheme(appearance);
		const bg = backgroundAnsi(parseColor(background), palette.getColorMode());
		const { view } = await reviewScreen({}, ctx => showReviews(ctx, [{ cwd: "/tmp/sample", result }]), 200, palette);
		const details = view.render(80).filter(line => line.startsWith(bg));
		assert.ok(details[1].includes(palette.style("[review details]", { fg: "customMessageLabel", bold: true })));
		const summary = taskSummary(groups, "compact", palette).split("\n");
		assert.ok(summary[1].includes(palette.style("[review summary]", { fg: parseColor(label), bold: true })));
		for (const lines of [details, summary]) {
			assert.ok(lines.every(line => line.startsWith(bg)));
			assert.ok(lines[1].includes(palette.style("Changes required", { fg: "warning", bold: true })));
		}
	}
	const recap = taskSummary(groups, "compact", theme);
	const compact = stripTerminalSequences(recap);
	assert.match(compact, /\[review summary\] Changes required.*R3-F2 +blocking +high +Session 界 expired\s+src\/auth.ts:42.*R3-F4.*… 2 more/s);
	assert.doesNotMatch(compact, /R3-F1|Evidence|comment.md|[╭╰│]/);
	const wide = view(collapsed);
	assert.doesNotMatch(wide, /test\/model ·|thinking:/);
	const details: Progress = {
		status: "running", round: 3, scope: "fix", head: result.head, model: "local-review/gpt-6.3-astra",
		thinking: "xhigh", count: 0, toolCalls: 12, elapsed: "1m 21s",
	};
	const started = reviewCard(details, theme, { ...cardOptions, cwd: "worktree" });
	assert.match(view(started), /worktree/);
	const live = reviewCard(details, theme, cardOptions);
	const progress = view(live, 80);
	for (const width of [80, 160]) {
		assert.match(view(live, width), /\[review\] ● Running · Round 3 · fix · 1m 21s · 12 tool calls · 0 findings/);
	}
	assert.match(progress, /bbbbbbbbbb · local-review\/gpt-6.3-astra · thinking: xhigh/);
	assert.ok(live.render(80).every(line => line.includes(theme.getBgAnsi("toolPendingBg"))));
	assert.doesNotMatch(progress, /Clean|No findings|Re-review|details/);
	assert.match(view(live, 55), /Round 3 · fix *\n +1m 21s · 12 tool calls · 0 findings\s+bbbbbbbbbb/);
	assert.match(view(live, 55), /gpt-6.3-astra\s+thinking: xhigh/);
	assert.match(view(live, 26), /1m 21s · 12 tool calls *\n +0 findings/);
	for (const width of [1, 8, 22, 38, 55, 80, 120]) {
		for (const line of live.render(width)) assert.ok(visibleWidth(line) <= width);
	}
	assert.equal(view(live, 80), progress);
	const withDiff = (diffSize: Progress["diffSize"] | null, expanded = false): Component =>
		reviewCard({ ...details, diffSize }, theme, { ...cardOptions, expanded });
	const size = { files: 137, added: 12846, removed: 3992 };
	const totals = "Diff: 137 files +12,846 −3,992";
	const meta = "bbbbbbbbbb · local-review/gpt-6.3-astra · thinking: xhigh · " + totals;
	const exact = visibleWidth(meta) + 2;
	for (const expanded of [true, false]) {
		const sized = withDiff(size, expanded);
		assert.ok(view(sized, exact).includes(meta));
		assert.ok(view(sized, exact - 1).includes("\n " + totals));
		for (const width of [1, 10, 26, 32, 77]) {
			assert.ok(sized.render(width).every(line => visibleWidth(line) <= width));
		}
	}
	assert.match(view(withDiff(null)), /Diff size unavailable/);
	assert.doesNotMatch(progress + wide, /Diff|\$/);
	assert.match(view(reviewCard({ ...details, cost: 0.001 }, theme, cardOptions)), /1m 21s · <\$0\.01/);
	assert.match(view(reviewCard({ ...result, cost: 1.259 }, theme, { ...cardOptions, durationMs: 32000 })),
		/Round 3 · fix · 32s · \$1\.26/);
	for (const [durationMs, expected] of [[372, "372ms"], [9500, "9s"], [81400, "1m 21s"], [3723000, "1h 2m 3s"]] as const) {
		assert.ok(view(reviewCard(result, theme, { ...cardOptions, durationMs })).includes(`Round 3 · fix · ${expected}`));
	}
	assert.match(wide, /\[review\] Changes required · Round 3 · fix/);
	assert.match(wide, /R3-F2 +blocking +high +Session 界 expired +src\/auth.ts:42/);
	assert.match(wide, /… 1 more/);
	const aligned = view(card({ ...result, findings: [result.findings[0], { ...result.findings[1], id: "R3-F10", title: "Short" }] }));
	const columns = aligned.split("\n").filter(line => line.includes("src/auth.ts")).map(line => visibleWidth(line.split("src/auth.ts")[0]));
	assert.equal(columns.length, 2);
	assert.equal(columns[0], columns[1]);
	assert.match(wide, /5 blocking · ↻ Re-review after fixes +alt\+o details/);
	assert.doesNotMatch(wide, /R3-F1|Evidence|Summary|comment.md/); // The worst come first.
	assert.match(view(collapsed, 44), /expired *\n +src\/auth.ts:42/);
	assert.equal(view(collapsed), wide);
	const expanded = view(card(result, true));
	for (const text of ["R3-F5", "Evidence", "Summary", "comment.md", "alt+o collapse"]) assert.ok(expanded.includes(text));
	assert.ok(expanded.indexOf("R3-F1") < expanded.indexOf("R3-F2")); // The reviewer's order.
	const clean = view(card({ ...result, outcome: "clean", findings: [], rereview: false }));
	assert.equal(clean.split("\n").filter(line => line.trim()).length, 2);
	assert.ok(card({ ...result, outcome: "clean", findings: [] }).render(80).every(line => line.includes(theme.getBgAnsi("toolSuccessBg"))));
	assert.match(clean, /✓ Clean/);
	assert.match(clean, /No findings/);
	const limited = view(card({ ...result, outcome: "incomplete", findings: [], limits: ["Missing context"], rereview: false }));
	assert.match(limited, /Incomplete/);
	assert.match(limited, /Limit: Missing context/);
	assert.doesNotMatch(limited, /Clean|Re-review/);
	for (const status of ["failed", "cancelled"] as const) {
		const error = card({ ...result, status, outcome: "failed", findings: [] });
		assert.ok(error.render(80).every(line => line.includes(theme.getBgAnsi("toolErrorBg"))));
		const text = view(error);
		assert.match(text, status === "failed" ? /× Failed/ : /× Cancelled/);
		assert.match(text, /Re-review required/);
		assert.match(text, /Summary/);
	}
	const long = reviewCard({ ...result, rereview: false, findings: [{ ...result.findings[0], evidence: "界".repeat(150), file: "dir/".repeat(50) }] },
		theme, { expanded: true, cwd: "test\npath\x1b[2J", outputPad: 3, key: "" });
	assert.match(view(long), /test path \[2J/);
	assert.match(view(long), /1 blocking · Re-review not required/);
	assert.doesNotMatch(view(long), /collapse|↻/);
	for (const width of [1, 8, 22, 40, 55, 56, 80, 120]) {
		for (const line of long.render(width)) assert.ok(visibleWidth(line) <= width, `overflow at ${width}: ${line}`);
	}
});

test("the bottom line and recap say what was committed after the review", async t => {
	const { cwd, git } = featureRepo(t);
	git("branch", "other", "main");
	const tree = join(cwd, "tree");
	git("worktree", "add", "-q", "-b", "fixes", tree);
	const commit = (...args: string[]) => git("-C", tree, "commit", "--allow-empty", "-q", ...args);
	const handlers: Record<string, any> = {};
	const load = () => registerReviews({ registerCommand() {}, on(event: string, handler: any) { handlers[event] = handler; }, appendUsage() {},
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	let line = "";
	const ctx = { cwd, mode: "tui", sessionManager: SessionManager.inMemory(cwd), model: model(), modelRegistry,
		ui: { theme, setWidget() {}, setStatus(key: string, text?: string) { if (key === "pi-review") line = text ?? ""; } } };
	const settings = (bottomBar: object) => writeFileSync(join(cwd, "review.json"), JSON.stringify({ bottomBar: { runs: false, total: false, ...bottomBar } }));
	const settle = async () => {
		await handlers.agent_settled({}, ctx);
		return stripTerminalSequences(line);
	};
	settings({ short: true });
	let runReview = load();
	const review = async (severity: string) => {
		answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", title: "Wrong label", severity, evidence: "Units" })], finishReview());
		await runReview(ctx as unknown as ExtensionContext, { cwd: tree });
	};
	await review("low");
	const open = "\uf4af  ⚠ 1";
	assert.equal(await settle(), open);
	assert.match(savedRecaps(ctx.sessionManager)[0], /Changes required/);
	git("checkout", "-q", "other");
	git("commit", "--allow-empty", "-qm", "elsewhere");
	git("-C", tree, "merge", "-q", "--no-ff", "--no-edit", "other");
	assert.equal(await settle(), open); // Merging another branch fixes nothing.
	commit("-m", "Fix the label");
	load();
	await handlers.session_start({}, ctx); // Finds a commit made while Pi was closed. The next stop saves it.
	while (!line.includes("commit")) await new Promise(resolve => setTimeout(resolve, 5));
	assert.equal(await settle(), open + " → 1 commit");
	assert.ok(line.includes(theme.fg("muted", "1")));

	// Saved with the session, because the worktree is often gone when it is opened again.
	git("worktree", "remove", "--force", tree);
	assert.equal(await settle(), open + " → 1 commit");
	settings({});
	runReview = load();
	await handlers.session_start({}, ctx);
	assert.equal(await settle(), "\uf4af  1 blocking, then 1 commit");

	git("worktree", "add", "-q", tree, "fixes");
	await review("high");
	commit("-m", "Fix the overflow");
	commit("-m", "Test it");
	assert.equal(await settle(), "\uf4af  1 blocking, then 2 commits ↻");
	assert.ok(line.includes(theme.fg("warning", "1 blocking")));
	assert.match(savedRecaps(ctx.sessionManager)[1], /Changes committed after round 1.*Round 1 +1 blocking +↻ Re-review required\s+→ 2 commits since · latest \w+ Test it/s);

	git("-C", tree, "checkout", "-qb", "release", "other~1");
	commit("-m", "Unrelated");
	git("-C", tree, "merge", "-q", "--no-ff", "--no-edit", "fixes");
	assert.equal(await settle(), "\uf4af  1 blocking, then branch changed ↻"); // Its own commits answer nothing.
	git("-C", tree, "checkout", "-q", "fixes");
	assert.equal(await settle(), "\uf4af  1 blocking, then 2 commits ↻");

	git("-C", tree, "reset", "-q", "--soft", "HEAD~2");
	commit("--amend", "-m", "Rewritten");
	assert.equal(await settle(), "\uf4af  1 blocking, then branch changed ↻");
});

test("/review explains a typo and a missing path before it starts", async t => {
	const { command, ctx, notices } = await fallbackReview(t);
	await command.handler("recpa", ctx);
	await command.handler("file", ctx);
	assert.deepEqual(notices, [
		"“recpa” is not a branch, tag or commit here. Use /review [base], or /review file PATH, recap, settings or stop.",
		"Add a path: /review file docs/report.md",
	]);
});

test("only current task review results reach the terminal once at settlement", async t => {
	const { cwd, git } = featureRepo(t);
	const commands: Record<string, any> = {}, events: Record<string, any> = {};
	const runReview = registerReviews({
		registerCommand(name: string, command: any) { commands[name] = command; },
		on(event: string, handler: any) { events[event] = handler; },
		appendUsage() {}, appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); },
	} as any);
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const ctx = {
		cwd, sessionManager: SessionManager.inMemory(cwd), mode: "tui",
		ui: { theme, notify() { assert.fail("The next notification would replace the recap"); }, setStatus() {}, setWidget(_key: string, factory?: (tui: unknown) => Component) {
			// A third-party footer must keep ownership of its rendering and mouse handling.
			const dock = new Container();
			dock.addChild(new Container());
			factory?.({ children: [dock] });
		}, setFooter() { assert.fail("Replaced a custom footer"); } },
		model: model(), modelRegistry,
	};
	const issue = call("log_an_issue", { disposition: "blocking", title: "Expiry\ncheck", severity: "high", evidence: "No timeout" });
	const finish = (summary: string, limits: string[] = []) => call("finish_review", { summary, limits, blocked: !!limits.length });
	const run = async (...calls: ReturnType<typeof call>[]) => {
		if (calls.length) answers.push(reviewDiff, ...calls.map(action => [action]));
		else answers.push("400 invalid request");
		return runReview(ctx as unknown as ExtensionContext, {});
	};
	const mode = (taskSummary: string) => writeFileSync(join(cwd, "review.json"), JSON.stringify({ taskSummary }));
	let recaps: string[] = [];
	const settle = async () => {
		await events.agent_settled({}, ctx);
		recaps = savedRecaps(ctx.sessionManager);
	};
	await run(issue, finish("Original"));
	await events.agent_end?.({}, ctx);
	const clean = await run(finish("Checked again"));
	assert.doesNotMatch(JSON.stringify(clean), /Review summary|Original|Expiry/i);
	assert.equal(recaps.length, 0);
	await settle();
	await settle();
	assert.equal(recaps.length, 1);
	assert.match(recaps[0], /\[review summary\] ✓ Clean.*Round 1 +1 blocking .*Round 2 +✓ Clean .*Checked again/s);
	assert.doesNotMatch(recaps[0], /Not reported again|R1-F1|Expiry check|No timeout/);

	mode("detailed");
	await run(issue, finish("Third"));
	await run(finish("Limited", ["Coverage gap"]));
	git("checkout", "-qb", "another-cycle");
	await run(finish("Different branch"));
	await settle();
	assert.equal(recaps[1].match(/\[review summary\]/g)?.length, 1);
	assert.match(recaps[1], /Cycle 1 · vs .*Round 3 · Changes required.*Third.*R3-F1.*No timeout.*Round 4 · Incomplete.*Coverage limit\s+Coverage gap/s);
	assert.match(recaps[1], /Coverage gap.*Cycle 2 · vs .*Round 5 · ✓ Clean.*Different branch.*resolution unconfirmed/s);
	assert.doesNotMatch(recaps[1], /Original|Not reported again|comment\.md/);

	mode("issues");
	const previous = await run(issue, finish("Old cycle"));
	assert.equal(previous.result.round, 2);
	assert.equal(previous.details.round, 6);
	assert.equal(previous.details.findings[0].id, "R6-F1");
	const screen = await reviewScreen(ctx, ctx => commands.review.handler("recap", ctx));
	assert.match(screen.text(), /› .*R6 .*\n.*R5 .*\n.*R4 .*\n.*R3 .*Round 6 · full.*R6-F1/s);
	git("checkout", "-qb", "other");
	await run(finish("New cycle"));
	await settle();
	assert.match(recaps[2], /✓ Clean.*1 blocking.*New cycle.*Old cycle.*R6-F1.*Expiry check/s);
	assert.doesNotMatch(recaps[2], /Not reported again/);
	await run(finish("Clean"));
	await settle();
	mode("off");
	await run(issue, finish("Hidden"));
	await settle();
	mode("compact");
	ctx.mode = "rpc";
	await run(finish("Noninteractive"));
	await settle();
	ctx.mode = "tui";
	await settle();
	assert.equal(recaps.length, 3);
	assert.equal(ctx.sessionManager.buildSessionContext().messages.length, 0); // The agent never sees them.

	answers.push(reviewDiff, [finish("Manual")]);
	assert.match(await manualReview(commands.review, ctx), /\[review\] ✓ Clean.*Round 11 · full.*Manual.*comment\.md/s);
	await settle();
	assert.equal(recaps.length, 3);

	mode("issues");
	await run(finish("Partial", ["Missing file"]));
	await settle();
	assert.match(recaps[3], /Incomplete.*Blocked · resolve before retrying.*Limit: Missing file/s);
	await run();
	await settle();
	assert.match(recaps[4], /Failed.*Review failed/s);

	answers.push("400 invalid request");
	assert.match(await manualReview(commands.review, ctx), /\[review\] × Failed.*Round 14.*Review failed.*comment\.md/s);

	mode("compact");
	await run(finish("No defects", ["Missing dependency sources"]));
	await run(finish("Checked the API contract"));
	await settle();
	assert.match(recaps[5], /Round 15 +Incomplete\s+Blocked · resolve before retrying · No re-review requested\s+Round 16 \(retry\) +✓ Clean\s+Re-review not required.*Earlier limit \(Round 15\): Missing dependency sources/s);

	writeFileSync(join(cwd, "review.json"), JSON.stringify({ fullRounds: 1, taskSummary: "issues" }));
	writeFileSync(join(cwd, "icon"), Buffer.from([0, 1, 2, 255]));
	git("add", "icon"); git("commit", "-qm", "binary");
	await run(call("finish_review", { summary: "Partial", limits: ["Read error"], blocked: false }));
	await run(finish("Checked icon"));
	writeFileSync(join(cwd, "code"), "fix\n");
	git("commit", "-qam", "fix");
	const fix = await run(finish("Checked fix"));
	assert.equal(fix.details.scope, "fix");
	await settle();
	assert.equal(fix.details.outcome, "clean");
	assert.deepEqual(fix.details.limits, []);
	assert.equal(recaps.length, 6); // Issues-only mode: the earlier gap was covered on the same pinned range.

	// A code cycle can resume after a report. Neither verdict hides the other.
	mode("detailed");
	writeFileSync(join(cwd, "report.md"), "claim\n");
	await run(finish("Code first"));
	answers.push(reviewDiff, [finish("Report between")]);
	await runReview(ctx as unknown as ExtensionContext, { files: ["report.md"] });
	await run(issue, finish("Code last"));
	await settle();
	assert.equal(recaps.at(-1)!.match(/\[review summary\]/g)?.length, 2);
	assert.match(recaps.at(-1)!, /Code first.*Code last.*HEAD · report\.md.*Report between/s);
});

test("manual results stay in the session, fit any width and reach the recap after a reload", async t => {
	const { cwd } = featureRepo(t);
	let command: any;
	const events: Record<string, any> = {};
	const load = () => registerReviews({ registerCommand(name: string, value: any) { if (name === "review") command = value; },
		on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const notices: string[] = [];
	const ctx = { cwd, mode: "tui", sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), model: model(), modelRegistry,
		ui: { theme, notify(message: string) { notices.push(message); }, setStatus() {}, setWidget() {} } };
	const open = () => reviewScreen(ctx, ctx => command.handler("recap", ctx));
	const recap = async () => (await open()).text();
	const runReview = load();
	const agent = (summary: string) => {
		answers.push(reviewDiff, [call("finish_review", { summary, limits: [] })]);
		return runReview(ctx as unknown as ExtensionContext, {});
	};
	answers.push(reviewDiff, finishReview());
	await manualReview(command, ctx);
	await agent("By the agent");
	assert.match(await recap(), /By the agent/);

	answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Missing timeout", evidence: "Never expires" })], finishReview());
	assert.match(await manualReview(command, ctx), /Changes required.*Checked code.*R3-F1.*Never expires/s);
	answers.push(reviewDiff, finishReview());
	await manualReview(command, ctx);
	assert.deepEqual(notices, []); // Pi replaces a notification when the next one appears.
	const before = await recap();
	assert.match(before, /› .*R4 +✓ Clean.*R3 +Changes required.*R2 +✓ Clean.*R1 +✓ Clean.*Round 4 /s);
	const { view, text, closed } = await open();
	view.handleInput!("\x1b[B");
	assert.match(text(), /› .*R3 .*Round 3 .*Missing timeout.*Never expires.*Resume +pi --session/s);
	view.handleInput!("\x1b[B");
	assert.match(text(), /By the agent/);
	assert.equal(closed(), false);
	view.handleInput!("\x1b");
	assert.equal(closed(), true);

	await events.agent_settled({}, ctx);
	assert.equal(await recap(), before);
	const file = ctx.sessionManager.getSessionFile()!;
	ctx.sessionManager.appendMessage({ role: "user", content: "Thanks", timestamp: Date.now() });
	ctx.sessionManager.appendMessage({ role: "assistant", content: [], timestamp: Date.now() } as any);
	await events.session_shutdown({ reason: "reload" }, ctx);
	ctx.sessionManager = SessionManager.open(file, join(cwd, "sessions"));
	load();
	await events.session_start({ reason: "reload" }, ctx);
	assert.equal(await recap(), before);
	const entries = ctx.sessionManager.getEntries().filter(entry => entry.type === "custom");
	for (const width of [30, 100]) {
		const card = entryCard(entries[2], width);
		assert.match(card, /Never\s+expires/);
		assert.ok(card.split("\n").every(line => visibleWidth(line) <= width));
	}
});
