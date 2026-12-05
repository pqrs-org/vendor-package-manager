import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";

function cliFixture(t: TestContext) {
  const project = fs.mkdtempSync(path.join(tmpdir(), "vendor-cli-test-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.cpSync(new URL("../src/", import.meta.url), path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(project, "pqrs-vendor-lock.json"), '["pkg"]');
  const catalogPath = path.join(project, "vendor-catalog.json");
  const cache = path.join(project, "cache");
  const run = () =>
    spawnSync(process.execPath, ["src/cli.ts", "vendor"], {
      cwd: project,
      env: { ...process.env, XDG_CACHE_HOME: cache },
      encoding: "utf8",
      timeout: 10_000,
    });
  return { project, catalogPath, cache, run };
}

test("the CLI uses the project lockfile and installs cached files under the OS lock", (t) => {
  const { project, catalogPath, cache, run } = cliFixture(t);
  const commit = "1".repeat(40);
  const catalog = {
    pkg: { source: { type: "github", repository: "example/pkg", revision: commit, expectedCommit: commit } },
  };
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));
  const pathHash = createHash("sha256")
    .update(JSON.stringify(["include"]))
    .digest("hex");
  const entry = path.join(cache, "pqrs-vendor-package-manager", "files-v1", "example", "pkg", `${commit}-${pathHash}`);
  const include = path.join(entry, "files", "include");
  fs.mkdirSync(include, { recursive: true });
  fs.writeFileSync(path.join(include, "test.hpp"), "cached header");
  fs.writeFileSync(path.join(entry, "last-used"), "");

  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Using cached files/);
  assert.equal(fs.readFileSync(path.join(project, "vendor", "include", "test.hpp"), "utf8"), "cached header");
});

test("the CLI rejects malformed catalogs before creating a cache or output", (t) => {
  const { project, catalogPath, cache, run } = cliFixture(t);
  fs.writeFileSync(catalogPath, "[]");
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /vendor catalog must be an object/);
  assert.equal(fs.existsSync(cache), false);
  assert.equal(fs.existsSync(path.join(project, "vendor")), false);
});
