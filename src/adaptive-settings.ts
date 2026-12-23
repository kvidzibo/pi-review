import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { adaptiveDefaults, type Settings } from "./schema.ts";

function points(n: number) {
	return `+${n} point${n === 1 ? "" : "s"}`;
}

export async function editAdaptive(ctx: ExtensionContext, settings: Settings,
	reviewer: { primary: string; supported: boolean }, save: (next: Settings) => void) {
	const error = await ctx.ui.custom<unknown>((tui, theme, keys, done) => {
		const border = new DynamicBorder(s => theme.fg("border", s));
		const back = keys.getKeys("tui.select.cancel").join("/");
		const muted = (s: string) => theme.fg("muted", s);
		let adaptive = settings.adaptive ?? adaptiveDefaults;
		let selected = 0;
		const rows: number[] = [];
		function adjust(delta: number) {
			const next = { ...adaptive };
			if (selected === 0) next.enabled = !adaptive.enabled;
			else if (selected === 1) next.switchAt += delta;
			else next.returnAt += delta;
			if (next.returnAt < 0 || next.returnAt >= next.switchAt || next.switchAt > 100) return;
			try { save({ ...settings, adaptive: next }); }
			catch (error) { return done(error); }
			adaptive = next;
			tui.requestRender();
		}
		return {
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (matchesKey(data, "left")) return adjust(-1);
				if (matchesKey(data, "right") || keys.matches(data, "tui.select.confirm") || matchesKey(data, "space")) return adjust(1);
				if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % 3;
				if (keys.matches(data, "tui.select.up")) selected = (selected + 2) % 3;
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type !== "click" || event.button !== "left") return;
				const index = rows.indexOf(event.y);
				if (index < 0) return;
				selected = index;
				if (!selected) adjust(1);
				else tui.requestRender();
				return { handled: true };
			},
			render(width) {
				const { enabled, switchAt, returnAt } = adaptive;
				const lines = [...border.render(width), muted("  /pi-review  ›  ") + theme.bold(theme.fg("accent", "Adaptive model"))];
				const gap = () => { if (tui.terminal.rows >= 22) lines.push(""); };
				const row = (index: number, label: string, value: string) => {
					rows[index] = lines.length;
					const active = selected === index;
					lines.push(theme.fg(active ? "accent" : "muted", (active ? "→ " : "  ") + label.padEnd(25))
						+ theme.fg(active ? "accent" : "text", value));
				};
				gap();
				row(0, "Automatic switching", enabled ? "On" : "Off");
				lines.push(muted("  Primary reviewer".padEnd(27)) + reviewer.primary,
					muted("  Conserve quota with".padEnd(27)) + "Sonnet 5.5");
				if (!reviewer.supported) lines.push(muted("  Inactive: requires a claude-bridge/claude-opus-* reviewer."));
				gap();
				lines.push(theme.bold("  Usage vs. time elapsed") + muted("   5-hour and weekly limits"));
				row(1, "Switch to Sonnet", `${points(switchAt)} or more in either window`);
				row(2, "Return to Opus", `${points(returnAt)} or less in both windows`);
				gap();
				const elapsed = switchAt <= 80 ? 20 : 0;
				lines.push(muted(elapsed ? "  Example: 1 hour into a 5-hour window, 20% of the time has elapsed."
					: "  Example: at the start of a 5-hour window, 0% of the time has elapsed."),
					`  Switch at ${elapsed + switchAt}% used. Return at ${elapsed + returnAt}% or less if weekly gap ≤ ${points(returnAt)}.`);
				gap();
				lines.push(muted("  Checked before each review. No model changes during a review."));
				gap();
				lines.push(theme.fg("dim", `  ↑↓ move · ←→ adjust · space toggle · ${back} back`), ...border.render(width));
				return lines.map(line => truncateToWidth(line, width));
			},
		};
	}, { blocked: { kind: "question", message: "Adaptive model" } });
	if (error) throw error;
}
