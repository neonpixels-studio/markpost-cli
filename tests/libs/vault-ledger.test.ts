import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  forgetLedgerEntriesAtPath,
  getLedgerEntries,
  recordLedgerEntries,
} from "#src/libs/vault-ledger.js";

const configDirectory = vi.hoisted(() => ({ path: "" }));

vi.mock("#src/libs/config.js", () => ({
  getConfigPath: () => `${configDirectory.path}/config.json`,
}));

configDirectory.path = mkdtempSync(join(tmpdir(), "markpost-ledger-"));

describe("forgetLedgerEntriesAtPath", () => {
  afterAll(() => {
    rmSync(configDirectory.path, { recursive: true, force: true });
  });

  it("drops every entry at the path, ignoring case, and keeps the rest", () => {
    recordLedgerEntries({
      same: { path: "notes/Idea.md", contentHash: "a", root: "/vault" },
      rootless: { path: "notes/idea.md", contentHash: "b" },
      other: { path: "notes/other.md", contentHash: "c" },
    });

    forgetLedgerEntriesAtPath("notes/idea.md");

    expect(Object.keys(getLedgerEntries())).toEqual(["other"]);
  });
});
