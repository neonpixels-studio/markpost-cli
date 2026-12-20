import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPrune, planPrune } from "#src/libs/deletions.js";
import { hashContent } from "#src/libs/markdown.js";
import { normalizeRootPath, planAdoption } from "#src/libs/vault-adoption.js";

vi.mock("#src/libs/vault-ledger.js", () => ({
  getLedgerEntries: vi.fn(() => ({})),
  removeLedgerEntries: vi.fn(),
}));

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

describe("normalizeRootPath", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores a trailing slash and redundant segments", () => {
    expect(normalizeRootPath("/old/vault/", "linux")).toBe("/old/vault");
    expect(normalizeRootPath("/old/./other/../vault", "linux")).toBe(
      "/old/vault",
    );
  });

  it("expands a leading home reference", () => {
    vi.stubEnv("HOME", "/home/someone");
    vi.stubEnv("USERPROFILE", "/home/someone");

    expect(normalizeRootPath("~/Vault", "linux")).toBe(
      normalizeRootPath(join("/home/someone", "Vault"), "linux"),
    );
  });

  it("reads Windows separators, a trailing separator and letter case as one spelling", () => {
    const stored = normalizeRootPath("C:\\Users\\Me\\Vault", "win32");

    expect(normalizeRootPath("c:/users/me/vault/", "win32")).toBe(stored);
    expect(normalizeRootPath("C:\\Users\\Me\\Vault\\", "win32")).toBe(stored);
  });

  it("keeps letter case and backslashes meaningful off Windows", () => {
    expect(normalizeRootPath("/Old/Vault", "linux")).not.toBe(
      normalizeRootPath("/old/vault", "linux"),
    );
    expect(normalizeRootPath("/old\\vault", "linux")).not.toBe(
      normalizeRootPath("/old/vault", "linux"),
    );
  });
});

describe("planAdoption", () => {
  let scratch: string;
  let vault: string;
  let oldRoot: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "markpost-cli-adopt-"));
    vault = join(scratch, "NewVault");
    oldRoot = join(scratch, "OldVault");
    mkdirSync(vault);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  });

  const entry = (path: string, content: string, root?: string) => ({
    path,
    contentHash: hashContent(content),
    ...(root === undefined ? {} : { root }),
  });

  const tombstones = (...uuids: string[]) =>
    uuids.map((recordUuid) => ({
      recordUuid,
      filePath: null,
      deletedAt: "2026-11-01T00:00:00Z",
    }));

  it("re-points entries recorded under the missing directory at the current vault", () => {
    const entries = {
      [UUID_A]: entry("a.md", "alpha", oldRoot),
      [UUID_B]: entry("b.md", "beta", join(scratch, "OtherVault")),
    };

    const { entries: adopted } = planAdoption(oldRoot, vault, entries);

    expect(adopted).toEqual({
      [UUID_A]: { ...entries[UUID_A], root: realpathSync.native(vault) },
    });
  });

  it("matches a trailing slash on the flag or on the stored root", () => {
    const entries = { [UUID_A]: entry("a.md", "alpha", `${oldRoot}/`) };

    expect(
      Object.keys(planAdoption(`${oldRoot}/`, vault, entries).entries),
    ).toEqual([UUID_A]);
    expect(Object.keys(planAdoption(oldRoot, vault, entries).entries)).toEqual([
      UUID_A,
    ]);
  });

  it("matches a home-relative spelling of the stored root", () => {
    vi.stubEnv("HOME", scratch);
    vi.stubEnv("USERPROFILE", scratch);
    const entries = { [UUID_A]: entry("a.md", "alpha", oldRoot) };

    expect(
      Object.keys(planAdoption("~/OldVault", vault, entries).entries),
    ).toEqual([UUID_A]);
  });

  it("matches a typed path under a symlinked parent to the stored real path", () => {
    const realParent = join(scratch, "RealParent");
    mkdirSync(realParent);
    symlinkSync(realParent, join(scratch, "ParentLink"));
    const storedRoot = join(realpathSync.native(realParent), "Old");
    const entries = { [UUID_A]: entry("a.md", "alpha", storedRoot) };

    const adopted = planAdoption(
      join(scratch, "ParentLink", "Old"),
      vault,
      entries,
    );

    expect(Object.keys(adopted.entries)).toEqual([UUID_A]);
    expect(adopted.from).toBe(join(scratch, "ParentLink", "Old"));
  });

  it("refuses a directory that still exists", () => {
    mkdirSync(oldRoot);
    const entries = { [UUID_A]: entry("a.md", "alpha", oldRoot) };

    expect(() => planAdoption(oldRoot, vault, entries)).toThrow(
      /still exists on disk/,
    );
  });

  it("refuses a path that is a file or a dangling symlink", () => {
    writeFileSync(oldRoot, "not a directory");
    const entries = { [UUID_A]: entry("a.md", "alpha", oldRoot) };
    expect(() => planAdoption(oldRoot, vault, entries)).toThrow(/still exists/);
    rmSync(oldRoot);

    symlinkSync(join(scratch, "nowhere"), oldRoot);
    expect(() => planAdoption(oldRoot, vault, entries)).toThrow(/still exists/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a path it cannot inspect instead of assuming it is gone",
    () => {
      const locked = join(scratch, "Locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      const entries = { [UUID_A]: entry("a.md", "alpha", join(locked, "Old")) };

      try {
        expect(() => planAdoption(join(locked, "Old"), vault, entries)).toThrow(
          /Cannot adopt .* it cannot be inspected/,
        );
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it("refuses the current vault, however it is spelled", () => {
    const link = join(scratch, "link");
    symlinkSync(vault, link);
    const entries = { [UUID_A]: entry("a.md", "alpha", vault) };

    expect(() => planAdoption(vault, vault, entries)).toThrow(
      /current output directory/,
    );
    expect(() => planAdoption(`${vault}/`, vault, entries)).toThrow(
      /current output directory/,
    );
    expect(() =>
      planAdoption(realpathSync.native(vault), link, entries),
    ).toThrow(/current output directory/);
  });

  it("refuses when no entry was recorded under the directory", () => {
    const entries = {
      [UUID_A]: entry("a.md", "alpha", join(scratch, "Different")),
      [UUID_B]: entry("b.md", "beta"),
    };

    expect(() => planAdoption(oldRoot, vault, entries)).toThrow(
      /no ledger entry was recorded under it/,
    );
    expect(() => planAdoption(oldRoot, vault, {})).toThrow(/no ledger entry/);
  });

  it("names the recorded directories that are gone when nothing matches", () => {
    const entries = {
      [UUID_A]: entry("a.md", "alpha", join(scratch, "Recorded")),
    };

    expect(() => planAdoption(join(scratch, "Typo"), vault, entries)).toThrow(
      /no longer exist: .*Recorded/,
    );
  });

  it("does not adopt a sub-directory or a parent of the recorded root", () => {
    const entries = {
      [UUID_A]: entry("a.md", "alpha", join(oldRoot, "inner")),
    };

    expect(() => planAdoption(oldRoot, vault, entries)).toThrow(/no ledger/);
    expect(() =>
      planAdoption(join(oldRoot, "inner", "deeper"), vault, entries),
    ).toThrow(/no ledger/);
  });

  describe("pruning after adoption", () => {
    const writeNote = (path: string, content: string) => {
      mkdirSync(join(vault, path, ".."), { recursive: true });
      writeFileSync(join(vault, path), content);
    };

    it("removes an untouched file but keeps one edited in the vault", () => {
      writeNote("a.md", "alpha");
      writeNote("b.md", "edited after sync");
      const entries = {
        [UUID_A]: entry("a.md", "alpha", oldRoot),
        [UUID_B]: entry("b.md", "beta", oldRoot),
      };
      const before = planPrune(tombstones(UUID_A, UUID_B), vault, entries);
      const { entries: adopted } = planAdoption(oldRoot, vault, entries);
      const plan = planPrune(tombstones(UUID_A, UUID_B), vault, {
        ...entries,
        ...adopted,
      });
      const result = applyPrune(plan, vault);

      expect(before.items.map(({ outcome }) => outcome)).toEqual([
        "elsewhere",
        "elsewhere",
      ]);
      expect(result.items.map(({ outcome }) => outcome)).toEqual([
        "remove",
        "modified",
      ]);
    });

    it("never resolves an adopted entry to a file outside the vault", () => {
      writeFileSync(join(scratch, "outside.md"), "alpha");
      const entries = { [UUID_A]: entry("../outside.md", "alpha", oldRoot) };
      const { entries: adopted } = planAdoption(oldRoot, vault, entries);
      const plan = planPrune(tombstones(UUID_A), vault, adopted);
      const result = applyPrune(plan, vault);

      expect(result.items[0].outcome).toBe("unsafe");
    });
  });
});
