import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
