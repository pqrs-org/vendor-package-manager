import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const lockHeldArgument = "--lock-held";

export async function runLockedScript(
  scriptUrl: string,
  args: string[],
  run: () => Promise<void>,
  scope = "",
): Promise<number> {
  const { platform } = process;
  const uid = process.getuid?.();
  if (uid === undefined || (platform !== "darwin" && platform !== "linux")) {
    throw new Error(`Unsupported platform for vendor locking: ${platform}`);
  }

  // Keep the lock file in place so waiting processes share the same inode.
  const suffix = scope ? `-${scope}` : "";
  const lockFile = path.join("/tmp", `vendor-package-manager-${uid}${suffix}.lock`);
  const [lockTool, waitArgs] =
    platform === "darwin" ? ["/usr/bin/lockf", ["-t", "60"]] : ["flock", ["--timeout", "60"]];
  const fd = openSync(
    lockFile,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const lockEntry = fstatSync(fd);
    if (!lockEntry.isFile() || lockEntry.uid !== uid) {
      throw new Error(`Invalid vendor lock file: ${lockFile}`);
    }

    const descriptorArgs = platform === "darwin" ? ["-t", "0", "3"] : [...waitArgs, "3"];
    const acquire = () =>
      spawnSync(lockTool, descriptorArgs, {
        stdio: ["ignore", "ignore", "pipe", fd],
        encoding: "utf8",
      });
    const deadline = performance.now() + 60_000;
    let result = acquire();
    // macOS lockf retries a contended descriptor without sleeping in its timed mode.
    while (platform === "darwin" && result.status === 75 && performance.now() < deadline) {
      await setTimeout(Math.min(200, deadline - performance.now()));
      result = acquire();
    }
    if (result.error) {
      throw result.error;
    }

    // Older macOS lockf accepts a file and command only, and reports usage for an fd.
    if (platform === "darwin" && result.status === 64) {
      const legacy = spawnSync(
        lockTool,
        [
          "-k",
          ...waitArgs,
          lockFile,
          process.execPath,
          ...process.execArgv,
          fileURLToPath(scriptUrl),
          lockHeldArgument,
          ...args,
        ],
        { stdio: "inherit" },
      );
      if (legacy.error) {
        throw legacy.error;
      }
      return legacy.status ?? 1;
    }

    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `Could not acquire vendor lock: ${lockFile}`);
    }

    // The descriptor shares the acquired lock with the utility and keeps it held until closed.
    await run();
    return 0;
  } finally {
    closeSync(fd);
  }
}
