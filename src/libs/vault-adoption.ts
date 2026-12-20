import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";
import { expandHomeDirectory } from "#src/libs/paths.js";
import { LedgerEntry } from "#src/libs/vault-ledger.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";

type Entries = { [uuid: string]: LedgerEntry };

export type Adoption = {
  // The adopted entries, already pointing at the current vault.
  entries: Entries;
};

// A comparable spelling of a directory that may no longer exist, so it cannot
// be resolved through the file system: home reference expanded, made absolute,
// no trailing separator. Windows paths compare case-insensitively with one
// separator style, matching how the file system treats them.
export const normalizeRootPath = (
  root: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  const expanded = expandHomeDirectory(root, homedir);

  if (platform !== "win32") {
    return posix.resolve(expanded);
  }

  return win32.resolve(expanded).replaceAll("\\", "/").toLowerCase();
};

// True only for a path that is certainly absent. Any other failure (a
// permission error, a file where a parent directory should be) throws, so an
// unreadable path is refused rather than assumed gone.
export const isMissingPath = (path: string): boolean => {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined;
};

const entriesUnderRoot = (entries: Entries, rootKey: string): Entries => {
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([, entry]) =>
        entry.root !== undefined && normalizeRootPath(entry.root) === rootKey,
    ),
  );
};

const refuse = (oldRoot: string, reason: string): never => {
  throw new Error(`Cannot adopt "${oldRoot}": ${reason}.`);
};

// Treats the ledger entries recorded under a vault directory that no longer
// exists as written under `vault`. Refuses anything that could claim a vault
// still in use, or that matches nothing, instead of guessing.
export const planAdoption = (
  oldRoot: string,
  vault: string,
  entries: Entries,
): Adoption => {
  const oldKey = normalizeRootPath(oldRoot);
  const newRoot = resolveVaultRoot(vault);

  if (
    oldKey === normalizeRootPath(vault) ||
    oldKey === normalizeRootPath(newRoot)
  ) {
    refuse(oldRoot, "it is the current output directory");
  }

  if (!isMissingPath(resolve(expandHomeDirectory(oldRoot, homedir)))) {
    refuse(
      oldRoot,
      "it still exists on disk, so it may be a vault in use; only a directory that was moved or renamed can be adopted",
    );
  }

  const matching = entriesUnderRoot(entries, oldKey);

  if (Object.keys(matching).length === 0) {
    refuse(oldRoot, "no ledger entry was recorded under it");
  }

  return {
    entries: Object.fromEntries(
      Object.entries(matching).map(([uuid, entry]) => [
        uuid,
        { ...entry, root: newRoot },
      ]),
    ),
  };
};
