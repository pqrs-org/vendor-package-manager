import path from "node:path";

export type GitHubSource = {
  type: "github";
  repository: string;
  revision: string;
  expectedCommit: string;
};

export type ArchiveSource = {
  type: "archive";
  url: string;
  sha256: string;
  stripComponents?: number;
};

export type VendorPackage = {
  source: GitHubSource | ArchiveSource;
  dependencies?: string[];
  files?: FileEntry[];
};

export type FileMapping = [source: string, destination: string];

export type FileCopy = {
  source: string;
  destination: string;
};

export type FileEntry =
  | FileCopy
  | {
      expression: string;
      resolved?: FileCopy[];
    };

export type PackageCatalog = Record<string, VendorPackage>;
export const repositoryPartPattern = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const commitPattern = /^[a-f0-9]{40}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function packageDependencies(value: unknown, name: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((dependency) => typeof dependency !== "string" || dependency.length === 0)) {
    throw new Error(`Invalid dependencies for ${name}: expected an array of package names`);
  }
  return value;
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

export function resolvedFileCopies(value: unknown): FileCopy[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("A files expression must resolve to a nonempty array of source and destination pairs");
  }
  return value.map((entry) => {
    if (!isObject(entry)) {
      throw new Error("Invalid resolved files entry");
    }
    return {
      source: relativeFilePath(entry.source, "source"),
      destination: relativeFilePath(entry.destination, "destination"),
    };
  });
}

export function fileEntries(value: unknown): FileEntry[] {
  if (value === undefined) return [{ source: "include", destination: "." }];
  if (!Array.isArray(value)) {
    throw new Error("files must be an array");
  }
  return value.map((entry) => {
    if (!isObject(entry)) {
      throw new Error("Invalid files entry");
    }
    if (entry.source !== undefined) {
      if (entry.expression !== undefined || entry.resolved !== undefined) {
        throw new Error("A files entry must have either source or expression");
      }
      return {
        source: relativeFilePath(entry.source, "source"),
        destination: relativeFilePath(entry.destination, "destination"),
      };
    }
    const expression = entry.expression;
    if (typeof expression !== "string" || !expression.trim() || entry.destination !== undefined) {
      throw new Error(`Invalid files expression: ${JSON.stringify(expression)}`);
    }
    return { expression, ...(entry.resolved !== undefined ? { resolved: resolvedFileCopies(entry.resolved) } : {}) };
  });
}

export function packageFileMappings(entry: VendorPackage): FileMapping[] {
  return fileEntries(entry.files).flatMap((file): FileMapping[] => {
    if ("source" in file) return [[file.source, file.destination]];
    if (!file.resolved) {
      throw new Error("Unresolved files expression; run make update");
    }
    return file.resolved.map(({ source, destination }) => [source, destination]);
  });
}

export function packageRef(entry: Record<string, unknown>, name: string): string {
  const { repository, revision, expectedCommit } = entry;
  const parts = typeof repository === "string" ? repository.split("/") : [];
  if (
    parts.length !== 2 ||
    !parts.every((part) => repositoryPartPattern.test(part)) ||
    typeof expectedCommit !== "string" ||
    !commitPattern.test(expectedCommit) ||
    typeof revision !== "string" ||
    !/^[\w][\w./+-]*$/.test(revision)
  ) {
    throw new Error(`Invalid catalog entry for ${name}`);
  }

  const normalizedRevision = revision.toLowerCase();
  const commitPinned = commitPattern.test(normalizedRevision);
  if (commitPinned && normalizedRevision !== expectedCommit) {
    throw new Error(`Commit revision does not match expectedCommit for ${name}`);
  }
  return commitPinned ? normalizedRevision : `refs/tags/${revision}`;
}

export function archiveUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS archive URL without credentials or a fragment");
  }
  return url;
}

export function checkArchiveSource(source: Record<string, unknown>, name: string): void {
  const { url, sha256, stripComponents } = source;
  if (
    typeof url !== "string" ||
    typeof sha256 !== "string" ||
    !sha256Pattern.test(sha256) ||
    (stripComponents !== undefined &&
      (typeof stripComponents !== "number" || !Number.isSafeInteger(stripComponents) || stripComponents < 0))
  ) {
    throw new Error(`Invalid archive source for ${name}`);
  }
  try {
    archiveUrl(url);
  } catch {
    throw new Error(`Invalid HTTPS archive URL for ${name}`);
  }
}

export function parseCatalog(contents: string): PackageCatalog {
  const catalog: unknown = JSON.parse(contents);
  if (!isObject(catalog)) {
    throw new Error("The vendor catalog must be an object of packages");
  }
  for (const [name, entry] of Object.entries(catalog)) {
    if (!isObject(entry) || !isObject(entry.source)) {
      throw new Error(`Invalid catalog entry for ${name}`);
    }
    switch (entry.source.type) {
      case "github":
        packageRef(entry.source, name);
        break;
      case "archive":
        checkArchiveSource(entry.source, name);
        break;
      default:
        throw new Error(`Unknown catalog source type for ${name}`);
    }
    if (fileEntries(entry.files).some((file) => "expression" in file) && entry.source.type !== "github") {
      throw new Error(`files expressions require a GitHub source for ${name}`);
    }
    for (const dependency of packageDependencies(entry.dependencies, name)) {
      if (!Object.hasOwn(catalog, dependency)) {
        throw new Error(`Unknown vendor package: ${dependency} (dependency of ${name})`);
      }
    }
  }
  return catalog as PackageCatalog;
}
