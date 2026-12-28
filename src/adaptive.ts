import { lstatSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { ProviderResponse } from "@earendil-works/pi-ai";
import { atomic } from "./history.ts";
import { modelName, type ModelRef } from "./models.ts";
import { refreshUsage, type UsageFailure } from "./quota.ts";
import type { Settings } from "./schema.ts";

export const defaultSavingModel = "claude-bridge/claude-sonnet-5-6";
const bridgeModel = /^claude-bridge\/\S+$/;

export function canAdapt(primary: ModelRef | undefined, savingModel = defaultSavingModel): boolean {
	return primary?.provider === "claude-bridge" && /^\S+$/.test(primary.id)
		&& bridgeModel.test(savingModel) && modelName(primary) !== savingModel;
}

const windows = Object.entries({ "5h": 5 * 3600, "7d": 7 * 24 * 3600 });
const freshness = 30 * 60; // seconds
const now = () => Math.floor(Date.now() / 1000);

type Reading = { used: number; reset: number; seen: number };

function valid({ used, reset, seen }: Reading, duration: number) {
	return Number.isFinite(used) && used >= 0 && used <= 1 && Number.isInteger(seen)
		&& Number.isInteger(reset) && reset > seen && reset <= seen + duration;
}

function cachePath(dir: string, key: string) {
	return join(dir, `review-usage-${key}.json`);
}

function cachedReading(path: string, duration: number) {
	const file = lstatSync(path, { throwIfNoEntry: false });
	if (!file?.isFile() || file.size > 1024) return;
	const content = readFileSync(path, "utf8");
	try {
		const reading: Reading = JSON.parse(content);
		if (valid(reading, duration)) return reading;
	} catch { /* A malformed entry can be replaced by the next observation. */ }
}

function shareReading(path: string, duration: number, reading: Reading) {
	// Serialize the comparison and rename per window. A busy or stale lock
	// must not stall the session; allow only a short wait for another writer.
	const lock = path + ".lock";
	for (let attempt = 0; ; attempt++) {
		try { mkdirSync(lock, { mode: 0o700 }); break; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 5) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
		}
	}
	try {
		const cached = cachedReading(path, duration);
		// Check the clock at publication, not receipt. After a clock rollback
		// a usable sample can replace an entry that is now in the future.
		const time = now();
		if (!cached || cached.seen <= reading.seen || (reading.seen <= time && cached.seen > time)) {
			atomic(path, JSON.stringify(reading));
		}
	} finally { rmdirSync(lock); }
}

export class AdaptiveReviewer {
	private readings = new Map<string, Reading>();
	private saving = false;
	private readonly cacheDir?: string;
	private readonly shouldShare: () => boolean;

	constructor(cacheDir?: string, shouldShare = () => true) {
		this.cacheDir = cacheDir;
		this.shouldShare = shouldShare;
	}

	observe({ headers }: Pick<ProviderResponse, "headers">, time = now()) {
		let share: boolean | undefined;
		for (const [key, duration] of windows) {
			const prefix = `anthropic-ratelimit-unified-${key}-`;
			const raw = headers[prefix + "utilization"]?.trim();
			const reading = { used: Number(raw), reset: Number(headers[prefix + "reset"]), seen: time };
			if (!raw || !valid(reading, duration)) continue;
			this.readings.set(key, reading);
			// Bridge events can omit a window. Replace only the complete pair we
			// received, never a snapshot of another session's other window.
			try {
				if (this.cacheDir && (share ??= this.shouldShare())) {
					shareReading(cachePath(this.cacheDir, key), duration, reading);
				}
			} catch { /* Settings or cache unavailable: keep the session reading. */ }
		}
	}

	// Refresh at decision time, including in sessions that were already open.
	private reading(key: string, duration: number, time: number) {
		const local = this.readings.get(key);
		if (!this.cacheDir) return local;
		try {
			const cached = cachedReading(cachePath(this.cacheDir, key), duration);
			if (!cached || cached.seen > time || (local && local.seen > cached.seen && local.seen <= time)) return local;
			this.readings.set(key, cached);
			return cached;
		} catch { return local; }
	}

	private active(time: number) {
		const active = [];
		for (const [key, duration] of windows) {
			const reading = this.reading(key, duration, time);
			if (!reading) continue;
			const { used, reset, seen } = reading;
			if (time >= reset || time - seen >= freshness || time < seen) continue;
			const elapsed = 1 - (reset - time) / duration;
			// Remove floating-point noise at inclusive threshold boundaries.
			const ahead = Number(((used - elapsed) * 100).toFixed(6));
			active.push({ key, used, ahead });
		}
		return active;
	}

	async select(config: Settings["adaptive"], reviewer: ModelRef | undefined, signal: AbortSignal) {
		let failure: UsageFailure | undefined;
		if (config?.enabled && canAdapt(reviewer, config.savingModel) && this.cacheDir && !this.active(now()).length) {
			const event = await refreshUsage(this.cacheDir, signal).catch(() => undefined);
			signal.throwIfAborted();
			if (typeof event === "string") failure = event;
			else if (event) {
				// Keep newer Bridge responses without dropping the other refreshed window.
				for (const { key } of this.active(now())) delete event.headers[`anthropic-ratelimit-unified-${key}-utilization`];
				this.observe(event);
			}
		}
		return this.decide(config, reviewer, now(), failure);
	}

	decide(config: Settings["adaptive"], reviewer: ModelRef | undefined, time = now(), failure?: UsageFailure) {
		if (!config?.enabled || !canAdapt(reviewer, config.savingModel)) {
			this.saving = false;
			return;
		}
		const active = this.active(time);
		const usage = active.map(w => `${w.key} ${Math.round(w.used * 100)}%`).join(" · ");
		if (!active.length) {
			// Conserve for this review without changing the last measured decision.
			return { usage, saving: true, reason: `Usage unavailable${failure ? ` (${failure})` : ""} · Conserving quota` };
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
