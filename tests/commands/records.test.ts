import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_STATUS } from "#src/libs/records.js";
import { Record } from "#src/types/records.types.js";

vi.mock("#src/libs/config.js", () => ({ checkConfig: vi.fn() }));
vi.mock("#src/libs/vault-ledger.js", () => ({ removeLedgerEntries: vi.fn() }));
vi.mock("#src/libs/records.js", async () => {
  // Pulls the real ERROR_STATUS through (via importActual, not a full-module
  // spread) rather than restating the literal, so these tests stay pinned to
  // the actual constant instead of drifting from it if it's ever renamed —
  // while keeping every other export undefined, so a command that starts
  // calling an unmocked function still fails loudly here instead of quietly
  // running the real implementation.
  const { ERROR_STATUS, PENDING_STATUS, RECORD_SORTS, TAG_DELIMITER } =
    await vi.importActual<typeof import("#src/libs/records.js")>(
      "#src/libs/records.js",
    );

  return {
    ERROR_STATUS,
    PENDING_STATUS,
    RECORD_SORTS,
    TAG_DELIMITER,
    fetchAllRecords: vi.fn(),
    deleteRecords: vi.fn(),
    updateRecord: vi.fn(),
  };
});
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    greenBright: vi.fn((value: unknown) => value),
    bold: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
  },
}));

const firstRecord: Record = {
  uuid: "abc-123",
  createdAt: "2024-01-01T00:00:00Z",
  title: "First Record",
  content: "First record content",
  status: "synced",
  syncedAt: "2024-01-03T00:00:00Z",
};

const secondRecord: Record = {
  uuid: "def-456",
  createdAt: "2024-01-02T00:00:00Z",
  title: "Second Record",
  content: "Second record content",
  status: "pending",
};

describe("runRecordsCommand", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
    // resetAllMocks strips the default implementation, so re-pin checkConfig to
    // a passing resolve; failure-path tests override with mockRejectedValue.
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValue(true);
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it("always checks config before dispatching", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [],
      partial: false,
    });
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["list"]);

    expect(checkConfig).toHaveBeenCalledWith(false);
  });

  it("never dispatches to list when checkConfig fails", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    vi.mocked(checkConfig).mockRejectedValue(new Error("Missing API key"));
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["list"]);

    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  // checkConfig now signals failure by resolving false (diagnostic already
  // emitted, exitCode set) rather than throwing, so list must not run.
  it("never dispatches to list when checkConfig resolves false", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValueOnce(false);
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["list"]);

    expect(fetchAllRecords).not.toHaveBeenCalled();
    // checkConfig owns the diagnostic on the false path, so the command emits
    // nothing — distinguishing a false return from a thrown checkConfig.
    expect(console.error).not.toHaveBeenCalled();
  });

  it("errors to stderr and exits 1 when no subcommand is given", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand([]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("No subcommand given."),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost records"),
    );
    expect(console.log).not.toHaveBeenCalled();
    expect(checkConfig).not.toHaveBeenCalled();
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("errors to stderr and exits 1 for an unrecognized subcommand", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["bogus"]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Unknown subcommand: bogus"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost records"),
    );
    expect(console.log).not.toHaveBeenCalled();
    expect(checkConfig).not.toHaveBeenCalled();
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  describe("list", () => {
    it("keeps senderUnverified and prints no warning with --json", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [{ ...firstRecord, senderUnverified: true }],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      expect(console.log).toHaveBeenCalledOnce();
      const output = String(vi.mocked(console.log).mock.calls[0][0]);
      expect(JSON.parse(output)).toEqual([
        expect.objectContaining({ senderUnverified: true }),
      ]);
      expect(output).not.toContain("sender not verified");
      expect(console.error).not.toHaveBeenCalled();
    });

    it("warns when update prints a record from an unverified sender", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue({
        ...secondRecord,
        senderUnverified: true,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "def-456", "--title", "New"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("sender not verified"),
      );
    });

    it("warns once, only under the record from an unverified sender", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [
          { ...firstRecord, senderUnverified: false },
          { ...secondRecord, senderUnverified: true },
        ],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const lines = vi.mocked(console.log).mock.calls.map(([line]) => line);
      const warningIndexes = lines.flatMap((line, index) =>
        String(line).includes("sender not verified") ? [index] : [],
      );
      expect(warningIndexes).toEqual([lines.length - 1]);
    });

    it('prints "No records found." when there are none', async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith("No records found.");
    });

    it("prints each fetched record", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("First Record"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("abc-123"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Second Record"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("def-456"),
      );
    });

    it("prints each record's status, and syncedAt when present", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("status:     synced"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("synced at:  2024-01-03T00:00:00Z"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("status:     pending"),
      );
    });

    // syncedAt is null until a record is first written to disk, so a pending
    // record must not print a blank "synced at:" line.
    it("omits the synced at line for a record without syncedAt", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const printedSyncedAt = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes("synced at:"),
        );
      expect(printedSyncedAt).toBe(false);
    });

    it("includes status and syncedAt in the --json output", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)[0]).toMatchObject({
        status: "synced",
        syncedAt: "2024-01-03T00:00:00Z",
      });
    });

    it("prints an error-status record's errorMessage", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const erroredRecord: Record = {
        ...secondRecord,
        status: ERROR_STATUS,
        errorMessage: "Sync failed: file already exists",
      };
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, erroredRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("error:      Sync failed: file already exists"),
      );
    });

    // Neither record has ever errored (the common case), so neither prints a
    // blank "error:" line.
    it("omits the error line for records without errorMessage", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const printedError = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && /^ {2}error: {6}/.test(arg),
        );
      expect(printedError).toBe(false);
    });

    // Exercises the OTHER half of the gate: an error-status record whose
    // errorMessage happens to be null must not print a blank "error:" line
    // either — `status === ERROR_STATUS` alone isn't enough.
    it("omits the error line for an error-status record with no errorMessage", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const erroredWithNoMessage: Record = {
        ...secondRecord,
        status: ERROR_STATUS,
        errorMessage: null,
      };
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [erroredWithNoMessage],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const printedError = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && /^ {2}error: {6}/.test(arg),
        );
      expect(printedError).toBe(false);
    });

    // markpost's PATCH endpoint only clears errorMessage when a caller
    // explicitly sends `null` for it, so a record that has since synced can
    // still carry a stale errorMessage from an earlier failure. The error
    // line must gate on the record's CURRENT status, not on errorMessage
    // alone, or a resolved failure would print as if it were still live.
    it("omits the error line for a synced record with a stale errorMessage", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const staleRecord: Record = {
        ...firstRecord,
        status: "synced",
        errorMessage: "Sync failed: file already exists",
      };
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [staleRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const printedError = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && /^ {2}error: {6}/.test(arg),
        );
      expect(printedError).toBe(false);
    });

    it("includes errorMessage in the --json output", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const erroredRecord: Record = {
        ...secondRecord,
        status: ERROR_STATUS,
        errorMessage: "Sync failed: file already exists",
      };
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [erroredRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)[0]).toMatchObject({
        errorMessage: "Sync failed: file already exists",
      });
    });

    it("strips control characters from untrusted record fields before printing", async () => {
      // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
      const control = String.fromCharCode(0x1b);
      const evilRecord: Record = {
        uuid: `id${control}1`,
        createdAt: `2024${control}01`,
        title: `A${control}B`,
        content: "irrelevant",
        status: ERROR_STATUS,
        errorMessage: `Sync ${control}failed`,
      };
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [evilRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith("A B");
      // sanitizeForTerminal replaces the stripped control byte with a space
      // rather than deleting it, hence the double space before "failed".
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("error:      Sync  failed"),
      );
    });

    it("prints the records as a parseable JSON array with --json", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      // --json must reach checkConfig so it fails loud instead of prompting on
      // stdout on an unconfigured machine.
      expect(checkConfig).toHaveBeenCalledWith(true);
      // Exactly one stdout write, so a future stray console.log before the
      // payload breaks the test instead of hiding in earlier calls.
      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(output);
      expect(parsed).toHaveLength(2);
      expect(parsed[0]).toMatchObject({
        uuid: "abc-123",
        title: "First Record",
      });
      expect(parsed[1]).toMatchObject({
        uuid: "def-456",
        title: "Second Record",
      });
    });

    it("still threads filters through when --json is passed", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--source", "webhook", "--json"]);

      // The second argument threads `--json` through to fetchAllRecords so a
      // later-page failure it logs can stay silent on stderr under --json
      // (see warnPartialRead / issue #194).
      expect(fetchAllRecords).toHaveBeenCalledWith(
        {
          source: "webhook",
          status: undefined,
          search: undefined,
        },
        true,
      );
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toHaveLength(1);
    });

    it('prints an empty JSON array (not "No records found.") for --json with no records', async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      expect(console.log).not.toHaveBeenCalledWith("No records found.");
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toEqual([]);
    });

    // A partial read must keep stdout valid JSON (jq-safe): the warning goes to
    // stderr only, and the command still exits non-zero.
    it("writes clean JSON to stdout on a partial read, warning only on stderr", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: true,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toHaveLength(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("this list may be incomplete"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Under --json the stderr warning must itself be the single JSON error
    // object the rest of the JSON failure contract uses (issue #194) — not a
    // plain-text chalk line, which would choke a script parsing stderr as
    // JSON.
    it("emits a single JSON error object on stderr on a partial read under --json", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: true,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      // `--json` must thread through to fetchAllRecords so its own
      // page-level diagnostic stays silent, leaving only the single JSON
      // object below on stderr (mirrors the events.test.ts assertion).
      expect(fetchAllRecords).toHaveBeenCalledWith(expect.any(Object), true);
      expect(console.error).toHaveBeenCalledTimes(1);
      const errorOutput = vi.mocked(console.error).mock.calls[0][0] as string;
      expect(JSON.parse(errorOutput)).toEqual({
        error: "partial_read",
        message: expect.stringContaining("this list may be incomplete"),
      });
      // The partial-read data on stdout and the non-zero exit must both
      // survive alongside the JSON error object — a script checks the exit
      // code, not the presence of stderr output, to know the read was cut
      // short (mirrors the `get`/`export` partial-success precedent in the
      // README's JSON failure contract).
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toEqual([firstRecord]);
      expect(process.exitCode).toBe(1);
    });

    it("passes no filters through when no flags are given", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        {
          source: undefined,
          status: undefined,
          search: undefined,
        },
        false,
      );
    });

    it("threads --source, --status, and --search into the fetch", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "list",
        "--source",
        "webhook",
        "--status",
        "pending",
        "--search",
        "meeting notes",
      ]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        {
          source: "webhook",
          status: "pending",
          search: "meeting notes",
        },
        false,
      );
      // Assert the fetched record actually renders, so the test breaks if the
      // filter path stops reaching the print step (not just the fetch call).
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("First Record"),
      );
      expect(process.exitCode).not.toBe(1);
    });

    it("threads repeated --tag and --sort=-createdAt into the fetch", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "list",
        "--tag",
        "a",
        "--tag= b ",
        "--sort=-createdAt",
      ]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        expect.objectContaining({ tags: ["a", "b"], sort: "-createdAt" }),
        false,
      );
    });

    it("collapses duplicate --tag values after trimming", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--tag", "a", "--tag", " a "]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        expect.objectContaining({ tags: ["a"] }),
        false,
      );
    });

    it("threads --sort createdAt into the fetch", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--sort", "createdAt"]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        expect.objectContaining({ sort: "createdAt" }),
        false,
      );
    });

    it.each([
      [["--sort", "title"], "--sort must be one of: createdAt, -createdAt"],
      [["--sort", "-createdAt"], "ambiguous"],
      [["--tag", "a,b"], "contains a comma"],
      [["--tag", "  "], "--tag needs a non-empty value."],
      [
        ["--sort=createdAt", "--sort=-createdAt"],
        "--sort was given more than once",
      ],
    ])("rejects invalid %j without fetching", async (flags, message) => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", ...flags]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(message),
      );
      expect(process.exitCode).toBe(1);
    });

    it("accepts the --flag=value form", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--source=email"]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        {
          source: "email",
          status: undefined,
          search: undefined,
        },
        false,
      );
    });

    it("surfaces an error and never fetches when given an unknown flag", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--bogus", "value"]);

      // A bad flag must fail on usage before checkConfig runs, since checkConfig
      // prompts for and persists an API token/output directory when unset.
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("bogus"),
      );
      expect(process.exitCode).toBe(1);
    });

    // The non-JSON path changed too: a bad flag used to print bare prose via
    // failWithMessage and now goes through failWithUsage, so the usage block
    // must print alongside the message.
    it("prints the usage block, not bare prose, for an unknown flag without --json", async () => {
      const { runRecordsCommand, USAGE } =
        await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--bogus", "value"]);

      expect(console.error).toHaveBeenCalledWith(USAGE);
      expect(process.exitCode).toBe(1);
    });

    it("rejects a present-but-empty filter value instead of listing everything", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--source="]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--source needs a non-empty value."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a stray positional argument instead of listing everything", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "webhook"]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Unexpected argument "webhook"'),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a filter flag passed more than once instead of silently last-winning", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "list",
        "--source",
        "webhook",
        "--source",
        "email",
      ]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--source was given more than once. Pass it only once.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a whitespace-only filter value", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--source", "   "]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--source needs a non-empty value."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("trims surrounding whitespace from a filter value before sending it", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--search", "  meeting notes  "]);

      expect(fetchAllRecords).toHaveBeenCalledWith(
        {
          source: undefined,
          status: undefined,
          search: "meeting notes",
        },
        false,
      );
    });

    it("surfaces an error and never fetches when a flag is missing its value", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--search"]);

      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("search"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("never deletes the records it lists", async () => {
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord, secondRecord],
        partial: false,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(deleteRecords).not.toHaveBeenCalled();
    });

    // A failed fetch (`ok: false`) must not print "No records found." — it has
    // to surface loudly and exit non-zero, distinct from an empty account.
    it("fails loud and exits non-zero when the fetch fails", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({ ok: false });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).not.toHaveBeenCalledWith("No records found.");
      // Assert the specific fetch-failure message, not a bare console.error
      // call any other throw in the command would also satisfy. The command
      // now prints the composed message string (see describeApiError), not the
      // raw Error object.
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to fetch records from the server."),
      );
      expect(process.exitCode).toBe(1);
    });

    // A partial read (a later page failed) must still print what was fetched
    // but warn it may be incomplete and exit non-zero — never present a
    // truncated list as the full set.
    it("warns and exits non-zero on a partial read, still printing what it got", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [firstRecord],
        partial: true,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("this list may be incomplete"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("First Record"),
      );
      expect(process.exitCode).toBe(1);
    });

    // A partial read that returned zero records must not claim "No records
    // found." — the read failed before any page came back, not an empty account.
    it('does not print "No records found." on a partial read with no records', async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: true,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list"]);

      expect(console.log).not.toHaveBeenCalledWith("No records found.");
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("the read failed partway through"),
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe("update", () => {
    const updatedRecord: Record = {
      ...firstRecord,
      title: "Updated Title",
      status: "pending",
      syncedAt: null,
    };

    it("errors with usage and never calls updateRecord when no uuid is given", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update"]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("No uuid given."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("errors with usage and never calls updateRecord when neither --title nor --content is given", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "abc-123"]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "Nothing to update: pass --title, --content, --content-file, --tag and/or --clear-tags.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a present-but-empty --title instead of sending a blank update", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "abc-123", "--title", "  "]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--title needs a non-empty value."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a present-but-empty --content instead of sending a blank update", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "abc-123", "--content", "  "]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--content needs a non-empty value."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects --title passed more than once", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "One",
        "--title",
        "Two",
      ]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--title was given more than once. Pass it only once.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects --content passed more than once", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--content",
        "One",
        "--content",
        "Two",
      ]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--content was given more than once. Pass it only once.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects a stray extra positional argument", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "extra",
        "--title",
        "New Title",
      ]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Unexpected argument "extra"'),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects an unknown flag instead of silently ignoring it", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      // `--bogus` (not `--status`) so the assertion below can't be satisfied
      // by the USAGE block's own list-options text, which mentions "status".
      await runRecordsCommand(["update", "abc-123", "--bogus", "value"]);

      expect(updateRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("bogus"),
      );
      expect(process.exitCode).toBe(1);
    });

    // A uuid of `.`/`..` would make the request URL a URL parser collapses to
    // a DIFFERENT markpost endpoint (the bulk PATCH, or the API root) than the
    // single-record one this command targets — reject it before ever calling
    // updateRecord (see isPathUnsafeUuid).
    it.each([".", "..", "abc/123"])(
      "rejects a path-unsafe uuid %j instead of sending the request",
      async (unsafeUuid) => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand(["update", unsafeUuid, "--title", "X"]);

        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("is not a valid record uuid"),
        );
        expect(process.exitCode).toBe(1);
      },
    );

    describe("--content-file", () => {
      let directory: string;

      beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), "markpost-content-file-"));
      });

      afterEach(() => {
        rmSync(directory, { recursive: true, force: true });
      });

      const run = async (
        extraArgs: string[],
        readInput?: () => Promise<string>,
      ) => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { checkConfig } = await import("#src/libs/config.js");
        vi.mocked(checkConfig).mockResolvedValue(true);
        vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand(["update", "abc-123", ...extraArgs], readInput);

        return updateRecord;
      };

      const expectUsageError = async (
        updateRecord: unknown,
        message: string,
      ) => {
        const { checkConfig } = await import("#src/libs/config.js");
        expect(checkConfig).not.toHaveBeenCalled();
        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining(message),
        );
        expect(process.exitCode).toBe(1);
      };

      it("sends the file text as the new content", async () => {
        const filePath = join(directory, "note.md");
        writeFileSync(filePath, "Body from a file\n");

        const updateRecord = await run(["--content-file", filePath]);

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { title: undefined, content: "Body from a file\n" },
          false,
        );
      });

      it("reads stdin when the value is -", async () => {
        const updateRecord = await run(["--content-file", "-"], () =>
          Promise.resolve("Piped body\n"),
        );

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { title: undefined, content: "Piped body\n" },
          false,
        );
      });

      it("strips frontmatter and the mirrored heading like push", async () => {
        const filePath = join(directory, "synced.md");
        writeFileSync(
          filePath,
          "---\ntitle: Title\nsource: webhook/github\ncreated: 2026-06-14T09:41:02Z\ntags: [a]\n---\n\n# Title\n\nReal body\n",
        );

        const updateRecord = await run(["--content-file", filePath]);

        const [, attributes] = vi.mocked(updateRecord).mock.calls[0];
        expect(attributes.content).toContain("Real body");
        expect(attributes.content).not.toContain("source: webhook/github");
        expect(attributes.content).not.toContain("# Title");
      });

      it("rejects --content together with --content-file before any request", async () => {
        const filePath = join(directory, "note.md");
        writeFileSync(filePath, "Body");

        const updateRecord = await run([
          "--content",
          "inline",
          "--content-file",
          filePath,
        ]);

        await expectUsageError(
          updateRecord,
          "--content and --content-file cannot be combined.",
        );
      });

      it("rejects a missing file", async () => {
        const updateRecord = await run([
          "--content-file",
          join(directory, "nope.md"),
        ]);

        await expectUsageError(updateRecord, "Could not read --content-file");
      });

      it("rejects a directory", async () => {
        const folder = join(directory, "folder");
        mkdirSync(folder);

        const updateRecord = await run(["--content-file", folder]);

        await expectUsageError(updateRecord, "not a regular file");
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "rejects an unreadable file",
        async () => {
          const filePath = join(directory, "locked.md");
          writeFileSync(filePath, "Body", { mode: 0o000 });

          const updateRecord = await run(["--content-file", filePath]);

          await expectUsageError(updateRecord, "Could not read --content-file");
        },
      );

      it("rejects an empty file instead of clearing the content", async () => {
        const filePath = join(directory, "empty.md");
        writeFileSync(filePath, "");

        const updateRecord = await run(["--content-file", filePath]);

        await expectUsageError(updateRecord, "has no content to update with.");
      });

      it("rejects a file holding only frontmatter", async () => {
        const filePath = join(directory, "meta.md");
        writeFileSync(
          filePath,
          "---\ntitle: Title\nsource: webhook/github\ncreated: 2026-06-14T09:41:02Z\ntags: [a]\n---\n\n# Title",
        );

        const updateRecord = await run(["--content-file", filePath]);

        await expectUsageError(updateRecord, "has no content to update with.");
      });

      it("rejects empty stdin", async () => {
        const updateRecord = await run(["--content-file", "-"], () =>
          Promise.resolve("  \n"),
        );

        await expectUsageError(
          updateRecord,
          "stdin has no content to update with.",
        );
      });

      it("fails fast with an update-specific message when stdin is an interactive terminal", async () => {
        const original = Object.getOwnPropertyDescriptor(
          process.stdin,
          "isTTY",
        );
        Object.defineProperty(process.stdin, "isTTY", {
          value: true,
          configurable: true,
        });

        try {
          const updateRecord = await run(["--content-file", "-"]);

          await expectUsageError(
            updateRecord,
            "Nothing piped to stdin. Pipe the content in (e.g. `pbpaste | markpost records update <uuid> --content-file -`)",
          );
        } finally {
          if (original) {
            Object.defineProperty(process.stdin, "isTTY", original);
          } else {
            delete (process.stdin as { isTTY?: boolean }).isTTY;
          }
        }
      });

      it("works together with --title and --json", async () => {
        const filePath = join(directory, "note.md");
        writeFileSync(filePath, "Body");

        const updateRecord = await run([
          "--title",
          "New Title",
          "--content-file",
          filePath,
          "--json",
        ]);

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { title: "New Title", content: "Body" },
          true,
        );
      });

      it("reports a read failure as a JSON usage error with --json", async () => {
        const updateRecord = await run([
          "--content-file",
          join(directory, "nope.md"),
          "--json",
        ]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed.error).toBe("usage");
        expect(parsed.message).toContain("Could not read --content-file");
        expect(updateRecord).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      it("rejects --content-file passed more than once", async () => {
        const updateRecord = await run([
          "--content-file",
          "a.md",
          "--content-file",
          "b.md",
        ]);

        await expectUsageError(
          updateRecord,
          "--content-file was given more than once.",
        );
      });
    });

    describe("tags", () => {
      const runUpdate = async (...flags: string[]) => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand(["update", "abc-123", ...flags]);

        return vi.mocked(updateRecord);
      };

      beforeEach(async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      });

      it("replaces the tag list with every --tag, in a tags-only update", async () => {
        const updateRecord = await runUpdate("--tag", "a", "--tag=b,c");

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { tags: ["a", "b,c"] },
          false,
        );
      });

      it("sends an empty tag list for --clear-tags", async () => {
        const updateRecord = await runUpdate("--clear-tags");

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { tags: [] },
          false,
        );
      });

      it("combines tags with --title and --content-file", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand(
          [
            "update",
            "abc-123",
            "--title",
            "New Title",
            "--content-file",
            "-",
            "--tag",
            "a",
          ],
          async () => "Body",
        );

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { title: "New Title", content: "Body", tags: ["a"] },
          false,
        );
      });

      it("combines --clear-tags with --content", async () => {
        const updateRecord = await runUpdate(
          "--clear-tags",
          "--content",
          "Body",
        );

        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { content: "Body", tags: [] },
          false,
        );
      });

      it("rejects --tag together with --clear-tags before any request", async () => {
        const updateRecord = await runUpdate("--tag", "a", "--clear-tags");

        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--tag and --clear-tags cannot be combined."),
        );
        expect(process.exitCode).toBe(1);
      });

      it("rejects a blank --tag instead of silently clearing the tags", async () => {
        const updateRecord = await runUpdate("--tag", "  ");

        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--tag needs a non-empty value."),
        );
        expect(process.exitCode).toBe(1);
      });

      it("rejects a blank --tag that follows a valid one", async () => {
        const updateRecord = await runUpdate("--tag", "a", "--tag", "");

        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--tag needs a non-empty value."),
        );
        expect(process.exitCode).toBe(1);
      });

      it("shows the server's error for a rejected tag", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { ApiRequestError } = await import("#src/libs/api.js");
        vi.mocked(updateRecord).mockRejectedValue(
          new ApiRequestError(
            "Invalid Attribute: Each tag must be at most 100 characters long",
            422,
          ),
        );

        await runUpdate("--tag", "x".repeat(101));

        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining(
            'Failed to update record "abc-123": Request failed (HTTP 422): Invalid Attribute: Each tag must be at most 100 characters long',
          ),
        );
        expect(process.exitCode).toBe(1);
      });

      it("reports a synced status from the server without claiming a requeue", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        vi.mocked(updateRecord).mockResolvedValue({
          ...updatedRecord,
          status: "synced",
        });

        await runUpdate("--tag", "a");

        const output = vi.mocked(console.log).mock.calls.flat().join("\n");
        expect(output).toContain("status:     synced");
        expect(output).not.toContain("Record is pending");
      });
    });

    it("calls updateRecord with only the given attributes", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(updateRecord).toHaveBeenCalledWith(
        "abc-123",
        { title: "Updated Title", content: undefined },
        false,
      );
    });

    it("calls updateRecord with only --content when --title is omitted", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--content",
        "New content",
      ]);

      expect(updateRecord).toHaveBeenCalledWith(
        "abc-123",
        { title: undefined, content: "New content" },
        false,
      );
    });

    it("accepts the --flag=value form", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "abc-123", "--title=Updated Title"]);

      expect(updateRecord).toHaveBeenCalledWith(
        "abc-123",
        { title: "Updated Title", content: undefined },
        false,
      );
    });

    it("passes both --title and --content through together", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
        "--content",
        "New content",
      ]);

      expect(updateRecord).toHaveBeenCalledWith(
        "abc-123",
        { title: "Updated Title", content: "New content" },
        false,
      );
    });

    it("prints a success line and the updated record (via printRecord)", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Updated "Updated Title"'),
      );
      // Only printRecord emits a "uuid:" line, so this fails if it's ever
      // dropped from the success path (a weaker "Updated Title" assertion
      // would stay green even without it, since the success line above
      // already contains that text).
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(`uuid:       ${updatedRecord.uuid}`),
      );
      expect(process.exitCode).not.toBe(1);
    });

    // Surfaces the resync-requeue behavior (markpost#306): a record that came
    // back `pending` after the edit gets an explicit confirmation line so the
    // user knows it will be written to disk on the next sync run.
    it("confirms the resync requeue when the updated record is pending", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "Record is pending — the next sync run will write it to disk.",
        ),
      );
    });

    // A record whose status stays `synced` (e.g. off-contract response) must
    // not falsely claim it's pending.
    it("does not print the pending note for a record that stays synced", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue({
        ...firstRecord,
        status: "synced",
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("write it to disk"),
      );
    });

    // The updated record's title is untrusted API output (same as every
    // record field the `list`/`get` printers sanitize), so a control
    // character in it must not reach the terminal live via the success line.
    it("strips control characters from the updated record before printing the success line", async () => {
      const control = String.fromCharCode(0x1b);
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue({
        ...updatedRecord,
        title: `Evil${control}Title`,
      });
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["update", "abc-123", "--title", "Evil"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Updated "Evil Title"'),
      );
    });

    it("prints the updated record as JSON with --json", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
        "--json",
      ]);

      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toMatchObject({
        uuid: updatedRecord.uuid,
        title: "Updated Title",
        status: "pending",
      });
    });

    it("fails loud with a non-zero exit when updateRecord returns null", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(null);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to update record "abc-123".'),
      );
      expect(process.exitCode).toBe(1);
    });

    it("surfaces a systemic auth failure with a classified message and non-zero exit", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(updateRecord).mockRejectedValue(
        new ApiRequestError("Invalid or missing API token", 401),
      );
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Authentication failed (HTTP 401)"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("checks config before calling updateRecord", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { updateRecord } = await import("#src/libs/records.js");
      vi.mocked(updateRecord).mockResolvedValue(updatedRecord);
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(checkConfig).toHaveBeenCalledWith(false);
      // Assert actual ordering (not just that both were called) — checkConfig
      // gates the destructive call, so it must run first.
      expect(vi.mocked(checkConfig).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(updateRecord).mock.invocationCallOrder[0],
      );
    });

    it("never calls updateRecord when checkConfig resolves false", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      vi.mocked(checkConfig).mockResolvedValueOnce(false);
      const { updateRecord } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      expect(updateRecord).not.toHaveBeenCalled();
    });

    it("reports a per-record 422 in text mode, naming the record and stripping escapes", async () => {
      const { updateRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(updateRecord).mockRejectedValue(
        new ApiRequestError("Invalid Attribute: \u001b[31mbad\u001b[0m", 422),
      );
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "update",
        "abc-123",
        "--title",
        "Updated Title",
      ]);

      const message = vi.mocked(console.error).mock.calls[0][0] as string;
      expect(message).toContain(
        'Failed to update record "abc-123": Request failed (HTTP 422): Invalid Attribute:',
      );
      expect(message).not.toContain("\u001b");
      expect(process.exitCode).toBe(1);
    });

    // The unified --json failure contract (see the `list` describe block's
    // equivalent tests): a usage error must emit the `usage`-coded JSON object
    // on stderr, never bare chalk prose, and never touch stdout.
    describe("--json failure contract", () => {
      it("emits a usage-coded JSON error when nothing to update is given", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand(["update", "abc-123", "--json"]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed).toEqual({
          error: "usage",
          message:
            "Nothing to update: pass --title, --content, --content-file, --tag and/or --clear-tags.",
        });
        expect(updateRecord).not.toHaveBeenCalled();
        expect(console.log).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      it("emits a fetch_failed JSON error when updateRecord returns null", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        vi.mocked(updateRecord).mockResolvedValue(null);
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand([
          "update",
          "abc-123",
          "--title",
          "Updated Title",
          "--json",
        ]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed).toEqual({
          error: "fetch_failed",
          message: 'Failed to update record "abc-123".',
        });
        expect(updateRecord).toHaveBeenCalledWith(
          "abc-123",
          { title: "Updated Title", content: undefined },
          true,
        );
        expect(console.log).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      it("carries the server detail and status for a 404 vs a 422 rejection", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { ApiRequestError } = await import("#src/libs/api.js");
        const { runRecordsCommand } = await import("#src/commands/records.js");
        const messages: string[] = [];

        for (const [status, detail] of [
          [404, "Not Found: No record was found"],
          [422, "Invalid Attribute: Title is too long"],
        ] as const) {
          vi.mocked(console.error).mockClear();
          vi.mocked(updateRecord).mockRejectedValueOnce(
            new ApiRequestError(detail, status),
          );

          await runRecordsCommand([
            "update",
            "abc-123",
            "--title",
            "Updated Title",
            "--json",
          ]);

          const parsed = JSON.parse(
            vi.mocked(console.error).mock.calls[0][0] as string,
          );
          expect(parsed.error).toBe("fetch_failed");
          messages.push(parsed.message);
        }

        expect(messages[0]).toContain('Failed to update record "abc-123"');
        expect(messages[0]).toContain("HTTP 404");
        expect(messages[0]).toContain("No record was found");
        expect(messages[1]).toContain("HTTP 422");
        expect(messages[1]).toContain("Title is too long");
      });

      it("emits a fetch_failed JSON error for a systemic auth failure", async () => {
        const { updateRecord } = await import("#src/libs/records.js");
        const { ApiRequestError } = await import("#src/libs/api.js");
        vi.mocked(updateRecord).mockRejectedValue(
          new ApiRequestError("Invalid or missing API token", 401),
        );
        const { runRecordsCommand } = await import("#src/commands/records.js");

        await runRecordsCommand([
          "update",
          "abc-123",
          "--title",
          "Updated Title",
          "--json",
        ]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed.error).toBe("fetch_failed");
        expect(parsed.message).toContain("Authentication failed (HTTP 401)");
        expect(console.log).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });
    });
  });

  it("surfaces a fetch error instead of throwing", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    vi.mocked(fetchAllRecords).mockRejectedValue(new Error("Network error"));
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["list"]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Network error"),
    );
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // A systemic auth failure (expired token) now re-throws from fetchAllRecords
  // and must surface its classified, actionable message with a non-zero exit —
  // never masquerade as "No records found." (issue #89).
  it("surfaces a systemic auth failure with a classified message and non-zero exit", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchAllRecords).mockRejectedValue(
      new ApiRequestError("Invalid or missing API token", 401),
    );
    const { runRecordsCommand } = await import("#src/commands/records.js");

    await runRecordsCommand(["list"]);

    expect(console.log).not.toHaveBeenCalledWith("No records found.");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 401)"),
    );
    expect(process.exitCode).toBe(1);
  });

  // The unified --json failure contract: a bad subcommand and a thrown fetch
  // failure both surface as one parseable { error, message } shape on stderr.
  describe("--json failure contract", () => {
    it("emits a usage-coded JSON error for an unknown subcommand", async () => {
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["bogus", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed).toEqual({
        error: "usage",
        message: "Unknown subcommand: bogus",
      });
      expect(process.exitCode).toBe(1);
    });

    it("emits a fetch_failed JSON error on stderr for a thrown fetch failure", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(fetchAllRecords).mockRejectedValue(
        new ApiRequestError("Invalid or missing API token", 401),
      );
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("fetch_failed");
      expect(parsed.message).toContain("Authentication failed (HTTP 401)");
      expect(process.exitCode).toBe(1);
    });

    // A bad flag/stray argument on `list` must report the documented `usage`
    // code, not `fetch_failed` — argument parsing used to share the fetch's
    // try/catch, miscoding it (issue #184).
    it("emits a usage-coded JSON error, not fetch_failed, for an unknown flag on list", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--bogus", "value", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("bogus");
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("emits a usage-coded JSON error, not fetch_failed, for a stray positional on list", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "webhook", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain('Unexpected argument "webhook"');
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    // normalizeFilter (a third usage-throw site inside the same try, distinct
    // from parseArgs' own throws above) must also route through the `usage`
    // code rather than `fetch_failed` — guards against a future refactor that
    // moves this validation elsewhere and reintroduces the miscode.
    it("emits a usage-coded JSON error, not fetch_failed, for a present-but-empty filter value", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand(["list", "--source=", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("--source needs a non-empty value.");
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("emits a usage-coded JSON error, not fetch_failed, for a filter flag passed more than once", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");

      await runRecordsCommand([
        "list",
        "--source",
        "webhook",
        "--source",
        "email",
        "--json",
      ]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("was given more than once");
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });
});
