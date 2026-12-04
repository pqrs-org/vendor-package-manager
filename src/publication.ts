import * as fs from "node:fs";
import path from "node:path";

const workspacePrefix = ".pqrs-vendor-";
const ownershipFile = "vendor-output";

function cleanupWorkspace(workspace: string) {
  try {
    // Keep the ownership marker in place until the staging and backup trees are gone.
    for (const name of ["staging", "backup"]) {
      fs.rmSync(path.join(workspace, name), { recursive: true, force: true });
    }
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch (error) {
    console.warn(`Could not clean up vendor workspace ${workspace}: ${error}`);
  }
}

function matchesOutput(workspace: string, recorded: string, output: string): boolean {
  if (recorded === output) {
    return true;
  }
  const recordedName = path.basename(recorded);
  const outputName = path.basename(output);
  if (
    path.dirname(recorded) !== path.dirname(output) ||
    recordedName.normalize("NFC").toLowerCase() !== outputName.normalize("NFC").toLowerCase()
  ) {
    return false;
  }

  // The output may be absent after an interrupted rename. Check the two names
  // on the same filesystem without creating or modifying the actual output.
  const probe = fs.mkdtempSync(path.join(workspace, "output-name-"));
  try {
    fs.mkdirSync(path.join(probe, recordedName));
    return fs.existsSync(path.join(probe, outputName));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

function recoverPublications(output: string) {
  const parent = path.dirname(output);
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(workspacePrefix)) {
      continue;
    }
    const workspace = path.join(parent, entry.name);
    const marker = path.join(workspace, ownershipFile);
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
      continue;
    }
    const recorded = fs.readFileSync(marker, "utf8");
    if (!matchesOutput(workspace, recorded, output)) {
      continue;
    }

    const backup = path.join(workspace, "backup");
    const previous = fs.lstatSync(backup, { throwIfNoEntry: false });
    if (previous && !previous.isDirectory()) {
      throw new Error(`Unexpected vendor backup at ${backup}`);
    }
    if (previous) {
      if (!fs.lstatSync(output, { throwIfNoEntry: false })) {
        fs.renameSync(backup, recorded);
      } else if (fs.lstatSync(path.join(workspace, "staging"), { throwIfNoEntry: false })) {
        throw new Error(`Cannot restore vendor backup while the output exists: ${backup}`);
      }
    }
    cleanupWorkspace(workspace);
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
    cleanupWorkspace(workspace);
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
        cleanupWorkspace(workspace);
      }
    },
  };
}
