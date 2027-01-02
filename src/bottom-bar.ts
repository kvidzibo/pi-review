import { DynamicBorder, type ExtensionContext, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { costAmount, duration, verdictColor, verdictLabel } from "./card.ts";
import { findingCount } from "./findings.ts";
import type { IconName } from "./footer-icon.ts";
import type { Progress, Result, Settings, Since } from "./schema.ts";
import { sinceText } from "./since.ts";

export type BarSettings = Pick<Settings, "bottomBar" | "statusIcon">;
type BarState = Pick<Progress, "count" | "advisoryCount"> & (Pick<Progress, "status" | "round" | "elapsed">
	| (Pick<Result, "status" | "outcome" | "rereview"> & { runs: number; total: number; cost?: number; since?: Since }));

const defaults = { short: false, round: true, elapsed: true, findings: true, result: true, runs: true, total: true, cost: true };

// Live progress already carries duration() text. Always show minutes so the
// status keeps its width until ten minutes.
function clock(time: string) {
	return time.replace(/^(?:(\d+)h )?(?:(\d+)m )?(\d+)s$/, (_, h, m = "0", s) =>
		(h ? `${h}:${m.padStart(2, "0")}` : m) + ":" + s.padStart(2, "0"));
}

// Lead with the round or result; keep supporting numbers muted.
export function statusLine(theme: Theme, settings: BarSettings, r: BarState,
	icon?: (name: IconName, fg: ThemeColor) => string | undefined) {
	const bar = { ...defaults, ...settings.bottomBar };
	const running = r.status === "running";
	const since = r.status === "running" ? undefined : r.since;
	// Commits after the review have answered its findings, unless it wants to see them.
	const answered = since && r.status !== "running" && !r.rereview;
	const fg = running ? "accent" : answered || r.status === "cancelled" ? "muted" : verdictColor(r);
	const alert = answered ? "muted" : "warning", note = answered ? "muted" : "mdLink";
	const state = running || !bar.result ? "review" : r.status !== "completed" ? r.status
		: r.outcome === "changes_required" ? "changes" : r.outcome;
	const drawn = settings.statusIcon === false ? undefined : icon?.(state, fg);
	const advisory = r.advisoryCount ?? 0;
	const blocking = r.count - advisory;
	const muted = (value: string) => theme.fg("muted", value);
	const time = (value: string) => muted(bar.short ? clock(value) : value);
	const symbol = (name: IconName, text: string, color: ThemeColor, count: number) =>
		(icon?.(name, color) ?? theme.fg(color, text + " ")) + theme.fg(color, String(count));
	const fields: string[] = [];
	const findings = () => {
		if (!bar.short) {
			if (r.count) fields.push(theme.fg(blocking ? alert : note, findingCount(r)));
			return;
		}
		// The drawn result bubble already contains the warning mark.
		if (blocking) fields.push(drawn && state === "changes" ? theme.fg(alert, String(blocking)) : symbol("warning", "⚠", alert, blocking));
		if (advisory) fields.push(symbol("advisory", "ℹ", note, advisory));
	};
	if (r.status === "running") {
		if (bar.round) fields.push(theme.fg(fg, bar.short ? `R${r.round}` : `Round ${r.round}`));
		if (bar.findings) findings();
		if (bar.elapsed) fields.push(time(r.elapsed));
	} else {
		if (bar.result) {
			if (r.status === "completed" && r.outcome === "changes_required") {
				findings();
				// Join it to the findings: one story, not another number.
				if (since) fields.push(fields.pop() + muted(bar.short ? " → " : ", then ") + theme.fg(answered ? "text" : "warning", sinceText(since)));
			} else {
				if (!bar.short || state === "cancelled" || state === "incomplete") {
					fields.push(theme.style(verdictLabel(r, false), { fg, bold: true }));
				} else if (!drawn) fields.push(theme.fg(fg, state === "clean" ? "✓" : "✗"));
				if (r.outcome === "clean") findings();
			}
			if (r.rereview) fields.push(icon?.("rereview", "warning") ?? theme.fg("warning", "↻"));
		}
		if (bar.runs) fields.push(muted(bar.short ? `×${r.runs}` : `${r.runs} run${r.runs === 1 ? "" : "s"}`));
		if (bar.total) fields.push(time(duration(r.total)));
		if (bar.cost && r.cost !== undefined) fields.push(muted(costAmount(r.cost)));
	}
	// A short clean or failed result can be just the drawn bubble.
	if (!fields.length && (running || !bar.result)) return "";
	// Style the bubble's extra space so Pi's footer doesn't collapse it with the separator.
	const mark = drawn ?? theme.fg(fg, settings.statusIcon === false ? "[review]" : "\uf4af ");
	return [mark, ...fields].join(" ");
}

const switches = [
	["short", "Short format"], ["round", "Round"], ["elapsed", "Elapsed time"], ["findings", "Finding count"],
	["result", "Result"], ["runs", "Run count"], ["total", "Total time"], ["cost", "Combined cost"],
] as const;

export function bottomBarLabel(settings: BarSettings) {
	const bar = { ...defaults, ...settings.bottomBar };
	const count = switches.filter(([key]) => key !== "short" && bar[key]).length;
	return `${bar.short ? "Short" : "Full"} · ${count === switches.length - 1 ? "all fields" : count + (count === 1 ? " field" : " fields")}`;
}

export async function editBottomBar(ctx: ExtensionContext, settings: Settings, save: (next: Settings) => void) {
	const error = await ctx.ui.custom<unknown>((tui, theme, keys, done) => {
		const border = new DynamicBorder(s => theme.fg("border", s));
		const back = keys.getKeys("tui.select.cancel").join("/");
		const confirm = keys.getKeys("tui.select.confirm").join("/");
		let selected = 0;
		const rows: number[] = [];
		const toggle = () => {
			const [key] = switches[selected];
			const value = settings.bottomBar?.[key] ?? defaults[key];
			const next = { ...settings, bottomBar: { ...settings.bottomBar, [key]: !value } };
			try { save(next); }
			catch (error) { return done(error); }
			settings = next;
			tui.requestRender();
		};
		return {
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm") || matchesKey(data, "space")) return toggle();
				if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % switches.length;
				if (keys.matches(data, "tui.select.up")) selected = (selected + switches.length - 1) % switches.length;
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type !== "click" || event.button !== "left") return;
				const index = rows.indexOf(event.y);
				if (index < 0) return;
				selected = index;
				toggle();
				return { handled: true };
			},
			render(width) {
				const bar = { ...defaults, ...settings.bottomBar };
				const lines = [...border.render(width), theme.fg("dim", "  /pi-review  ›  ") + theme.bold(theme.fg("accent", "Bottom bar"))];
				const gap = () => { if (tui.terminal.rows >= 22) lines.push(""); };
				const pad = Math.min(21, Math.max(14, width - 5));
				const preview = (title: string, state: BarState) => {
					gap();
					const sample = statusLine(theme, settings, state) || theme.fg("dim", "Hidden");
					lines.push("  " + theme.bold(theme.fg("text", title.padEnd(pad))) + sample);
				};
				gap();
				for (const [i, [key, label]] of switches.entries()) {
					if (key === "round") preview("During review", { status: "running", round: 2, elapsed: "45s", count: 3 });
					if (key === "result") preview("After review", { status: "completed", outcome: "clean", rereview: false, count: 0, runs: 3, total: 135000, cost: 1.26 });
					rows[i] = lines.length;
					const active = i === selected;
					lines.push(theme.fg(active ? "accent" : "muted", (active ? "→ " : "  ") + label.padEnd(pad))
						+ theme.fg(active ? "accent" : bar[key] ? "text" : "dim", bar[key] ? "On" : "Off"));
				}
				gap();
				lines.push(theme.fg("dim", `  ↑↓ move · space/${confirm} toggle · ${back} back`), ...border.render(width));
				return lines.map(line => truncateToWidth(line, width));
			},
		};
	}, { blocked: { kind: "question", message: "Review settings" } });
	if (error) throw error;
}
