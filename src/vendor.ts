import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { mapInParallel } from "./parallel.ts";

export type VendorPackage = {
  repository: string;
  revision: string;
  expectedCommit: string;
  dependencies?: string[];
  files?: [source: string, destination: string][];
};

export type PackageCatalog = Record<string, VendorPackage>;
export type Command = (
  executable: string,
  args: string[],
  onStderr?: (chunk: string) => void,
) => string | Promise<string>;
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

const cacheLifetime = 30 * 24 * 60 * 60 * 1000;
const namePattern = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const commitPattern = /^[a-f0-9]{40}$/;
const cacheEntryPattern = /^[a-f0-9]{40}-[a-f0-9]{64}$/;

export function cacheDirectory(env = process.env, home = homedir()): string {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".cache");
  return path.join(base, "pqrs-vendor-package-manager", "files-v1");
}

const execFileAsync = promisify(execFile);

async function run(executable: string, args: string[], onStderr?: (chunk: string) => void): Promise<string> {
  const operation = execFileAsync(executable, args, onStderr ? { env: { ...process.env, LC_ALL: "C" } } : {});
  operation.child.stdin?.end();
  if (onStderr) {
    operation.child.stderr?.setEncoding("utf8").on("data", onStderr);
  }
  const { stdout } = await operation;
  return stdout.trim();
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

function inside(root: string, name: string): string {
  const resolved = path.resolve(root, name.replace(/^\/+/, ""));
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes the vendor directory: ${name}`);
  }
  return resolved;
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
      incomplete = lines.pop() ?? "";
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
    onStderr,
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
  if (fs.existsSync(path.join(entry, "last-used"))) {
    report.status("Cached", "Using cached files");
    return entry;
  }

  async function populate() {
    const staging = path.join(repositoryCache, `.${key}.partial`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(path.join(staging, "entry", "files"), { recursive: true });
    try {
      const directory = path.join(staging, "repository.git");
      await fetchPackage(config, directory, command, report);
      report.status("Extracting", "Extracting files");
      const archive = path.join(staging, "package.tar");
      await command("git", [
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
        fs.lstatSync(inside(files, source));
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

async function copyPackage(
  entry: string,
  mappings: NonNullable<VendorPackage["files"]>,
  output: string,
  command: Command,
) {
  for (const [source, destination] of mappings) {
    const target = inside(output, destination);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await command("cp", ["-RP", inside(path.join(entry, "files"), source), target]);
  }
  const now = new Date();
  fs.utimesSync(path.join(entry, "last-used"), now, now);
}

function existingEntry(name: string) {
  return fs.lstatSync(name, { throwIfNoEntry: false });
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
        const lastUsed = fs.statSync(path.join(entry, "last-used"), { throwIfNoEntry: false });
        if (lastUsed && lastUsed.mtimeMs < cutoff) {
          fs.rmSync(entry, { recursive: true });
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
  const packageCount = `${selected.length} package${selected.length === 1 ? "" : "s"}`;

  const requested = path.resolve(destination);
  if (requested === path.parse(requested).root) {
    throw new Error("The vendor output cannot be a filesystem root");
  }
  const parent = fs.realpathSync(path.dirname(requested));
  const output = path.join(parent, path.basename(requested));
  const relativeDirectory = (directory: string) => {
    const relative = path.relative(output, directory);
    return (
      relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };
  if (relativeDirectory(process.cwd()) || relativeDirectory(options.cache)) {
    throw new Error("The vendor output must be separate from the working directory and cache");
  }
  if (existingEntry(output) && !existingEntry(output)?.isDirectory()) {
    throw new Error(`The vendor output is not a directory: ${output}`);
  }

  const backup = `${output}.vendor-package-manager-backup`;
  const staging = `${output}.vendor-package-manager-stage`;
  if (existingEntry(backup)) {
    if (existingEntry(output)) {
      fs.rmSync(backup, { recursive: true });
    } else {
      fs.renameSync(backup, output);
    }
  }
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging);
  try {
    report?.(`==> Preparing ${packageCount}`);
    const command = options.command ?? run;
    const pending = new Map<string, Promise<void>>();
    const prepared = await mapInParallel(selected, async (name, index) => {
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
        const mappings: NonNullable<VendorPackage["files"]> = config.files ?? [["include", "/"]];
        const paths = [...new Set(mappings.map(([source]) => source))].sort();
        const entry = await cachePackage(options.cache, name, config, paths, command, pending, reportPackage);
        success = true;
        return { entry, mappings };
      } finally {
        progress?.finish(success);
      }
    });
    // Copy in dependency resolution order so overlapping mappings behave deterministically.
    for (const { entry, mappings } of prepared) {
      await copyPackage(entry, mappings, staging, command);
    }
    if (existingEntry(output)) {
      fs.renameSync(output, backup);
    }
    try {
      fs.renameSync(staging, output);
    } catch (error) {
      if (existingEntry(backup)) {
        fs.renameSync(backup, output);
      }
      throw error;
    }
    if (existingEntry(backup)) {
      fs.rmSync(backup, { recursive: true });
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  try {
    pruneCache(options.cache);
  } catch (error) {
    console.warn(`Could not prune the vendor cache: ${error}`);
  }
  report?.(`==> Installed ${packageCount} in ${output}`);
}
