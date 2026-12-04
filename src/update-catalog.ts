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
import { parseCatalog, type VendorPackage } from "./catalog.ts";
import { lockHeldArgument, runLockedScript } from "./lock.ts";
import { mapInParallel } from "./parallel.ts";
import type { ProgressReporter } from "./vendor.ts";

const commitPattern = /^[a-f0-9]{40}$/i;
const tagPattern = /^[\w][\w./+-]*$/;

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

  async function resolveRevision(entry: VendorPackage): Promise<VendorPackage> {
    const { repository, revision: previousRevision, expectedCommit } = entry;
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
    return { ...entry, revision, expectedCommit: commit };
  }

  const entries = Object.entries(catalog);
  report?.("==> Checking package revisions on GitHub");
  const messages: string[] = [];
  let nextMessage = 0;
  const resolved = await mapInParallel(entries, async ([name, entry], index) => {
    const title = `==> [${index + 1}/${entries.length}] ${name} (${entry.repository})`;
    let detail = "";
    try {
      const updated = await resolveRevision(entry);
      if (updated.revision === entry.revision && updated.expectedCommit === entry.expectedCommit) {
        return undefined;
      }
      detail = `\n    ${entry.revision} -> ${updated.revision}`;
      return updated;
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
      catalog[entries[index][0]] = updated;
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
