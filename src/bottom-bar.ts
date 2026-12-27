import { DynamicBorder, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { costLabel, duration, verdictColor, verdictLabel } from "./card.ts";
import { findingCount } from "./findings.ts";
import type { Progress, Result, Settings } from "./schema.ts";

export type BarSettings = Pick<Settings, "bottomBar" | "statusIcon">;
type BarState = Pick<Progress, "count" | "advisoryCount"> & (Pick<Progress, "status" | "round" | "elapsed">
	| (Pick<Result, "status" | "outcome"> & { runs: number; total: number; cost?: number }));

const defaults = { short: false, round: true, elapsed: true, findings: true, result: true, runs: true, total: true, cost: true };

// Live progress already carries duration() text.
function clock(time: string, padded: boolean) {
	return time.replace(/^(?:(\d+)h )?(?:(\d+)m )?(\d+)s$/, (_, h, m, s) => {
		if (h) return `${h}:${(m ?? "0").padStart(2, "0")}:${s.padStart(2, "0")}`;
		return m || padded ? `${m ?? "0"}:${s.padStart(2, "0")}` : time;
	});
}

export function statusLine(theme: Theme, settings: BarSettings, r: BarState,
	icon?: () => string | undefined) {
	const bar = { ...defaults, ...settings.bottomBar };
	const fg = r.status === "running" ? "accent" : r.status === "cancelled" ? "muted" : verdictColor(r);
	const padded = bar.short && settings.statusIcon !== false && (r.status === "running"
		? bar.elapsed && bar.round : bar.total && bar.runs);
	// Minimum widths: longer values still fit, and Pi folds ordinary spaces in statuses.
	const field = (value: string, width: number) => theme.fg(fg, padded ? value.padStart(width, "\u00a0") : value);
	const timer = (value: string) => field(bar.short ? clock(value, padded) : value, 5);
	const findings = () => {
		const advisory = r.advisoryCount ?? 0;
		const blocking = r.count - advisory;
		if (!bar.short) return theme.fg(blocking ? "warning" : "muted", findingCount(r));
		const parts = [];
		if (blocking) parts.push((icon?.() ?? theme.fg("warning", "⚠ ")) + theme.fg("warning", String(blocking)));
		if (advisory) parts.push(theme.fg("muted", `ℹ ${advisory}`));
		return parts.join(" ");
	};
	const fields: string[] = [];
	if (r.status === "running") {
		if (bar.elapsed) fields.push(timer(r.elapsed));
		if (bar.round) fields.push(field(bar.short ? `R${r.round}` : `Round ${r.round}`, 3));
		if (bar.findings && r.count > 0) fields.push(findings());
	} else {
		if (bar.total) fields.push(timer(duration(r.total)));
		if (bar.runs) fields.push(field(bar.short ? `×${r.runs}` : `${r.runs} run${r.runs === 1 ? "" : "s"}`, 3));
		if (bar.cost && r.cost !== undefined) fields.push(costLabel(theme, r.cost));
		if (bar.result) {
			if (r.status === "completed" && r.outcome === "changes_required") fields.push(findings());
			else if (!bar.short || r.status === "cancelled" || r.outcome === "incomplete") {
				fields.push(theme.style(verdictLabel(r, false), { fg, bold: true }));
			}
			if (r.outcome === "clean" && r.advisoryCount) fields.push(findings());
		}
	}
	// A short clean or failed result can be just the coloured mark.
	if (!fields.length && (r.status === "running" || !bar.result)) return "";
	// Style the bubble's extra space so Pi's footer doesn't collapse it with the separator.
	const mark = theme.fg(fg, settings.statusIcon === false ? "[review]" : "\uf4af ");
	return fields.length ? mark + " " + fields.join(" ") : mark;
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
					if (key === "result") preview("After review", { status: "completed", outcome: "clean", count: 0, runs: 3, total: 135000, cost: 1.26 });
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
