// Runs every test/*.test.ts. Node 20 does not expand globs itself, and Windows shells do not either.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("test")
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => `test/${f}`);
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-timeout=60000", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
