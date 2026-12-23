import { DynamicBorder, type ExtensionContext, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { duration, findingCount, verdictColor, verdictLabel } from "./card.ts";
import type { Progress, Result, Settings } from "./schema.ts";

export type BarSettings = Pick<Settings, "bottomBar" | "statusIcon">;
type BarState = Pick<Progress, "status" | "round" | "elapsed" | "count">
	| (Pick<Result, "status" | "outcome"> & { count: number; runs: number; total: number });

const defaults = { short: false, round: true, elapsed: true, findings: true, result: true, runs: true, total: true };

// Live progress already carries duration() text. Keep sub-minute times as-is.
function clock(time: string) {
	return time.replace(/^(?:(\d+)h )?(?:(\d+)m )?(\d+)s$/, (_, h, m, s) => {
		if (h) return `${h}:${(m ?? "0").padStart(2, "0")}:${s.padStart(2, "0")}`;
		return m ? `${m}:${s.padStart(2, "0")}` : time;
	});
}

export function statusLine(theme: Theme, settings: BarSettings, r: BarState,
	icon?: (color: ThemeColor, glyph: "✔" | "✖" | "⚠") => string | undefined,
	onTime?: (text: string) => void) {
	const bar = { ...defaults, ...settings.bottomBar };
	const fg = r.status === "running" ? "accent" : r.status === "cancelled" ? "muted" : verdictColor(r);
	const muted = (s: string) => theme.fg("muted", s);
	const timer = (value: string) => {
		const text = bar.short ? clock(value) : value;
		onTime?.(text);
		return muted(text);
	};
	const findings = (color: ThemeColor) => {
		const image = bar.short && icon?.(color, "⚠");
		if (image) return image + theme.fg(color, String(r.count));
		return theme.fg(color, bar.short ? `⚠ ${r.count}` : findingCount(r.count));
	};
	const fields: string[] = [];
	let compactIcon = "";
	if (r.status === "running") {
		if (bar.round) fields.push(theme.fg(fg, bar.short ? `R${r.round}` : `Round ${r.round}`));
		if (bar.elapsed) fields.push(timer(r.elapsed));
		if (bar.findings) fields.push(findings(r.count ? "warning" : "muted"));
	} else {
		if (bar.result) {
			if (r.status === "completed" && r.outcome === "changes_required") fields.push(findings(fg));
			else {
				let label = verdictLabel(r, "✔", "✖");
				if (bar.short && r.status === "completed" && r.outcome === "clean") label = "✔";
				if (bar.short && r.status === "failed") label = "✖";
				// A two-cell image borrows the space before the label or first separator.
				// A standalone short verdict has no spare cell: keep its text glyph.
				const glyph = label[0];
				const room = label.length > 1 || bar.runs || bar.total;
				const image = room && (glyph === "✔" || glyph === "✖") && icon?.(fg, glyph);
				if (image && label.length === 1) compactIcon = image + muted("· ");
				else if (image) fields.push(image + theme.style(label.slice(2), { fg, bold: true }));
				else fields.push(theme.style(label, { fg, bold: true }));
			}
		}
		if (bar.runs) fields.push(theme.fg("text", bar.short ? `×${r.runs}` : `${r.runs} run${r.runs === 1 ? "" : "s"}`));
		if (bar.total) fields.push(timer(duration(r.total)));
	}
	if (!fields.length) return "";
	// Style the bubble's extra space so Pi's footer doesn't collapse it with the separator.
	const mark = theme.fg(fg, settings.statusIcon === false ? "[review]" : "\uf4af ");
	return mark + " " + compactIcon + fields.join(muted(" · "));
}

const switches = [
	["short", "Short format"], ["round", "Round"], ["elapsed", "Elapsed time"], ["findings", "Finding count"],
	["result", "Result"], ["runs", "Run count"], ["total", "Total time"],
] as const;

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
					if (key === "result") preview("After review", { status: "completed", outcome: "clean", count: 0, runs: 3, total: 135000 });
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
