import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import type { LedgerEntry } from "#src/libs/vault-ledger.js";
import type { WrittenRecordState } from "#src/libs/markdown.js";
import type { Record } from "#src/types/records.types.js";
import type { ConflictStrategy } from "#src/types/settings.types.js";

// An in-memory disk, so the POSIX and `win32` path rules are both exercised on
// whatever OS runs the tests. `links` maps a symlinked folder to its target.
const disk = vi.hoisted(() => ({
  files: new Map<string, { content: string; inode: bigint }>(),
  directories: new Set<string>(),
  links: new Map<string, string>(),
  separator: "/",
  nextInode: 1n,
}));

const fakeFs = vi.hoisted(() => {
  const missing = (): never => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };

  const followLinks = (path: string): string => {
    for (const [link, target] of disk.links) {
      if (path === link || path.startsWith(`${link}${disk.separator}`)) {
        return `${target}${path.slice(link.length)}`;
      }
    }

    return path;
  };

  const lstatSync = (path: string) => {
    const real = followLinks(path);
    const file = disk.files.get(real);

    if (!file && !disk.directories.has(real)) {
      return undefined;
    }

    return {
      dev: 1n,
      ino: file?.inode ?? BigInt([...disk.directories].indexOf(real) + 1000000),
      isFile: () => Boolean(file),
      isDirectory: () => !file,
    };
  };

  const realpathSync = (path: string): string => {
    return lstatSync(path) ? followLinks(path) : missing();
  };

  return {
    lstatSync,
    statSync: (path: string) => lstatSync(path) ?? missing(),
    existsSync: (path: string) => Boolean(lstatSync(path)),
    realpathSync: Object.assign(realpathSync, { native: realpathSync }),
    mkdirSync: (path: string) => {
      disk.directories.add(path);
    },
    readFileSync: (path: string) => {
      return disk.files.get(followLinks(path))?.content ?? missing();
    },
    writeFileSync: (
      path: string,
      content: string,
      options?: { flag?: string },
    ) => {
      const real = followLinks(path);

      if (options?.flag === "wx" && disk.files.has(real)) {
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }

      disk.files.set(real, { content, inode: disk.nextInode++ });
    },
    rmSync: (path: string) => {
      disk.files.delete(followLinks(path));
    },
  };
});

const vaultState = vi.hoisted(() => ({ directory: "" }));

vi.mock("#src/libs/config.js", () => ({ config: { get: vi.fn() } }));
vi.mock("#src/libs/env.js", () => ({
  readEnvSetting: () => ({ value: vaultState.directory }),
}));

const PLATFORMS = [
  { platform: "posix" as const, home: "/home/dev", separator: "/" },
  { platform: "win32" as const, home: "C:\\Users\\dev", separator: "\\" },
];

const NOTE_PATH = "99-incoming/note.md";
const SUFFIXED_PATH = "99-incoming/note-2.md";
const OLD_TEXT = "# Note\n\nold body";
const USER_TEXT = "my own words";
const STRATEGIES: ConflictStrategy[] = ["suffix", "overwrite", "skip"];

const record: Record = {
  uuid: "abc-123",
  title: "Note",
  content: "new body",
  filePath: NOTE_PATH,
  createdAt: "2024-01-01T00:00:00Z",
};

const hashOf = (content: string): string => {
  return createHash("sha256").update(content).digest("hex");
};

describe.each(PLATFORMS)(
  "a record the ledger holds, with $platform paths",
  ({ platform, home, separator }) => {
    let markdown: typeof import("#src/libs/markdown.js");
    let vault: string;

    const at = (relativePath: string, root = vault): string => {
      return `${root}${separator}${relativePath.replaceAll("/", separator)}`;
    };

    const put = (path: string, content: string): void => {
      fakeFs.writeFileSync(path, content);
    };

    const textAt = (path: string): string | undefined => {
      return disk.files.get(path)?.content;
    };

    const entryFor = (overrides: Partial<LedgerEntry> = {}): LedgerEntry => ({
      path: NOTE_PATH,
      contentHash: hashOf(OLD_TEXT),
      root: vault,
      ...overrides,
    });

    const sync = (
      strategy: ConflictStrategy,
      entry: LedgerEntry,
      {
        edited = record,
        writtenState = new Map<string, WrittenRecordState>(),
      } = {},
    ): string | null => {
      return markdown.writeMarkdown(
        edited,
        strategy,
        new Map(),
        false,
        writtenState,
        new Set(),
        entry,
      );
    };

    beforeEach(async () => {
      vi.resetModules();
      vi.doMock("node:path", async () => {
        const actual =
          await vi.importActual<typeof import("node:path")>("node:path");
        const rules = actual[platform];

        return { ...rules, default: rules };
      });
      vi.doMock("node:fs", () => fakeFs);
      disk.files.clear();
      disk.links.clear();
      disk.directories.clear();
      disk.separator = separator;
      vault = `${home}${separator}vault`;
      vaultState.directory = vault;
      disk.directories.add(vault);
      disk.directories.add(at("99-incoming"));
      markdown = await import("#src/libs/markdown.js");
    });

    describe.each(STRATEGIES)("under %s", (strategy) => {
      it("rewrites the untouched file and adds no copy", () => {
        put(at(NOTE_PATH), OLD_TEXT);

        expect(sync(strategy, entryFor())).toBe(at(NOTE_PATH));
        expect(textAt(at(NOTE_PATH))).toContain("new body");
        expect([...disk.files.keys()]).toEqual([at(NOTE_PATH)]);
      });

      it("rewrites the untouched file when the server sends no path", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const edited = { ...record, filePath: null };

        expect(sync(strategy, entryFor(), { edited })).toBe(at(NOTE_PATH));
        expect([...disk.files.keys()]).toEqual([at(NOTE_PATH)]);
      });

      it("never overwrites a file the user edited", () => {
        put(at(NOTE_PATH), USER_TEXT);

        const written = sync(strategy, entryFor());

        expect(written).toBe(strategy === "skip" ? null : at(SUFFIXED_PATH));
        expect(textAt(at(NOTE_PATH))).toBe(USER_TEXT);
      });

      it("keeps an edit made before a retry in the same process", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const writtenState = new Map<string, WrittenRecordState>();
        sync(strategy, entryFor(), { writtenState });
        put(at(NOTE_PATH), USER_TEXT);

        sync(strategy, entryFor(), { writtenState });

        expect(textAt(at(NOTE_PATH))).toBe(USER_TEXT);
      });

      it("warns that a legacy server path is being replaced", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const warn = vi.spyOn(console, "error").mockImplementation(() => {});
        const edited = { ...record, filePath: at(NOTE_PATH) };

        sync(strategy, entryFor(), { edited });

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("legacy server file path"),
        );
        warn.mockRestore();
      });

      it("writes the server path again when the file was deleted", () => {
        expect(sync(strategy, entryFor())).toBe(at(NOTE_PATH));
        expect([...disk.files.keys()]).toEqual([at(NOTE_PATH)]);
      });

      it("leaves a moved file alone and writes the server path", () => {
        put(at("archive/note.md"), OLD_TEXT);

        expect(sync(strategy, entryFor())).toBe(at(NOTE_PATH));
        expect(textAt(at("archive/note.md"))).toBe(OLD_TEXT);
      });

      it("applies the strategy as before for another vault's entry", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const otherVault = `${home}${separator}other`;
        disk.directories.add(otherVault);

        const written = sync(strategy, entryFor({ root: otherVault }));

        const expected = {
          suffix: at(SUFFIXED_PATH),
          overwrite: at(NOTE_PATH),
          skip: null,
        };
        expect(written).toBe(expected[strategy]);
      });

      it("writes a moved server path and leaves the old file", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const edited = { ...record, filePath: "projects/note.md" };

        expect(sync(strategy, entryFor(), { edited })).toBe(
          at("projects/note.md"),
        );
        expect(textAt(at(NOTE_PATH))).toBe(OLD_TEXT);
      });

      it("never follows a ledger path out of the vault", () => {
        const outside = `${home}${separator}note.md`;
        put(outside, OLD_TEXT);
        const edited = { ...record, filePath: null };

        sync(strategy, entryFor({ path: "../note.md" }), { edited });

        expect(textAt(outside)).toBe(OLD_TEXT);
        expect(textAt(at("note.md"))).toContain("new body");
      });

      it("never follows a ledger path through a symlinked folder", () => {
        const outsideFolder = `${home}${separator}outside`;
        const outside = `${outsideFolder}${separator}note.md`;
        disk.directories.add(outsideFolder);
        put(outside, OLD_TEXT);
        disk.links.set(at("link"), outsideFolder);
        const edited = { ...record, filePath: null };

        sync(strategy, entryFor({ path: "link/note.md" }), { edited });

        expect(textAt(outside)).toBe(OLD_TEXT);
        expect(textAt(at("note.md"))).toContain("new body");
      });

      it("previews the same target the write lands on", () => {
        put(at(NOTE_PATH), OLD_TEXT);
        const preview = () =>
          markdown.buildWritePreview(
            [record],
            strategy,
            new Map([[record.uuid, entryFor()]]),
          )[0];

        expect(preview()).toMatchObject({
          path: at(NOTE_PATH),
          action: "overwrite",
        });

        put(at(NOTE_PATH), USER_TEXT);

        expect(preview()).toMatchObject(
          strategy === "skip"
            ? { path: at(NOTE_PATH), action: "skip" }
            : { path: at(SUFFIXED_PATH), action: "write" },
        );
      });
    });

    it.each([
      ["overwrite", [NOTE_PATH, "overwrite"], [SUFFIXED_PATH, "write"]],
      ["suffix", [SUFFIXED_PATH, "write"], [NOTE_PATH, "overwrite"]],
      ["skip", [NOTE_PATH, "skip"], [NOTE_PATH, "overwrite"]],
    ] as const)(
      "previews under %s when an earlier record targets the held file",
      (strategy, first, held) => {
        put(at(NOTE_PATH), OLD_TEXT);

        const previews = markdown.buildWritePreview(
          [{ ...record, uuid: "other" }, record],
          strategy,
          new Map([[record.uuid, entryFor()]]),
        );

        expect(previews.map(({ path, action }) => [path, action])).toEqual(
          [first, held].map(([path, action]) => [at(path), action]),
        );
      },
    );
  },
);
