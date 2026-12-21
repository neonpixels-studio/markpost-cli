import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { expandHomeDirectory } from "#src/libs/paths.js";
import { LedgerEntry } from "#src/libs/vault-ledger.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";

type Entries = { [uuid: string]: LedgerEntry };

export type Adoption = {
  // The directory the user named, as typed.
  from: string;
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
const isMissingPath = (path: string): boolean => {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined;
};

// The ledger stores real paths, so a typed path under a symlinked parent
// (macOS /tmp, a synced folder) is followed through the nearest parent that
// still exists, with the missing tail put back.
const resolveThroughExistingParent = (absolutePath: string): string => {
  try {
    return realpathSync.native(absolutePath);
  } catch {
    return resolveViaParent(absolutePath);
  }
};

const resolveViaParent = (absolutePath: string): string => {
  const parent = dirname(absolutePath);

  if (parent === absolutePath) {
    return absolutePath;
  }

  return join(resolveThroughExistingParent(parent), basename(absolutePath));
};

const absoluteTypedPath = (typed: string): string => {
  return resolve(expandHomeDirectory(typed, homedir));
};

const spellingsOf = (root: string): Set<string> => {
  return new Set([
    normalizeRootPath(root),
    normalizeRootPath(resolveThroughExistingParent(absoluteTypedPath(root))),
  ]);
};

const entriesUnderRoot = (entries: Entries, rootKeys: Set<string>): Entries => {
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([, entry]) =>
        entry.root !== undefined && rootKeys.has(normalizeRootPath(entry.root)),
    ),
  );
};

const isCurrentVault = (
  oldKeys: Set<string>,
  vault: string,
  newRoot: string,
): boolean => {
  return [...spellingsOf(vault), ...spellingsOf(newRoot)].some((key) =>
    oldKeys.has(key),
  );
};

const MAX_LISTED_ROOTS = 5;

// Directories the ledger remembers that are gone now, so a path typed in the
// wrong spelling (letter case on a case-insensitive file system) can be fixed.
const recordedRootsHint = (entries: Entries): string => {
  const roots = [
    ...new Set(
      Object.values(entries)
        .map(({ root }) => root)
        .filter((root): root is string => root !== undefined),
    ),
  ]
    .filter(isMissingQuietly)
    .slice(0, MAX_LISTED_ROOTS);

  if (roots.length === 0) {
    return "";
  }

  return `; recorded directories that no longer exist: ${roots.join(", ")}`;
};

// An unreadable path counts as "not known to be gone".
export const isMissingQuietly = (path: string): boolean => {
  try {
    return isMissingPath(path);
  } catch {
    return false;
  }
};

const refuse = (oldRoot: string, reason: string): never => {
  throw new Error(`Cannot adopt "${oldRoot}": ${reason}.`);
};

const isMissingOrRefuse = (oldRoot: string): boolean => {
  try {
    return isMissingPath(absoluteTypedPath(oldRoot));
  } catch (error) {
    return refuse(
      oldRoot,
      `it cannot be inspected (${(error as Error).message})`,
    );
  }
};

// Treats the ledger entries recorded under a vault directory that no longer
// exists as written under `vault`. Refuses anything that could claim a vault
// still in use, or that matches nothing, instead of guessing.
export const planAdoption = (
  oldRoot: string,
  vault: string,
  entries: Entries,
): Adoption => {
  const oldKeys = spellingsOf(oldRoot);
  const newRoot = resolveVaultRoot(vault);

  if (isCurrentVault(oldKeys, vault, newRoot)) {
    refuse(oldRoot, "it is the current output directory");
  }

  if (!isMissingOrRefuse(oldRoot)) {
    refuse(
      oldRoot,
      "it still exists on disk, so it may be a vault in use; only a directory that was moved or renamed can be adopted",
    );
  }

  const matching = entriesUnderRoot(entries, oldKeys);

  if (Object.keys(matching).length === 0) {
    refuse(
      oldRoot,
      `no ledger entry was recorded under it${recordedRootsHint(entries)}`,
    );
  }

  return {
    from: oldRoot,
    entries: Object.fromEntries(
      Object.entries(matching).map(([uuid, entry]) => [
        uuid,
        { ...entry, root: newRoot },
      ]),
    ),
  };
};
