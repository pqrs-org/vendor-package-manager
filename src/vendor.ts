import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { type Command, runCommand } from "./command.ts";
import { mapInParallel } from "./parallel.ts";
import { beginPublication } from "./publication.ts";

export type VendorPackage = {
  repository: string;
  revision: string;
  expectedCommit: string;
  dependencies?: string[];
  files?: Record<string, string>;
};

type FileMapping = [source: string, destination: string];

export type PackageCatalog = Record<string, VendorPackage>;
export type { Command } from "./command.ts";
export type ProgressReporter = (message: string) => void;

type PackageReporter = {
  status: (status: string, message: string) => void;
  received?: (percent: number) => void;
};

type PackageProgress = Required<PackageReporter> & { finish: (success: boolean) => void };

type RefreshOptions = {
  cache: string;
  command?: Command;
  report?: ProgressReporter;
  packageProgress?: (title: string) => PackageProgress;
};

const fetchTimeoutMs = 120_000;
const cacheLifetime = 30 * 24 * 60 * 60 * 1000;
const namePattern = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const commitPattern = /^[a-f0-9]{40}$/;
const cacheEntryPattern = /^[a-f0-9]{40}-[a-f0-9]{64}$/;
const cacheWorkspacePrefix = ".pqrs-vendor-cache-";
const cacheWorkspaceMarker = "vendor-cache-workspace";

export function cacheDirectory(env = process.env, home = homedir()): string {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".cache");
  return path.join(base, "pqrs-vendor-package-manager", "files-v1");
}

function packagesInCopyOrder(catalog: PackageCatalog, packages: string[]): string[] {
  const selected = new Set<string>();
  function visit(name: string) {
    if (!Object.hasOwn(catalog, name)) {
      throw new Error(`Unknown vendor package: ${name}`);
    }
    if (selected.has(name)) {
      return;
    }
    selected.add(name);
    for (const dependency of catalog[name].dependencies ?? []) {
      visit(dependency);
    }
  }

  for (const name of packages) {
    visit(name);
  }
  return [...selected];
}

function relativeFilePath(value: unknown, field: "source" | "destination"): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    path.posix.isAbsolute(value) ||
    value.split("/").includes("..")
  ) {
    throw new Error(`Invalid files ${field} path: ${JSON.stringify(value)}`);
  }
  return path.posix.normalize(value).replace(/\/$/, "");
}

function fileMappings(config: VendorPackage): FileMapping[] {
  const files = config.files === undefined ? { include: "./" } : config.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new Error("files must be an object mapping source paths to destination paths");
  }
  return Object.entries(files).map(([source, destination]) => [
    relativeFilePath(source, "source"),
    relativeFilePath(destination, "destination"),
  ]);
}

function checkDirectories(root: string, directory: string, create: boolean) {
  let current = root;
  for (const part of [".", ...directory.split("/")]) {
    current = path.join(current, part);
    const entry = existingEntry(current);
    if (!entry && create) {
      fs.mkdirSync(current);
    } else if (!entry?.isDirectory()) {
      throw new Error(`Expected a directory without symlinks: ${current}`);
    }
  }
}

async function fetchPackage(
  config: VendorPackage,
  directory: string,
  command: Command,
  report: PackageReporter,
): Promise<void> {
  const { repository, revision, expectedCommit } = config;
  const ref = commitPattern.test(revision) ? revision : `refs/tags/${revision}`;
  await command("git", ["init", "--bare", directory]);
  const repo = ["--no-replace-objects", "--git-dir", directory];
  report.status("Fetching", `Fetching ${repository} (${ref})`);
  let incomplete = "";
  const onStderr =
    report.received &&
    ((chunk: string) => {
      const lines = (incomplete + chunk).split(/[\r\n]+/);
      incomplete = (lines.pop() ?? "").slice(-1024);
      for (const line of lines) {
        const match = /^(?:remote: )?(?:Receiving|Unpacking) objects:\s*(\d{1,3})%/.exec(line);
        if (match) {
          report.received?.(Math.min(100, Number(match[1])));
        }
      }
    });
  await command(
    "git",
    [
      ...repo,
      "fetch",
      "--depth=1",
      "--no-tags",
      ...(onStderr ? ["--progress"] : []),
      "--",
      `https://github.com/${repository}.git`,
      ref,
    ],
    { onStderr, timeoutMs: fetchTimeoutMs },
  );
  const actual = await command("git", [...repo, "rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  if (actual !== expectedCommit) {
    throw new Error(`Git commit mismatch for ${repository}: expected ${expectedCommit}, got ${actual}`);
  }
}

async function cachePackage(
  cache: string,
  name: string,
  config: VendorPackage,
  paths: string[],
  command: Command,
  pending: Map<string, Promise<void>>,
  report: PackageReporter,
): Promise<string> {
  const { repository, revision, expectedCommit } = config;
  const parts = repository.split("/");
  if (
    parts.length !== 2 ||
    !parts.every((part) => namePattern.test(part)) ||
    !commitPattern.test(expectedCommit) ||
    !/^[\w][\w./+-]*$/.test(revision)
  ) {
    throw new Error(`Invalid lock entry for ${name}`);
  }

  const pathHash = createHash("sha256").update(JSON.stringify(paths)).digest("hex");
  const repositoryCache = path.join(cache, repository);
  const key = `${expectedCommit}-${pathHash}`;
  const entry = path.join(repositoryCache, key);
  // Aliases can share a cache entry, including on case-insensitive filesystems.
  const pendingKey = entry.toLowerCase();
  for (let previous = pending.get(pendingKey); previous; previous = pending.get(pendingKey)) {
    await previous;
  }
  checkDirectories(cache, repository, true);
  const cached = existingEntry(entry);
  if (cached) {
    if (
      !cached.isDirectory() ||
      !existingEntry(path.join(entry, "last-used"))?.isFile() ||
      !existingEntry(path.join(entry, "files"))?.isDirectory()
    ) {
      throw new Error(`Invalid vendor cache entry: ${entry}`);
    }
    report.status("Cached", "Using cached files");
    return entry;
  }

  async function populate() {
    const staging = fs.mkdtempSync(path.join(repositoryCache, cacheWorkspacePrefix));
    try {
      fs.writeFileSync(path.join(staging, cacheWorkspaceMarker), key);
      fs.mkdirSync(path.join(staging, "entry", "files"), { recursive: true });
      const directory = path.join(staging, "repository.git");
      await fetchPackage(config, directory, command, report);
      if (paths.length > 0) {
        report.status("Extracting", "Extracting files");
        const archive = path.join(staging, "package.tar");
        await command("git", [
          "--literal-pathspecs",
          "--no-replace-objects",
          "--git-dir",
          directory,
          "archive",
          "--format=tar",
          `--output=${archive}`,
          expectedCommit,
          "--",
          ...paths,
        ]);
        const files = path.join(staging, "entry", "files");
        await command("tar", ["-xf", archive, "-C", files]);
        for (const source of paths) {
          checkDirectories(files, path.posix.dirname(source), false);
          fs.lstatSync(path.join(files, source));
        }
      }
      fs.writeFileSync(path.join(staging, "entry", "last-used"), "");
      fs.renameSync(path.join(staging, "entry"), entry);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  const preparation = populate();
  pending.set(pendingKey, preparation);
  try {
    await preparation;
  } finally {
    pending.delete(pendingKey);
  }
  return entry;
}

async function copyEntry(source: string, target: string, command: Command) {
  const sourceEntry = fs.lstatSync(source);
  const targetEntry = existingEntry(target);
  if (targetEntry?.isSymbolicLink()) {
    throw new Error(`Cannot copy over a symlink: ${target}`);
  }
  if (targetEntry && sourceEntry.isDirectory() !== targetEntry.isDirectory()) {
    throw new Error(`Conflicting file types at vendor destination: ${target}`);
  }
  if (targetEntry?.isDirectory()) {
    for (const name of fs.readdirSync(source)) {
      await copyEntry(path.join(source, name), path.join(target, name), command);
    }
  } else {
    await command("cp", ["-RP", source, target]);
  }
}

async function copyPackage(entry: string, mappings: FileMapping[], output: string, command: Command) {
  const files = path.join(entry, "files");
  for (const [source, destination] of mappings) {
    const target = destination === "." ? path.posix.basename(source) : destination;
    checkDirectories(files, path.posix.dirname(source), false);
    checkDirectories(output, path.posix.dirname(target), true);
    // Use the exact target even when a previous mapping already created the directory.
    await copyEntry(path.join(files, source), path.join(output, target), command);
  }
  const now = new Date();
  fs.utimesSync(path.join(entry, "last-used"), now, now);
}

function existingEntry(name: string) {
  return fs.lstatSync(name, { throwIfNoEntry: false });
}

function canonicalPath(name: string): string {
  const absolute = path.resolve(name);
  if (existingEntry(absolute)) {
    return fs.realpathSync(absolute);
  }
  return path.join(canonicalPath(path.dirname(absolute)), path.basename(absolute));
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function checkedOutput(requested: string, cache: string): string {
  const entry = existingEntry(requested);
  if (entry && !entry.isDirectory()) {
    throw new Error(`The vendor output is not a directory: ${requested}`);
  }
  const output = canonicalPath(requested);
  // Check cache containment in both directions because publication replaces the output tree
  // and cache cleanup can remove anything stored under an expired entry.
  if (
    containsPath(output, fs.realpathSync(process.cwd())) ||
    containsPath(output, cache) ||
    containsPath(cache, output)
  ) {
    throw new Error("The vendor output must be separate from the working directory and cache");
  }
  return output;
}

function pruneCache(cache: string) {
  const cutoff = Date.now() - cacheLifetime;
  const directories = (parent: string, pattern: RegExp) =>
    fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => path.join(parent, entry.name));

  for (const owner of directories(cache, namePattern)) {
    for (const repository of directories(owner, namePattern)) {
      for (const entry of directories(repository, cacheEntryPattern)) {
        const lastUsed = existingEntry(path.join(entry, "last-used"));
        if (lastUsed?.isFile() && lastUsed.mtimeMs < cutoff) {
          fs.rmSync(entry, { recursive: true });
        }
      }
      for (const workspace of directories(repository, /^\.pqrs-vendor-cache-/)) {
        const marker = path.join(workspace, cacheWorkspaceMarker);
        const stat = existingEntry(marker);
        if (stat?.isFile() && stat.mtimeMs < cutoff && cacheEntryPattern.test(fs.readFileSync(marker, "utf8"))) {
          fs.rmSync(workspace, { recursive: true });
        }
      }
    }
  }
}

// The CLI holds an OS lock for the entire refresh, including cache cleanup.
export async function refreshVendor(
  catalog: PackageCatalog,
  destination: string,
  packages: string[],
  options: RefreshOptions,
) {
  const { report } = options;
  report?.(`==> Resolving dependencies for ${packages.join(", ")}`);
  const selected = packagesInCopyOrder(catalog, packages);
  if (!selected.length) {
    throw new Error("The vendor lockfile contains no packages");
  }
  for (const name of selected) {
    const dependencies = catalog[name].dependencies;
    if (dependencies?.length) {
      report?.(`    ${name} depends on ${dependencies.join(", ")}`);
    }
  }
  const packagesToPrepare = selected.map((name) => ({ name, mappings: fileMappings(catalog[name]) }));
  const packageCount = `${selected.length} package${selected.length === 1 ? "" : "s"}`;

  const requested = path.resolve(destination);
  if (requested === path.parse(requested).root) {
    throw new Error("The vendor output cannot be a filesystem root");
  }
  const cachePath = canonicalPath(options.cache);
  const parent = fs.realpathSync(path.dirname(requested));
  const normalizedOutput = path.join(parent, path.basename(requested));
  checkedOutput(normalizedOutput, cachePath);
  fs.mkdirSync(cachePath, { recursive: true });
  // Recheck after creation in case the filesystem resolves a differently cased path to the same directory.
  const cache = fs.realpathSync(cachePath);
  const output = checkedOutput(normalizedOutput, cache);

  const publication = beginPublication(output);
  try {
    report?.(`==> Preparing ${packageCount}`);
    const command = options.command ?? runCommand;
    const pending = new Map<string, Promise<void>>();
    const prepared = await mapInParallel(packagesToPrepare, async ({ name, mappings }, index) => {
      const config = catalog[name];
      const label = `[${index + 1}/${selected.length}] ${name}`;
      const title = `==> ${label} (${config.revision})`;
      const progress = options.packageProgress?.(title);
      if (!progress) {
        report?.(title);
      }
      const reportPackage: PackageReporter = progress ?? {
        status: (_status, message) => report?.(`    ${label}: ${message}`),
      };
      let success = false;
      try {
        const paths = [...new Set(mappings.map(([source]) => source))].sort();
        const entry = await cachePackage(cache, name, config, paths, command, pending, reportPackage);
        success = true;
        return { entry, mappings };
      } finally {
        progress?.finish(success);
      }
    });
    // Copy in dependency resolution order so overlapping mappings behave deterministically.
    for (const { entry, mappings } of prepared) {
      await copyPackage(entry, mappings, publication.staging, command);
    }
    publication.publish();
  } finally {
    publication.close();
  }

  try {
    pruneCache(cache);
  } catch (error) {
    console.warn(`Could not prune the vendor cache: ${error}`);
  }
  report?.(`==> Installed ${packageCount} in ${output}`);
}
