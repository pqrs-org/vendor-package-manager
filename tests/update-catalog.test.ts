import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { updateCatalogFile } from "../src/update-catalog.ts";
import type { PackageCatalog } from "../src/vendor.ts";

const initial = "1".repeat(40);
const resolved = "2".repeat(40);
const release = {
  repository: "example/release",
  revision: "v1.0.0",
  expectedCommit: initial,
  dependencies: ["branch"],
  files: { "include/example.hpp": "include/example.hpp" },
} satisfies PackageCatalog[string];
const branch = { repository: "example/branch", revision: initial, expectedCommit: initial };

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "vendor-catalog-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const catalogPath = path.join(directory, "vendor-catalog.json");
  const original = `${JSON.stringify({ release, branch }, null, 2)}\n`;
  fs.writeFileSync(catalogPath, original);
  return { catalogPath, original };
}

test("tracks tags and default branches while preserving package metadata", async (t) => {
  const { catalogPath } = fixture(t);
  const requests: string[] = [];
  const completions: string[] = [];
  const messages: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer unit-token");
    requests.push(url.pathname);
    if (url.pathname === "/repos/example/release/tags") {
      assert.equal(url.searchParams.get("per_page"), "1");
      await setImmediate();
      assert.deepEqual(messages, ["==> Checking package revisions on GitHub"]);
      completions.push("release");
      return Response.json([{ name: "v1.1.0", commit: { sha: resolved } }]);
    }
    if (url.pathname === "/repos/example/branch") {
      return Response.json({ default_branch: "next/release" });
    }
    assert.equal(url.pathname, "/repos/example/branch/commits");
    assert.equal(url.searchParams.get("sha"), "heads/next/release");
    assert.equal(url.searchParams.get("per_page"), "1");
    completions.push("branch");
    return Response.json([{ sha: resolved }]);
  };

  assert.equal(
    await updateCatalogFile(catalogPath, { token: "unit-token", fetcher, report: (message) => messages.push(message) }),
    2,
  );
  assert.deepEqual(completions, ["branch", "release"]);
  assert.deepEqual(messages, [
    "==> Checking package revisions on GitHub",
    "==> [1/2] release (example/release)\n    v1.0.0 -> v1.1.0",
    `==> [2/2] branch (example/branch)\n    ${initial} -> ${resolved}`,
  ]);
  assert.deepEqual(requests, ["/repos/example/release/tags", "/repos/example/branch", "/repos/example/branch/commits"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")), {
    release: { ...release, revision: "v1.1.0", expectedCommit: resolved },
    branch: { ...branch, revision: resolved, expectedCommit: resolved },
  });
});

test("limits concurrent GitHub requests to four", async (t) => {
  const { catalogPath } = fixture(t);
  const names = ["a", "b", "c", "d", "e", "f"];
  const catalog = Object.fromEntries(names.map((name) => [name, { ...release, repository: `example/${name}` }]));
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));
  let active = 0;
  let peak = 0;
  const fetcher: typeof fetch = async () => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    --active;
    return Response.json([{ name: release.revision, commit: { sha: initial } }]);
  };
  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 0);
  assert.equal(peak, 4);
});

test("rejects a moved tag and keeps the catalog intact", async (t) => {
  const { catalogPath, original } = fixture(t);
  const fetcher: typeof fetch = async () => Response.json([{ name: release.revision, commit: { sha: resolved } }]);
  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /Git tag v1\.0\.0 moved/);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("waits for in-flight requests and keeps the catalog intact after a GitHub failure", async (t) => {
  const { catalogPath, original } = fixture(t);
  let finished = false;
  const fetcher: typeof fetch = async (input) => {
    if (new URL(String(input)).pathname.endsWith("/tags")) {
      await setImmediate();
      finished = true;
      return Response.json([{ name: "v1.1.0", commit: { sha: resolved } }]);
    }
    return new Response("rate limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
  };

  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /GitHub API 403 .*rate limit exceeded/);
  assert.equal(finished, true);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("rejects an invalid commit without replacing the catalog", async (t) => {
  const { catalogPath, original } = fixture(t);
  const fetcher: typeof fetch = async () => Response.json([{ name: "v1.1.0", commit: { sha: "not-a-commit" } }]);
  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /Could not resolve a commit/);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("running the catalog updater as a script updates the catalog", (t) => {
  const { catalogPath } = fixture(t);
  const directory = path.dirname(catalogPath);
  fs.writeFileSync(catalogPath, JSON.stringify({ release }));
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  const src = path.join(directory, "src");
  fs.mkdirSync(src);
  for (const name of ["update-catalog.ts", "parallel.ts"]) {
    fs.copyFileSync(new URL(`../src/${name}`, import.meta.url), path.join(src, name));
  }
  fs.writeFileSync(
    path.join(directory, "mock-fetch.mjs"),
    `globalThis.fetch = async () => Response.json([{ name: "v1.1.0", commit: { sha: "${resolved}" } }]);`,
  );

  const result = spawnSync(process.execPath, ["--import", "./mock-fetch.mjs", "src/update-catalog.ts"], {
    cwd: directory,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updated 1 package entry/);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")), {
    release: { ...release, revision: "v1.1.0", expectedCommit: resolved },
  });
});
