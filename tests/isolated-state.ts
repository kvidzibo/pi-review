import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep test reviews out of the developer's run log.
const state = process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "pi-review-state-"));
process.on("exit", () => rmSync(state, { recursive: true, force: true }));
