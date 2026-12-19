import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { downloadArchive } from "./archive.ts";
import {
  type ArchiveSource,
  checkArchiveSource,
  type FileMapping,
  type GitHubSource,
  type PackageCatalog,
  packageDependencies,
  packageFileMappings,
  packageRef,
  repositoryPartPattern,
  type VendorPackage,
} from "./catalog.ts";
import { type Command, runCommand } from "./command.ts";
import { mapInParallel } from "./parallel.ts";
import { beginPublication } from "./publication.ts";

export type { PackageCatalog, VendorPackage } from "./catalog.ts";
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
  fetcher?: typeof fetch;
  report?: ProgressReporter;
  packageProgress?: (title: string) => PackageProgress;
};

const fetchTimeoutMs = 120_000;
const cacheLifetime = 30 * 24 * 60 * 60 * 1000;
const gitCacheEntryPattern = /^[a-f0-9]{40}-[a-f0-9]{64}$/;
const archiveCacheEntryPattern = /^[a-f0-9]{64}-[a-f0-9]{64}$/;
const archiveCache = ".archives/sha256";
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
    for (const dependency of packageDependencies(catalog[name].dependencies, name)) {
      visit(dependency);
    }
  }

  for (const name of packages) {
    visit(name);
  }
  return [...selected];
}

function checkDirectories(root: string, directory: string, create: boolean) {
  let current = root;
  for (const part of [".", ...directory.split("/")]) {
    current = path.join(current, part);
    const entry = create ? existingEntry(current) : fs.lstatSync(current);
    if (!entry && create) {
      fs.mkdirSync(current);
    } else if (!entry?.isDirectory()) {
      throw new Error(`Expected a directory without symlinks: ${current}`);
    }
  }
}

function checkExtractedPaths(files: string, paths: string[]) {
  checkDirectories(files, ".", false);
  for (const source of paths) {
    checkDirectories(files, path.posix.dirname(source), false);
    fs.lstatSync(path.join(files, source));
  }
}

function hasExtractedPaths(files: string, paths: string[]): boolean {
  try {
    checkExtractedPaths(files, paths);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function fetchPackage(
  source: GitHubSource,
  ref: string,
  directory: string,
  command: Command,
  report: PackageReporter,
): Promise<void> {
  const { repository, expectedCommit } = source;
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

async function extractGitHubFiles(
  source: GitHubSource,
  ref: string,
  staging: string,
  files: string,
  paths: string[],
  command: Command,
  report: PackageReporter,
) {
  const directory = path.join(staging, "repository.git");
  await fetchPackage(source, ref, directory, command, report);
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
      source.expectedCommit,
      "--",
      ...paths,
    ]);
    await command("tar", ["-xf", archive, "-C", files]);
  }
}

async function extractArchiveFiles(
  source: ArchiveSource,
  staging: string,
  files: string,
  paths: string[],
  command: Command,
  fetcher: typeof fetch,
  report: PackageReporter,
) {
  const archive = path.join(staging, "package.tar");
  report.status("Fetching", `Downloading archive from ${new URL(source.url).origin}`);
  await downloadArchive(source, archive, fetcher, report.received);
  if (paths.length === 0) {
    return;
  }

  report.status("Extracting", "Extracting files");
  const extracted = path.join(staging, "extracted");
  fs.mkdirSync(extracted, { mode: 0o700 });
  // Keep tar's path safety checks enabled. Only cache regular files and directories.
  try {
    await command(
      "tar",
      [
        "-xf",
        archive,
        "-C",
        extracted,
        "--no-same-owner",
        "--no-same-permissions",
        "--no-acls",
        "--no-xattrs",
        "--strip-components",
        String(source.stripComponents ?? 0),
      ],
      { timeoutMs: fetchTimeoutMs },
    );
  } finally {
    // Archived directory modes can prevent reading selected files or removing the staging tree.
    makeArchiveDirectoriesWritable(extracted);
  }
  checkExtractedPaths(extracted, paths);
  for (const relativePath of paths) {
    const target = path.join(files, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(extracted, relativePath), target, {
      recursive: true,
      filter: (item) => {
        const stat = fs.lstatSync(item);
        if (!stat.isDirectory() && !stat.isFile()) {
          throw new Error(`Expected a regular archive file or directory: ${path.relative(extracted, item)}`);
        }
        return true;
      },
    });
  }
}

function makeArchiveDirectoriesWritable(directory: string) {
  const stat = fs.lstatSync(directory);
  if ((stat.mode & 0o700) !== 0o700) {
    fs.chmodSync(directory, (stat.mode & 0o777) | 0o700);
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      makeArchiveDirectoriesWritable(path.join(directory, entry.name));
    }
  }
}

async function cachePackage(
  cache: string,
  name: string,
  source: VendorPackage["source"],
  paths: string[],
  command: Command,
  fetcher: typeof fetch,
  pending: Map<string, Promise<void>>,
  report: PackageReporter,
): Promise<string> {
  const preparedSource = source.type === "github" ? { ...source, ref: packageRef(source, name) } : source;
  if (source.type === "archive") {
    checkArchiveSource(source, name);
  }
  const cacheLocation = source.type === "github" ? source.repository : archiveCache;
  const pin = source.type === "github" ? source.expectedCommit : source.sha256;
  const cacheSelection = source.type === "github" ? paths : [source.stripComponents ?? 0, paths];
  const pathHash = createHash("sha256").update(JSON.stringify(cacheSelection)).digest("hex");
  const sourceCache = path.join(cache, cacheLocation);
  const key = `${pin}-${pathHash}`;
  const entry = path.join(sourceCache, key);
  // Aliases can share a cache entry, including on case-insensitive filesystems.
  const pendingKey = entry.toLowerCase();
  for (let previous = pending.get(pendingKey); previous; previous = pending.get(pendingKey)) {
    await previous;
  }
  checkDirectories(cache, cacheLocation, true);
  const cached = existingEntry(entry);
  if (cached) {
    if (!cached.isDirectory() || !existingEntry(path.join(entry, "last-used"))?.isFile()) {
      throw new Error(`Invalid vendor cache entry: ${entry}`);
    }
    if (hasExtractedPaths(path.join(entry, "files"), paths)) {
      report.status("Cached", "Using cached files");
      return entry;
    }
  }

  async function populate() {
    const staging = fs.mkdtempSync(path.join(sourceCache, cacheWorkspacePrefix));
    try {
      fs.writeFileSync(path.join(staging, cacheWorkspaceMarker), key);
      const files = path.join(staging, "entry", "files");
      fs.mkdirSync(files, { recursive: true });
      if (preparedSource.type === "github") {
        await extractGitHubFiles(preparedSource, preparedSource.ref, staging, files, paths, command, report);
      } else {
        await extractArchiveFiles(preparedSource, staging, files, paths, command, fetcher, report);
      }
      checkExtractedPaths(files, paths);
      fs.writeFileSync(path.join(staging, "entry", "last-used"), "");
      if (cached) {
        // Replace the incomplete entry only after the fresh extraction has been verified.
        fs.renameSync(entry, path.join(staging, "incomplete-entry"));
      }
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
    return fs.realpathSync.native(absolute);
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
    containsPath(output, fs.realpathSync.native(process.cwd())) ||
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

  const sources = directories(cache, repositoryPartPattern).flatMap((owner) =>
    directories(owner, repositoryPartPattern).map((directory) => ({ directory, pattern: gitCacheEntryPattern })),
  );
  const archives = path.join(cache, archiveCache);
  if (existingEntry(path.dirname(archives))?.isDirectory() && existingEntry(archives)?.isDirectory()) {
    sources.push({ directory: archives, pattern: archiveCacheEntryPattern });
  }
  for (const { directory, pattern } of sources) {
    for (const entry of directories(directory, pattern)) {
      const lastUsed = existingEntry(path.join(entry, "last-used"));
      if (lastUsed?.isFile() && lastUsed.mtimeMs < cutoff) {
        fs.rmSync(entry, { recursive: true });
      }
    }
    for (const workspace of directories(directory, /^\.pqrs-vendor-cache-/)) {
      const marker = path.join(workspace, cacheWorkspaceMarker);
      const stat = existingEntry(marker);
      if (stat?.isFile() && stat.mtimeMs < cutoff && pattern.test(fs.readFileSync(marker, "utf8"))) {
        if (directory === archives) {
          // An interrupted extraction may have left directories with their original tar modes.
          const extracted = path.join(workspace, "extracted");
          if (existingEntry(extracted)?.isDirectory()) {
            makeArchiveDirectoriesWritable(extracted);
          }
        }
        fs.rmSync(workspace, { recursive: true });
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
  const packagesToPrepare = selected.map((name) => ({ name, mappings: packageFileMappings(catalog[name]) }));
  const packageCount = `${selected.length} package${selected.length === 1 ? "" : "s"}`;

  const requested = path.resolve(destination);
  if (requested === path.parse(requested).root) {
    throw new Error("The vendor output cannot be a filesystem root");
  }
  const cachePath = canonicalPath(options.cache);
  const parent = fs.realpathSync.native(path.dirname(requested));
  const normalizedOutput = path.join(parent, path.basename(requested));
  checkedOutput(normalizedOutput, cachePath);
  fs.mkdirSync(cachePath, { recursive: true });
  // Recheck after creation in case the filesystem resolves a differently cased path to the same directory.
  const cache = fs.realpathSync.native(cachePath);
  const output = checkedOutput(normalizedOutput, cache);

  const publication = beginPublication(output);
  try {
    report?.(`==> Preparing ${packageCount}`);
    const command = options.command ?? runCommand;
    const pending = new Map<string, Promise<void>>();
    const prepared = await mapInParallel(packagesToPrepare, async ({ name, mappings }, index) => {
      const config = catalog[name];
      const label = `[${index + 1}/${selected.length}] ${name}`;
      const source = config.source;
      const revision = source.type === "github" ? source.revision : "archive";
      const title = `==> ${label} (${revision})`;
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
        const entry = await cachePackage(
          cache,
          name,
          source,
          paths,
          command,
          options.fetcher ?? fetch,
          pending,
          reportPackage,
        );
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
