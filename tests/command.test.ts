import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runCommand } from "../src/command.ts";

test("a timed out command stops its transport subprocess", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "vendor-command-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const marker = path.join(directory, "finished");
  let stderr = "";
  await assert.rejects(
    runCommand("/bin/sh", ["-c", '(sleep 1; touch "$1") & echo "$!" >&2; wait', "test", marker], {
      timeoutMs: 200,
      onStderr: (chunk) => {
        stderr += chunk;
      },
    }),
    /Command timed out after 200 ms/,
  );
  assert.match(stderr.trim(), /^\d+$/);
  await setTimeout(1_000);
  assert.equal(existsSync(marker), false);
});

test("Git commands ignore inherited repository-local variables and keep user settings", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "vendor-git-environment-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    path.join(directory, "git"),
    `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--local-env-vars" ]; then
  printf '%s\n' GIT_DIR GIT_OBJECT_DIRECTORY
else
  printf '%s\n' "\${GIT_DIR-unset}" "\${GIT_OBJECT_DIRECTORY-unset}" "\${GIT_QUARANTINE_PATH-unset}" "$GIT_CONFIG_GLOBAL"
fi
`,
    { mode: 0o755 },
  );
  const script = `
import { runCommand } from ${JSON.stringify(new URL("../src/command.ts", import.meta.url).href)};
console.log(await runCommand("git", ["verify"]));
console.log(await runCommand("git", ["fetch"], { timeoutMs: 3000 }));
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    env: {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      GIT_DIR: "parent-git-dir",
      GIT_OBJECT_DIRECTORY: "parent-objects",
      GIT_QUARANTINE_PATH: "parent-quarantine",
      GIT_CONFIG_GLOBAL: "user-config",
    },
    encoding: "utf8",
    timeout: 5000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "unset\nunset\nunset\nuser-config\n".repeat(2));
});
