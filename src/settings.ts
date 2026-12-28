import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DynamicBorder, getSelectListTheme, ModelSelectorComponent, type EventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Spacer, Text, truncateToWidth, type KeybindingsManager, type SelectItem } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { adaptiveModels, editAdaptive, sessionModel, type AdaptiveChoice } from "./adaptive-settings.ts";
import { bottomBarLabel, editBottomBar } from "./bottom-bar.ts";
import { reviewCard } from "./card.ts";
import { worktree } from "./git.ts";
import { atomic, history, plain, reportPath } from "./history.ts";
import { contextRequest } from "./launch.ts";
import { modelKey, modelName, parsePin, sameModel } from "./models.ts";
import { settingsMenu, type MenuChoice, type MenuItem } from "./settings-menu.ts";
import { agentInterfaces, defaults, settingsSchema, summaryModes, thinkingLevels, type Settings } from "./schema.ts";

export function parseSettings(raw: string): Settings {
	const obj = JSON.parse(raw);
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Invalid review.json. Expected a settings object.");
	const { bashOnly, ...current } = obj;
	if (bashOnly !== undefined && typeof bashOnly !== "boolean") {
		throw new Error("Invalid review.json. Legacy bashOnly must be a boolean.");
	}
	const settings = { ...defaults, ...current };
	if (!Value.Check(settingsSchema, settings)) {
		const unknown = new Set<string>(), invalid = new Set<string>();
		for (const error of Value.Errors(settingsSchema, settings)) {
			const path = error.instancePath.split("/").slice(1);
			if (error.keyword === "additionalProperties") {
				for (const key of error.params.additionalProperties) unknown.add([...path, key].join("."));
			} else if (error.keyword !== "boolean") invalid.add(path.join(".")); // "boolean" repeats each unknown key.
		}
		const names = [["Unknown", unknown], ["Invalid", invalid]] as const;
		const bad = names.filter(([, keys]) => keys.size).map(([label, keys]) => `${label}: ${plain([...keys].join(", "))}. `).join("");
		throw new Error(`Invalid review.json. ${bad}Expected optional agentInterface (cli, tools), model and fallbackModel (provider/id), contextPreset (preset name), providerExtensions (PROVIDER=PATH strings), thinking, fallbackThinking, fullRounds (1–100), mediumLimit (0–100), highOnlyFrom (1–100), timeLimitMinutes (1–1440), taskSummary (compact, detailed, issues, off), adaptive (enabled boolean, optional savingModel claude-bridge/id, integer points 0 ≤ returnAt < switchAt ≤ 100), statusIcon (boolean), bottomBar (short, round, elapsed, findings, result, runs, total, cost as booleans).`);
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

function modelLabel(ctx: ExtensionContext, model?: string) {
	return model ? plain(model) : `session (${sessionModel(ctx.model)})`;
}

const interfaceLabels = { cli: "CLI", tools: "Direct tools" };
const reloadHint = "Use /reload or start a new session to switch interfaces.";
const summaryLabels = { compact: "Compact", detailed: "Detailed", issues: "Only when issues remain", off: "Off" };

function menuItems(ctx: ExtensionContext, settings: Settings, active: Settings["agentInterface"], preset?: string): MenuItem[] {
	const { model, fallbackModel, thinking, fallbackThinking, fullRounds, mediumLimit, highOnlyFrom, timeLimitMinutes } = settings;
	const session = `session (${ctx.thinkingLevel ?? "off"})`;
	const backup = fallbackThinking === "session" ? session : fallbackThinking ?? `reviewer (${thinking ?? ctx.thinkingLevel ?? "off"})`;
	const pair = adaptiveModels(settings, ctx.model);
	const adaptive = !settings.adaptive?.enabled ? "Off"
		: pair.supported ? `On · ${pair.primary} → ${pair.saving}` : "On · inactive";
	const models = "Models & thinking", policy = "Review policy", results = "Results & display", config = "Configuration";
	return [
		{ group: models, id: "model", label: "Reviewer model", value: modelLabel(ctx, model), thinking: thinking ?? session,
			note: "Model and thinking level", help: "Choose a model and thinking level without changing your chat model.", aliases: "primary session" },
		{ group: models, id: "adaptive", label: "Adaptive model", value: adaptive, aliases: "switch quota usage",
			note: "Switch by quota usage", help: settings.adaptive?.enabled && !pair.supported
				? "Inactive: switching needs two different Claude Bridge models." : "Switch between two Claude Bridge models based on quota usage." },
		{ group: models, id: "fallbackModel", label: "Fallback model", value: fallbackModel ? plain(fallbackModel) : "Off",
			thinking: fallbackModel ? backup : undefined, aliases: "thinking retry backup", note: "Retry on quota or service errors",
			help: "Retry once on quota or availability errors. The fallback provider receives review data." },
		...(preset === undefined ? [] : [{ group: models, id: "context", label: "Pi Context", value: plain(preset),
			note: "Reviewer preset", help: "Choose the reviewer preset. Default follows the model assignment, if any." }]),
		{ group: policy, id: "fullRounds", label: "Full review rounds", value: String(fullRounds), min: 1, max: 100, aliases: "diff passes",
			note: "Rounds covering the full diff", help: `Review the full diff for ${fullRounds} round${fullRounds === 1 ? "" : "s"}, then focus on new changes.` },
		{ group: policy, id: "mediumLimit", label: "Medium finding limit", value: String(mediumLimit), min: 0, max: 100, aliases: "severity findings",
			note: "Allowed before re-review", help: `Blocking only: review again for ${highOnlyFrom > 1 ? `${mediumLimit + 1}+ medium findings${highOnlyFrom > 2 ? ` in rounds 1–${highOnlyFrom - 1}` : " in round 1"} or ` : ""}any high or critical finding.` },
		{ group: policy, id: "highOnlyFrom", label: "High-only from round", value: String(highOnlyFrom), min: 1, max: 100, aliases: "severity critical stop",
			note: "Mediums stop counting", help: `From round ${highOnlyFrom}, only high or critical findings need another review. Mediums are still reported. Counts blocked reviews and earlier bases on the branch.` },
		{ group: policy, id: "timeLimitMinutes", label: "Time limit (minutes)", value: String(timeLimitMinutes), min: 1, max: 1440, aliases: "timeout duration",
			note: "Stops a stuck reviewer", help: `Stop a reviewer still running after ${timeLimitMinutes} minute${timeLimitMinutes === 1 ? "" : "s"}. Findings are kept and the review is incomplete.` },
		{ group: results, id: "summary", label: "Review summary", value: "View latest", aliases: "history report recap",
			note: "This worktree only", help: "Open the latest saved review in this worktree without running a new one." },
		{ group: results, id: "taskSummary", label: "After-task recap", value: summaryLabels[settings.taskSummary], aliases: "after task summary recap issues",
			note: "When Pi finishes", help: "Show a terminal recap when Pi finishes. Issues include advisories, limits and failed reviews." },
		{ group: results, id: "bottomBar", label: "Bottom bar", value: bottomBarLabel(settings), aliases: "fields format footer status cost",
			note: "Review status in the footer", help: "Choose the fields and format shown during and after a review." },
		{ group: config, id: "agentInterface", label: "Agent interface", value: interfaceLabels[settings.agentInterface],
			aliases: "cli direct tools", note: "How Pi calls review", help: settings.agentInterface === active
				? "Choose how the agent requests reviews. Manual /review is unchanged."
				: `Active: ${interfaceLabels[active]}. ${reloadHint}` },
		{ group: config, id: "json", label: "Edit raw JSON", value: "review.json", aliases: "file",
			note: "Open in Pi’s editor", help: "Open the global review.json file in Pi’s editor." },
		{ group: config, id: "reset", label: "Restore defaults", value: "Confirm…", aliases: "reset",
			note: "Confirmation required", help: "Replace review settings for all projects. You’ll be asked to confirm." },
	];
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
	// review.json splits at the first slash. Only offer identities it can round-trip.
	const bridgeOnly = key === "primary" || key === "savingModel";
	function asPin(model: PickerModel) {
		if (model.provider.includes("/") || (bridgeOnly && model.provider !== "claude-bridge")) return;
		const name = modelName(model);
		if (plain(name) === name && Value.Check(settingsSchema.properties.model, name)) return name;
	}
	// Extra rows for Pi's selector. It only reads their provider, id and name.
	const row = (provider: string, id: string, label: string) => ({ provider, id, name: label }) as PickerModel;
	const title = { model: "Reviewer model", fallbackModel: "Fallback model", primary: "Primary reviewer", savingModel: "Conserve quota with" }[key];
	// The saving model always has a concrete default, never a session or Off row.
	const unset = key === "savingModel" ? undefined : key === "fallbackModel"
		? row("review settings", "Off", "No fallback model") : row(sessionModel(ctx.model), "session", "Follow the session model");
	const pin = current ? parsePin(current) : undefined;
	const missing = pin && (!bridgeOnly || pin.provider === "claude-bridge")
		? row(plain(pin.provider), plain(pin.id), "unavailable") : undefined;
	const available = () => registry.getAvailable().filter(asPin);
	const offered = new Map(available().map(model => [modelKey(model), model]));
	const pinned = pin ? offered.get(modelKey(pin)) ?? missing : unset;
	const scoped = ctx.scopedModels.filter(({ model }) => offered.has(modelKey(model)));
	// Don't open a Bridge picker with only the session row when the scope has no Bridge models.
	if (unset && (bridgeOnly ? scoped.length : ctx.scopedModels.length)) scoped.unshift({ model: unset });
	const runtime = {
		getAvailableSnapshot() {
			const models = available();
			return [...(unset ? [unset] : []), ...models, ...(missing && !models.some(model => sameModel(model, pin)) ? [missing] : [])];
		},
		getModel(provider: string, id: string) {
			const model = registry.find(provider, id);
			return model && asPin(model) ? model : undefined;
		},
		getError: () => registry.getError(),
		refresh: (options: Parameters<typeof registry.refresh>[0]) => registry.refresh(options),
	} as unknown as SelectorArgs[2];
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const selector = new ModelSelectorComponent(tui, pinned, runtime, scoped,
			model => done(model === unset ? "" : model === missing ? current : asPin(model)), () => done(undefined),
			undefined, undefined, unset);
		// Pi opens on the scoped list. Show all when the saved model would be hidden. Its setter is private, and Tab can be rebound.
		if (pin && !scoped.some(({ model }) => sameModel(model, pin))) {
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
	const title = `${fallback ? "Fallback" : "Reviewer"} thinking · ${modelLabel(ctx, model)}`;
	return pickOption(ctx, options, current ?? "", title, "Pi adjusts the level to what this model supports.");
}

function pickOption(ctx: ExtensionContext, options: SelectItem[], current: string, title: string, hint: string) {
	for (const item of options) item.label = (item.value === current ? "✓ " : "  ") + item.label;
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const list = new SelectList(options, 10, getSelectListTheme(), { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 36 });
		list.setSelectedIndex(Math.max(0, options.findIndex(item => item.value === current)));
		list.onSelect = item => done(item.value);
		list.onCancel = () => done(undefined);
		const view = new class extends Container {
			capturesViewportInput = true;
			handleInput(data: string) { list.handleInput(data); tui.requestRender(); }
		}();
		view.addChild(new DynamicBorder(s => theme.fg("border", s)));
		view.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		view.addChild(new Spacer(1));
		view.addChild(new Text(theme.fg("muted", hint), 0, 0));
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
		const card = reviewCard({ ...run, round: runs.length, report: run.reportFailed ? "" : reportPath(dir) }, theme, {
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
	if (key === "agentInterface" || key === "taskSummary") {
		const select = async <T extends string>(title: string, modes: readonly T[], labels: Record<T, string>) => {
			const options = modes.map(mode => (mode === settings[key] ? "✓ " : "  ") + labels[mode]);
			const choice = await ctx.ui.select(title, options);
			return choice && modes[options.indexOf(choice)];
		};
		const value = key === "agentInterface"
			? await select(`Agent interface · ${reloadHint}`, agentInterfaces, interfaceLabels)
			: await select("Review summary after Pi finishes", summaryModes, summaryLabels);
		return value && value !== settings[key] ? { ...settings, [key]: value } : undefined;
	}
	if (key === "json") {
		const edited = await ctx.ui.editor("Review settings · review.json", raw);
		return edited === undefined ? undefined : parseSettings(edited);
	}
	if (key === "reset") {
		const summary = `Use the CLI agent interface, reset the Pi Context preset to Default and clear provider extension mappings. Use session settings, turn off adaptive switching and the fallback model, and use ${defaults.fullRounds} full rounds, a limit of ${defaults.mediumLimit} blocking medium findings before round ${defaults.highOnlyFrom}, only high or critical findings from then on, a ${defaults.timeLimitMinutes}-minute time limit, compact task summaries and all bottom bar fields in full format.`;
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
}

export async function openSettings(ctx: ExtensionContext, path: string, onSave?: (settings: Settings) => void, events?: EventBus,
	active = defaults.agentInterface) {
	const report = (error: unknown) => ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
	let names: string[] | undefined;
	try {
		let previous: MenuChoice | undefined, saved: string | undefined;
		for (;;) {
			const original = rawSettings(path);
			const raw = original ?? JSON.stringify(defaults, null, 2);
			let settings: Settings | undefined;
			try { settings = parseSettings(raw); }
			catch (error) { report(error); }
			// RPC clients and invalid files must still be able to use the raw editor.
			const menuSettings = ctx.mode === "tui" ? settings : undefined;
			if (menuSettings && !previous) {
				try { names = await contextRequest<string[]>(events, "pi-context:presets-v1", {}); }
				catch (error) { report(error); names = []; }
			}
			const current = menuSettings?.contextPreset ?? "Default";
			previous = menuSettings ? await settingsMenu(ctx, menuItems(ctx, menuSettings, active, names?.length ? current : undefined), previous, saved) : { id: "json", query: "" };
			if (!previous) return;
			const key = previous.id;
			saved = undefined;
			let snapshot = original;
			const save = (next: Settings) => {
				snapshot = saveSettings(path, snapshot, next);
				onSave?.(next);
				if (next.agentInterface !== active && next.agentInterface !== settings?.agentInterface) ctx.ui.notify(reloadHint);
			};
			if (key === "context" && settings && names) {
				const options = names.map(value => ({ value, label: plain(value) }));
				const contextPreset = await pickOption(ctx, options, current, "Pi Context · Reviewer preset", "Default follows the model assignment, if any.");
				if (contextPreset !== undefined) save({ ...settings, contextPreset });
			} else if (previous.number !== undefined && settings) {
				save({ ...settings, [key]: previous.number });
			} else if (key === "adaptive" && settings) {
				await editAdaptive(ctx, settings, pickModel, save);
			} else if (key === "bottomBar" && settings) {
				await editBottomBar(ctx, settings, save);
			} else {
				const next = await change(ctx, key, settings ?? defaults, raw);
				if (next) save(next);
			}
			if (snapshot !== original) {
				if (menuSettings) saved = key === "reset" ? "✓ Defaults restored" : "✓ Saved";
				else ctx.ui.notify(`Saved ${path}`);
			}
			if (ctx.mode !== "tui" || !settings) return;
		}
	} catch (error) { report(error); }
}
