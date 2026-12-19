import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { updateCatalogFile } from "../src/update-catalog.ts";
import type { PackageCatalog } from "../src/vendor.ts";

const initial = "1".repeat(40);
const resolved = "2".repeat(40);
const latestPackageExpression =
  'files.filter((file) => matchesGlob(file, "dist/Example-*.pkg")).sort(naturalCompare).slice(-1).map(source => ({ source, destination: "packages/Example.pkg" }))';
const release = {
  source: { type: "github", repository: "example/release", revision: "v1.0.0", expectedCommit: initial },
  dependencies: ["branch"],
  files: [{ source: "include/example.hpp", destination: "include/example.hpp" }],
} satisfies PackageCatalog[string];
const branch = {
  source: { type: "github", repository: "example/branch", revision: initial, expectedCommit: initial },
} satisfies PackageCatalog[string];
const standaloneRelease = { ...release, dependencies: [] };
const includeTree = "3".repeat(40);
const releaseTrees: Record<string, unknown> = {
  [`/repos/example/release/git/trees/${resolved}`]: {
    tree: [{ path: "include", type: "tree", sha: includeTree }],
  },
  [`/repos/example/release/git/trees/${includeTree}`]: {
    tree: [{ path: "example.hpp", type: "blob", sha: initial }],
  },
};
const releaseResponses: Record<string, unknown> = {
  ...releaseTrees,
  "/repos/example/release/tags": [{ name: "v1.1.0", commit: { sha: resolved } }],
};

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
    if (Object.hasOwn(releaseTrees, url.pathname)) {
      return Response.json(releaseTrees[url.pathname]);
    }
    if (url.pathname === `/repos/example/branch/git/trees/${resolved}`) {
      return Response.json({ tree: [{ path: "include", type: "tree", sha: includeTree }] });
    }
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
  assert.deepEqual(requests, [
    "/repos/example/release/tags",
    "/repos/example/branch",
    "/repos/example/branch/commits",
    `/repos/example/branch/git/trees/${resolved}`,
    `/repos/example/release/git/trees/${resolved}`,
    `/repos/example/release/git/trees/${includeTree}`,
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")), {
    release: { ...release, source: { ...release.source, revision: "v1.1.0", expectedCommit: resolved } },
    branch: { ...branch, source: { ...branch.source, revision: resolved, expectedCommit: resolved } },
  });
});

test("limits concurrent GitHub requests to four", async (t) => {
  const { catalogPath } = fixture(t);
  const names = ["a", "b", "c", "d", "e", "f"];
  const catalog = Object.fromEntries(
    names.map((name) => [
      name,
      { ...standaloneRelease, source: { ...standaloneRelease.source, repository: `example/${name}` } },
    ]),
  );
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));
  let active = 0;
  let peak = 0;
  const fetcher: typeof fetch = async () => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    --active;
    return Response.json([{ name: release.source.revision, commit: { sha: initial } }]);
  };
  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 0);
  assert.equal(peak, 4);
});

test("updates GitHub entries while preserving manually pinned archives", async (t) => {
  const { catalogPath } = fixture(t);
  const archive = {
    source: {
      type: "archive",
      url: "https://releases.example/pkg.tar.xz",
      sha256: "b".repeat(64),
      stripComponents: 1,
    },
  };
  fs.writeFileSync(catalogPath, JSON.stringify({ archive, release: standaloneRelease }));
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    requests.push(url.pathname);
    assert(Object.hasOwn(releaseResponses, url.pathname));
    return Response.json(releaseResponses[url.pathname]);
  };
  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 1);
  assert.deepEqual(requests, [
    "/repos/example/release/tags",
    `/repos/example/release/git/trees/${resolved}`,
    `/repos/example/release/git/trees/${includeTree}`,
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")).archive, archive);
});

test("resolves the latest versioned file into the catalog when a tag advances", async (t) => {
  const { catalogPath } = fixture(t);
  const distTree = "4".repeat(40);
  const selection = {
    expression: latestPackageExpression,
    resolved: [{ source: "dist/Example-1.0.0.pkg", destination: "packages/Example.pkg" }],
  };
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({ release: { ...standaloneRelease, files: [...standaloneRelease.files, selection] } }),
  );
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    if (pathname === `/repos/example/release/git/trees/${resolved}` && url.searchParams.get("recursive") === "1") {
      return Response.json({
        tree: [
          { path: "dist/Example-9.9.0.pkg", type: "blob", sha: initial },
          { path: "dist/Example-9.10.0.pkg", type: "blob", sha: initial },
          { path: "dist/Example-9.11.0.zip", type: "blob", sha: initial },
          { path: "dist/Other-next.pkg", type: "blob", sha: initial },
        ],
      });
    }
    if (pathname === `/repos/example/release/git/trees/${resolved}`) {
      return Response.json({
        tree: [
          { path: "include", type: "tree", sha: includeTree },
          { path: "dist", type: "tree", sha: distTree },
        ],
      });
    }
    if (pathname === `/repos/example/release/git/trees/${distTree}`) {
      return Response.json({
        tree: [
          { path: "Example-9.9.0.pkg", type: "blob", sha: initial },
          { path: "Example-9.10.0.pkg", type: "blob", sha: initial },
          { path: "Example-9.11.0.zip", type: "blob", sha: initial },
          { path: "Other-next.pkg", type: "blob", sha: initial },
        ],
      });
    }
    return Response.json(releaseResponses[pathname]);
  };

  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 1);
  const updated = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.deepEqual(updated.release.files, [
    ...standaloneRelease.files,
    { ...selection, resolved: [{ source: "dist/Example-9.10.0.pkg", destination: "packages/Example.pkg" }] },
  ]);
  assert.deepEqual(Object.keys(updated.release.files[1]), ["expression", "resolved"]);
  assert.equal(updated.release.source.revision, "v1.1.0");
});

test("resolves multiple files without changing the pinned tag", async (t) => {
  const { catalogPath } = fixture(t);
  const selection = {
    expression:
      'files.filter((file) => file.endsWith(".pkg")).map(source => ({ source, destination: "packages/" + source.split("/").at(-1) }))',
  };
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({ release: { ...standaloneRelease, files: [...standaloneRelease.files, selection] } }),
  );
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    if (pathname.endsWith("/tags")) {
      return Response.json([{ name: "v1.0.0", commit: { sha: initial } }]);
    }
    if (pathname === `/repos/example/release/git/trees/${initial}`) {
      assert.equal(url.searchParams.get("recursive"), "1");
      return Response.json({
        tree: [
          { path: "dist/Example-1.0.0.pkg", type: "blob", sha: resolved },
          { path: "dist/Other-1.0.0.pkg", type: "blob", sha: resolved },
        ],
      });
    }
    assert.fail(`Unexpected request: ${url}`);
  };

  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 1);
  const updated = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.equal(updated.release.source.expectedCommit, initial);
  assert.deepEqual(updated.release.files[1].resolved, [
    { source: "dist/Example-1.0.0.pkg", destination: "packages/Example-1.0.0.pkg" },
    { source: "dist/Other-1.0.0.pkg", destination: "packages/Other-1.0.0.pkg" },
  ]);
});

test("rechecks the resolved file on every update even when the tag is unchanged", async (t) => {
  const { catalogPath } = fixture(t);
  const selection = {
    expression: latestPackageExpression,
    resolved: [{ source: "dist/Example-1.0.0.pkg", destination: "packages/Example.pkg" }],
  };
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({ release: { ...standaloneRelease, files: [...standaloneRelease.files, selection] } }),
  );
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    requests.push(pathname);
    if (pathname.endsWith("/tags")) {
      return Response.json([{ name: "v1.0.0", commit: { sha: initial } }]);
    }
    if (pathname === `/repos/example/release/git/trees/${initial}`) {
      assert.equal(url.searchParams.get("recursive"), "1");
      return Response.json({
        tree: [
          { path: "dist/Example-1.0.0.pkg", type: "blob", sha: resolved },
          { path: "dist/Example-1.1.0.pkg", type: "blob", sha: resolved },
        ],
      });
    }
    assert.fail(`Unexpected request: ${url}`);
  };

  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 1);
  const updated = fs.readFileSync(catalogPath, "utf8");
  assert.deepEqual(JSON.parse(updated).release.files[1].resolved, [
    { source: "dist/Example-1.1.0.pkg", destination: "packages/Example.pkg" },
  ]);
  assert.equal(await updateCatalogFile(catalogPath, { fetcher }), 0);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), updated);
  assert.equal(requests.filter((request) => request === `/repos/example/release/git/trees/${initial}`).length, 2);
});

test("keeps the catalog intact when the latest version cannot be selected", async (t) => {
  const { catalogPath } = fixture(t);
  const original = JSON.stringify({
    release: {
      ...standaloneRelease,
      files: [{ expression: latestPackageExpression }],
    },
  });
  fs.writeFileSync(catalogPath, original);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === `/repos/example/release/git/trees/${resolved}` && url.searchParams.get("recursive") === "1") {
      return Response.json({ tree: [{ path: "dist/Other-next.pkg", type: "blob", sha: initial }] });
    }
    return Response.json(releaseResponses[url.pathname]);
  };

  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /nonempty array/);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("rejects invalid expression results without replacing the catalog", async (t) => {
  const { catalogPath } = fixture(t);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/tags")) {
      return Response.json([{ name: "v1.0.0", commit: { sha: initial } }]);
    }
    assert.equal(url.searchParams.get("recursive"), "1");
    return Response.json({ tree: [{ path: "dist/Example-1.pkg", type: "blob", sha: resolved }] });
  };
  for (const [expression, expected] of [
    [
      '[{ source: "dist/not-in-tree.pkg", destination: "packages/Example.pkg" }]',
      /files expression selected a missing file/,
    ],
    ['[{ source: "dist/Example-1.pkg", destination: "../outside.pkg" }]', /Invalid files destination path/],
  ] as const) {
    const original = JSON.stringify({ release: { ...standaloneRelease, files: [{ expression }] } });
    fs.writeFileSync(catalogPath, original);
    await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), expected);
    assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
  }
});

test("rejects a moved tag and keeps the catalog intact", async (t) => {
  const { catalogPath, original } = fixture(t);
  const fetcher: typeof fetch = async () =>
    Response.json([{ name: release.source.revision, commit: { sha: resolved } }]);
  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /Git tag v1\.0\.0 moved/);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("waits for in-flight requests and keeps the catalog intact after a GitHub failure", async (t) => {
  const { catalogPath, original } = fixture(t);
  let finished = false;
  const fetcher: typeof fetch = async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (Object.hasOwn(releaseTrees, pathname)) {
      return Response.json(releaseTrees[pathname]);
    }
    if (pathname.endsWith("/tags")) {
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

test("leaves the catalog unchanged when a source path disappears in the new revision", async (t) => {
  const { catalogPath } = fixture(t);
  const original = JSON.stringify({ release: standaloneRelease });
  fs.writeFileSync(catalogPath, original);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    return Response.json(
      url.pathname === `/repos/example/release/git/trees/${includeTree}`
        ? { tree: [] }
        : releaseResponses[url.pathname],
    );
  };

  await assert.rejects(
    updateCatalogFile(catalogPath, { fetcher }),
    /Source path include\/example\.hpp is missing in example\/release at v1\.1\.0/,
  );
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("rejects an invalid commit without replacing the catalog", async (t) => {
  const { catalogPath, original } = fixture(t);
  const fetcher: typeof fetch = async () => Response.json([{ name: "v1.1.0", commit: { sha: "not-a-commit" } }]);
  await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), /Could not resolve a commit/);
  assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
});

test("rejects invalid catalogs before querying GitHub or rewriting them", async (t) => {
  const { catalogPath } = fixture(t);
  const fetcher: typeof fetch = async () => assert.fail("An invalid catalog should not query GitHub");
  for (const [catalog, expected] of [
    [[], /vendor catalog must be an object/],
    [{ release: { ...standaloneRelease, files: {} } }, /files must be an array/],
    [
      { release: { ...standaloneRelease, files: [{ source: "include", destination: "../vendor" }] } },
      /Invalid files destination path/,
    ],
    [{ release: { ...standaloneRelease, files: "dist" } }, /files must be an array/],
    [
      {
        release: {
          ...standaloneRelease,
          source: { type: "archive", url: "https://example.test/archive.tar.gz", sha256: "a".repeat(64) },
          files: [
            {
              expression: latestPackageExpression,
            },
          ],
        },
      },
      /files expressions require a GitHub source/,
    ],
    [
      {
        release: {
          ...standaloneRelease,
          files: [{ expression: " " }],
        },
      },
      /Invalid files expression/,
    ],
    [
      {
        release: {
          ...standaloneRelease,
          files: [{ source: "include", expression: "files[0]", destination: "pkg" }],
        },
      },
      /either source or expression/,
    ],
    [
      {
        release: {
          ...standaloneRelease,
          files: [
            {
              expression: latestPackageExpression,
              resolved: [{ source: "../dist/B-1.0.pkg", destination: "pkg" }],
            },
          ],
        },
      },
      /Invalid files source path/,
    ],
    [{ release: { ...standaloneRelease, dependencies: "branch" } }, /Invalid dependencies/],
    [{ release }, /Unknown vendor package: branch/],
    [
      { release: { ...standaloneRelease, source: { ...standaloneRelease.source, revision: resolved } } },
      /Commit revision does not match expectedCommit/,
    ],
  ] as const) {
    const original = JSON.stringify(catalog);
    fs.writeFileSync(catalogPath, original);
    await assert.rejects(updateCatalogFile(catalogPath, { fetcher }), expected);
    assert.equal(fs.readFileSync(catalogPath, "utf8"), original);
  }
});

test("updates the target of a catalog symlink", async (t) => {
  const { catalogPath } = fixture(t);
  fs.writeFileSync(catalogPath, JSON.stringify({ release: standaloneRelease }));
  const alias = path.join(path.dirname(catalogPath), "catalog-link.json");
  fs.symlinkSync(catalogPath, alias);
  const fetcher: typeof fetch = async (input) => Response.json(releaseResponses[new URL(String(input)).pathname]);

  assert.equal(await updateCatalogFile(alias, { fetcher }), 1);
  assert.equal(fs.readlinkSync(alias), catalogPath);
  assert.equal(JSON.parse(fs.readFileSync(catalogPath, "utf8")).release.source.revision, "v1.1.0");
});

function cliFixture(t: TestContext) {
  const { catalogPath } = fixture(t);
  const directory = path.dirname(catalogPath);
  fs.writeFileSync(catalogPath, JSON.stringify({ release: standaloneRelease }));
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  const src = path.join(directory, "src");
  fs.mkdirSync(src);
  for (const name of ["update-catalog.ts", "parallel.ts", "lock.ts", "catalog.ts"]) {
    fs.copyFileSync(new URL(`../src/${name}`, import.meta.url), path.join(src, name));
  }
  return { directory, catalogPath };
}

test("concurrent updater invocations read the catalog under the same lock", async (t) => {
  const { directory, catalogPath } = cliFixture(t);
  fs.writeFileSync(
    path.join(directory, "mock-fetch.mjs"),
    `import { setTimeout } from "node:timers/promises";
const responses = ${JSON.stringify(releaseResponses)};
globalThis.fetch = async (url) => {
  if (url.pathname.endsWith("/tags")) await setTimeout(250);
  return Response.json(responses[url.pathname]);
};`,
  );

  const run = () =>
    promisify(execFile)(process.execPath, ["--import", "./mock-fetch.mjs", "src/update-catalog.ts"], {
      cwd: directory,
      timeout: 10_000,
    });
  const outputs = (await Promise.all([run(), run()])).map(({ stdout }) => stdout);
  assert.equal(outputs.filter((stdout) => stdout.includes("Updated 1 package entry")).length, 1);
  assert.equal(outputs.filter((stdout) => stdout.includes("Updated 0 package entries")).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, "utf8")), {
    release: {
      ...standaloneRelease,
      source: { ...standaloneRelease.source, revision: "v1.1.0", expectedCommit: resolved },
    },
  });
});

test("terminating the updater stops the update and releases the lock", { timeout: 10_000 }, async (t) => {
  const { directory, catalogPath } = cliFixture(t);
  if (process.platform === "darwin") {
    const fd = fs.openSync(path.join(directory, "lock-probe"), "a");
    try {
      const probe = spawnSync("/usr/bin/lockf", ["-t", "0", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
      if (probe.status === 64) {
        t.skip("requires file descriptor locking in macOS lockf");
        return;
      }
      assert.equal(probe.status, 0);
    } finally {
      fs.closeSync(fd);
    }
  }

  const mock = path.join(directory, "mock-fetch.mjs");
  fs.writeFileSync(
    mock,
    `import { writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
globalThis.fetch = async () => {
  writeFileSync("request-started", String(process.pid));
  await setTimeout(5000);
  throw new Error("Cancelled requests should never reach this point");
};`,
  );
  const args = ["--import", "./mock-fetch.mjs", "src/update-catalog.ts"];
  const processToStop = spawn(process.execPath, args, { cwd: directory, stdio: "ignore" });
  t.after(() => processToStop.kill());
  const ended = once(processToStop, "exit");
  const deadline = Date.now() + 4000;
  const ready = path.join(directory, "request-started");
  while (!fs.existsSync(ready) && Date.now() < deadline) {
    await setTimeout(25);
  }
  assert.equal(Number(fs.readFileSync(ready, "utf8")), processToStop.pid);
  processToStop.kill("SIGTERM");
  assert.deepEqual(await ended, [null, "SIGTERM"]);
  assert.equal(JSON.parse(fs.readFileSync(catalogPath, "utf8")).release.source.revision, "v1.0.0");

  fs.writeFileSync(
    mock,
    `const responses = ${JSON.stringify(releaseResponses)};
globalThis.fetch = async (url) => Response.json(responses[url.pathname]);`,
  );
  const next = await promisify(execFile)(process.execPath, args, { cwd: directory, timeout: 3000 });
  assert.match(next.stdout, /Updated 1 package entry/);
});
