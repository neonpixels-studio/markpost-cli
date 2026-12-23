import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import {
  filePathViolation,
  isOutside,
  type FilePathViolation,
} from "#src/libs/filePathSafety.js";
import { getOutputDirectory } from "#src/libs/markdown.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";

const VAULT_PATH_SEPARATOR = "/";
const MISSING_PATH_ERROR_CODE = "ENOENT";

// Where a note that already lives in the vault sits. `filePath` is null when
// markpost would reject that path, so the record cannot carry it.
export type VaultPlacement =
  { filePath: string } | { filePath: null; violation: FilePathViolation };

// An output directory that does not exist yet cannot contain the note. Any other
// failure is thrown: guessing "outside" would create a duplicate on next sync.
const resolveExistingVaultRoot = (directory: string): string | null => {
  try {
    return resolveVaultRoot(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === MISSING_PATH_ERROR_CODE) {
      return null;
    }

    throw error;
  }
};

const placementFor = (vaultRelativePath: string): VaultPlacement => {
  const violation = filePathViolation(vaultRelativePath);

  if (violation !== null) {
    return { filePath: null, violation };
  }

  return { filePath: vaultRelativePath };
};

// Returns null for a note outside the output directory (or when none is set).
// Both sides are resolved through the file system first, so symlinks and `..`
// are judged by the real location.
export const findVaultPlacement = (filePath: string): VaultPlacement | null => {
  const outputDirectory = getOutputDirectory();

  if (!outputDirectory) {
    return null;
  }

  const root = resolveExistingVaultRoot(outputDirectory);

  if (root === null) {
    return null;
  }

  const realFilePath = realpathSync.native(filePath);

  if (isOutside(root, realFilePath)) {
    return null;
  }

  return placementFor(
    relative(root, realFilePath).split(sep).join(VAULT_PATH_SEPARATOR),
  );
};
