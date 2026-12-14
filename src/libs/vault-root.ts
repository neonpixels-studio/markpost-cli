import { realpathSync, statSync } from "node:fs";

// The directory a note was written under, as the file system knows it:
// symlinks resolved, no trailing slash, and the on-disk letter case on
// case-insensitive file systems. Stored in the ledger so a later run can tell
// whether the output directory is still the same vault.
export const resolveVaultRoot = (directory: string): string => {
  return realpathSync.native(directory);
};

const directoryIdentity = (directory: string): string | undefined => {
  const { dev, ino } = statSync(directory, { bigint: true });

  // Some file systems report no inode; an identity of zero would match any
  // two directories, so it counts as unknown.
  return ino === 0n ? undefined : `${dev}:${ino}`;
};

const isSamePath = (stored: string, current: string): boolean => {
  return resolveVaultRoot(stored) === resolveVaultRoot(current);
};

const isSameDirectory = (stored: string, current: string): boolean => {
  const storedIdentity = directoryIdentity(stored);

  return (
    storedIdentity !== undefined &&
    storedIdentity === directoryIdentity(current)
  );
};

// A stored root that cannot be reached right now (an unmounted drive, a
// deleted folder) is never the current vault, so it reads as a mismatch rather
// than as an empty vault.
export const isSameVaultRoot = (stored: string, current: string): boolean => {
  try {
    return isSamePath(stored, current) || isSameDirectory(stored, current);
  } catch {
    return false;
  }
};
