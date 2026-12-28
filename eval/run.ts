import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { isBlocking } from "../src/findings.ts";
import { atomic } from "../src/history.ts";
import type { Job } from "./extension.ts";
import { checkCases, matching, score, table, type Attempt, type Case } from "./score.ts";

const help = `Replay pinned reviews with checked answers. Makes paid model calls.
  --dry-run          Fetch the commits and show the expected cost only
  --runs N           Reviews per case (default 3)
  --jobs N           Reviews at once (default 3)
  --cases ID,ID      Only these cases
  --model PROVIDER/ID --thinking LEVEL  Reviewer (default: review.json)
  --full-rounds N    Review only the latest fix after N earlier rounds (default: always the whole range)
  --rescore FILE     Score saved results again with the current labels, without model calls`;

const options = {
	"dry-run": { type: "boolean" }, help: { type: "boolean" }, runs: { type: "string", default: "3" }, jobs: { type: "string", default: "3" },
	cases: { type: "string" }, model: { type: "string" }, thinking: { type: "string" }, "full-rounds": { type: "string" }, rescore: { type: "string" },
} as const;
const { values } = parseArgs({ options });
process.umask(0o077); // The cache and results can hold private code.
// Stop starting reviews and clean up when interrupted or when saving fails.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort(new Error("Interrupted. Finished reviews are saved.")));
const exec = promisify(execFile);
const here = import.meta.dirname;
// Pi variables would tie the reviews to the session that started the eval.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PI_|PINOTE_|GIT_)/.test(key) || key === "PI_CODING_AGENT_DIR"));
// Reviews start in other directories, so a relative path would change meaning.
const agentDir = resolve(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
env.PI_CODING_AGENT_DIR = agentDir;
// npm puts this checkout's older development Pi first. Use the installed one, as real reviews do.
env.PATH = env.PATH?.split(delimiter).filter(dir => !/node_modules[\\/]\.bin$/.test(dir)).join(delimiter);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env, maxBuffer: 1 << 26, signal: stop.signal })).stdout.trim();
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// Labels only hold for what the reviewer was given.
const inputs = ({ base, head, requirements, previous }: Case) =>
	createHash("sha256").update(JSON.stringify([base, head, requirements, previous])).digest("hex");

function count(name: "runs" | "jobs" | "full-rounds") {
	const value = Number(values[name]);
	if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} needs a positive whole number.`);
	return value;
}

function loadCases() {
	// Private repositories stay out of this public one.
	const files = ["cases.json", "cases.local.json"].map(name => join(here, name)).filter(existsSync);
	const all = (files.flatMap(read) as Case[]).map(item => ({ ...item, repo: item.repo.includes(":") ? item.repo : resolve(here, item.repo) }));
	checkCases(all);
	const wanted = values.cases?.split(",");
	const unknown = wanted?.filter(id => !all.some(item => item.id === id));
	if (unknown?.length) throw new Error(`Unknown cases: ${unknown.join(", ")}`);
	return wanted ? all.filter(item => wanted.includes(item.id)) : all;
}

// Named refs keep the commits in this cache even if the source branch or repository goes away.
async function fetchCommits(cases: Case[]) {
	const cache = join(homedir(), ".cache", "pi-review-eval.git");
	if (!existsSync(cache)) {
		// Evals can start together or be interrupted, so only a finished cache gets the shared name.
		mkdirSync(dirname(cache), { recursive: true });
		const fresh = mkdtempSync(cache + ".");
		await git(fresh, "init", "--quiet", "--bare");
		try { renameSync(fresh, cache); } catch (error) {
			rmSync(fresh, { recursive: true, force: true });
			if (!existsSync(cache)) throw error;
		}
	}
	for (const { id, repo, base, head, previous = [] } of cases) {
		for (const sha of [base, head, ...previous.map(round => round.head)]) {
			const pinned = await git(cache, "rev-parse", "--quiet", "--verify", `refs/eval/${sha}`).catch(() => "");
			if (pinned !== sha) await git(cache, "fetch", "--quiet", "--no-tags", repo, `${sha}:refs/eval/${sha}`)
				// The full command could print credentials from a private URL.
				.catch(error => { throw new Error(`Could not fetch ${sha} for ${id}. ${error.stderr ?? ""}`.trim()); });
		}
		// pi-review would otherwise start a new cycle and silently ignore the earlier rounds.
		const line = [base, ...previous.map(round => round.head), head];
		for (let i = 1; i < line.length; i++) await git(cache, "merge-base", "--is-ancestor", line[i - 1], line[i])
			.catch(() => { throw new Error(`${id}: ${line[i - 1]} must be an ancestor of ${line[i]}. Use the merge base as base.`); });
	}
	return cache;
}

function report(cases: Case[], attempts: Attempt[]) {
	attempts = attempts.filter(attempt => cases.some(item => item.id === attempt.case));
	const rows = score(cases, attempts);
	if (!rows.length) return;
	console.log("\n" + table(rows));
	for (const { case: id, error, result } of attempts) if (error || result?.status !== "completed") console.log(`\nFailed ${id}: ${error ?? result?.summary}`);
	if (rows.some(row => row.failed)) process.exitCode = 1;
	const open = rows.filter(row => row.unlabelledTitles.length);
	if (open.length) console.log("\nCheck these blockers against the code, add a label, then use --rescore:");
	for (const { id, unlabelledTitles } of open) for (const title of unlabelledTitles) console.log(`  ${id}: ${title}`);
}

async function main() {
	if (values.help) return console.log(help);
	// An unset shell variable must not turn --rescore or --cases into a full paid run.
	const empty = Object.entries(values).find(([, value]) => value === "");
	if (empty) throw new Error(`--${empty[0]} needs a value.`);
	// npm keeps options placed before `--` for itself. Running without them could cost far more than intended.
	const swallowed = Object.keys(options).find(name => name !== "dry-run" && process.env[`npm_config_${name.replaceAll("-", "_")}`]);
	if (swallowed) throw new Error(`npm took --${swallowed}. Put options after --, as in: npm run eval -- --${swallowed} …`);
	const cases = loadCases();
	if (values.rescore) {
		const { attempts }: { attempts: Attempt[] } = read(values.rescore);
		const moved = cases.find(item => attempts.some(attempt => attempt.case === item.id && attempt.inputs !== inputs(item)));
		if (moved) throw new Error(`${moved.id} was saved with other commits, requirements or earlier rounds, so the current labels don't apply. Leave it out with --cases.`);
		// Patterns can misjudge new wording, so show what each blocker counted as.
		for (const { id, labels } of cases) for (const { result } of attempts.filter(attempt => attempt.case === id)) {
			for (const finding of result?.findings.filter(isBlocking) ?? []) console.log(`${id}: ${finding.title} → ${matching(finding, labels)?.id ?? "unlabelled"}`);
		}
		return report(cases, attempts);
	}
	const runs = count("runs"), jobs = count("jobs"), fullRounds = values["full-rounds"] ? count("full-rounds") : undefined;
	if (!values.model !== !values.thinking) throw new Error("Use --model and --thinking together.");
	const saved = values.model ? undefined : read(join(agentDir, "review.json"));
	const reviewer = { model: values.model ?? saved.model, thinking: values.thinking ?? saved.thinking } as Job["reviewer"];
	if (!reviewer.model || !reviewer.thinking) throw new Error("Set a reviewer model and thinking level in /pi-review, or use --model and --thinking.");
	const cache = await fetchCommits(cases);
	const usd = cases.reduce((sum, item) => sum + item.usd, 0) * runs;
	console.log(`${cases.length} cases × ${runs} runs with ${reviewer.model} ${reviewer.thinking}. Earlier reviews of these commits suggest about $${usd.toFixed(2)} at list price.`);
	// `npm run eval --dry-run` without the extra `--` only sets this variable.
	if (values["dry-run"] || process.env.npm_config_dry_run === "true") return;

	const started = new Date().toISOString();
	const out = join(here, "results", started.replaceAll(":", "-"));
	mkdirSync(out, { recursive: true });
	const attempts: Attempt[] = [];
	const meta = { started, reviewer, fullRounds, pi: (await exec("pi", ["--version"], { env })).stdout.trim(), commit: await git(here, "rev-parse", "HEAD"), dirty: !!await git(here, "status", "--porcelain", "--", "../src") };
	// Interleave cases so an interrupted eval still covers all of them.
	const queue = Array.from({ length: runs }, () => cases).flat();
	const total = queue.length;
	async function work() {
		for (let item = queue.shift(); item; item = queue.shift()) {
			stop.signal.throwIfAborted();
			const attempt = await runCase(item, cache, reviewer, out, fullRounds);
			attempts.push({ ...attempt, inputs: inputs(item) });
			atomic(join(out, "results.json"), JSON.stringify({ ...meta, attempts }, null, 2) + "\n");
			// Failed reviews come back as results. An error means setup or storage is broken, which more paid reviews won't fix.
			if (attempt.error || !attempt.result) throw new Error(`${item.id}: ${attempt.error}`);
			console.log(`${attempts.length}/${total} ${item.id}: ${attempt.result.outcome}, ${attempt.result.findings.length} findings`);
		}
	}
	await Promise.all(Array.from({ length: jobs }, () => work().catch(error => stop.abort(error))));
	stop.signal.throwIfAborted();
	report(cases, attempts);
	console.log(`\nSaved ${join(out, "results.json")}`);
}

async function runCase(item: Case, cache: string, reviewer: Job["reviewer"], out: string, fullRounds?: number): Promise<Attempt> {
	// The reviewer sees this path. Keep it ordinary, so it can't tell an eval from real work.
	const dir = mkdtempSync(join(tmpdir(), "work-"));
	const cwd = join(dir, basename(item.repo, ".git")), branch = basename(dir);
	try {
		await git(cache, "worktree", "add", "--quiet", "-b", branch, cwd, item.head);
		const job: Job = { item, cwd, branch: `refs/heads/${branch}`, reviewer, out: join(dir, "attempt.json"), fullRounds };
		const path = join(dir, "job.json");
		writeFileSync(path, JSON.stringify(job));
		const pi = exec("pi", ["--print", "--no-approve", "--no-context-files", "--session-dir", join(out, "sessions"), "-e", join(here, "extension.ts"),
			`/review-eval ${path}`], { cwd, env, maxBuffer: 1 << 26, signal: stop.signal });
		pi.child.stdin!.end(); // Pi waits for piped input first.
		// The extension reports failed reviews. Without its answer Pi itself is broken, so stop instead of paying for more.
		await pi.catch(error => { if (!existsSync(job.out)) throw error; });
		return read(job.out);
	} finally {
		// Also runs after an interrupt. A leftover must not cost the finished review.
		try {
			rmSync(dir, { recursive: true, force: true });
			await exec("git", ["worktree", "prune"], { cwd: cache, env });
			await exec("git", ["branch", "--quiet", "-D", branch], { cwd: cache, env });
		} catch (error) { console.error(`Could not clean up ${dir}: ${error}`); }
	}
}

await main().catch(error => { console.error((stop.signal.aborted ? stop.signal.reason : error).message); process.exitCode = 1; });
