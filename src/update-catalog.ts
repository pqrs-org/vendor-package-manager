import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import {
  type FileEntry,
  type FileMapping,
  fileEntries,
  type GitHubSource,
  packageFileMappings,
  parseCatalog,
  resolvedFileCopies,
} from "./catalog.ts";
import { lockHeldArgument, runLockedScript } from "./lock.ts";
import { mapInParallel } from "./parallel.ts";
import type { ProgressReporter } from "./vendor.ts";

const commitPattern = /^[a-f0-9]{40}$/i;
const tagPattern = /^[\w][\w./+-]*$/;

type GitTreeEntry = {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
};

function naturalCompare(left: string, right: string): number {
  const a = left.match(/[0-9]+|[^0-9]+/g) ?? [];
  const b = right.match(/[0-9]+|[^0-9]+/g) ?? [];
  for (let i = 0; i < Math.min(a.length, b.length); ++i) {
    const x = a[i];
    const y = b[i];
    const bothNumeric = /^[0-9]+$/.test(x) && /^[0-9]+$/.test(y);
    if (bothNumeric) {
      const difference = BigInt(x) - BigInt(y);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

type Options = {
  token?: string;
  fetcher?: typeof fetch;
  report?: ProgressReporter;
};

export async function updateCatalogFile(
  catalogFile: string,
  { token, fetcher = fetch, report }: Options = {},
): Promise<number> {
  const catalogPath = realpathSync.native(catalogFile);
  const original = readFileSync(catalogPath, "utf8");
  const catalog = parseCatalog(original);
  const headers = new Headers({
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  });
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }

  async function getJson<T>(endpoint: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(endpoint, "https://api.github.com");
    url.search = new URLSearchParams(query).toString();
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      const details = response.headers.get("x-ratelimit-remaining") === "0" ? " (rate limit exceeded)" : "";
      throw new Error(`GitHub API ${response.status} for ${url.pathname}${details}`);
    }
    return (await response.json()) as T;
  }

  async function resolveRevision(source: GitHubSource): Promise<GitHubSource> {
    const { repository, revision: previousRevision, expectedCommit } = source;
    const endpoint = `/repos/${repository}`;
    let revision: string | undefined;
    let commit: string | undefined;
    if (commitPattern.test(previousRevision)) {
      const info = await getJson<{ default_branch?: string }>(endpoint);
      if (typeof info.default_branch !== "string" || !info.default_branch) {
        throw new Error(`Could not resolve the default branch for ${repository}`);
      }
      const commits = await getJson<{ sha?: string }[]>(`${endpoint}/commits`, {
        sha: `heads/${info.default_branch}`,
        per_page: "1",
      });
      revision = commit = commits[0]?.sha?.toLowerCase();
    } else {
      const tags = await getJson<{ name?: string; commit?: { sha?: string } }[]>(`${endpoint}/tags`, {
        per_page: "1",
      });
      revision = tags[0]?.name;
      commit = tags[0]?.commit?.sha?.toLowerCase();
      if (typeof revision !== "string" || !tagPattern.test(revision) || commitPattern.test(revision)) {
        throw new Error(`Could not resolve a safe Git tag for ${repository}`);
      }
    }
    if (!revision || !commit || !commitPattern.test(commit)) {
      throw new Error(`Could not resolve a commit for ${repository}`);
    }
    if (revision === previousRevision && commit !== expectedCommit) {
      throw new Error(`Git tag ${revision} moved for ${repository}. Expected ${expectedCommit}, got ${commit}`);
    }
    return { ...source, revision, expectedCommit: commit };
  }

  async function verifySources(source: GitHubSource, mappings: FileMapping[]) {
    const { repository, revision, expectedCommit } = source;
    const endpoint = `/repos/${repository}/git/trees`;
    const sources = new Set(mappings.map(([source]) => source));
    const trees = new Map<string, GitTreeEntry[]>();

    for (const source of sources) {
      if (source === ".") {
        continue;
      }
      const components = source.split("/");
      let treeSha = expectedCommit;
      for (const [index, component] of components.entries()) {
        let tree = trees.get(treeSha);
        if (!tree) {
          const result = await getJson<{ tree?: GitTreeEntry[]; truncated?: boolean }>(`${endpoint}/${treeSha}`);
          if (!Array.isArray(result.tree) || result.truncated) {
            throw new Error(`Could not verify source paths in ${repository} at ${revision}`);
          }
          tree = result.tree;
          trees.set(treeSha, tree);
        }
        const item = tree.find((candidate) => candidate.path === component);
        const isParent = index + 1 < components.length;
        if (!item || (isParent && (item.type !== "tree" || !commitPattern.test(item.sha)))) {
          throw new Error(`Source path ${source} is missing in ${repository} at ${revision}`);
        }
        treeSha = item.sha;
      }
    }
  }

  async function resolveFileExpressions(source: GitHubSource, entries: FileEntry[]) {
    const { repository, revision, expectedCommit } = source;
    const endpoint = `/repos/${repository}/git/trees`;
    const result = await getJson<{ tree?: GitTreeEntry[]; truncated?: boolean }>(`${endpoint}/${expectedCommit}`, {
      recursive: "1",
    });
    if (!Array.isArray(result.tree) || result.truncated) {
      throw new Error(`Could not list files in ${repository} at ${revision}`);
    }
    const files = Object.freeze(result.tree.filter((item) => item.type === "blob").map((item) => item.path));
    const available = new Set(files);
    const resolved: FileEntry[] = [];
    for (const selection of entries) {
      if ("source" in selection) {
        resolved.push(selection);
        continue;
      }
      const context = createContext(
        { files, matchesGlob: path.matchesGlob, naturalCompare },
        {
          codeGeneration: { strings: false, wasm: false },
        },
      );
      const selected: unknown = runInContext(selection.expression, context, { timeout: 1000 });
      const copies = resolvedFileCopies(selected);
      if (copies.some(({ source }) => !available.has(source))) {
        throw new Error(`files expression selected a missing file in ${repository} at ${revision}`);
      }
      resolved.push({ expression: selection.expression, resolved: copies });
    }
    return resolved;
  }

  const entries = Object.entries(catalog).flatMap(([name, entry]) =>
    entry.source.type === "github" ? [{ name, entry, source: entry.source }] : [],
  );
  report?.("==> Checking package revisions on GitHub");
  const messages: string[] = [];
  let nextMessage = 0;
  const resolved = await mapInParallel(entries, async ({ name, entry, source }, index) => {
    const title = `==> [${index + 1}/${entries.length}] ${name} (${source.repository})`;
    let detail = "";
    try {
      const updated = await resolveRevision(source);
      const changed = updated.revision !== source.revision || updated.expectedCommit !== source.expectedCommit;
      const files = fileEntries(entry.files);
      const updatedFiles = files.some((file) => "expression" in file)
        ? await resolveFileExpressions(updated, files)
        : files;
      const selectionChanged = updatedFiles.some((file, index) => {
        const previous = files[index];
        return (
          "expression" in file &&
          "expression" in previous &&
          JSON.stringify(file.resolved) !== JSON.stringify(previous.resolved)
        );
      });
      if (!changed && !selectionChanged) {
        return undefined;
      }
      const updatedEntry = {
        ...entry,
        source: updated,
        ...(entry.files !== undefined ? { files: updatedFiles } : {}),
      };
      if (updated.expectedCommit !== source.expectedCommit) {
        await verifySources(updated, packageFileMappings(updatedEntry));
      }
      detail = changed ? `\n    ${source.revision} -> ${updated.revision}` : "\n    Resolved selected files";
      return updatedEntry;
    } catch (error) {
      detail = "\n    Check failed";
      throw error;
    } finally {
      if (report) {
        messages[index] = title + detail;
        // Publish the completed prefix while later checks are still running.
        while (messages[nextMessage] !== undefined) {
          report(messages[nextMessage++]);
        }
      }
    }
  });
  let updatedCount = 0;
  for (const [index, updated] of resolved.entries()) {
    if (updated) {
      catalog[entries[index].name] = updated;
      ++updatedCount;
    }
  }
  if (!updatedCount) {
    return 0;
  }

  const staging = mkdtempSync(path.join(path.dirname(catalogPath), ".vendor-catalog-"));
  try {
    const stagedFile = path.join(staging, path.basename(catalogPath));
    writeFileSync(stagedFile, `${JSON.stringify(catalog, null, 2)}\n`, { mode: statSync(catalogPath).mode & 0o777 });
    if (readFileSync(catalogPath, "utf8") !== original) {
      throw new Error(`${catalogPath} changed during the update`);
    }
    renameSync(stagedFile, catalogPath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return updatedCount;
}

function isMainModule(): boolean {
  if (import.meta.main !== undefined) {
    return import.meta.main;
  }

  const entry = process.argv[1];
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))
  );
}

async function updateFromCommandLine(catalogPath: string) {
  const updated = await updateCatalogFile(catalogPath, { token: process.env.GITHUB_TOKEN, report: console.log });
  console.log(`==> Updated ${updated} package ${updated === 1 ? "entry" : "entries"}`);
}

if (isMainModule()) {
  try {
    const [lockState, lockedCatalog] = process.argv.slice(2);
    if (lockState === lockHeldArgument && lockedCatalog) {
      await updateFromCommandLine(lockedCatalog);
    } else {
      const catalogPath = realpathSync.native(fileURLToPath(new URL("../vendor-catalog.json", import.meta.url)));
      const lockScope = createHash("sha256").update(catalogPath).digest("hex");
      process.exitCode = await runLockedScript(
        import.meta.url,
        [catalogPath],
        () => updateFromCommandLine(catalogPath),
        `catalog-${lockScope}`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
