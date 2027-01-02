import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FooterComponent, initTheme, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { duration } from "../src/card.ts";
import { history } from "../src/history.ts";
import { result as resultSchema, type Result } from "../src/schema.ts";
import { Value } from "typebox/value";
import { registerReviews } from "../src/index.ts";
import { theme, call, mockProvider, featureRepo, finishReview, manualReview, reviewDiff, reviewScreen, savedRecaps } from "./extension-helpers.ts";

test("clickable footer keeps session totals across tasks, worktrees, manual reviews, reload and resume", async t => {
	const { cwd, git } = featureRepo(t);
	let command: any;
	const events: Record<string, any> = {};
	const load = () => registerReviews({ registerCommand(name: string, value: any) {
		if (name === "review") command = value;
	}, on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
	appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	initTheme("dark");
	type Widget = Component & { dispose?(): void };
	let overview: Widget | undefined, modalCalls = 0;
	const statuses = new Map([["first", "界  cache"], ["tasks", "Tasks 2"]]);
	const dock = new Container();
	const sessionDir = join(cwd, "sessions");
	const parent = SessionManager.create(cwd, sessionDir);
	const root = parent.appendMessage({ role: "user", content: "Review this change", timestamp: Date.now() });
	const session = { sessionManager: parent, state: {}, getContextUsage() {} };
	const data = { getExtensionStatuses: () => statuses, getGitBranch: () => "feature", getAvailableProviderCount: () => 0, onBranchChange: () => () => {} };
	let original = new FooterComponent(session as any, data);
	dock.addChild(original);
	const tui = { children: [dock], terminal: { rows: 160 }, requestRender() {} };
	const ui = {
		theme, notify() {},
		setStatus(key: string, text?: string) { if (text === undefined) statuses.delete(key); else statuses.set(key, text); },
		onTerminalInput() { return () => {}; },
		setWidget(key: string, factory?: (t: typeof tui, palette: typeof theme) => Widget,
			options?: { placement?: string }) {
			if (key === "pi-review-overview") {
				if (factory) assert.equal(options?.placement ?? "aboveEditor", "aboveEditor");
				overview?.dispose?.();
				overview = factory?.(tui, theme);
			} else if (key === "pi-review-live-manual") {
				// The list shows the running review too, so only one of them is visible.
				if (factory) assert.equal(factory(tui, theme).render(80).length > 0, !overview);
			} else if (factory) assert.deepEqual(factory(tui, theme).render(80), []);
		},
		setFooter(factory: (t: typeof tui, palette: typeof theme, footerData: typeof data) => Component) {
			dock.clear();
			dock.addChild(factory(tui, theme, data));
		},
		async custom() { modalCalls++; assert.fail("The review status must not open a modal"); },
	};
	const line = (width = 80) => {
		const lines = dock.render(width);
		assert.deepEqual(lines, original.render(width));
		assert.equal(lines.length, 3);
		return stripTerminalSequences(lines[2]);
	};
	const screen = () => {
		assert.ok(overview, "expected the review overview widget to be open");
		return stripTerminalSequences(overview.render(160).join("\n"));
	};
	const reviewRows = (list: string) => {
		const lines = list.split("\n");
		return lines.flatMap((line, i) => {
			const id = line.match(/^ *(R\d+) +/)?.[1];
			return id ? [[id, lines[i + 1].trim().split(" · ")[0]]] : [];
		});
	};
	const liveHeader = /Reviews +1 +1 running · 0 finished\b/;
	const click = (x: number, button = "left", y = 2, width = 80) => dock.handleMouse({ type: "click", button, x, y, width, height: 3 } as TuiMouseEvent);
	const diff = call("git", { operation: "diff" });
	const finish = () => call("finish_review", { summary: "Checked", limits: [] });
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	answers.push([diff], [call("log_an_issue", { disposition: "blocking", title: "Missing timeout", severity: "high", file: "code", line: 1, evidence: "Never expires" })], [finish()]);
	const ctx = { cwd, ui, mode: "tui", sessionManager: parent, model: model("one"), modelRegistry };
	let runReview = load();
	await events.session_start({ type: "session_start", reason: "startup" }, ctx);
	const live: string[] = [];
	await runReview({ ...ctx, cwd: tmpdir() } as unknown as ExtensionContext, { cwd }, undefined, () => {
		if (!live.length) {
			const running = line();
			assert.match(running, /^界 cache \uf4af  Round 1 .+ Tasks 2$/);
			assert.equal(click(8), undefined);
			assert.equal(click(visibleWidth(line()) - 4), undefined);
			assert.equal(click(10, "left", 1), undefined);
			assert.equal(click(10, "right"), undefined);
			const timer = visibleWidth(running.slice(0, running.indexOf("\uf4af") + 3));
			assert.ok(click(timer)?.handled);
			assert.match(screen(), liveHeader);
			assert.ok(click(9)?.handled); // Icon closes the same widget.
			assert.equal(overview, undefined);
			assert.ok(click(visibleWidth(running) - " Tasks 2".length - 1)?.handled); // Last visible field.
		}
		live.push(screen());
	});
	assert.match(live[0], liveHeader);
	assert.match(live[0], /R1 +● Running.*0 findings.*0 tool calls/);
	assert.doesNotMatch(live[0], /Diff/);
	assert.match(live.at(-1)!, /R1 +● Running.*\$0\.06.*1 blocking.*3 tool calls.*Diff: 1 file \+1 −0.*high\s+Missing timeout/s);
	assert.match(screen(), /Reviews +1 +finished\b.*R1 +Changes required.*high\s+Missing timeout/s);
	assert.doesNotMatch(screen(), /● Running/);
	assert.ok(screen().includes(cwd));
	assert.doesNotMatch(screen(), /comment\.md/);
	assert.match(line(), /\uf4af  1 blocking ↻ 1 run .+ \$0\.06 Tasks 2$/);
	const firstFooter = line();
	await events.agent_settled({ type: "agent_settled" }, ctx);
	assert.equal(line(), firstFooter);
	for (const width of [1, 8, 23]) assert.ok(visibleWidth(line(width)) <= width);
	line();
	assert.ok(click(9)?.handled);
	assert.equal(overview, undefined);
	answers.push([diff], "400 invalid request");
	await manualReview(command, ctx);
	assert.match(line(), / Failed ↻ 2 runs .+ \$0\.08 Tasks 2$/);
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	const total = history(join(cwd, ".git", "pi-review")).reduce((sum, r) => sum + r.durationMs, 0);
	statuses.set("first", "New");
	assert.equal(line(), `New \uf4af  Clean 3 runs ${duration(total)} $0.12 Tasks 2`);
	line(7); // The review is entirely clipped.
	assert.equal(click(4, "left", 2, 7), undefined);
	line(18);
	assert.ok(click(4, "left", 2, 18)?.handled);
	assert.match(screen(), /Reviews +3 +finished\b.*R3 +✓ Clean.*R2 +× Failed.*R1 +Changes required.*high\s+Missing timeout/s);
	git("checkout", "-qb", "another-cycle");
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ statusIcon: false }));
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	assert.match(line(), /^New \[review\] Clean 4 runs .+ \$0\.16 Tasks 2$/);
	assert.equal(line(9), "New [r...");
	assert.equal(click(6, "left", 2, 9), undefined); // The truncation marker is not part of the status.
	assert.ok(click(5, "left", 2, 9)?.handled); // Only the beginning of [review] is visible.
	assert.equal(overview, undefined);
	assert.ok(click(4, "left", 2, 9)?.handled);
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ bottomBar: { short: true, total: false } }));
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	assert.equal(line(), "New \uf4af  ✓ ×5 $0.20 Tasks 2");
	assert.match(screen(), /Reviews +5 +finished\b.*high\s+Missing timeout/s); // No timer is needed to stay open.

	const other = join(cwd, "second-worktree");
	git("worktree", "add", "--detach", "-q", other);
	writeFileSync(join(other, "code"), "one\ntwo\nthree\n");
	git("-C", other, "commit", "-qam", "change second worktree");
	writeFileSync(join(cwd, "review.json"), "{}");
	answers.push([diff], [call("finish_review", { summary: "Checked second worktree", limits: [] })]);
	let sawRunning = false;
	const result = await runReview(ctx as unknown as ExtensionContext, { cwd: other }, undefined, () => {
		const list = screen();
		assert.match(list, /Reviews +6 +1 running · 5 finished\b.*R1 +● Running.*R5 +✓ Clean.*high\s+Missing timeout/s);
		assert.deepEqual(reviewRows(list)[0], ["R1", other]);
		sawRunning = true;
	});
	assert.ok(sawRunning);
	assert.equal(result.details.round, 1);
	assert.equal(result.details.outcome, "clean");
	const otherGitDir = git("-C", other, "rev-parse", "--absolute-git-dir").toString().trim();
	const elapsed = [...history(join(cwd, ".git", "pi-review")), ...history(join(otherGitDir, "pi-review"))]
		.reduce((sum, run) => sum + run.durationMs, 0);
	const fullFooter = `New \uf4af  Clean 6 runs ${duration(elapsed)} $0.24 Tasks 2`;
	assert.equal(line(), fullFooter);
	await events.agent_settled({ type: "agent_settled" }, ctx);
	assert.equal(line(), fullFooter);

	const checkFinishedReviews = () => {
		const list = screen();
		assert.match(list, /Reviews +6 +finished\b/);
		assert.deepEqual(list.match(/\$[\d.]+/g), ["$0.04", "$0.04", "$0.04", "$0.04", "$0.02", "$0.06"]);
		const rows = reviewRows(list);
		assert.deepEqual(rows, [["R1", other], ...[5, 4, 3, 2, 1].map(n => [`R${n}`, cwd])]);
		assert.deepEqual(list.match(/Diff: [^\n]+/g), ["Diff: 1 file +3 −0", ...Array(5).fill("Diff: 1 file +1 −0")]);
		assert.match(list, /high\s+Missing timeout/);
		assert.ok(list.indexOf(other) < list.indexOf("Missing timeout"), "newest review should be above the oldest");
	};
	checkFinishedReviews(); // The same widget stays open through completion in another worktree.
	assert.ok(click(4)?.handled);
	assert.equal(overview, undefined);
	const checkRestoredFooter = () => {
		assert.equal(line(), fullFooter);
		const runs = visibleWidth(fullFooter.slice(0, fullFooter.indexOf("6 runs")));
		assert.ok(click(runs)?.handled);
		checkFinishedReviews();
		assert.ok(click(4)?.handled);
		assert.equal(overview, undefined);
		assert.equal(modalCalls, 0);
	};
	const restart = async (reason: "reload" | "fork" | "resume", manager: SessionManager) => {
		const previousSessionFile = ctx.sessionManager.getSessionFile()!;
		await events.session_shutdown({ type: "session_shutdown", reason, targetSessionFile: manager.getSessionFile() }, ctx);
		assert.equal(existsSync(join(cwd, ".git", "pi-review", ".lock")), false, "Pi may exit once shutdown settles");
		statuses.delete("pi-review");
		ctx.sessionManager = session.sessionManager = manager;
		original = new FooterComponent(session as any, data);
		dock.clear();
		dock.addChild(original);
		runReview = load();
		await events.session_start({ type: "session_start", reason, ...(reason !== "reload" && { previousSessionFile }) }, ctx);
	};
	// Reviews on another conversation branch still belong to this session.
	parent.branch(root);
	parent.appendMessage({ role: "user", content: "Continue on a different branch", timestamp: Date.now() });
	await restart("reload", parent);
	checkRestoredFooter();

	const file = parent.getSessionFile()!;
	const fork = SessionManager.forkFrom(file, cwd, sessionDir);
	assert.notEqual(fork.getSessionId(), parent.getSessionId());
	assert.deepEqual(fork.getEntries(), parent.getEntries());
	await restart("fork", fork);
	assert.equal(line(), "New Tasks 2");
	writeFileSync(join(cwd, "review.json"), "{");
	await restart("resume", SessionManager.open(file, sessionDir));
	checkRestoredFooter();
	writeFileSync(join(cwd, "review.json"), "{}");
	answers.push([diff], [finish()]);
	await runReview(ctx as unknown as ExtensionContext, {});
	assert.match(line(), / Clean 7 runs .+ \$0\.28 Tasks 2$/);

	let reload: Promise<void> | undefined;
	await runReview(ctx as unknown as ExtensionContext, {}, undefined, (_line, details) => {
		if (details?.status === "running") reload ??= restart("reload", ctx.sessionManager);
	});
	assert.ok(reload);
	await reload;
	assert.equal(history(join(cwd, ".git", "pi-review")).at(-1)?.status, "cancelled");
	assert.match(line(), / Cancelled ↻ 8 runs .+ \$0\.28 Tasks 2$/);
	assert.ok(click(4)?.handled);
	assert.match(screen(), /R7 +× Cancelled.*—.*Diff size unavailable/);
});

test("worktree rounds count attempts across tasks and bases independently of review policy", async t => {
	const { cwd, git } = featureRepo(t);
	const first = git("rev-parse", "HEAD").toString().trim();
	writeFileSync(join(cwd, "code"), "new text\n");
	git("commit", "-qam", "change");
	const events: Record<string, any> = {};
	const entries: Result[] = [];
	const sessionManager = SessionManager.inMemory(cwd);
	let command: any;
	const runReview = registerReviews({
		registerCommand(name: string, value: any) { if (name === "review") command = value; },
		on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
		appendEntry(kind: string, entry: { result: Result }) {
			sessionManager.appendCustomEntry(kind, entry);
			if (kind === "pi-review") entries.push(entry.result);
		},
	} as any);
	initTheme("dark");
	let status = "";
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const ctx = {
		cwd, mode: "tui", sessionManager,
		ui: { theme, setWidget() {}, notify() {}, setStatus(key: string, value: string) {
			if (key === "pi-review") status = stripTerminalSequences(value);
		} },
		model: model(), modelRegistry,
	};
	const run = async (round: number, base: string, partial: boolean, tree = cwd) => {
		answers.push([call("git", { operation: "diff" })], [call("finish_review", {
			summary: `Pass ${round}`, limits: partial ? ["Missing file"] : [], blocked: partial })]);
		const updates: number[] = [];
		const result = await runReview(ctx as unknown as ExtensionContext, { base, cwd: tree }, undefined, (_line, details) => {
			if (!details) return;
			updates.push(details.round);
			assert.ok(status.includes(` Round ${round} `), status);
		});
		assert.deepEqual([...new Set(updates)], [round]);
		assert.equal(result.details.round, round);
		assert.equal(result.details.outcome, partial ? "incomplete" : "clean");
		return result.result.round;
	};
	const policy = [];
	const other = join(cwd, "other");
	git("worktree", "add", "--detach", "-q", other);
	for (let i = 1; i <= 6; i++) {
		if (i === 4) await run(1, "main", false, other);
		policy.push(await run(i, i === 6 ? first : "main", i !== 3 && i !== 6));
	}
	assert.deepEqual(policy, [1, 1, 1, 2, 2, 1]);
	const runs = history(join(cwd, ".git", "pi-review"));
	assert.deepEqual(runs.map(r => r.round), policy);
	const otherGitDir = git("-C", other, "rev-parse", "--absolute-git-dir").toString().trim();
	const elapsed = [...runs, ...history(join(otherGitDir, "pi-review"))].reduce((sum, r) => sum + r.durationMs, 0);
	assert.ok(status.endsWith(`Clean 7 runs ${duration(elapsed)}`), status);
	await events.agent_settled({}, ctx);
	const { view, text } = await reviewScreen(ctx, ctx => command.handler("recap", ctx), 32);
	assert.match(text(), /^ Reviews  7 .*›.* R6 .*Round 6 · full.*Pass 6/s);
	assert.doesNotMatch(text(), /comment\.md/);
	view.handleInput!("\x1b[A"); // Already on the newest.
	assert.match(text(), /Round 6 · full/);
	view.handleInput!("\x1b[F");
	assert.match(text(), /Round 1 · full.*Blocked.*Pass 1.*Missing file/s);
	view.handleInput!("\x1b[A");
	assert.match(text(), /Round 2 · full.*Pass 2/s);
	assert.equal(view.render(100).length, 32);
	for (const width of [10, 40, 70]) assert.ok(view.render(width).every(line => visibleWidth(line) <= width));
	assert.equal(await run(7, first, false), 2);
	assert.match(status, / Clean 8 runs /);

	// Fail only the final report write, with a high finding already checkpointed.
	const dir = join(cwd, ".git", "pi-review");
	const report = join(dir, "comment.md");
	answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Lost change", evidence: "Stale write" })], () => {
		rmSync(report);
		mkdirSync(report);
		return finishReview();
	});
	const failure = await runReview(ctx as unknown as ExtensionContext, { base: first });
	const result: Result = failure.result;
	assert.equal(Value.Check(resultSchema, result), true);
	assert.equal(result.round, 3);
	assert.equal(result.status, "failed");
	assert.equal(result.outcome, "failed");
	assert.equal(result.rereview, true);
	assert.equal(result.report, "");
	assert.match(result.summary, /Could not write review report:.*(EISDIR|ENOTDIR|EPERM).*Checked code/s);
	assert.deepEqual(result.findings, [{ disposition: "blocking", id: "R8-F1", severity: "high", title: "Lost change", evidence: "Stale write" }]);
	const { diffSize, cwd: root, ...details } = failure.details;
	assert.equal(root, cwd);
	assert.deepEqual(diffSize, { files: 1, added: 1, removed: 1 });
	assert.deepEqual(details, { ...result, round: 8, thinking: details.thinking });
	assert.deepEqual(entries.at(-1), details);
	const saved = history(dir).at(-1)!;
	assert.equal(saved.reportFailed, true);
	const { report: _, ...fields } = result;
	assert.partialDeepStrictEqual(saved, fields);
	assert.match(status, / Failed ↻ 9 runs /);
	rmSync(report, { recursive: true });
	assert.equal(await run(9, first, false), result.round);
	assert.match(status, / Clean 10 runs /);
	await events.agent_settled({}, ctx);
	assert.match(savedRecaps(sessionManager).at(-1)!, /Round 8 +× Failed +↻ Re-review required\s+Round 9 \(retry\) +✓ Clean +Re-review not required/);
});
