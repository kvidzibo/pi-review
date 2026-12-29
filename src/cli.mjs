// One request per invocation. Never replay a review if the reply is lost.
import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { logRun } from "./log.mjs";

const args = process.argv.slice(2);
const session = process.env.PI_SESSION_ID;
// Pi gives shell commands the path of its private socket.
const path = process.env["PI_REVIEW_CLI_" + Buffer.from(session ?? "").toString("hex")];
try {
	const dir = lstatSync(dirname(path));
	if (!session || !dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new Error();
	const socket = connect(path);
	socket.on("connect", () => socket.write(JSON.stringify({ session, args, cwd: process.cwd() }) + "\n"));
	let data = "";
	for await (const chunk of socket.setEncoding("utf8")) data += chunk;
	const { help, result, error } = JSON.parse(data);
	if (error) {
		console.error(error);
		process.exitCode = 1;
	} else if (help) console.log(help);
	else {
		console.log(JSON.stringify(result));
		if (result.status !== "completed") process.exitCode = 1;
	}
} catch (error) {
	if (args.join() !== "--help") logRun({ event: "unavailable", parentId: session, cwd: process.cwd(), error: error.message || "Unsafe or missing session socket." });
	console.error("Pi Review session unavailable or reply lost. Use Pi's Bash tool; after an update, run /reload. Check /review history before retrying.");
	process.exitCode = 1;
}
