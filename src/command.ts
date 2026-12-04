import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

type CommandOptions = {
  onStderr?: (chunk: string) => void;
  timeoutMs: number;
};

export type Command = (executable: string, args: string[], options?: CommandOptions) => string | Promise<string>;

const execFileAsync = promisify(execFile);
const outputLimit = 64 * 1024;

function runWithTimeout(executable: string, args: string[], { onStderr, timeoutMs }: CommandOptions): Promise<string> {
  const child = spawn(executable, args, {
    detached: true,
    env: onStderr ? { ...process.env, LC_ALL: "C" } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-outputLimit);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-outputLimit);
    onStderr?.(chunk);
  });

  function stopProcessGroup() {
    if (child.pid !== undefined) {
      // Git's transport helpers can inherit its pipes. Stop the whole process group.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          child.kill("SIGKILL");
        }
      }
    }
    child.stdout.destroy();
    child.stderr.destroy();
  }

  const timer = setTimeout(() => {
    timedOut = true;
    stopProcessGroup();
  }, timeoutMs);
  process.once("SIGINT", stopProcessGroup);
  process.once("SIGTERM", stopProcessGroup);

  return new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (timedOut) {
        reject(new Error(`Command timed out after ${timeoutMs} ms: ${executable} ${args.join(" ")}`));
      } else if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || `${executable} exited with ${code ?? signal}`));
      }
    });
  }).finally(() => {
    clearTimeout(timer);
    process.off("SIGINT", stopProcessGroup);
    process.off("SIGTERM", stopProcessGroup);
  });
}

export async function runCommand(executable: string, args: string[], options?: CommandOptions): Promise<string> {
  if (options) {
    return runWithTimeout(executable, args, options);
  }
  const operation = execFileAsync(executable, args);
  operation.child.stdin?.end();
  const { stdout } = await operation;
  return stdout.trim();
}
