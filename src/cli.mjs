// One request per invocation. Never replay a review if the reply is lost.
import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";

const [, , path, ...args] = process.argv;
const session = process.env.PI_SESSION_ID;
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
} catch {
	console.error("Pi Review session unavailable or reply lost. Use the current Pi Bash command; check /review history before retrying.");
	process.exitCode = 1;
}
