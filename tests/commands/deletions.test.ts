import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#src/libs/config.js", () => ({ checkConfig: vi.fn() }));
vi.mock("#src/libs/deletions.js", () => ({
  fetchDeletionFeed: vi.fn(),
  planPrune: vi.fn(),
  applyPrune: vi.fn(),
}));
vi.mock("#src/libs/markdown.js", () => ({
  requireExistingOutputDirectory: vi.fn(() => "/vault"),
}));
vi.mock("#src/libs/vault-ledger.js", () => ({
  getLastDeletionSync: vi.fn(),
  setLastDeletionSync: vi.fn(),
  getLedgerEntries: vi.fn(),
  recordLedgerEntries: vi.fn(),
}));
vi.mock("#src/libs/vault-adoption.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/libs/vault-adoption.js")>()),
  planAdoption: vi.fn(),
}));
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
  },
}));

const USAGE = "Usage: markpost records ...";
const NOW = new Date("2026-11-18T12:00:00Z");
const ONE_MINUTE_BEFORE_NOW = "2026-11-18T11:59:00.000Z";

const planWithOneRemoval = {
  items: [{ uuid: "u1", path: "inbox/a.md", outcome: "remove" as const }],
  untrackedCount: 2,
};

describe("records deletions", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;

    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchDeletionFeed, planPrune, applyPrune } =
      await import("#src/libs/deletions.js");
    vi.mocked(checkConfig).mockResolvedValue(true);
    vi.mocked(fetchDeletionFeed).mockResolvedValue({
      tombstones: [
        { recordUuid: "u1", filePath: null, deletedAt: "2026-11-17T00:00:00Z" },
      ],
      complete: true,
    });
    vi.mocked(planPrune).mockReturnValue(planWithOneRemoval);
    vi.mocked(applyPrune).mockReturnValue({
      items: planWithOneRemoval.items,
      failures: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const run = async (...args: string[]) => {
    const { runDeletionsCommand } = await import("#src/commands/deletions.js");
    const json = args.includes("--json");

    await runDeletionsCommand(["deletions", ...args], json, USAGE);
  };

  it("is a dry run by default: reports, removes nothing, keeps the baseline", async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");

    await run();

    expect(applyPrune).not.toHaveBeenCalled();
    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Would remove: inbox/a.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("re-run with --apply"),
    );
  });

  it("--apply removes the planned files and advances the baseline", async () => {
    const { applyPrune, planPrune } = await import("#src/libs/deletions.js");
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");

    await run("--apply");

    expect(applyPrune).toHaveBeenCalledWith(planWithOneRemoval, "/vault", {
      forgetUnlocated: false,
    });
    expect(planPrune).toHaveBeenCalledWith(expect.any(Array), "/vault");
    expect(setLastDeletionSync).toHaveBeenCalledWith(ONE_MINUTE_BEFORE_NOW);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Removed: inbox/a.md"),
    );
  });

  it("names the old output directory for an entry written elsewhere, in text and JSON", async () => {
    const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
    const elsewhere = {
      uuid: "u1",
      path: "inbox/a.md",
      outcome: "elsewhere" as const,
      root: "/old/vault",
    };
    vi.mocked(planPrune).mockReturnValue({
      items: [elsewhere],
      untrackedCount: 0,
    });
    vi.mocked(applyPrune).mockReturnValue({ items: [elsewhere], failures: [] });

    await run("--apply");

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("/old/vault"),
    );
    expect(console.log).not.toHaveBeenCalledWith(
      expect.stringContaining("Already gone"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("--since"),
    );

    vi.mocked(console.log).mockClear();
    await run("--apply", "--json");

    const document = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);
    expect(document.files[0]).toMatchObject({
      outcome: "elsewhere",
      root: "/old/vault",
    });
  });

  it("explains how to drop an entry whose directory was never recorded", async () => {
    const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
    const unlocated = {
      uuid: "u1",
      path: "inbox/a.md",
      outcome: "unlocated" as const,
    };
    vi.mocked(planPrune).mockReturnValue({
      items: [unlocated],
      untrackedCount: 0,
    });
    vi.mocked(applyPrune).mockReturnValue({ items: [unlocated], failures: [] });

    await run("--apply");

    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(/--forget-unlocated --since 2026-11-17T00:00:00Z/),
    );
  });

  it("never echoes a malformed server timestamp into the suggested command", async () => {
    const { fetchDeletionFeed, planPrune, applyPrune } =
      await import("#src/libs/deletions.js");
    const elsewhere = {
      uuid: "u1",
      path: "a.md",
      outcome: "elsewhere" as const,
      root: "/old",
    };
    vi.mocked(fetchDeletionFeed).mockResolvedValue({
      tombstones: [
        { recordUuid: "u1", filePath: null, deletedAt: "\u001b[2Jevil" },
      ],
      complete: true,
    });
    vi.mocked(planPrune).mockReturnValue({
      items: [elsewhere],
      untrackedCount: 0,
    });
    vi.mocked(applyPrune).mockReturnValue({ items: [elsewhere], failures: [] });

    await run("--apply");

    const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(printed).not.toContain("evil");
    expect(printed).toContain("--since <time of the deletion>");
  });

  it("suggests the earliest valid deletion time, or the explicit --since when given", async () => {
    const { fetchDeletionFeed, planPrune, applyPrune } =
      await import("#src/libs/deletions.js");
    const elsewhere = {
      uuid: "u1",
      path: "a.md",
      outcome: "elsewhere" as const,
      root: "/old",
    };
    vi.mocked(fetchDeletionFeed).mockResolvedValue({
      tombstones: [
        {
          recordUuid: "u1",
          filePath: null,
          deletedAt: "2026-11-17T05:00:00+00:00",
        },
        {
          recordUuid: "u2",
          filePath: null,
          deletedAt: "2026-11-17T01:00:00-05:00",
        },
      ],
      complete: true,
    });
    vi.mocked(planPrune).mockReturnValue({
      items: [elsewhere],
      untrackedCount: 0,
    });
    vi.mocked(applyPrune).mockReturnValue({ items: [elsewhere], failures: [] });

    await run("--apply");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("--since 2026-11-17T05:00:00+00:00"),
    );

    vi.mocked(console.log).mockClear();
    await run("--apply", "--since", "2026-11-01T00:00:00Z");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("--since 2026-11-01T00:00:00Z"),
    );
  });

  it("passes --forget-unlocated to applyPrune and rejects it without --apply", async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");

    await run("--apply", "--forget-unlocated");
    expect(applyPrune).toHaveBeenCalledWith(expect.anything(), "/vault", {
      forgetUnlocated: true,
    });

    process.exitCode = undefined;
    await run("--forget-unlocated");
    expect(process.exitCode).toBe(1);
  });

  it("does not move the baseline when --since skips past the stored one", async () => {
    const { setLastDeletionSync, getLastDeletionSync } =
      await import("#src/libs/vault-ledger.js");
    vi.mocked(getLastDeletionSync).mockReturnValue("2026-11-08T00:00:00.000Z");

    await run("--apply", "--since", "2026-11-17T00:00:00Z");

    expect(setLastDeletionSync).not.toHaveBeenCalled();
  });

  it("does not record a baseline from an explicit --since on a first run", async () => {
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");

    await run("--apply", "--since", "2026-11-17T00:00:00Z");

    expect(setLastDeletionSync).not.toHaveBeenCalled();
  });

  it("still advances the baseline when --since is earlier than the stored one", async () => {
    const { setLastDeletionSync, getLastDeletionSync } =
      await import("#src/libs/vault-ledger.js");
    vi.mocked(getLastDeletionSync).mockReturnValue("2026-11-08T00:00:00.000Z");

    await run("--apply", "--since", "2026-11-01T00:00:00Z");

    expect(setLastDeletionSync).toHaveBeenCalledWith(ONE_MINUTE_BEFORE_NOW);
  });

  it("rejects an impossible --since date and extra arguments", async () => {
    const { fetchDeletionFeed } = await import("#src/libs/deletions.js");

    await run("--since", "2026-13-45T99:99:00Z");
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await run("stray");
    expect(process.exitCode).toBe(1);

    expect(fetchDeletionFeed).not.toHaveBeenCalled();
  });

  it("reads deletions since the last applied sync", async () => {
    const { fetchDeletionFeed } = await import("#src/libs/deletions.js");
    const { getLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    vi.mocked(getLastDeletionSync).mockReturnValue("2026-11-10T00:00:00.000Z");

    await run();

    expect(fetchDeletionFeed).toHaveBeenCalledWith("2026-11-10T00:00:00.000Z");
  });

  it("--since overrides the stored baseline", async () => {
    const { fetchDeletionFeed } = await import("#src/libs/deletions.js");
    const { getLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    vi.mocked(getLastDeletionSync).mockReturnValue("2026-11-10T00:00:00.000Z");

    await run("--since", "2026-11-15T00:00:00Z");

    expect(fetchDeletionFeed).toHaveBeenCalledWith("2026-11-15T00:00:00Z");
  });

  it("warns that the vault may hold stale notes when the feed is incomplete", async () => {
    const { fetchDeletionFeed } = await import("#src/libs/deletions.js");
    vi.mocked(fetchDeletionFeed).mockResolvedValue({
      tombstones: [],
      complete: false,
    });

    await run();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Deletion history is not complete"),
    );
  });

  it("does not warn when the feed is complete", async () => {
    await run();

    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not touch anything and fails loudly when the feed cannot be read", async () => {
    const { fetchDeletionFeed, applyPrune } =
      await import("#src/libs/deletions.js");
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    vi.mocked(fetchDeletionFeed).mockRejectedValue(new Error("boom"));

    await run("--apply");

    expect(applyPrune).not.toHaveBeenCalled();
    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("rejects a malformed --since before any request", async () => {
    const { fetchDeletionFeed } = await import("#src/libs/deletions.js");

    await run("--since", "yesterday");

    expect(fetchDeletionFeed).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  const MIXED_ITEMS = [
    { uuid: "u1", path: "inbox/a.md", outcome: "remove" as const },
    { uuid: "u2", path: "inbox/b.md", outcome: "missing" as const },
    { uuid: "u3", path: "inbox/c.md", outcome: "modified" as const },
    { uuid: "u4", path: "../d.md", outcome: "unsafe" as const },
    {
      uuid: "u5",
      path: "inbox/e.md",
      outcome: "failed" as const,
      reason: "EACCES: permission denied",
    },
  ];

  const mockMixedApply = async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");
    vi.mocked(applyPrune).mockReturnValue({
      items: MIXED_ITEMS,
      failures: [MIXED_ITEMS[4]],
    });
  };

  it("reports every file's outcome, counts only removals, and fails when one cannot be removed", async () => {
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    await mockMixedApply();

    await run("--apply");

    const output = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => line)
      .join("\n");

    expect(output).toContain("Removed: inbox/a.md");
    expect(output).toContain("Already gone: inbox/b.md");
    expect(output).toContain("Kept (edited since sync): inbox/c.md");
    expect(output).toContain(
      "Kept (not a plain file inside the vault): ../d.md",
    );
    expect(output).toContain(
      "Could not remove: inbox/e.md (EACCES: permission denied)",
    );
    expect(output).toContain("Removed 1 file(s).");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("1 file(s) could not be removed"),
    );
    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("--json prints one document with the failures and nothing else on stdout", async () => {
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    await mockMixedApply();

    await run("--apply", "--json");

    expect(console.log).toHaveBeenCalledTimes(1);

    const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);

    expect(printed.applied).toBe(true);
    expect(printed.files).toEqual([
      { uuid: "u1", path: "inbox/a.md", outcome: "remove" },
      { uuid: "u2", path: "inbox/b.md", outcome: "missing" },
      { uuid: "u3", path: "inbox/c.md", outcome: "modified" },
      { uuid: "u4", path: "../d.md", outcome: "unsafe" },
      {
        uuid: "u5",
        path: "inbox/e.md",
        outcome: "failed",
        reason: "EACCES: permission denied",
      },
    ]);
    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("reports the files, fails, and keeps the baseline when the ledger cannot be saved", async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    vi.mocked(applyPrune).mockReturnValue({
      items: planWithOneRemoval.items,
      failures: [],
      ledgerError: "disk full",
    });

    await run("--apply");

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Removed: inbox/a.md"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "the ledger could not be saved (disk full); the sync point was not moved, so the next run will save the ledger.",
      ),
    );
    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("--json reports a ledger error and a failed file together on stderr, one document on stdout", async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");
    vi.mocked(applyPrune).mockReturnValue({
      items: MIXED_ITEMS,
      failures: [MIXED_ITEMS[4]],
      ledgerError: "disk full",
    });

    await run("--apply", "--json");

    expect(console.log).toHaveBeenCalledTimes(1);

    const error = JSON.parse(vi.mocked(console.error).mock.calls[0][0]);

    expect(error.error).toBe("partial_read");
    expect(error.message).toContain("1 file(s) could not be removed");
    expect(error.message).toContain("disk full");
    expect(process.exitCode).toBe(1);
  });

  it("tells the user to repeat --since when a removal fails under an explicit --since", async () => {
    await mockMixedApply();

    await run("--apply", "--since", "2026-11-01T00:00:00Z");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "re-run with the same --since to try the failed files again",
      ),
    );
  });

  it("still fails loudly when applying the prune throws", async () => {
    const { applyPrune } = await import("#src/libs/deletions.js");
    const { setLastDeletionSync } = await import("#src/libs/vault-ledger.js");
    vi.mocked(applyPrune).mockImplementation(() => {
      throw new Error("unexpected failure");
    });

    await run("--apply");

    expect(setLastDeletionSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("--json prints the plan and completeness", async () => {
    await run("--json");

    const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);

    expect(printed).toMatchObject({
      applied: false,
      complete: true,
      deletedOnServer: 1,
      untracked: 2,
      files: [{ uuid: "u1", path: "inbox/a.md", outcome: "remove" }],
    });
  });

  describe("--adopt-root", () => {
    const adopted = {
      u1: { path: "inbox/a.md", contentHash: "hash", root: "/vault" },
    };
    const untouched = {
      u2: { path: "b.md", contentHash: "other", root: "/another" },
    };
    const staleCopy = {
      u1: { path: "inbox/a.md", contentHash: "hash", root: "/old/vault" },
    };

    const mockAdoption = async () => {
      const { planAdoption } = await import("#src/libs/vault-adoption.js");
      const { getLedgerEntries } = await import("#src/libs/vault-ledger.js");
      vi.mocked(getLedgerEntries).mockReturnValue({
        ...untouched,
        ...staleCopy,
      });
      vi.mocked(planAdoption).mockReturnValue({
        from: "/old/vault",
        entries: adopted,
      });
    };

    it("plans the prune against the adopted entries but saves nothing without --apply", async () => {
      await mockAdoption();
      const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
      const { planAdoption } = await import("#src/libs/vault-adoption.js");
      const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");

      await run("--adopt-root", "/old/vault");

      expect(planAdoption).toHaveBeenCalledWith("/old/vault", "/vault", {
        ...untouched,
        ...staleCopy,
      });
      expect(planPrune).toHaveBeenCalledWith(expect.anything(), "/vault", {
        ...untouched,
        ...adopted,
      });
      expect(recordLedgerEntries).not.toHaveBeenCalled();
      expect(applyPrune).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("not saved"),
      );
    });

    it("saves the adopted entries before it removes anything under --apply", async () => {
      await mockAdoption();
      const { applyPrune } = await import("#src/libs/deletions.js");
      const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");

      await run("--apply", "--adopt-root", "/old/vault");

      expect(recordLedgerEntries).toHaveBeenCalledWith(adopted);
      expect(
        vi.mocked(recordLedgerEntries).mock.invocationCallOrder[0],
      ).toBeLessThan(vi.mocked(applyPrune).mock.invocationCallOrder[0]);
    });

    it("refuses a bad flag before it reads the feed", async () => {
      const { planAdoption } = await import("#src/libs/vault-adoption.js");
      const { fetchDeletionFeed } = await import("#src/libs/deletions.js");
      vi.mocked(planAdoption).mockImplementation(() => {
        throw new Error("refused");
      });

      await run("--adopt-root", "/old/vault");

      expect(fetchDeletionFeed).not.toHaveBeenCalled();
    });

    it("saves and reports the adoption together under --json --apply", async () => {
      await mockAdoption();
      const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");

      await run("--json", "--apply", "--adopt-root", "/old/vault");

      const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);
      expect(recordLedgerEntries).toHaveBeenCalledWith(adopted);
      expect(printed).toMatchObject({
        applied: true,
        adopted: { from: "/old/vault", count: 1 },
      });
    });

    it("removes nothing when the adoption is refused", async () => {
      const { planAdoption } = await import("#src/libs/vault-adoption.js");
      const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
      const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
      vi.mocked(planAdoption).mockImplementation(() => {
        throw new Error('Cannot adopt "/old/vault": it still exists on disk.');
      });

      await run("--apply", "--adopt-root", "/old/vault");

      expect(planPrune).not.toHaveBeenCalled();
      expect(applyPrune).not.toHaveBeenCalled();
      expect(recordLedgerEntries).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("still exists on disk"),
      );
    });

    it("removes nothing when the adopted entries cannot be saved", async () => {
      await mockAdoption();
      const { applyPrune } = await import("#src/libs/deletions.js");
      const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
      vi.mocked(recordLedgerEntries).mockImplementation(() => {
        throw new Error("disk full");
      });

      await run("--apply", "--adopt-root", "/old/vault");

      expect(applyPrune).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("rejects a repeated flag", async () => {
      await run("--adopt-root", "/a", "--adopt-root", "/b");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--adopt-root can only be given once"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects an empty value", async () => {
      await run("--adopt-root", " ");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--adopt-root needs the old vault directory"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("reports the adoption in JSON", async () => {
      await mockAdoption();

      await run("--json", "--adopt-root", "/old/vault");

      const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0]);
      expect(printed.adopted).toEqual({ from: "/old/vault", count: 1 });
    });
  });

  describe("note for an output directory that is gone", () => {
    const elsewhereItem = (root: string) => ({
      uuid: "u1",
      path: "inbox/a.md",
      outcome: "elsewhere" as const,
      root,
    });

    const planWith = async (root: string) => {
      const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
      const item = elsewhereItem(root);
      vi.mocked(planPrune).mockReturnValue({
        items: [item],
        untrackedCount: 0,
      });
      vi.mocked(applyPrune).mockReturnValue({ items: [item], failures: [] });
    };

    it("names --adopt-root, quoted, next to the switch-back advice when the old directory no longer exists", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: "linux" });
      await planWith("/gone/it's vault");

      try {
        await run("--apply");
      } finally {
        Object.defineProperty(process, "platform", platform!);
      }

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "--adopt-root '/gone/it'\\''s vault' --since 2026-11-17T00:00:00Z",
        ),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Switch the output directory back"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("mount it and switch back instead"),
      );
    });

    it.skipIf(process.platform === "win32")(
      "does not fail the report when the old directory cannot be checked",
      async () => {
        await planWith("/dev/null/not-a-directory");

        await run("--apply");

        expect(console.log).toHaveBeenCalledWith(
          expect.stringContaining("Switch the output directory back"),
        );
        expect(console.log).not.toHaveBeenCalledWith(
          expect.stringContaining("--adopt-root"),
        );
        expect(process.exitCode).toBeUndefined();
      },
    );

    it("prints no command for a root the terminal sanitizer would alter", async () => {
      await planWith("/gone/bad\u001b[31mroot");

      await run("--apply");

      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("--adopt-root"),
      );
    });

    it("lists one command per vanished directory", async () => {
      const { planPrune, applyPrune } = await import("#src/libs/deletions.js");
      const items = [elsewhereItem("/gone/one"), elsewhereItem("/gone/two")];
      vi.mocked(planPrune).mockReturnValue({ items, untrackedCount: 0 });
      vi.mocked(applyPrune).mockReturnValue({ items, failures: [] });

      await run("--apply");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringMatching(
          /--adopt-root '\/gone\/one' .* or --adopt-root '\/gone\/two'/,
        ),
      );
    });

    it("quotes the path for PowerShell on Windows", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: "win32" });
      await planWith("C:\\Users\\me\\$notes it's \u2019s");

      try {
        await run("--apply");
      } finally {
        Object.defineProperty(process, "platform", platform!);
      }

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "--adopt-root 'C:\\Users\\me\\$notes it''s \u2019\u2019s'",
        ),
      );
    });

    it("keeps the switch-back advice while the old directory still exists", async () => {
      await planWith(tmpdir());

      await run("--apply");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Switch the output directory back"),
      );
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("--adopt-root"),
      );
    });
  });
});
