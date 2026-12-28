import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashContent, writeMarkdown } from "#src/libs/markdown.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";
import type { LedgerEntry } from "#src/libs/vault-ledger.js";
import type { Record } from "#src/types/records.types.js";

const vaultState = vi.hoisted(() => ({ directory: "" }));

vi.mock("#src/libs/config.js", () => ({ config: { get: vi.fn() } }));
vi.mock("#src/libs/env.js", () => ({
  readEnvSetting: () => ({ value: vaultState.directory }),
}));

const record: Record = {
  uuid: "abc-123",
  title: "Note",
  content: "new body",
  filePath: null,
  createdAt: "2024-01-01T00:00:00Z",
};

const OLD_TEXT = "# Note\n\nold body";

describe("a record the ledger holds, on a real disk", () => {
  let sandbox: string;
  let vault: string;

  const entryFor = (path: string): LedgerEntry => ({
    path,
    contentHash: hashContent(OLD_TEXT),
    root: resolveVaultRoot(vault),
  });

  const syncOverwriting = (entry: LedgerEntry): string | null => {
    return writeMarkdown(
      record,
      "overwrite",
      new Map(),
      false,
      new Map(),
      new Set(),
      entry,
    );
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "markpost-held-"));
    vault = join(sandbox, "vault");
    mkdirSync(join(vault, "99-incoming"), { recursive: true });
    vaultState.directory = vault;
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("rewrites a file in a subfolder", () => {
    const note = join(vault, "99-incoming", "note.md");
    writeFileSync(note, OLD_TEXT);

    syncOverwriting(entryFor("99-incoming/note.md"));

    expect(readFileSync(note, "utf-8")).toContain("new body");
    expect(existsSync(join(vault, "note.md"))).toBe(false);
  });

  it("does not follow a folder that now links out of the vault", () => {
    const outside = join(sandbox, "outside");
    mkdirSync(join(vault, "linked"));
    writeFileSync(join(vault, "linked", "note.md"), OLD_TEXT);
    renameSync(join(vault, "linked"), outside);
    // A junction needs no extra rights on Windows; elsewhere the type is ignored.
    symlinkSync(outside, join(vault, "linked"), "junction");

    syncOverwriting(entryFor("linked/note.md"));

    expect(readFileSync(join(outside, "note.md"), "utf-8")).toBe(OLD_TEXT);
    expect(readFileSync(join(vault, "note.md"), "utf-8")).toContain("new body");
  });
});
