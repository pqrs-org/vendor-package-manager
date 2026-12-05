import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { parseCatalog } from "../src/catalog.ts";
import { type PackageCatalog, refreshVendor } from "../src/vendor.ts";

const url = "https://releases.example/pkg.tar.gz";

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "vendor-archive-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const wrapper = path.join(directory, "pkg-v1");
  fs.mkdirSync(path.join(wrapper, "include"), { recursive: true });
  fs.writeFileSync(path.join(wrapper, "include", "pkg.h"), "header");
  fs.writeFileSync(path.join(wrapper, "notes.txt"), "release notes");
  const file = path.join(directory, "package.tar.gz");
  const include = path.join(wrapper, "include");
  fs.chmodSync(include, 0o555);
  try {
    execFileSync("tar", ["-czf", file, "-C", directory, "pkg-v1"]);
  } finally {
    fs.chmodSync(include, 0o755);
  }
  const archive = fs.readFileSync(file);
  const catalog = {
    pkg: {
      source: {
        type: "archive",
        url,
        sha256: createHash("sha256").update(archive).digest("hex"),
        stripComponents: 1,
      },
    },
  } satisfies PackageCatalog;
  const cache = path.join(directory, "cache");
  const output = path.join(directory, "vendor");
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, "manual");
    assert(init?.signal);
    requests.push(String(input));
    return String(input) === url
      ? Response.redirect("https://cdn.example/pkg.tar.gz")
      : new Response(archive, { headers: { "content-length": String(archive.byteLength) } });
  };
  return { catalog, cache, output, requests, fetcher };
}

test("installs a pinned tar.gz and caches only the selected paths", async (t) => {
  const f = fixture(t);
  const catalog = parseCatalog(JSON.stringify(f.catalog));
  await refreshVendor(catalog, f.output, ["pkg"], f);
  assert.deepEqual(f.requests, [url, "https://cdn.example/pkg.tar.gz"]);
  assert.equal(fs.readFileSync(path.join(f.output, "include", "pkg.h"), "utf8"), "header");
  assert.deepEqual(fs.readdirSync(f.output), ["include"]);
  const archiveCache = path.join(f.cache, ".archives", "sha256");
  const [entry] = fs.readdirSync(archiveCache);
  assert.deepEqual(fs.readdirSync(path.join(archiveCache, entry, "files")), ["include"]);
  const expired = path.join(archiveCache, `${"f".repeat(64)}-${"a".repeat(64)}`);
  fs.mkdirSync(expired);
  const marker = path.join(expired, "last-used");
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, 0, 0);
  await refreshVendor(catalog, f.output, ["pkg"], f);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(fs.readdirSync(archiveCache), [entry]);

  const incompatible = { pkg: { source: { ...f.catalog.pkg.source, stripComponents: 0 } } };
  await assert.rejects(() => refreshVendor(incompatible, f.output, ["pkg"], f), /ENOENT/);
  assert.equal(f.requests.length, 4);
  assert.equal(fs.readFileSync(path.join(f.output, "include", "pkg.h"), "utf8"), "header");
});

test("rejects a mismatched archive before extraction or replacement", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.output);
  fs.writeFileSync(path.join(f.output, "existing.txt"), "keep");
  const catalog = { pkg: { source: { ...f.catalog.pkg.source, sha256: "0".repeat(64) } } };
  await assert.rejects(
    () =>
      refreshVendor(catalog, f.output, ["pkg"], {
        ...f,
        command: () => assert.fail("An unverified archive must never reach tar"),
      }),
    /Archive SHA-256 mismatch/,
  );
  assert.deepEqual(fs.readdirSync(f.output), ["existing.txt"]);
  assert.deepEqual(fs.readdirSync(path.join(f.cache, ".archives", "sha256")), []);
});

test("prunes expired archive workspaces left with read-only directories", async (t) => {
  const f = fixture(t);
  const archives = path.join(f.cache, ".archives", "sha256");
  const expired = path.join(archives, ".pqrs-vendor-cache-interrupted");
  const unowned = path.join(archives, ".pqrs-vendor-cache-unowned");
  const marker = path.join(expired, "vendor-cache-workspace");
  const digest = "1".repeat(64);
  fs.mkdirSync(expired, { recursive: true });
  fs.writeFileSync(marker, `${digest}-${digest}`);
  fs.utimesSync(marker, 0, 0);
  const readOnlyDirectories = [expired, unowned].map((workspace) => path.join(workspace, "extracted", "include"));
  try {
    for (const directory of readOnlyDirectories) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "pkg.h"), "header");
      fs.chmodSync(directory, 0o500);
    }
    await refreshVendor(f.catalog, f.output, ["pkg"], f);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.statSync(readOnlyDirectories[1]).mode & 0o777, 0o500);
  } finally {
    for (const directory of readOnlyDirectories) {
      if (fs.existsSync(directory)) {
        fs.chmodSync(directory, 0o700);
      }
    }
  }
});
