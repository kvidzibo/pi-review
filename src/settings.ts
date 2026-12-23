import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DynamicBorder, ExtensionInputComponent, getSelectListTheme, getSettingsListTheme, ModelSelectorComponent, type EventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, SettingsList, Spacer, Text, truncateToWidth, type KeybindingsManager, type SelectItem } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { adaptiveModels, editAdaptive, type AdaptiveChoice } from "./adaptive-settings.ts";
import { editBottomBar } from "./bottom-bar.ts";
import { reviewCard } from "./card.ts";
import { worktree } from "./git.ts";
import { atomic, history, plain, reportPath } from "./history.ts";
import { contextRequest } from "./launch.ts";
import { defaults, settingsSchema, summaryModes, thinkingLevels, type Settings } from "./schema.ts";

export function parseSettings(raw: string): Settings {
	const obj = JSON.parse(raw);
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Invalid review.json. Expected a settings object.");
	const { bashOnly, ...current } = obj;
	if (bashOnly !== undefined && typeof bashOnly !== "boolean") {
		throw new Error("Invalid review.json. Legacy bashOnly must be a boolean.");
	}
	const settings = { ...defaults, ...current };
	if (!Value.Check(settingsSchema, settings)) {
		throw new Error("Invalid review.json. Expected optional model and fallbackModel (provider/id), providerExtensions (PROVIDER=PATH strings), thinking, fallbackThinking, fullRounds (1–100), mediumLimit (0–100), taskSummary (compact, detailed, issues, off), adaptive (enabled boolean, optional savingModel claude-bridge/id, integer points 0 ≤ returnAt < switchAt ≤ 100), statusIcon (boolean), bottomBar (short, round, elapsed, findings, result, runs, total as booleans).");
	}
	return settings;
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
		return content;
	} finally { rmdirSync(lock); }
}

const blocked = { blocked: { kind: "question", message: "Review settings" } } as const;
function sessionModel(ctx: ExtensionContext) {
	const model = ctx.model;
	if (!model || (model.provider === "unknown" && model.id === "unknown")) return "no active model";
	return plain(`${model.provider}/${model.id}`);
}

function modelLabel(ctx: ExtensionContext, model?: string) {
	return model ? plain(model) : `session (${sessionModel(ctx)})`;
}

const summaryLabels = { compact: "Compact", detailed: "Detailed", issues: "Only when issues remain", off: "Off" };

function menu(ctx: ExtensionContext, settings: Settings, selected: string, preset?: string) {
	const { model, fallbackModel, thinking, fallbackThinking, fullRounds, mediumLimit } = settings;
	const session = `session (${ctx.thinkingLevel ?? "off"})`;
	const backupLevel = fallbackThinking === "session" ? session : fallbackThinking ?? `reviewer (${thinking ?? ctx.thinkingLevel ?? "off"})`;
	// Single-value rows act as buttons: open the dialog before changing the stored value.
	const row = (id: string, label: string, currentValue: string, description: string) =>
		({ id, label, currentValue, description, values: [currentValue] });
	const pair = adaptiveModels(settings, sessionModel(ctx));
	const adaptive = !settings.adaptive?.enabled ? "Off"
		: pair.supported ? `On · ${pair.primary} → ${pair.saving}` : "On · inactive";
	const items = [
		row("model", "Reviewer model & thinking", `${modelLabel(ctx, model)} · ${thinking ?? session}`, "Choose the reviewer model, then its thinking level."),
		row("adaptive", "Adaptive model", adaptive, "Choose two Claude Bridge models and set when to switch based on quota usage."),
		row("fallbackModel", "Fallback model & thinking", fallbackModel ? `${plain(fallbackModel)} · ${backupLevel}` : "Off",
			"Restart once with this model on quota or availability errors. Its provider receives review data."),
		...(preset === undefined ? [] : [row("context", "Pi Context", plain(preset),
			"Choose the reviewer preset. Default follows the model assignment, if any.")]),
		row("fullRounds", "Full review rounds", String(fullRounds), "Review the full diff for this many rounds, then focus on new changes."),
		row("mediumLimit", "Medium finding limit", String(mediumLimit), `Require another review for ${mediumLimit + 1}+ medium findings or any high or critical finding.`),
		row("summary", "Review summary", "latest", "View the latest saved review in this worktree without running another review."),
		row("taskSummary", "After task", summaryLabels[settings.taskSummary], "Show a terminal-only recap of review rounds after Pi finishes. Issues include limits and failed reviews."),
		row("bottomBar", "Bottom bar", "Fields & format…", "Choose what appears during a review and after it finishes."),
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

type SelectorArgs = ConstructorParameters<typeof ModelSelectorComponent>;
type PickerModel = NonNullable<SelectorArgs[1]>;

function hintLine(keys: KeybindingsManager) {
	return `  ${keys.getKeys("tui.select.confirm").join("/")} to select · ${keys.getKeys("tui.select.cancel").join("/")} to go back`;
}

function pickModel(ctx: ExtensionContext, key: "model" | "fallbackModel" | AdaptiveChoice, current?: string) {
	const registry = ctx.modelRegistry;
	const name = ({ provider, id }: PickerModel) => `${provider}/${id}`;
	// review.json splits at the first slash. Only offer identities it can round-trip.
	const bridgeOnly = key === "primary" || key === "savingModel";
	const savable = (model: PickerModel) => (!bridgeOnly || model.provider === "claude-bridge") &&
		!model.provider.includes("/") && plain(name(model)) === name(model) && Value.Check(settingsSchema.properties.model, name(model));
	// Extra rows for Pi's selector. It only reads their provider, id and name.
	const row = (provider: string, id: string, label: string) => ({ provider, id, name: label }) as PickerModel;
	const title = { model: "Reviewer model", fallbackModel: "Fallback model", primary: "Primary reviewer", savingModel: "Conserve quota with" }[key];
	// The saving model always has a concrete default, never a session or Off row.
	const unset = key === "savingModel" ? undefined : key === "fallbackModel"
		? row("review settings", "Off", "No fallback model") : row(sessionModel(ctx), "session", "Follow the session model");
	const slash = current?.indexOf("/") ?? -1;
	const missing = current && (!bridgeOnly || current.startsWith("claude-bridge/"))
		? row(plain(current.slice(0, slash)), plain(current.slice(slash + 1)), "unavailable") : undefined;
	const available = () => registry.getAvailable().filter(savable);
	const pinned = current ? available().find(model => name(model) === current) ?? missing : unset;
	const offered = new Set(available().map(name));
	const scoped = ctx.scopedModels.filter(({ model }) => offered.has(name(model)));
	// Don't open a Bridge picker with only the session row when the scope has no Bridge models.
	if (unset && (bridgeOnly ? scoped.length : ctx.scopedModels.length)) scoped.unshift({ model: unset });
	const runtime = {
		getAvailableSnapshot() {
			const models = available();
			return [...(unset ? [unset] : []), ...models, ...(missing && !models.some(model => name(model) === current) ? [missing] : [])];
		},
		getModel(provider: string, id: string) {
			const model = registry.find(provider, id);
			return model && savable(model) ? model : undefined;
		},
		getError: () => registry.getError(),
		refresh: (options: Parameters<typeof registry.refresh>[0]) => registry.refresh(options),
	} as unknown as SelectorArgs[2];
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const selector = new ModelSelectorComponent(tui, pinned, runtime, scoped,
			model => done(model === unset ? "" : model === missing ? current : name(model)), () => done(undefined),
			undefined, undefined, unset);
		// Pi opens on the scoped list. Show all when the saved model would be hidden. Its setter is private, and Tab can be rebound.
		if (current && !scoped.some(({ model }) => name(model) === current)) {
			(selector as unknown as { setScope?(scope: "all"): void }).setScope?.("all");
		}
		selector.children.splice(1, 0, new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		selector.children.splice(-1, 0, new Text(theme.fg("dim", hintLine(keys)), 0, 0));
		return selector;
	}, blocked);
}

function pickThinking(ctx: ExtensionContext, settings: Settings, model: string, fallback: boolean) {
	const current = fallback ? settings.fallbackThinking : settings.thinking;
	const session = ctx.thinkingLevel ?? "off";
	const options: SelectItem[] = [];
	if (fallback) options.push({ value: "", label: "reviewer", description: `Follow the reviewer setting · ${settings.thinking ?? session}` });
	options.push({ value: fallback ? "session" : "", label: "session", description: `Follow the active level · ${session}` });
	for (const level of thinkingLevels) options.push({ value: level, label: level, description: thinkingDescriptions[level] });
	for (const item of options) item.label = (item.value === (current ?? "") ? "✓ " : "  ") + item.label;
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const list = new SelectList(options, 10, getSelectListTheme(), { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 36 });
		list.setSelectedIndex(options.findIndex(item => item.value === (current ?? "")));
		list.onSelect = item => done(item.value);
		list.onCancel = () => done(undefined);
		const view = new class extends Container {
			capturesViewportInput = true;
			handleInput(data: string) { list.handleInput(data); tui.requestRender(); }
		}();
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		const title = `${fallback ? "Fallback" : "Reviewer"} thinking · ${modelLabel(ctx, model)}`;
		view.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		view.addChild(new Spacer(1));
		view.addChild(new Text(theme.fg("muted", "Pi adjusts the level to what this model supports."), 0, 0));
		view.addChild(new Spacer(1));
		view.addChild(list);
		view.addChild(new Spacer(1));
		view.addChild(new Text(theme.fg("dim", hintLine(keys)), 0, 0));
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		return view;
	}, blocked);
}

async function showSummary(ctx: ExtensionContext) {
	const tree = await worktree(ctx.cwd).catch(() => undefined);
	if (!tree) return ctx.ui.notify("Could not find a Git worktree. Open /pi-review in the reviewed repository.", "warning");
	const { dir } = tree;
	let runs;
	try { runs = history(dir); }
	catch { return ctx.ui.notify(`Could not read review history. Check ${plain(join(dir, "history.json"))}.`, "error"); }
	// A live review checkpoints a failed run until it finishes.
	if (existsSync(join(dir, ".lock"))) return ctx.ui.notify("Review in progress or stale lock. Try again when the review finishes.", "warning");
	const run = runs.at(-1);
	if (!run) return ctx.ui.notify("No reviews in this worktree. Run /review first.");

	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		const card = reviewCard({ ...run, round: runs.length, report: reportPath(dir) }, theme, {
			expanded: true, saved: true, outputPad: 1, key: "", durationMs: run.durationMs,
		});
		const back = `${keys.getKeys("tui.select.cancel").join("/")} to go back`;
		let top = 0;
		const page = () => Math.max(1, tui.terminal.rows - 6);
		return {
			capturesViewportInput: true,
			invalidate: () => card.invalidate(),
			render(width) {
				const lines = card.render(width);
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
	}, { blocked: { kind: "question", message: "Review summary" } });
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
	if (key === "json") {
		const edited = await ctx.ui.editor("Review settings · review.json", raw);
		return edited === undefined ? undefined : parseSettings(edited);
	}
	if (key === "reset") {
		const summary = `Use session settings, turn off adaptive switching and the fallback model, and use ${defaults.fullRounds} full rounds, a limit of ${defaults.mediumLimit} medium findings, compact task summaries and all bottom bar fields in full format.`;
		const choice = await ctx.ui.select(`Restore review defaults for all projects?\n${summary}`, ["Keep current settings", "Restore defaults"]);
		return choice === "Restore defaults" ? defaults : undefined;
	}
	if (key === "model" || key === "fallbackModel") {
		const model = await pickModel(ctx, key, settings[key]);
		if (model === undefined) return;
		const fallback = key === "fallbackModel";
		if (fallback && !model) return { ...settings, fallbackModel: undefined, fallbackThinking: undefined };
		const level = await pickThinking(ctx, settings, model, fallback);
		if (level === undefined) return;
		return { ...settings, [key]: model || undefined, [fallback ? "fallbackThinking" : "thinking"]: level || undefined };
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

export async function openSettings(ctx: ExtensionContext, path: string, onSave?: (settings: Settings) => void, events?: EventBus) {
	const report = (error: unknown) => ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
	let preset: string | undefined;
	async function assignment(edit: boolean) {
		try { preset = await contextRequest<string>(events, "pi-context:assignment-v1", { ctx, edit }); }
		catch (error) { report(error); }
	}
	try {
		let selected: string | undefined;
		for (;;) {
			const original = rawSettings(path);
			const raw = original ?? JSON.stringify(defaults, null, 2);
			let settings: Settings | undefined;
			try { settings = parseSettings(raw); }
			catch (error) { report(error); }
			// RPC clients and invalid files must still be able to use the raw editor.
			const menuSettings = ctx.mode === "tui" ? settings : undefined;
			if (menuSettings && !selected) await assignment(false);
			const key = menuSettings ? await menu(ctx, menuSettings, selected ?? "model", preset) : "json";
			if (!key) return;
			selected = key;
			if (key === "context") {
				await assignment(true);
				continue;
			}
			let snapshot = original;
			const save = (next: Settings) => {
				snapshot = saveSettings(path, snapshot, next);
				onSave?.(next);
			};
			if (key === "adaptive" && settings) {
				await editAdaptive(ctx, settings, sessionModel(ctx), pickModel, save);
			} else if (key === "bottomBar" && settings) {
				await editBottomBar(ctx, settings, save);
			} else {
				const next = await change(ctx, key, settings ?? defaults, raw);
				if (next) save(next);
			}
			if (snapshot !== original) ctx.ui.notify(`Saved ${path}`);
			if (ctx.mode !== "tui" || !settings) return;
		}
	} catch (error) { report(error); }
}
