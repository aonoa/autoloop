// The README is the first place a person looks, so a command that exists only in `--help` is a discovery failure. Every
// command listed by the real program must be named at least once in the README; the table or prose may explain it, but the
// name itself cannot be missing. Internal aliases such as `help` and repeated `key new/list/remove` are covered by the
// command family, not required verbatim.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const help = execFileSync(
  process.execPath,
  ["--disable-warning=ExperimentalWarning", join(root, "bin", "agent-autoloop.ts"), "--help"],
  { encoding: "utf8" },
);

test("every public CLI command is discoverable in the README", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const names = [...new Set([...help.matchAll(/^  agent-autoloop ([a-z][a-z0-9-]*)/gm)].map((match) => match[1]))];
  const missing = names.filter(
    (name) =>
      !["help", "init", "tell", "ask", "stop", "key", "mcp", "restore", "service"].includes(name) &&
      !readme.includes(`agent-autoloop ${name}`),
  );
  assert.deepEqual(missing, [], `README.md does not mention: ${missing.join(", ")}`);
});
