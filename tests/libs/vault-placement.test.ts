import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getOutputDirectory } from "#src/libs/markdown.js";
import { findVaultPlacement } from "#src/libs/vault-placement.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";

vi.mock("#src/libs/markdown.js", () => ({ getOutputDirectory: vi.fn() }));
vi.mock("#src/libs/vault-root.js", async () => {
  const actual = await vi.importActual<
    typeof import("#src/libs/vault-root.js")
  >("#src/libs/vault-root.js");

  return { resolveVaultRoot: vi.fn(actual.resolveVaultRoot) };
});

// Junctions need no extra privilege on Windows; the type is ignored elsewhere.
const DIRECTORY_LINK_TYPE = "junction";

describe("findVaultPlacement", () => {
  let scratch: string;
  let vault: string;
  let outside: string;

  const writeNote = (path: string): string => {
    writeFileSync(path, "body\n");
    return path;
  };

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "markpost-placement-"));
    vault = join(scratch, "vault");
    outside = join(scratch, "outside");
    mkdirSync(join(vault, "projects"), { recursive: true });
    mkdirSync(outside);
    vi.mocked(getOutputDirectory).mockReturnValue(vault);
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("returns the vault-relative path with forward slashes", () => {
    const note = writeNote(join(vault, "projects", "idea.md"));

    expect(findVaultPlacement(note)).toEqual({ filePath: "projects/idea.md" });
  });

  it("returns null for a note outside the output directory", () => {
    const note = writeNote(join(outside, "idea.md"));

    expect(findVaultPlacement(note)).toBeNull();
  });

  it("returns null for a sibling folder sharing the vault's name prefix", () => {
    mkdirSync(`${vault}-old`);

    expect(
      findVaultPlacement(writeNote(join(`${vault}-old`, "idea.md"))),
    ).toBeNull();
  });

  it("resolves a `..` path before comparing", () => {
    writeNote(join(outside, "idea.md"));
    const escaping = [vault, "..", "outside", "idea.md"].join(sep);

    expect(findVaultPlacement(escaping)).toBeNull();
  });

  it("treats a symlink in the vault by where it points", () => {
    writeNote(join(outside, "idea.md"));
    symlinkSync(outside, join(vault, "linked"), DIRECTORY_LINK_TYPE);

    expect(findVaultPlacement(join(vault, "linked", "idea.md"))).toBeNull();
  });

  it("follows a symlink from outside into the vault", () => {
    writeNote(join(vault, "projects", "idea.md"));
    symlinkSync(
      join(vault, "projects"),
      join(outside, "linked"),
      DIRECTORY_LINK_TYPE,
    );

    expect(findVaultPlacement(join(outside, "linked", "idea.md"))).toEqual({
      filePath: "projects/idea.md",
    });
  });

  it("resolves a symlinked output directory", () => {
    const note = writeNote(join(vault, "idea.md"));
    const link = join(scratch, "vault-link");
    symlinkSync(vault, link, DIRECTORY_LINK_TYPE);
    vi.mocked(getOutputDirectory).mockReturnValue(link);

    expect(findVaultPlacement(note)).toEqual({ filePath: "idea.md" });
  });

  it("reports a path markpost cannot store", () => {
    const note = writeNote(join(vault, "idea.markdown"));

    expect(findVaultPlacement(note)).toEqual({
      filePath: null,
      violation: "missing-extension",
    });
  });

  it("returns null when no output directory is configured", () => {
    vi.mocked(getOutputDirectory).mockReturnValue(undefined as never);

    expect(findVaultPlacement(writeNote(join(vault, "idea.md")))).toBeNull();
  });

  it("returns null when the output directory does not exist", () => {
    vi.mocked(getOutputDirectory).mockReturnValue(join(scratch, "missing"));

    expect(findVaultPlacement(writeNote(join(vault, "idea.md")))).toBeNull();
  });

  it("throws when the output directory cannot be resolved for another reason", () => {
    const note = writeNote(join(vault, "idea.md"));
    vi.mocked(resolveVaultRoot).mockImplementationOnce(() => {
      throw Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
    });

    expect(() => findVaultPlacement(note)).toThrow(/EACCES/);
  });
});
