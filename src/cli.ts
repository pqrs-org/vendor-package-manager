import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { terminalPackageProgress } from "./terminal-progress.ts";
import { cacheDirectory, type PackageCatalog, refreshVendor } from "./vendor.ts";

const internal = "--lock-held";
const args = process.argv.slice(2);
const isLocked = args[0] === internal;
const inputs = isLocked ? args.slice(1) : args;
const [output] = inputs;

try {
  if (!output || inputs.length !== 1 || args.includes("--help")) {
    console.log("Usage: node src/cli.ts OUTPUT_DIRECTORY");
    process.exitCode = args.includes("--help") ? 0 : 1;
  } else if (!isLocked) {
    const { platform } = process;
    const uid = process.getuid?.();
    if (uid === undefined || (platform !== "darwin" && platform !== "linux")) {
      throw new Error(`Unsupported platform for vendor locking: ${platform}`);
    }

    // Keep the lock file in place so waiting processes share the same inode.
    const lockFile = path.join("/tmp", `vendor-package-manager-${uid}.lock`);
    const [lockTool, lockArgs] =
      platform === "darwin" ? ["/usr/bin/lockf", ["-k", "-t", "60"]] : ["flock", ["--timeout", "60"]];
    const result = spawnSync(
      lockTool,
      [...lockArgs, lockFile, process.execPath, fileURLToPath(import.meta.url), internal, ...args],
      { stdio: "inherit" },
    );
    if (result.error) {
      throw result.error;
    }
    process.exitCode = result.status ?? 1;
  } else {
    const config = path.resolve("pqrs-vendor-lock.json");
    const packages: unknown = JSON.parse(readFileSync(config, "utf8"));
    if (
      !Array.isArray(packages) ||
      !packages.length ||
      packages.some((name) => typeof name !== "string" || !name.length)
    ) {
      throw new Error(`${config} must contain a non-empty array of package names`);
    }
    const catalogPath = new URL("../vendor-catalog.json", import.meta.url);
    const catalog: PackageCatalog = JSON.parse(readFileSync(catalogPath, "utf8"));
    const packageProgress =
      process.stdout.isTTY && process.env.TERM !== "dumb" && (process.stdout.columns || 80) >= 40
        ? terminalPackageProgress(process.stdout)
        : undefined;
    await refreshVendor(catalog, output, packages, {
      cache: cacheDirectory(),
      report: console.log,
      packageProgress,
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
