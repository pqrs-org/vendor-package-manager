import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { type Command, cacheDirectory, type PackageCatalog, refreshVendor } from "../src/vendor.ts";

const pinned = "1".repeat(40);
const catalog: PackageCatalog = {
  parent: { repository: "example/parent", revision: "v1.0.0", expectedCommit: pinned, dependencies: ["child"] },
  child: { repository: "example/child", revision: pinned, expectedCommit: pinned },
  unused: { repository: "example/unused", revision: pinned, expectedCommit: pinned },
};

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "vendor-manager-test-"));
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
  const command: Command = (tool, args, onStderr) => {
    if (tool === "git" && args.includes("fetch")) {
      assert(args.includes("--progress"));
      onStderr?.("remote: Counting objects: 50% (5/10)\rReceiving obj");
      onStderr?.("ects:  25% (5/20)\rReceiving objects: 75% (15/20)\r");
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
  assert.equal(fs.existsSync(`${f.output}.vendor-package-manager-stage`), false);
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

  await refreshVendor(catalog, f.output, ["child"], f);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(recent), true);
  assert.ok(fs.statSync(usedMarker).mtime > daysAgo(1));
});

test("recovers an interrupted publication before attempting the next refresh", async (t) => {
  const f = fixture(t);
  const backup = `${f.output}.vendor-package-manager-backup`;
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, "existing"), "previous files");
  f.setCommit("2".repeat(40));

  await assert.rejects(() => refreshVendor(catalog, f.output, ["parent"], f), /Git commit mismatch/);
  assert.equal(fs.readFileSync(path.join(f.output, "existing"), "utf8"), "previous files");
});
