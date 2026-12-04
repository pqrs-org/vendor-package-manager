import * as fs from "node:fs";
import path from "node:path";

const workspacePrefix = ".pqrs-vendor-";
const ownershipFile = "vendor-output";

function recoverPublications(output: string) {
  const parent = path.dirname(output);
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(workspacePrefix)) {
      continue;
    }
    const workspace = path.join(parent, entry.name);
    const marker = path.join(workspace, ownershipFile);
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(marker, "utf8") !== output) {
      continue;
    }

    const backup = path.join(workspace, "backup");
    const previous = fs.lstatSync(backup, { throwIfNoEntry: false });
    if (previous && !previous.isDirectory()) {
      throw new Error(`Unexpected vendor backup at ${backup}`);
    }
    if (previous) {
      if (!fs.lstatSync(output, { throwIfNoEntry: false })) {
        fs.renameSync(backup, output);
      } else if (fs.lstatSync(path.join(workspace, "staging"), { throwIfNoEntry: false })) {
        throw new Error(`Cannot restore vendor backup while the output exists: ${backup}`);
      }
    }
    fs.rmSync(workspace, { recursive: true });
  }
}

// The caller holds the CLI lock through preparation, publication, and cleanup.
export function beginPublication(output: string) {
  recoverPublications(output);

  const workspace = fs.mkdtempSync(path.join(path.dirname(output), workspacePrefix));
  const staging = path.join(workspace, "staging");
  const backup = path.join(workspace, "backup");
  let needsRecovery = false;

  try {
    fs.writeFileSync(path.join(workspace, ownershipFile), output);
    fs.mkdirSync(staging);
  } catch (error) {
    fs.rmSync(workspace, { recursive: true, force: true });
    throw error;
  }

  return {
    staging,
    publish() {
      if (fs.lstatSync(output, { throwIfNoEntry: false })) {
        fs.renameSync(output, backup);
        needsRecovery = true;
      }
      try {
        fs.renameSync(staging, output);
        needsRecovery = false;
      } catch (error) {
        if (needsRecovery) {
          try {
            if (fs.lstatSync(output, { throwIfNoEntry: false })) {
              throw new Error(`Vendor output already exists: ${output}`);
            }
            fs.renameSync(backup, output);
            needsRecovery = false;
          } catch (restoreError) {
            throw new AggregateError([error, restoreError], `Could not restore vendor output from ${backup}`);
          }
        }
        throw error;
      }
    },
    close() {
      if (!needsRecovery) {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    },
  };
}
