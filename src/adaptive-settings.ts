import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { canAdapt, defaultSavingModel } from "./adaptive.ts";
import { plain } from "./history.ts";
import { parsePin, modelName, type ModelRef } from "./models.ts";
import { adaptiveDefaults, type Settings } from "./schema.ts";

function points(n: number) {
	return `+${n} point${n === 1 ? "" : "s"}`;
}

export type AdaptiveChoice = "primary" | "savingModel";

export function sessionModel(model: ModelRef | undefined) {
	if (!model || (model.provider === "unknown" && model.id === "unknown")) return "no active model";
	return plain(modelName(model));
}

export function adaptiveModels(settings: Settings, session: ModelRef | undefined) {
	const primary = settings.model ? parsePin(settings.model) : session;
	const saving = settings.adaptive?.savingModel ?? defaultSavingModel;
	const label = (name: string) => plain(name).replace(/^claude-bridge\/claude-([a-z]+)-(\d+)(?:-(\d+))?$/,
		(_, family, major, minor) => `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? "." + minor : ""}`);
	return {
		primary: settings.model ? label(settings.model) : `session (${label(sessionModel(session))})`,
		saving: label(saving),
		supported: canAdapt(primary, saving),
	};
}

export async function editAdaptive(ctx: ExtensionContext, settings: Settings,
	pick: (ctx: ExtensionContext, choice: AdaptiveChoice, current?: string) => Promise<string | undefined>,
	save: (next: Settings) => void) {
	let selected = 0;
	const screen = () => ctx.ui.custom<AdaptiveChoice | { error: unknown } | undefined>((tui, theme, keys, done) => {
		const border = new DynamicBorder(s => theme.fg("border", s));
		const back = keys.getKeys("tui.select.cancel").join("/");
		const muted = (s: string) => theme.fg("muted", s);
		const pair = adaptiveModels(settings, ctx.model);
		const rows: number[] = [];
		function adjust(delta: number) {
			if (selected === 1) return done("primary");
			if (selected === 2) return done("savingModel");
			const next = { ...(settings.adaptive ?? adaptiveDefaults) };
			if (selected === 0) next.enabled = !next.enabled;
			else if (selected === 3) next.switchAt += delta;
			else next.returnAt += delta;
			if (next.returnAt < 0 || next.returnAt >= next.switchAt || next.switchAt > 100) return;
			settings = { ...settings, adaptive: next };
			try { save(settings); }
			catch (error) { return done({ error }); }
			tui.requestRender();
		}
		return {
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (matchesKey(data, "left")) return adjust(-1);
				if (matchesKey(data, "right") || keys.matches(data, "tui.select.confirm") || matchesKey(data, "space")) return adjust(1);
				if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % 5;
				if (keys.matches(data, "tui.select.up")) selected = (selected + 4) % 5;
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type !== "click" || event.button !== "left") return;
				const index = rows.indexOf(event.y);
				if (index < 0) return;
				selected = index;
				if (selected <= 2) adjust(1);
				else tui.requestRender();
				return { handled: true };
			},
			render(width) {
				const { enabled, switchAt, returnAt } = settings.adaptive ?? adaptiveDefaults;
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
				row(1, "Primary reviewer", pair.primary);
				row(2, "Conserve quota with", pair.saving);
				if (!pair.supported) lines.push(muted("  Inactive: choose two different Claude Bridge models."));
				gap();
				lines.push(theme.bold("  Usage vs. time elapsed") + muted("   5-hour and weekly limits"));
				row(3, "Switch to saving model", `${points(switchAt)} or more in either window`);
				row(4, "Return to primary", `${points(returnAt)} or less in both windows`);
				gap();
				const elapsed = switchAt <= 80 ? 20 : 0;
				lines.push(muted(elapsed ? "  Example: 1 hour into a 5-hour window, 20% of the time has elapsed."
					: "  Example: at the start of a 5-hour window, 0% of the time has elapsed."),
					`  Switch at ${elapsed + switchAt}% used. Return at ${elapsed + returnAt}% or less if weekly gap ≤ ${points(returnAt)}.`);
				gap();
				lines.push(muted(selected === 1 ? "  Changes the reviewer even when automatic switching is off."
					: "  Checked before each review. No model changes during a review."));
				gap();
				lines.push(theme.fg("dim", `  ↑↓ move · enter select · ←→ adjust · ${back} back`), ...border.render(width));
				return lines.map(line => truncateToWidth(line, width));
			},
		};
	}, { blocked: { kind: "question", message: "Adaptive model" } });
	for (;;) {
		const choice = await screen();
		if (!choice) return;
		if (typeof choice === "object") throw choice.error;
		const adaptive = settings.adaptive ?? adaptiveDefaults;
		const current = choice === "primary" ? settings.model : settings.adaptive?.savingModel ?? defaultSavingModel;
		const model = await pick(ctx, choice, current);
		if (model === undefined || model === (current ?? "")) continue;
		settings = choice === "primary" ? { ...settings, model: model || undefined }
			: { ...settings, adaptive: { ...adaptive, savingModel: model } };
		save(settings);
	}
}
