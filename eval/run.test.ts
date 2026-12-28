import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const root = join(import.meta.dirname, "..");

// A copy with its own case and a fake `pi`, so nothing here can reach a model or the network.
function setup(t: test.TestContext, answer: string) {
	const dir = mkdtempSync(join(tmpdir(), "eval-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [bin, calls] = ["bin", "calls"].map(name => join(dir, name));
	for (const path of [bin, join(dir, "eval"), join(dir, ".pi/agent")]) mkdirSync(path, { recursive: true });
	for (const file of ["run.ts", "score.ts", "extension.ts"]) cpSync(join(import.meta.dirname, file), join(dir, "eval", file));
	cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
	symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
	writeFileSync(join(dir, "package.json"), '{"type":"module"}');
	writeFileSync(join(dir, ".pi/agent/review.json"), '{"model":"test/model","thinking":"low"}');
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "work");
	const commit = (name: string) => { git("commit", "-q", "--allow-empty", "-m", name); return git("rev-parse", "HEAD"); };
	const item = { id: "one", repo: "..", base: commit("base"), head: commit("head"), why: "", usd: 1, labels: [] };
	const cases = join(dir, "eval/cases.json");
	writeFileSync(cases, JSON.stringify([item]));
	writeFileSync(join(bin, "pi"), `#!${process.execPath}
import fs from "node:fs";
if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(); }
fs.appendFileSync(${JSON.stringify(calls)}, "x");
const { out, item, fullRounds } = JSON.parse(fs.readFileSync(process.argv.at(-1).split(" ")[1], "utf8"));
${answer}
`, { mode: 0o755 });
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, PATH: bin + delimiter + process.env.PATH, PI_CODING_AGENT_DIR: ".pi/agent" };
	return {
		dir, env, item, cases,
		reviews: () => existsSync(calls) ? readFileSync(calls, "utf8").length : 0,
		run: (...args: string[]) => {
			const { status, stdout, stderr } = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "eval/run.ts", ...args], { cwd: dir, env, encoding: "utf8" });
			return { status, output: stdout + stderr };
		},
	};
}
const clean = `fs.writeFileSync(out, JSON.stringify({ case: "one", usd: 0.5, durationMs: 1000, result: { status: "completed", outcome: "clean", findings: [], limits: [], summary: String(fullRounds) } }));`;

test("runs every case, saves results, cleans up and rescores without another review", t => {
	const { dir, item, cases, run, reviews } = setup(t, clean);
	const first = run("--runs", "2", "--full-rounds", "2");
	assert.equal(first.status, 0, first.output);
	assert.match(first.output, /TOTAL +2 +0 .* 2\/2 +0\.50/);
	assert.equal(reviews(), 2);
	const cache = join(dir, ".cache/pi-review-eval.git");
	assert.equal(execFileSync("git", ["-C", cache, "branch"], { encoding: "utf8" }), "");
	const saved = join(dir, "eval/results", readdirSync(join(dir, "eval/results"))[0], "results.json");
	assert.match(run("--rescore", saved).output, /TOTAL +2/);
	const { fullRounds, attempts } = JSON.parse(readFileSync(saved, "utf8"));
	assert.deepEqual([fullRounds, attempts[0].result.summary], [2, "2"]);
	const other = { case: "private", error: "secret" };
	writeFileSync(saved, JSON.stringify({ attempts: [...JSON.parse(readFileSync(saved, "utf8")).attempts, other] }));
	assert.doesNotMatch(run("--rescore", saved).output, /private|secret/);
	for (const change of [{ head: item.base }, { base: item.head }, { requirements: "x" }, { previous: [{ head: item.base, findings: [] }] }]) {
		writeFileSync(cases, JSON.stringify([{ ...item, ...change }]));
		assert.match(run("--rescore", saved).output, /one was saved with other commits/);
	}
	assert.equal(reviews(), 2);
});

test("a dry run or a mistake starts no reviews", t => {
	const { env, run, reviews, cases, item } = setup(t, clean);
	assert.match(run("--dry-run").output, /1 cases × 3 runs with test\/model low.*\$3\.00/);
	env.npm_config_dry_run = "true";
	assert.equal(run().status, 0);
	delete env.npm_config_dry_run;
	for (const name of ["rescore", "cases", "runs", "full-rounds"]) {
		const key = `npm_config_${name.replace("-", "_")}`;
		env[key] = "1";
		assert.match(run().output, new RegExp(`npm took --${name}`));
		delete env[key];
	}
	for (const args of [["--rescore", ""], ["--cases", ""], ["--cases", "other"], ["--runs", "0"], ["--model", "a/b"]]) assert.equal(run(...args).status, 1, args.join(" "));
	const label = { id: "a", verdict: "real", severity: ["low"], match: "x", why: "" };
	for (const [broken, message] of [[[item, item], /two entries named one/], [[{ ...item, labels: [{ ...label, match: "(" }] }], /Invalid regular expression/],
		[[{ ...item, labels: [{ ...label, severity: undefined }] }], /needs a severity/], [[{ ...item, labels: [{ ...label, match: "" }] }], /needs a match/], [[{ ...item, labels: [label, label] }], /two entries named a/]] as const) {
		writeFileSync(cases, JSON.stringify(broken));
		assert.match(run().output, message);
	}
	for (const change of [{ base: item.head, head: item.base }, { previous: [{ head: item.head, findings: [] }], head: item.base }]) {
		writeFileSync(cases, JSON.stringify([{ ...item, ...change }]));
		assert.match(run().output, /must be an ancestor/);
	}
	writeFileSync(cases, JSON.stringify([{ ...item, repo: "https://user:secret@127.0.0.1:1/x.git", head: "1".repeat(40) }]));
	const failed = run();
	assert.equal(failed.status, 1);
	assert.doesNotMatch(failed.output, /secret/);
	assert.equal(reviews(), 0);
});

test("an interrupt stops fetching", { timeout: 20_000 }, async t => {
	const { dir, env, cases, item, reviews } = setup(t, clean);
	const server = createServer(() => {}).listen(0, "127.0.0.1"); // Accepts, never answers.
	t.after(() => server.close());
	await once(server, "listening");
	writeFileSync(cases, JSON.stringify([{ ...item, repo: `git://127.0.0.1:${(server.address() as AddressInfo).port}/x` }]));
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "eval/run.ts"], { cwd: dir, env });
	const [socket] = await once(server, "connection");
	child.kill("SIGINT");
	const [code] = await once(child, "exit");
	socket.destroy();
	assert.equal(code, 1);
	assert.equal(reviews(), 0);
});

test("stops starting reviews when Pi, a setup step or saving fails", t => {
	const failures: [string, RegExp][] = [
		["process.exit(1);", /Command failed: pi/],
		[`fs.writeFileSync(out, '{"case":"one","error":"disk full"}');`, /one: disk full/],
		['fs.rmSync(process.argv[process.argv.indexOf("--session-dir") + 1].replace(/sessions$/, ""), { recursive: true, force: true });' + clean, /ENOENT.*results\.json/],
	];
	for (const [answer, message] of failures) {
		const { run, reviews } = setup(t, answer);
		const { status, output } = run("--runs", "6", "--jobs", "2");
		assert.equal(status, 1);
		assert.match(output, message);
		assert.ok(reviews() >= 1 && reviews() <= 2, `${reviews()} reviews\n${output}`);
	}
});
