import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseCatalog } from "../src/catalog.ts";
import { type Command, cacheDirectory, type PackageCatalog, refreshVendor } from "../src/vendor.ts";

const pinned = "1".repeat(40);
const catalog = {
  parent: {
    source: { type: "github", repository: "example/parent", revision: "v1.0.0", expectedCommit: pinned },
    dependencies: ["child"],
  },
  child: { source: { type: "github", repository: "example/child", revision: pinned, expectedCommit: pinned } },
  unused: { source: { type: "github", repository: "example/unused", revision: pinned, expectedCommit: pinned } },
} satisfies PackageCatalog;

function fixture(t: TestContext) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "vendor-manager-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const cache = path.join(directory, "cache");
  const output = path.join(directory, "vendor");
  const calls: string[][] = [];
  let fetchedCommit = pinned;
  let failCopy = false;
  const command: Command = (tool, args) => {
    calls.push([tool, ...args]);
    if (tool === "git") {
      if (args.includes("rev-parse")) {
        return fetchedCommit;
      }
      return "";
    }
    if (tool === "tar") {
      const data = path.join(args[3], "include");
      fs.mkdirSync(data, { recursive: true });
      const isChild = args[1].includes("/child/");
      fs.writeFileSync(path.join(data, isChild ? "child.hpp" : "parent.hpp"), "content");
      return "";
    }
    if (failCopy) {
      throw new Error("simulated copy failure");
    }
    const result = spawnSync(tool, args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return {
    output,
    cache,
    calls,
    command,
    setCommit(commit: string) {
      fetchedCommit = commit;
    },
    rejectCopy() {
      failCopy = true;
    },
  };
}

test("the catalog shipped with the CLI passes validation", () => {
  const catalogPath = new URL("../vendor-catalog.json", import.meta.url);
  const bundled = parseCatalog(fs.readFileSync(catalogPath, "utf8"));
  assert(Object.keys(bundled).length > 0);
  for (const entry of Object.values(bundled)) {
    for (const file of entry.files ?? []) {
      assert.deepEqual(Object.keys(file), "source" in file ? ["source", "destination"] : ["expression", "resolved"]);
      if ("resolved" in file) {
        for (const copy of file.resolved ?? []) {
          assert.deepEqual(Object.keys(copy), ["source", "destination"]);
        }
      }
    }
  }
});

test("installs multiple resolved files at their destinations", async (t) => {
  const f = fixture(t);
  const entry = {
    ...catalog.child,
    files: [
      {
        expression:
          'files.filter((file) => matchesGlob(file, "dist/*.pkg")).map(source => ({ source, destination: "packages/" + source.split("/").at(-1) }))',
        resolved: [
          { source: "dist/Example-9.1.0.pkg", destination: "packages/Example-9.1.0.pkg" },
          { source: "dist/Other-9.1.0.pkg", destination: "packages/Other-9.1.0.pkg" },
        ],
      },
    ],
  };
  const command: Command = (tool, args) => {
    const result = f.command(tool, args);
    if (tool === "tar") {
      const dist = path.join(args[3], "dist");
      fs.mkdirSync(dist);
      fs.writeFileSync(path.join(dist, "Example-9.1.0.pkg"), "selected package");
      fs.writeFileSync(path.join(dist, "Other-9.1.0.pkg"), "other package");
    }
    return result;
  };
  await refreshVendor({ child: entry }, f.output, ["child"], { ...f, command });
  assert.equal(fs.readFileSync(path.join(f.output, "packages/Example-9.1.0.pkg"), "utf8"), "selected package");
  assert.equal(fs.readFileSync(path.join(f.output, "packages/Other-9.1.0.pkg"), "utf8"), "other package");
  assert.deepEqual(f.calls.filter((args) => args.includes("archive"))[0].slice(-2), [
    "dist/Example-9.1.0.pkg",
    "dist/Other-9.1.0.pkg",
  ]);
});

test("rejects an unresolved versioned file before fetching", async (t) => {
  const f = fixture(t);
  const entry = {
    ...catalog.child,
    files: [
      {
        expression:
          'files.filter((file) => matchesGlob(file, "dist/Example-*.pkg")).map(source => ({ source, destination: "packages/Example.pkg" }))',
      },
    ],
  };
  await assert.rejects(refreshVendor({ child: entry }, f.output, ["child"], f), /Unresolved files expression/);
  assert.equal(f.calls.length, 0);
});

test("selects the XDG cache with an absolute path and otherwise uses ~/.cache", () => {
  assert.equal(cacheDirectory({ XDG_CACHE_HOME: "/cache" }, "/home"), "/cache/pqrs-vendor-package-manager/files-v1");
  for (const value of [undefined, "", "relative"]) {
    assert.equal(
      cacheDirectory({ XDG_CACHE_HOME: value }, "/home"),
      "/home/.cache/pqrs-vendor-package-manager/files-v1",
    );
  }
});

test("installs only selected packages and their dependencies, and reuses the cache", async (t) => {
  const f = fixture(t);
  const messages: string[] = [];
  const options = { ...f, report: (message: string) => messages.push(message) };
  await refreshVendor(catalog, f.output, ["parent"], options);
  assert(messages.includes("    parent depends on child"));
  assert(messages.includes("    [1/2] parent: Fetching example/parent (refs/tags/v1.0.0)"));
  assert.match(messages.at(-1) ?? "", /^==> Installed 2 packages in /);
  assert.equal(fs.readFileSync(path.join(f.output, "include/parent.hpp"), "utf8"), "content");
  assert.equal(fs.readFileSync(path.join(f.output, "include/child.hpp"), "utf8"), "content");
  assert.deepEqual(
    f.calls.filter((args) => args.includes("fetch")).map((args) => args.at(-1)),
    ["refs/tags/v1.0.0", pinned],
  );
  assert.equal(f.calls.filter((args) => args.includes("archive")).length, 2);
  assert.equal(
    f.calls.some((args) => args.includes("https://github.com/example/unused.git")),
    false,
  );
  f.calls.length = 0;
  messages.length = 0;
  await refreshVendor(catalog, f.output, ["parent"], options);
  assert.equal(messages.filter((message) => message.endsWith(": Using cached files")).length, 2);
  assert(!messages.some((message) => message.includes(": Fetching ")));
  assert.deepEqual(
    f.calls.map(([tool]) => tool),
    ["cp", "cp"],
  );
});

test("normalizes a commit revision and rejects a conflicting pin before reusing cached files", async (t) => {
  const f = fixture(t);
  const commit = "ab".repeat(20);
  const child = {
    ...catalog.child,
    source: { ...catalog.child.source, revision: commit.toUpperCase(), expectedCommit: commit },
  };
  f.setCommit(commit);

  await refreshVendor({ child }, f.output, ["child"], f);
  assert.equal(f.calls.find((args) => args.includes("fetch"))?.at(-1), commit);

  f.calls.length = 0;
  await assert.rejects(
    () => refreshVendor({ child: { ...child, source: { ...child.source, revision: pinned } } }, f.output, ["child"], f),
    /Commit revision does not match expectedCommit/,
  );
  assert.equal(f.calls.length, 0);
});

test("fetches in parallel, shares identical cache entries, and copies in catalog resolution order", async (t) => {
  const f = fixture(t);
  const entries = { ...catalog, alias: catalog.parent };
  let active = 0;
  let peak = 0;
  const command: Command = async (tool, args) => {
    if (tool === "git" && args.includes("fetch")) {
      peak = Math.max(peak, ++active);
      await setImmediate();
      --active;
    }
    return f.command(tool, args);
  };

  await refreshVendor(entries, f.output, ["parent", "alias"], { ...f, command });
  assert.equal(peak, 2);
  assert.equal(f.calls.filter((args) => args.includes("fetch")).length, 2);
  assert.deepEqual(
    f.calls.filter(([tool]) => tool === "cp").map((args) => path.relative(f.cache, args[2]).split(path.sep)[1]),
    ["parent", "child", "parent"],
  );
});

test("reports each package's Git transfer progress across stderr chunks", async (t) => {
  const f = fixture(t);
  const updates: [string, number][] = [];
  const command: Command = (tool, args, options) => {
    if (tool === "git" && args.includes("fetch")) {
      assert(args.includes("--progress"));
      assert.equal(options?.timeoutMs, 120_000);
      options?.onStderr?.("remote: Counting objects: 50% (5/10)\rReceiving obj");
      options?.onStderr?.("ects:  25% (5/20)\rReceiving objects: 75% (15/20)\r");
    }
    return f.command(tool, args);
  };
  await refreshVendor(catalog, f.output, ["child"], {
    ...f,
    command,
    packageProgress: (title) => ({
      status: () => {},
      received: (percent) => updates.push([title, percent]),
      finish: () => {},
    }),
  });
  const title = `==> [1/1] child (${pinned})`;
  assert.deepEqual(updates, [
    [title, 25],
    [title, 75],
  ]);
});

test("rejects packages and dependencies missing from the catalog before copying", async (t) => {
  const f = fixture(t);
  await assert.rejects(() => refreshVendor(catalog, f.output, ["missing"], f), /Unknown vendor package: missing/);
  await assert.rejects(
    () => refreshVendor({ parent: catalog.parent }, f.output, ["parent"], f),
    /Unknown vendor package: child/,
  );
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.output), false);
});

test("rejects string-valued dependencies before they can be interpreted as package names", async (t) => {
  const f = fixture(t);
  const entries: PackageCatalog = {
    parent: { ...catalog.parent, ...JSON.parse('{"dependencies":"a"}') },
    a: catalog.child,
  };
  await assert.rejects(() => refreshVendor(entries, f.output, ["parent"], f), /Invalid dependencies for parent/);
  assert.equal(f.calls.length, 0);
});

test("rejects absolute and parent-relative file mappings before fetching", async (t) => {
  const f = fixture(t);
  const invalid = [
    ["/include", "./"],
    ["include", "/"],
    ["include", "/include"],
    ["../../../include", "./"],
    ["include", "../../.."],
    ["include/../include", "./"],
    ["include", "lib/../include"],
  ];

  for (const [source, destination] of invalid) {
    await assert.rejects(
      () => refreshVendor({ child: { ...catalog.child, files: [{ source, destination }] } }, f.output, ["child"], f),
      /Invalid files (source|destination) path/,
    );
  }
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.output), false);
});

test("rejects invalid files entries before fetching", async (t) => {
  const f = fixture(t);
  for (const [input, expected] of [
    ['{"include": "./"}', /files must be an array/],
    ['[["include", "./"]]', /Invalid files entry/],
    ['[{"source":"include","destination":1}]', /Invalid files destination path/],
  ] as const) {
    const entries = { child: { ...catalog.child, files: JSON.parse(input) } };
    await assert.rejects(() => refreshVendor(entries, f.output, ["child"], f), expected);
  }
  assert.equal(f.calls.length, 0);
});

test("an empty files array verifies the pin without archiving the repository", async (t) => {
  const f = fixture(t);
  const entries = { child: { ...catalog.child, files: [] } };
  await refreshVendor(entries, f.output, ["child"], f);
  assert(f.calls.some((args) => args.includes("rev-parse")));
  assert(!f.calls.some(([tool, ...args]) => tool === "tar" || args.includes("archive")));
  assert.deepEqual(fs.readdirSync(f.output), []);
});

test("copies into ./ by basename and merges an explicit directory at its exact destination", async (t) => {
  const f = fixture(t);
  const entries: PackageCatalog = {
    parent: { ...catalog.parent, files: [{ source: "./include/", destination: "./" }] },
    child: { ...catalog.child, files: [{ source: "include/lib", destination: "include/lib" }] },
  };
  const command: Command = (tool, args) => {
    if (tool === "tar") {
      const directory = path.join(args[3], "include/lib");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, args[1].includes("/child/") ? "child.hpp" : "parent.hpp"), "content");
      return "";
    }
    return f.command(tool, args);
  };

  await refreshVendor(entries, f.output, ["parent"], { ...f, command });
  assert.deepEqual(fs.readdirSync(path.join(f.output, "include/lib")).sort(), ["child.hpp", "parent.hpp"]);
});

test("rejects symlinks encountered while merging directories or resolving a destination", async (t) => {
  const f = fixture(t);
  const command: Command = (tool, args) => {
    if (tool === "tar" && args[1].includes("/parent/")) {
      const directory = path.join(args[3], "include");
      fs.mkdirSync(path.join(directory, "actual"), { recursive: true });
      fs.symlinkSync("actual", path.join(directory, "link"));
      return "";
    }
    if (tool === "tar") {
      const directory = path.join(args[3], "include/link");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "child.hpp"), "content");
      return "";
    }
    return f.command(tool, args);
  };

  await assert.rejects(
    () => refreshVendor(catalog, f.output, ["parent"], { ...f, command }),
    /Cannot copy over a symlink/,
  );
  const entries: PackageCatalog = {
    ...catalog,
    child: { ...catalog.child, files: [{ source: "include", destination: "include/link/nested" }] },
  };
  await assert.rejects(
    () => refreshVendor(entries, f.output, ["parent"], { ...f, command }),
    /Expected a directory without symlinks/,
  );
  assert.equal(fs.existsSync(f.output), false);
});

test("rejects a source selected through a symlink", async (t) => {
  const f = fixture(t);
  const entries: PackageCatalog = {
    child: { ...catalog.child, files: [{ source: "include/link/child.hpp", destination: "./" }] },
  };
  const command: Command = (tool, args) => {
    if (tool === "tar") {
      const directory = path.join(args[3], "include");
      fs.mkdirSync(path.join(directory, "actual"), { recursive: true });
      fs.writeFileSync(path.join(directory, "actual/child.hpp"), "content");
      fs.symlinkSync("actual", path.join(directory, "link"));
      return "";
    }
    return f.command(tool, args);
  };

  await assert.rejects(
    () => refreshVendor(entries, f.output, ["child"], { ...f, command }),
    /Expected a directory without symlinks/,
  );
  assert.equal(fs.existsSync(f.output), false);
});

test("preserves the existing vendor if either fetching or copying fails", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.output);
  const original = path.join(f.output, "existing");
  fs.writeFileSync(original, "previous files");

  f.setCommit("2".repeat(40));
  await assert.rejects(() => refreshVendor(catalog, f.output, ["parent"], f), /Git commit mismatch/);
  assert.equal(fs.readFileSync(original, "utf8"), "previous files");

  f.setCommit(pinned);
  f.rejectCopy();
  await assert.rejects(() => refreshVendor(catalog, f.output, ["parent"], f), /simulated copy failure/);
  assert.equal(fs.readFileSync(original, "utf8"), "previous files");
  assert(!fs.readdirSync(path.dirname(f.output)).some((name) => name.startsWith(".pqrs-vendor-")));
});

test("rejects overlapping cache and output paths even with a symlink alias", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.output);
  const original = path.join(f.output, "existing");
  fs.writeFileSync(original, "previous files");
  fs.symlinkSync(f.output, f.cache);

  await assert.rejects(
    () => refreshVendor(catalog, f.output, ["child"], { ...f, cache: path.join(f.cache, "subcache") }),
    /vendor output must be separate/,
  );
  await assert.rejects(
    () => refreshVendor(catalog, path.join(f.output, "child"), ["child"], f),
    /vendor output must be separate/,
  );
  assert.equal(fs.readFileSync(original, "utf8"), "previous files");
  assert.equal(f.calls.length, 0);
});

test("rejects cache and output aliases that differ only in case", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.output);
  const alias = path.join(path.dirname(f.output), "VENDOR");
  if (!fs.existsSync(alias)) {
    t.skip("requires a case-insensitive filesystem");
    return;
  }

  await assert.rejects(
    () => refreshVendor(catalog, alias, ["child"], { ...f, cache: path.join(f.output, "subcache") }),
    /vendor output must be separate/,
  );
  assert.equal(f.calls.length, 0);
  assert.deepEqual(fs.readdirSync(f.output), []);
});

test("leaves unrelated cache staging directories and rejects symlinked cache metadata", async (t) => {
  const f = fixture(t);
  const repositoryCache = path.join(f.cache, "example/child");
  const pathsHash = createHash("sha256")
    .update(JSON.stringify(["include"]))
    .digest("hex");
  const key = `${pinned}-${pathsHash}`;
  const legacy = path.join(repositoryCache, `.${key}.partial`);
  fs.mkdirSync(legacy, { recursive: true });
  const original = path.join(legacy, "existing");
  fs.writeFileSync(original, "keep");

  await refreshVendor(catalog, f.output, ["child"], f);
  assert.equal(fs.readFileSync(original, "utf8"), "keep");

  const marker = path.join(repositoryCache, key, "last-used");
  fs.unlinkSync(marker);
  fs.symlinkSync(original, marker);
  const originalTime = fs.statSync(original).mtimeMs;
  f.calls.length = 0;
  await assert.rejects(() => refreshVendor(catalog, f.output, ["child"], f), /Invalid vendor cache entry/);
  assert.equal(fs.statSync(original).mtimeMs, originalTime);
  assert.equal(f.calls.length, 0);
});

test("refetches a cache entry whose selected files are missing without replacing the vendor on failure", async (t) => {
  const f = fixture(t);
  const entries = { child: { ...catalog.child, files: [{ source: "include/child.hpp", destination: "./" }] } };
  await refreshVendor(entries, f.output, ["child"], f);
  const repoCache = path.join(f.cache, "example/child");
  const cacheEntry = path.join(repoCache, fs.readdirSync(repoCache)[0]);
  const header = path.join(cacheEntry, "files/include/child.hpp");
  const marker = path.join(cacheEntry, "last-used");
  const installed = path.join(f.output, "child.hpp");
  fs.unlinkSync(header);
  const markerBefore = fs.statSync(marker).mtimeMs;

  f.setCommit("2".repeat(40));
  await assert.rejects(() => refreshVendor(entries, f.output, ["child"], f), /Git commit mismatch/);
  assert.equal(fs.readFileSync(installed, "utf8"), "content");
  assert.equal(fs.statSync(marker).mtimeMs, markerBefore);

  f.setCommit(pinned);
  f.calls.length = 0;
  await refreshVendor(entries, f.output, ["child"], f);
  assert(f.calls.some((args) => args.includes("fetch")));
  assert.equal(fs.readFileSync(header, "utf8"), "content");

  f.calls.length = 0;
  await refreshVendor(entries, f.output, ["child"], f);
  assert(!f.calls.some((args) => args.includes("fetch")));
});

test("prunes old cache entries and renews the entries used in this run", async (t) => {
  const f = fixture(t);
  await refreshVendor(catalog, f.output, ["child"], f);
  const repositoryCache = path.join(f.cache, "example/child");
  const used = path.join(repositoryCache, fs.readdirSync(repositoryCache)[0]);
  const stale = path.join(f.cache, "example/stale", `${pinned}-${"b".repeat(64)}`);
  const recent = path.join(f.cache, "example/recent", `${pinned}-${"c".repeat(64)}`);
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000);
  for (const [entry, age] of [
    [stale, daysAgo(31)],
    [recent, daysAgo(29)],
  ] as const) {
    fs.mkdirSync(entry, { recursive: true });
    const marker = path.join(entry, "last-used");
    fs.writeFileSync(marker, "");
    fs.utimesSync(marker, age, age);
  }
  const usedMarker = path.join(used, "last-used");
  fs.utimesSync(usedMarker, daysAgo(31), daysAgo(31));

  const abandoned = path.join(repositoryCache, ".pqrs-vendor-cache-abandoned");
  const unowned = path.join(repositoryCache, ".pqrs-vendor-cache-unowned");
  for (const [directory, content] of [
    [abandoned, path.basename(used)],
    [unowned, "keep"],
  ]) {
    fs.mkdirSync(directory);
    const marker = path.join(directory, "vendor-cache-workspace");
    fs.writeFileSync(marker, content);
    fs.utimesSync(marker, daysAgo(31), daysAgo(31));
  }
  await refreshVendor(catalog, f.output, ["child"], f);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.existsSync(unowned), true);
  assert.equal(fs.existsSync(recent), true);
  assert.ok(fs.statSync(usedMarker).mtime > daysAgo(1));
});

test("leaves unrelated staging and backup directories untouched", async (t) => {
  const f = fixture(t);
  const parent = path.dirname(f.output);
  const unrelated = [
    `${f.output}.vendor-package-manager-stage`,
    `${f.output}.vendor-package-manager-backup`,
    path.join(parent, ".pqrs-vendor-unmarked"),
    path.join(parent, ".pqrs-vendor-another-output"),
  ];
  for (const directory of unrelated) {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "existing"), "keep");
  }
  fs.writeFileSync(path.join(unrelated[3], "vendor-output"), path.join(parent, "other-vendor"));

  await refreshVendor(catalog, f.output, ["child"], f);
  for (const directory of unrelated) {
    assert.equal(fs.readFileSync(path.join(directory, "existing"), "utf8"), "keep");
  }
  assert.equal(fs.existsSync(path.join(f.output, "existing")), false);
});

function interruptedPublication(output: string) {
  const workspace = fs.mkdtempSync(path.join(fs.realpathSync(path.dirname(output)), ".pqrs-vendor-"));
  fs.writeFileSync(path.join(workspace, "vendor-output"), path.join(path.dirname(workspace), path.basename(output)));
  const backup = path.join(workspace, "backup");
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, "existing"), "previous files");
  fs.mkdirSync(path.join(workspace, "staging"));
  return { backup, workspace };
}

test("a read-only backup does not block a successful update or the next refresh", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("requires ordinary filesystem permissions");
    return;
  }
  const f = fixture(t);
  const parent = path.dirname(f.output);
  const readOnly = path.join(f.output, "read-only");
  fs.mkdirSync(readOnly, { recursive: true });
  fs.writeFileSync(path.join(readOnly, "previous"), "previous files");
  fs.chmodSync(readOnly, 0o500);
  const warnings = t.mock.method(console, "warn", () => {});
  const workspaces = () =>
    fs
      .readdirSync(parent)
      .filter((name) => name.startsWith(".pqrs-vendor-"))
      .map((name) => path.join(parent, name));

  try {
    await refreshVendor(catalog, f.output, ["child"], f);
    assert.equal(fs.readFileSync(path.join(f.output, "include/child.hpp"), "utf8"), "content");
    const [workspace] = workspaces();
    assert(workspace);
    const backup = path.join(workspace, "backup/read-only");
    assert.equal(fs.readFileSync(path.join(backup, "previous"), "utf8"), "previous files");
    assert(fs.existsSync(path.join(workspace, "vendor-output")));

    await refreshVendor(catalog, f.output, ["child"], f);
    assert.equal(warnings.mock.callCount(), 2);

    fs.chmodSync(backup, 0o700);
    await refreshVendor(catalog, f.output, ["child"], f);
    assert.deepEqual(workspaces(), []);
  } finally {
    for (const directory of [readOnly, ...workspaces().map((workspace) => path.join(workspace, "backup/read-only"))]) {
      if (fs.existsSync(directory)) {
        fs.chmodSync(directory, 0o700);
      }
    }
  }
});

test("recovers an interrupted publication before attempting the next refresh", async (t) => {
  const f = fixture(t);
  const { workspace } = interruptedPublication(f.output);
  f.setCommit("2".repeat(40));

  await assert.rejects(() => refreshVendor(catalog, f.output, ["parent"], f), /Git commit mismatch/);
  assert.equal(fs.readFileSync(path.join(f.output, "existing"), "utf8"), "previous files");
  assert.equal(fs.existsSync(workspace), false);
});

test("recovers a differently cased output only when both names refer to the same filesystem path", async (t) => {
  const f = fixture(t);
  const parent = path.dirname(f.output);
  const alias = path.join(parent, "VENDOR");
  fs.mkdirSync(path.join(parent, "case-probe"));
  const samePath = fs.existsSync(path.join(parent, "CASE-PROBE"));
  const { backup, workspace } = interruptedPublication(f.output);
  f.setCommit("2".repeat(40));

  await assert.rejects(() => refreshVendor(catalog, alias, ["parent"], f), /Git commit mismatch/);
  if (samePath) {
    assert.equal(fs.readFileSync(path.join(alias, "existing"), "utf8"), "previous files");
    assert(fs.readdirSync(parent).includes(path.basename(f.output)));
    assert.equal(fs.existsSync(workspace), false);
  } else {
    assert.equal(fs.existsSync(alias), false);
    assert.equal(fs.readFileSync(path.join(backup, "existing"), "utf8"), "previous files");
  }
});

test("keeps the backup if the output was recreated after an interrupted publication", async (t) => {
  const f = fixture(t);
  const { backup } = interruptedPublication(f.output);
  fs.mkdirSync(f.output);
  fs.writeFileSync(path.join(f.output, "external"), "external files");

  await assert.rejects(() => refreshVendor(catalog, f.output, ["parent"], f), /Cannot restore vendor backup/);
  assert.equal(fs.readFileSync(path.join(f.output, "external"), "utf8"), "external files");
  assert.equal(fs.readFileSync(path.join(backup, "existing"), "utf8"), "previous files");
});
