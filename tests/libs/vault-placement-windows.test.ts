import { describe, expect, it, vi } from "vitest";

import { findVaultPlacement } from "#src/libs/vault-placement.js";

vi.mock("node:path", async () => {
  const { win32 } =
    await vi.importActual<typeof import("node:path")>("node:path");

  return { ...win32, default: win32 };
});
vi.mock("node:fs", async () => ({
  ...(await vi.importActual<typeof import("node:fs")>("node:fs")),
  realpathSync: Object.assign((path: string) => path, {
    native: (path: string) => path,
  }),
}));
vi.mock("#src/libs/markdown.js", () => ({
  getOutputDirectory: () => "C:\\Users\\dev\\vault",
}));
vi.mock("#src/libs/vault-root.js", () => ({
  resolveVaultRoot: (directory: string) => directory,
}));

describe("findVaultPlacement with Windows separators", () => {
  it("sends the vault-relative path with forward slashes", () => {
    expect(
      findVaultPlacement("C:\\Users\\dev\\vault\\projects\\idea.md"),
    ).toEqual({ filePath: "projects/idea.md" });
  });

  it("returns null for a note on another drive", () => {
    expect(findVaultPlacement("D:\\notes\\idea.md")).toBeNull();
  });
});
