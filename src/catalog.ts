import path from "node:path";

export type VendorPackage = {
  repository: string;
  revision: string;
  expectedCommit: string;
  dependencies?: string[];
  files?: Record<string, string>;
};

export type FileMapping = [source: string, destination: string];

export type PackageCatalog = Record<string, VendorPackage>;
export const repositoryPartPattern = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const commitPattern = /^[a-f0-9]{40}$/;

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

export function fileMappings(value: unknown): FileMapping[] {
  const files = value === undefined ? { include: "./" } : value;
  if (!isObject(files)) {
    throw new Error("files must be an object mapping source paths to destination paths");
  }
  return Object.entries(files).map(([source, destination]) => [
    relativeFilePath(source, "source"),
    relativeFilePath(destination, "destination"),
  ]);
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

export function parseCatalog(contents: string): PackageCatalog {
  const catalog: unknown = JSON.parse(contents);
  if (!isObject(catalog)) {
    throw new Error("The vendor catalog must be an object of packages");
  }
  for (const [name, entry] of Object.entries(catalog)) {
    if (!isObject(entry)) {
      throw new Error(`Invalid catalog entry for ${name}`);
    }
    packageRef(entry, name);
    fileMappings(entry.files);
    for (const dependency of packageDependencies(entry.dependencies, name)) {
      if (!Object.hasOwn(catalog, dependency)) {
        throw new Error(`Unknown vendor package: ${dependency} (dependency of ${name})`);
      }
    }
  }
  return catalog as PackageCatalog;
}
