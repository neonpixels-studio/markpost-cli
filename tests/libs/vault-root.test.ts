import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSameVaultRoot, resolveVaultRoot } from "#src/libs/vault-root.js";

describe("vault root comparison", () => {
  let scratch: string;
  let vault: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "markpost-cli-root-"));
    vault = join(scratch, "Vault");
    mkdirSync(vault);
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("resolves a symlink to the real directory", () => {
    const link = join(scratch, "link");
    symlinkSync(vault, link);

    expect(resolveVaultRoot(link)).toBe(realpathSync.native(vault));
  });

  it("matches the same vault through a symlink and a trailing slash", () => {
    const link = join(scratch, "link");
    symlinkSync(vault, link);

    expect(isSameVaultRoot(resolveVaultRoot(vault), link)).toBe(true);
    expect(isSameVaultRoot(`${vault}/`, vault)).toBe(true);
  });

  it("does not match two different directories", () => {
    const other = join(scratch, "Other");
    mkdirSync(other);

    expect(isSameVaultRoot(other, vault)).toBe(false);
  });

  it("does not match a root that no longer exists", () => {
    expect(isSameVaultRoot(join(scratch, "unmounted"), vault)).toBe(false);
  });

  it("matches a different letter case only where the file system ignores case", () => {
    const swapped = join(scratch, "vAULT");
    const caseInsensitive = (() => {
      try {
        return realpathSync.native(swapped) === realpathSync.native(vault);
      } catch {
        return false;
      }
    })();

    expect(isSameVaultRoot(swapped, vault)).toBe(caseInsensitive);
  });
});
