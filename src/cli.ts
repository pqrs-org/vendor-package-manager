import { readFileSync } from "node:fs";
import path from "node:path";
import { parseCatalog } from "./catalog.ts";
import { lockHeldArgument, runLockedScript } from "./lock.ts";
import { terminalPackageProgress } from "./terminal-progress.ts";
import { cacheDirectory, refreshVendor } from "./vendor.ts";

const args = process.argv.slice(2);
const isLocked = args[0] === lockHeldArgument;
const inputs = isLocked ? args.slice(1) : args;
const [output] = inputs;

async function installVendor(output: string) {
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
  const catalog = parseCatalog(readFileSync(catalogPath, "utf8"));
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

try {
  if (!output || inputs.length !== 1 || args.includes("--help")) {
    console.log("Usage: node src/cli.ts OUTPUT_DIRECTORY");
    process.exitCode = args.includes("--help") ? 0 : 1;
  } else if (!isLocked) {
    process.exitCode = await runLockedScript(import.meta.url, args, () => installVendor(output));
  } else {
    await installVendor(output);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
