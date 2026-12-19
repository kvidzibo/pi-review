import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DynamicBorder, ExtensionInputComponent, getSelectListTheme, getSettingsListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, Input, SelectList, SettingsList, Spacer, Text, truncateToWidth, type SelectItem } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { reviewCard, type ReviewDisplay } from "./card.ts";
import { worktree } from "./git.ts";
import { atomic, history, plain, reportPath } from "./history.ts";
import { defaults, settingsSchema, summaryModes, thinkingLevels, type Settings } from "./schema.ts";

export function parseSettings(raw: string): Settings {
	const obj = JSON.parse(raw);
	if (!obj || typeof obj !== "object" || Array.isArray(obj) || !Value.Check(settingsSchema, { ...defaults, ...obj })) {
		throw new Error("Invalid review.json. Expected optional model (provider/id), thinking, fullRounds (1–100), mediumLimit (0–100), taskSummary (compact, detailed, issues, off), statusIcon (boolean), bashOnly (boolean).");
	}
	return { ...defaults, ...obj };
}

function rawSettings(path: string) {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}
export function readSettings(path: string) {
	return parseSettings(rawSettings(path) ?? "{}");
}

// Serialize the snapshot check and rename across Pi sessions, not the user interaction.
function saveSettings(path: string, original: string | undefined, settings: Settings) {
	const content = JSON.stringify(settings, null, 2) + "\n";
	parseSettings(content);
	const lock = `${path}.lock`;
	try { mkdirSync(lock, { mode: 0o700 }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Settings save in progress or stale lock: ${lock}`);
		throw error;
	}
	try {
		if (rawSettings(path) !== original) throw new Error("review.json changed while editing. Reopen /pi-review to try again.");
		atomic(path, content);
	} finally { rmdirSync(lock); }
}

const blocked = { blocked: { kind: "question", message: "Review settings" } } as const;
function sessionModel(ctx: ExtensionContext) {
	const model = ctx.model;
	if (!model || (model.provider === "unknown" && model.id === "unknown")) return "no active model";
	return plain(`${model.provider}/${model.id}`);
}

const summaryLabels = { compact: "Compact", detailed: "Detailed", issues: "Only when issues remain", off: "Off" };

function menu(ctx: ExtensionContext, settings: Settings, selected: string) {
	const { model, thinking, fullRounds, mediumLimit } = settings;
	// Single-value rows act as buttons: open the dialog before changing the stored value.
	const row = (id: string, label: string, currentValue: string, description: string) =>
		({ id, label, currentValue, description, values: [currentValue] });
	const items = [
		row("model", "Reviewer model", model ? plain(model) : `session (${sessionModel(ctx)})`, "Use the session model or choose a different model for reviews."),
		row("thinking", "Thinking level", thinking ?? `session (${ctx.thinkingLevel ?? "off"})`, "Follow the session or set a thinking level just for reviews."),
		row("fullRounds", "Full review rounds", String(fullRounds), "Review the full diff for this many rounds, then focus on new changes."),
		row("mediumLimit", "Medium finding limit", String(mediumLimit), `Require another review for ${mediumLimit + 1}+ medium findings or any high or critical finding.`),
		row("summary", "Review summary", "latest", "View the latest saved review in this worktree without running another review."),
		row("taskSummary", "After task", summaryLabels[settings.taskSummary], "Show a terminal-only recap of review rounds after Pi finishes. Issues include limits and failed reviews."),
		row("bashOnly", "Bash only", settings.bashOnly ? "On" : "Off", "Give the reviewer only Pi’s Bash tool. No sandbox. Requires the review tool, not /review."),
		row("json", "Edit raw JSON", "review.json", "Open the global review settings in Pi’s editor."),
		row("reset", "Restore defaults", "confirm…", "Reset all review settings for every project."),
	];
	return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
		const list = new SettingsList(items, items.length, getSettingsListTheme(), done, () => done(undefined), { enableSearch: true });
		list.selectItem(selected);
		const view = new class extends Container {
			capturesViewportInput = true;
			handleInput(data: string) { list.handleInput(data); tui.requestRender(); }
		}();
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		view.addChild(list);
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		return view;
	}, blocked);
}

const thinkingDescriptions = {
	off: "No reasoning", minimal: "Very brief reasoning", low: "Light reasoning", medium: "Moderate reasoning",
	high: "Deep reasoning", xhigh: "Extra-high reasoning", max: "Maximum reasoning",
};

function pick(ctx: ExtensionContext, key: "model" | "thinking", current?: string) {
	const model = key === "model";
	// review.json splits at the first slash. Only offer identities it can round-trip.
	const registered = model ? ctx.modelRegistry.getAvailable() : [];
	const available = registered.filter(({ provider, id }) => {
		const value = `${provider}/${id}`;
		return !provider.includes("/") && plain(value) === value && Value.Check(settingsSchema.properties.model, value);
	});
	let help = "Pi adjusts the level to what the reviewer model supports.";
	if (model) {
		if (!registered.length) help = "No models available. Use /login to configure a provider.";
		else if (!available.length) help = "No available model can be saved as provider/id. Use the session model.";
		else help = "Choose a model for reviews without changing the current session.";
	}
	const options: SelectItem[] = [{ value: "", label: "session", description: model ? sessionModel(ctx) : `Follow the active level · ${ctx.thinkingLevel ?? "off"}` }];
	if (model) {
		for (const { provider, id } of available) {
			options.push({ value: `${provider}/${id}`, label: id, description: provider });
		}
		if (current && !options.some(item => item.value === current)) {
			options.push({ value: current, label: plain(current), description: "unavailable" });
		}
	} else {
		for (const level of thinkingLevels) options.push({ value: level, label: level, description: thinkingDescriptions[level] });
	}
	for (const item of options) item.label = (item.value === (current ?? "") ? "✓ " : "  ") + item.label;
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const search = new Input();
		const choices = new Container();
		const detail = new Text("", 0, 0);
		function filter(query: string) {
			const matches = query ? fuzzyFilter(options, query, item => item.value || "session") : options;
			const list = new SelectList(matches, 10, { ...getSelectListTheme(), noMatch: () => theme.fg("muted", "  No matches") },
				{ minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 36 });
			if (!query) list.setSelectedIndex(matches.findIndex(item => item.value === (current ?? "")));
			list.onSelect = item => done(item.value);
			list.onCancel = () => done(undefined);
			choices.clear();
			choices.addChild(list);
			return list;
		}
		let list = filter("");
		const view = new class extends Container {
			capturesViewportInput = true;
			get focused() { return search.focused; }
			set focused(value: boolean) { search.focused = value; }
			handleInput(data: string) {
				if (!model || keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down") ||
					keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown") ||
					keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.select.cancel")) {
					list.handleInput(data);
				} else {
					const before = search.getValue();
					search.handleInput(data);
					if (before !== search.getValue()) list = filter(search.getValue());
				}
				tui.requestRender();
			}
			render(width: number) {
				const value = list.getSelectedItem()?.value;
				detail.setText(theme.fg("muted", value && available.length ? plain(value) : help));
				return super.render(width);
			}
		}();
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		view.addChild(new Text(theme.bold(theme.fg("accent", model ? "Reviewer model" : "Thinking level")), 0, 0));
		view.addChild(new Spacer(1));
		view.addChild(detail);
		if (model) { view.addChild(new Spacer(1)); view.addChild(search); }
		view.addChild(new Spacer(1));
		view.addChild(choices);
		view.addChild(new Spacer(1));
		const hint = `${keys.getKeys("tui.select.confirm").join("/")} to select · ${keys.getKeys("tui.select.cancel").join("/")} to go back`;
		view.addChild(new Text(theme.fg("dim", `  ${model ? "Type to filter · " : ""}${hint}`), 0, 0));
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		return view;
	}, blocked);
}

async function showSummary(ctx: ExtensionContext) {
	const tree = await worktree(ctx.cwd).catch(() => undefined);
	if (!tree) return ctx.ui.notify("Could not find a Git worktree. Open /pi-review in the reviewed repository.", "warning");
	const { dir } = tree;
	let run;
	try { run = history(dir).at(-1); }
	catch { return ctx.ui.notify(`Could not read review history. Check ${plain(join(dir, "history.json"))}.`, "error"); }
	// A live review checkpoints a failed run until it finishes.
	if (existsSync(join(dir, ".lock"))) return ctx.ui.notify("Review in progress or stale lock. Try again when the review finishes.", "warning");
	if (!run) return ctx.ui.notify("No reviews in this worktree. Run /review first.");

	await showReview(ctx, { result: { ...run, report: reportPath(dir) }, durationMs: run.durationMs });
}

export async function showReview(ctx: ExtensionContext, view: { result: ReviewDisplay; durationMs?: number; cwd?: string }, overlay = false) {
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let cached: { result: ReviewDisplay; card: ReturnType<typeof reviewCard> } | undefined;
		const back = `${keys.getKeys("tui.select.cancel").join("/")} to go back`;
		let top = 0;
		const page = () => Math.max(1, tui.terminal.rows - 6);
		return {
			capturesViewportInput: true,
			invalidate: () => { cached = undefined; },
			render(width) {
				const { result, cwd, durationMs } = view;
				if (cached?.result !== result) {
					cached = { result, card: reviewCard(result, theme, {
						expanded: true, saved: result.status !== "running", outputPad: 1, key: "", durationMs, cwd,
					}) };
				}
				const lines = cached.card.render(width);
				const height = page();
				top = Math.max(0, Math.min(top, lines.length - height));
				const hint = lines.length > height ? `${top + 1}–${top + height}/${lines.length} · ↑↓ scroll · ${back}` : back;
				return [...lines.slice(top, top + height), truncateToWidth(theme.fg("dim", hint), width)];
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return done();
				if (keys.matches(data, "tui.select.up")) top--;
				else if (keys.matches(data, "tui.select.down")) top++;
				else if (keys.matches(data, "tui.select.pageUp")) top -= page();
				else if (keys.matches(data, "tui.select.pageDown")) top += page();
				else return;
				tui.requestRender();
			},
		};
	}, overlay ? { overlay: true, overlayOptions: { width: "96%" } } : { blocked: { kind: "question", message: "Review summary" } });
}

async function change(ctx: ExtensionContext, key: string, settings: Settings, raw: string): Promise<Settings | undefined> {
	if (key === "summary") {
		await showSummary(ctx);
		return;
	}
	if (key === "taskSummary") {
		const options = summaryModes.map(mode => (mode === settings.taskSummary ? "✓ " : "  ") + summaryLabels[mode]);
		const choice = await ctx.ui.select("Review summary after Pi finishes", options);
		const taskSummary = choice && summaryModes[options.indexOf(choice)];
		return taskSummary && taskSummary !== settings.taskSummary ? { ...settings, taskSummary } : undefined;
	}
	if (key === "bashOnly") {
		if (!settings.bashOnly) {
			const choice = await ctx.ui.select("Enable Bash only for all projects?\nThe reviewer can modify files, read secrets and use the network. Manual /review cannot run in this mode.",
				["Keep off", "Enable Bash only"]);
			if (choice !== "Enable Bash only") return;
		}
		return { ...settings, bashOnly: !settings.bashOnly };
	}
	if (key === "json") {
		const edited = await ctx.ui.editor("Review settings · review.json", raw);
		return edited === undefined ? undefined : parseSettings(edited);
	}
	if (key === "reset") {
		const summary = `Use session settings, turn off Bash only, and use ${defaults.fullRounds} full rounds, a limit of ${defaults.mediumLimit} medium findings and compact task summaries.`;
		const choice = await ctx.ui.select(`Restore review defaults for all projects?\n${summary}`, ["Keep current settings", "Restore defaults"]);
		return choice === "Restore defaults" ? defaults : undefined;
	}
	if (key === "model" || key === "thinking") {
		const value = await pick(ctx, key, settings[key]);
		return value === undefined ? undefined : { ...settings, [key]: value || undefined };
	}
	if (key === "fullRounds" || key === "mediumLimit") {
		const rounds = key === "fullRounds";
		const title = rounds ? "Full review rounds" : "Medium finding limit";
		const min = rounds ? 1 : 0;
		const value = await ctx.ui.custom<string | undefined>((_tui, _theme, _keys, done) =>
			new ExtensionInputComponent(title, undefined, done, () => done(undefined), {
				initialValue: String(settings[key]), description: `Enter ${min}–100. ` + (rounds ? "After this many full rounds, focus on new changes."
					: "More medium findings than this require another review."),
			}), blocked);
		if (value === undefined) return;
		if (!/^\d+$/.test(value.trim()) || Number(value) < min || Number(value) > 100) {
			ctx.ui.notify(`${title}: enter a whole number from ${min} to 100.`, "error");
			return;
		}
		return { ...settings, [key]: Number(value) };
	}
}

export async function openSettings(ctx: ExtensionContext, path: string) {
	const report = (error: unknown) => ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
	try {
		let selected = "model";
		for (;;) {
			const original = rawSettings(path);
			const raw = original ?? JSON.stringify(defaults, null, 2);
			let settings: Settings | undefined;
			try { settings = parseSettings(raw); }
			catch (error) { report(error); }
			// RPC clients and invalid files must still be able to use the raw editor.
			const key = ctx.mode === "tui" && settings ? await menu(ctx, settings, selected) : "json";
			if (!key) return;
			selected = key;
			const next = await change(ctx, key, settings ?? defaults, raw);
			if (next) {
				saveSettings(path, original, next);
				ctx.ui.notify(`Saved ${path}`);
			}
			if (ctx.mode !== "tui" || !settings) return;
		}
	} catch (error) { report(error); }
}
