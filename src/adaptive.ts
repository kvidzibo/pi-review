import type { ProviderResponse } from "@earendil-works/pi-ai";
import type { Settings } from "./schema.ts";

export const defaultSavingModel = "claude-bridge/claude-sonnet-5-6";
const bridgeModel = /^claude-bridge\/\S+$/;

export function canAdapt(primary: string, savingModel = defaultSavingModel): boolean {
	return primary !== savingModel && bridgeModel.test(primary) && bridgeModel.test(savingModel);
}

const windows = Object.entries({ "5h": 5 * 3600, "7d": 7 * 24 * 3600 });
const freshness = 30 * 60; // seconds
const now = () => Math.floor(Date.now() / 1000);

// One in-memory snapshot per Pi session. Bridge events can arrive a turn late
// or omit a window; never combine a utilization with another event's reset.
export class AdaptiveReviewer {
	private readings = new Map<string, { used: number; reset: number; seen: number }>();
	private saving = false;

	observe({ headers }: Pick<ProviderResponse, "headers">, time = now()) {
		for (const [key, duration] of windows) {
			const prefix = `anthropic-ratelimit-unified-${key}-`;
			const raw = headers[prefix + "utilization"]?.trim();
			const used = Number(raw);
			const reset = Number(headers[prefix + "reset"]);
			if (raw && used >= 0 && used <= 1 && Number.isInteger(reset) && reset > time && reset <= time + duration) {
				this.readings.set(key, { used, reset, seen: time });
			}
		}
	}

	decide(config: Settings["adaptive"], reviewer: string, time = now()) {
		if (!config?.enabled || !canAdapt(reviewer, config.savingModel)) {
			this.saving = false;
			return;
		}
		const active = [];
		for (const [key, duration] of windows) {
			const reading = this.readings.get(key);
			if (!reading) continue;
			const { used, reset, seen } = reading;
			if (time >= reset || time - seen >= freshness || time < seen) continue;
			const elapsed = 1 - (reset - time) / duration;
			// Remove floating-point noise at inclusive threshold boundaries.
			const ahead = Number(((used - elapsed) * 100).toFixed(6));
			active.push({ key, used, ahead });
		}
		const usage = active.map(w => `${w.key} ${Math.round(w.used * 100)}%`).join(" · ");
		if (!active.length) {
			this.saving = false;
			return { usage, saving: false, reason: "Usage unavailable · Using the configured reviewer" };
		}
		const worst = active.reduce((a, b) => a.ahead >= b.ahead ? a : b);
		this.saving = this.saving ? worst.ahead > config.returnAt || active.length < windows.length : worst.ahead >= config.switchAt;
		const points = Math.round(worst.ahead);
		const reason = !this.saving ? "On pace" : worst.ahead <= config.returnAt
			? "Conserving quota · Waiting for both windows"
			: `Conserving quota · ${worst.key} usage is ${points || "<1"} point${points > 1 ? "s" : ""} ahead`;
		return { usage, saving: this.saving, reason };
	}
}
