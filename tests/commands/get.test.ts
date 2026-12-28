import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_STATUS } from "#src/libs/records.js";
import { Record } from "#src/types/records.types.js";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn().mockResolvedValue(true),
}));
vi.mock("#src/libs/records.js", async () => {
  // Pulls the real ERROR_STATUS through (via importActual, not a full-module
  // spread) rather than restating the literal, so these tests stay pinned to
  // the actual constant instead of drifting from it if it's ever renamed —
  // while keeping every other export undefined, so a command that starts
  // calling an unmocked function still fails loudly here instead of quietly
  // running the real implementation.
  const { ERROR_STATUS } = await vi.importActual<
    typeof import("#src/libs/records.js")
  >("#src/libs/records.js");

  return { ERROR_STATUS, fetchRecord: vi.fn() };
});
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    bold: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
  },
}));

const mockRecord: Record = {
  uuid: "abc-123",
  title: "Test Title",
  content: "Test Content",
  createdAt: "2024-01-01T00:00:00Z",
  status: "synced",
  syncedAt: "2024-01-02T00:00:00Z",
};

describe("runGetCommand", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it("errors to stderr and exits 1 when no uuid is given", async () => {
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand([]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("No uuid given."),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost get"),
    );
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("does not check config when no uuid is given", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand([]);

    expect(checkConfig).not.toHaveBeenCalled();
  });

  it.each([
    { senderUnverified: true, warnings: 1 },
    { senderUnverified: false, warnings: 0 },
    { senderUnverified: undefined, warnings: 0 },
  ])(
    "prints $warnings sender warning(s) when senderUnverified is $senderUnverified",
    async ({ senderUnverified, warnings }) => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue({
        ...mockRecord,
        senderUnverified,
      });
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123"]);

      const printed = vi
        .mocked(console.log)
        .mock.calls.filter(([line]) =>
          String(line).includes("sender not verified"),
        );
      expect(printed).toHaveLength(warnings);
    },
  );

  it("keeps senderUnverified and prints no warning with --json", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      senderUnverified: true,
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--json"]);

    expect(console.log).toHaveBeenCalledOnce();
    const output = String(vi.mocked(console.log).mock.calls[0][0]);
    expect(JSON.parse(output)).toMatchObject({ senderUnverified: true });
    expect(output).not.toContain("sender not verified");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("fetches and prints the record", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(checkConfig).toHaveBeenCalledWith(false);
    expect(fetchRecord).toHaveBeenCalledWith("abc-123", false);
    expect(console.log).toHaveBeenCalledWith("Test Title");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("uuid:       abc-123"),
    );
    expect(console.log).toHaveBeenCalledWith("Test Content");
  });

  it("prints the record's status and syncedAt", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("status:     synced"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("synced at:  2024-01-02T00:00:00Z"),
    );
  });

  // syncedAt is null until a record is first written to disk, so a pending
  // record must not print a blank "synced at:" line.
  it("omits the synced at line when syncedAt is absent", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      status: "pending",
      syncedAt: null,
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    const printedSyncedAt = vi
      .mocked(console.log)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes("synced at:"),
      );
    expect(printedSyncedAt).toBe(false);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("status:     pending"),
    );
  });

  it("includes status and syncedAt in the --json output", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--json"]);

    const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(output)).toMatchObject({
      status: "synced",
      syncedAt: "2024-01-02T00:00:00Z",
    });
  });

  it("prints an error-status record's errorMessage", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      status: ERROR_STATUS,
      errorMessage: "Sync failed: file already exists",
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("error:      Sync failed: file already exists"),
    );
  });

  // A synced record (the common case, no error ever happened) must not print
  // a blank "error:" line.
  it("omits the error line when errorMessage is absent", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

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
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      status: ERROR_STATUS,
      errorMessage: null,
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    const printedError = vi
      .mocked(console.log)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && /^ {2}error: {6}/.test(arg),
      );
    expect(printedError).toBe(false);
  });

  // markpost's PATCH endpoint only clears errorMessage when a caller
  // explicitly sends `null` for it, so a record that has since synced can
  // still carry a stale errorMessage from an earlier failure. The error line
  // must gate on the record's CURRENT status, not on errorMessage alone, or a
  // resolved failure would print as if it were still live.
  it("omits the error line for a synced record with a stale errorMessage", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      status: "synced",
      errorMessage: "Sync failed: file already exists",
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    const printedError = vi
      .mocked(console.log)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && /^ {2}error: {6}/.test(arg),
      );
    expect(printedError).toBe(false);
  });

  it("includes errorMessage in the --json output", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue({
      ...mockRecord,
      status: ERROR_STATUS,
      errorMessage: "Sync failed: file already exists",
    });
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--json"]);

    const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(output)).toMatchObject({
      errorMessage: "Sync failed: file already exists",
    });
  });

  it("reports an error when the record is not found", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(null);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to fetch record "abc-123".'),
    );
    expect(process.exitCode).toBe(1);
  });

  it("reports a 404 and a 422 with distinct, server-detailed messages", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord)
      .mockRejectedValueOnce(
        new ApiRequestError("Not Found: No record was found", 404),
      )
      .mockRejectedValueOnce(
        new ApiRequestError("Invalid Attribute: uuid is malformed", 422),
      );
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["missing-1", "bad-2"]);

    const messages = vi
      .mocked(console.error)
      .mock.calls.map((call) => call[0] as string);
    expect(messages).toEqual([
      'Failed to fetch record "missing-1": Request failed (HTTP 404): Not Found: No record was found',
      'Failed to fetch record "bad-2": Request failed (HTTP 422): Invalid Attribute: uuid is malformed',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("keeps fetching later uuids after a per-record 4xx rejection", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord)
      .mockRejectedValueOnce(new ApiRequestError("Not Found: gone", 404))
      .mockResolvedValueOnce(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["missing-1", "abc-123"]);

    expect(fetchRecord).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenCalledWith("Test Title");
    expect(process.exitCode).toBe(1);
  });

  it("reports an earlier per-record 422 and then aborts on a systemic 401", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord)
      .mockRejectedValueOnce(
        new ApiRequestError("Invalid Attribute: uuid is malformed", 422),
      )
      .mockRejectedValueOnce(new ApiRequestError("Bad token", 401))
      .mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["bad-1", "abc-123", "never-fetched"]);

    expect(fetchRecord).toHaveBeenCalledTimes(2);
    const messages = vi
      .mocked(console.error)
      .mock.calls.map((call) => call[0] as string);
    expect(messages).toContain(
      'Failed to fetch record "bad-1": Request failed (HTTP 422): Invalid Attribute: uuid is malformed',
    );
    expect(messages).toContain("Authentication failed (HTTP 401): Bad token");
    expect(process.exitCode).toBe(1);
  });

  it("aborts the batch on a non-API error without a per-uuid failure line", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockRejectedValue(new Error("Request timed out"));
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "def-456"]);

    expect(fetchRecord).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("Request timed out");
    expect(process.exitCode).toBe(1);
  });

  it("strips terminal escapes from a server-provided rejection detail", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord).mockRejectedValue(
      new ApiRequestError("Not Found: \u001b[31mevil\u001b[0m", 404),
    );
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).not.toContain("\u001b");
    expect(message).toContain("HTTP 404");
  });

  // A systemic auth failure (expired token) now re-throws from fetchRecord and
  // must surface its classified, actionable message with a non-zero exit —
  // distinct from the generic "Failed to fetch record" a genuine 404 produces
  // (issue #89).
  it('surfaces a systemic auth failure with a classified message, not "not found"', async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord).mockRejectedValue(
      new ApiRequestError("Invalid or missing API token", 401),
    );
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 401)"),
    );
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining("Failed to fetch record"),
    );
    expect(process.exitCode).toBe(1);
  });

  // The systemic message is server-derived, so it must be stripped of terminal
  // escapes before printing. Pins the sanitize wrap so removing it fails here.
  it("strips terminal escapes from a server-derived systemic error message", async () => {
    // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
    const escape = String.fromCharCode(0x1b);
    const { fetchRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    vi.mocked(fetchRecord).mockRejectedValue(
      new ApiRequestError(`${escape}[2JInvalid token`, 401),
    );
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    const printedEscape = vi
      .mocked(console.error)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes(escape),
      );
    expect(printedEscape).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 401)"),
    );
  });

  it("strips control characters from untrusted record fields before printing", async () => {
    // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
    const control = String.fromCharCode(0x1b);
    const evilRecord: Record = {
      uuid: `id${control}1`,
      title: `A${control}B`,
      content: `C${control}D`,
      createdAt: `2024${control}01`,
      status: ERROR_STATUS,
      errorMessage: `Sync ${control}failed`,
    };
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(evilRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["id-1"]);

    const printedControl = vi
      .mocked(console.log)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes(control),
      );
    expect(printedControl).toBe(false);
    expect(console.log).toHaveBeenCalledWith("A B");
    expect(console.log).toHaveBeenCalledWith("C D");
    // sanitizeForTerminal replaces the stripped control byte with a space
    // rather than deleting it, hence the double space before "failed".
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("error:      Sync  failed"),
    );
  });

  it("preserves newlines and tabs in multi-line content while still stripping escapes", async () => {
    // The markdown body must survive intact so `markpost get <uuid> > note.md`
    // stays a faithful export; only the ANSI escape is removed.
    const control = String.fromCharCode(0x1b);
    const multiLineContent = `# Heading\n\n- item one\n\titem two${control}[2J`;
    const record: Record = {
      uuid: "id-1",
      title: "Title",
      content: multiLineContent,
      createdAt: "2024-01-01T00:00:00Z",
    };
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(record);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["id-1"]);

    expect(console.log).toHaveBeenCalledWith(
      "# Heading\n\n- item one\n\titem two [2J",
    );
  });

  it("prints the record as a single parseable JSON object with --json", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--json"]);

    // --json must reach checkConfig so it fails loud instead of prompting on
    // stdout on an unconfigured machine.
    expect(checkConfig).toHaveBeenCalledWith(true);
    // One stdout write, and it is JSON — not the labeled "uuid:       " line.
    expect(console.log).toHaveBeenCalledTimes(1);
    const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
    expect(output).not.toContain("uuid:       ");
    expect(JSON.parse(output)).toMatchObject({
      uuid: "abc-123",
      title: "Test Title",
      content: "Test Content",
      createdAt: "2024-01-01T00:00:00Z",
    });
    expect(process.exitCode).not.toBe(1);
  });

  it("accepts --json before the uuid", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["--json", "abc-123"]);

    expect(fetchRecord).toHaveBeenCalledWith("abc-123", true);
    const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(output).uuid).toBe("abc-123");
  });

  // The JSON path stays faithful rather than terminal-sanitizing: no raw
  // control byte reaches stdout (it is escaped to a printable \u form), but the
  // value round-trips losslessly, unlike the pretty path that blanks escapes.
  // Covers a C0 escape (0x1b, escaped by JSON.stringify) and a C1 escape
  // (0x9b/CSI, escaped by printJson since JSON.stringify leaves it raw).
  it.each([0x1b, 0x7f, 0x80, 0x9b, 0x9f])(
    "emits faithful, \\u-escaped values on the --json path for control 0x%x",
    async (codePoint) => {
      const control = String.fromCharCode(codePoint);
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue({
        ...mockRecord,
        title: `A${control}B`,
      });
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(output).not.toContain(control);
      expect(JSON.parse(output).title).toBe(`A${control}B`);
    },
  );

  it("writes nothing to stdout and exits 1 when the record is missing, even with --json", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(null);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--json"]);

    // A `jq` consumer relies on stdout being empty when the fetch fails, not a
    // `null` payload it would try to parse.
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // A bad flag now routes through failWithUsage, so the non-JSON path prints
  // the usage block, not bare prose — mirroring records.ts/events.ts (#208).
  it("exits 1 with the usage block on an unknown flag, before checking config or fetching", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchRecord } = await import("#src/libs/records.js");
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123", "--bogus"]);

    expect(checkConfig).not.toHaveBeenCalled();
    expect(fetchRecord).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("bogus"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost get"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("catches and logs an error when checkConfig throws", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    // Once so the rejection can't leak into later tests via clearAllMocks
    // (which clears call history but not implementations).
    vi.mocked(checkConfig).mockRejectedValueOnce(new Error("boom"));
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(console.error).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // checkConfig now signals failure by resolving false (it set exitCode and
  // emitted its own diagnostic) rather than terminating the process, so the
  // command must short-circuit before fetching or printing anything — and emit
  // nothing itself, since checkConfig already owns the diagnostic on this path.
  it("does not fetch or print when checkConfig resolves false", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    // Once so the false result can't leak past this test's single call
    // (clearAllMocks clears call history, not implementations).
    vi.mocked(checkConfig).mockResolvedValueOnce(false);
    const { fetchRecord } = await import("#src/libs/records.js");
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(fetchRecord).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    // Distinguishes the false-return path from a throw: a rejected checkConfig
    // would route through the catch to console.error, so asserting silence
    // pins that the command returned rather than threw.
    expect(console.error).not.toHaveBeenCalled();
  });

  // The unified --json failure contract: an argument error, a not-found fetch,
  // and a thrown fetch error all surface as one parseable { error, message }
  // shape on stderr (never stdout) so a script can parse any failure uniformly.
  // Batch lookup: `markpost get uuid1 uuid2` must fetch and report both, not
  // silently keep only the first (issue #173).
  describe("multiple uuids", () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Second Title",
      content: "Second Content",
      createdAt: "2024-02-01T00:00:00Z",
    };

    it("fetches every uuid given, not just the first", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : secondRecord,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456"]);

      expect(fetchRecord).toHaveBeenCalledTimes(2);
      expect(fetchRecord).toHaveBeenNthCalledWith(1, "abc-123", false);
      expect(fetchRecord).toHaveBeenNthCalledWith(2, "def-456", false);
      expect(console.log).toHaveBeenCalledWith("Test Title");
      expect(console.log).toHaveBeenCalledWith("Second Title");
    });

    it("prints every found record as a single JSON array with --json", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : secondRecord,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456", "--json"]);

      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed).toHaveLength(2);
      expect(parsed[0]).toMatchObject({ uuid: "abc-123" });
      expect(parsed[1]).toMatchObject({ uuid: "def-456" });
      expect(process.exitCode).not.toBe(1);
    });

    it("reports a missing uuid without dropping the rest of the batch", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : null,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "missing-uuid"]);

      expect(console.log).toHaveBeenCalledWith("Test Title");
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to fetch record "missing-uuid".'),
      );
      expect(process.exitCode).toBe(1);
    });

    it("omits a missing uuid from the --json array but still fails loud", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : null,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "missing-uuid", "--json"]);

      const stdoutOutput = vi
        .mocked(console.log)
        .mock.calls.map(([arg]) => arg as string);
      expect(stdoutOutput).toHaveLength(1);
      const parsed = JSON.parse(stdoutOutput[0]);
      expect(parsed).toEqual([expect.objectContaining({ uuid: "abc-123" })]);
      const parsedError = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsedError).toMatchObject({
        error: "fetch_failed",
        message: 'Failed to fetch record "missing-uuid".',
      });
      expect(process.exitCode).toBe(1);
    });

    it("separates multiple printed records with a blank line", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : secondRecord,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456"]);

      const calls = vi.mocked(console.log).mock.calls.map(([arg]) => arg);
      const blankLineIndex = calls.indexOf("");
      const secondTitleIndex = calls.indexOf("Second Title");
      expect(blankLineIndex).toBeGreaterThan(-1);
      expect(secondTitleIndex).toBeGreaterThan(blankLineIndex);
    });

    it("aborts remaining uuids on a systemic failure, matching the single-uuid path", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) => {
        if (uuid === "abc-123") {
          return mockRecord;
        }
        throw new ApiRequestError("Invalid or missing API token", 401);
      });
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456", "ghi-789"]);

      expect(fetchRecord).toHaveBeenCalledTimes(2);
      expect(fetchRecord).not.toHaveBeenCalledWith("ghi-789");
      // The uuid fetched before the abort must still be reported, not thrown
      // away along with the aborted remainder.
      expect(console.log).toHaveBeenCalledWith("Test Title");
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Authentication failed (HTTP 401)"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Same abort as above, but --json: the partial result must still report
    // as an array (matching the 3-uuid batch shape), not collapse into the
    // single-uuid unwrapped-object shape just because only one resolved
    // before the abort.
    it("reports a pre-abort partial result as a JSON array, not a single object", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) => {
        if (uuid === "abc-123") {
          return mockRecord;
        }
        throw new ApiRequestError("Invalid or missing API token", 401);
      });
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456", "ghi-789", "--json"]);

      const stdoutOutput = vi
        .mocked(console.log)
        .mock.calls.map(([arg]) => arg as string);
      expect(stdoutOutput).toHaveLength(1);
      const parsed = JSON.parse(stdoutOutput[0]);
      expect(parsed).toEqual([expect.objectContaining({ uuid: "abc-123" })]);
      expect(process.exitCode).toBe(1);
    });

    it("ignores blank positionals and fetches the real uuid", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["", "abc-123"]);

      expect(fetchRecord).toHaveBeenCalledTimes(1);
      expect(fetchRecord).toHaveBeenCalledWith("abc-123", false);
    });

    it("reports no uuid given when every positional is blank", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand([""]);

      expect(fetchRecord).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("No uuid given."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("writes nothing to stdout for a --json batch where every uuid is missing", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue(null);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["missing-1", "missing-2", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBe(1);
    });

    it("writes nothing to stdout when the very first uuid of a --json batch hits a systemic failure", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(fetchRecord).mockRejectedValue(
        new ApiRequestError("Invalid or missing API token", 401),
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("fetches a repeated uuid only once", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "abc-123"]);

      expect(fetchRecord).toHaveBeenCalledTimes(1);
      // A single distinct uuid, even given twice, keeps the single-uuid text
      // shape: one printed record, not two.
      const titleCalls = vi
        .mocked(console.log)
        .mock.calls.filter(([arg]) => arg === "Test Title");
      expect(titleCalls).toHaveLength(1);
    });

    // The single-object-vs-array shape depends only on how many uuids were
    // typed, not on whether fetching happened to collapse them: two
    // positionals in means array out, even when they're the same uuid twice
    // and only one fetch (and one array entry) results.
    it("still emits a --json array (of one entry) when two positionals dedupe to one uuid", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "abc-123", "--json"]);

      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed).toEqual([expect.objectContaining({ uuid: "abc-123" })]);
    });

    // The `printedFirst` threading through `printTextResult` exists so a
    // missing result never emits a stray leading blank line — pin the case
    // where the missing uuid comes *first*, not last.
    it("prints no leading blank line when the missing uuid comes before a found one", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockImplementation(async (uuid: string) =>
        uuid === "abc-123" ? mockRecord : null,
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["missing-uuid", "abc-123"]);

      expect(vi.mocked(console.log).mock.calls[0][0]).toBe("Test Title");
    });

    // A failure while reporting (not while fetching) must still fail loud —
    // `printJson` throws on a non-serializable value, and that must surface
    // as a classified, non-zero-exit failure rather than a silent exit 0.
    it("fails loud when reporting itself throws", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const circular: Record & { self?: unknown } = { ...mockRecord };
      circular.self = circular;
      vi.mocked(fetchRecord).mockResolvedValue(circular as Record);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "def-456", "--json"]);

      expect(console.error).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  // Pins that a lone uuid's text output has no leading blank line — the
  // `printedFirst` threading in `printTextResult` is the multi-uuid separator
  // mechanism, and this guards against it accidentally printing a leading gap
  // for the single-uuid case the original command never had.
  it("prints no leading blank line for a single uuid", async () => {
    const { fetchRecord } = await import("#src/libs/records.js");
    vi.mocked(fetchRecord).mockResolvedValue(mockRecord);
    const { runGetCommand } = await import("#src/commands/get.js");

    await runGetCommand(["abc-123"]);

    expect(vi.mocked(console.log).mock.calls[0][0]).toBe("Test Title");
  });

  describe("--json failure contract", () => {
    // clearAllMocks (outer beforeEach) keeps mock implementations, so a prior
    // test's checkConfig rejection would leak in — pin it back to a passing
    // resolve (true) so the command proceeds to the fetch path under test.
    beforeEach(async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      vi.mocked(checkConfig).mockResolvedValue(true);
    });

    it("emits a usage-coded JSON error on stderr when no uuid is given", async () => {
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["--json"]);

      expect(console.log).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed).toEqual({ error: "usage", message: "No uuid given." });
      expect(process.exitCode).toBe(1);
    });

    // A bad flag is a usage error, not a fetch failure — it must report the
    // documented `usage` code, never `fetch_failed` (issue #208). Arg parsing
    // used to share the fetch's single outer catch, which miscoded it.
    it("emits a usage-coded JSON error, not fetch_failed, for an unknown flag", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "--bogus", "--json"]);

      expect(fetchRecord).not.toHaveBeenCalled();
      expect(console.log).not.toHaveBeenCalled();
      // Exactly one object on stderr (README "JSON failure contract") — a
      // regression that also emits the human usage block in --json mode
      // would otherwise slip past on call index 1.
      expect(console.error).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("bogus");
      expect(process.exitCode).toBe(1);
    });

    it("emits a fetch_failed JSON error on stderr when the record is missing", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      vi.mocked(fetchRecord).mockResolvedValue(null);
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed).toMatchObject({
        error: "fetch_failed",
        message: 'Failed to fetch record "abc-123".',
      });
      expect(process.exitCode).toBe(1);
      expect(fetchRecord).toHaveBeenCalledWith("abc-123", true);
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it("carries the server detail and status in the JSON message for a 404 vs a 422", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      const { runGetCommand } = await import("#src/commands/get.js");
      const messages: string[] = [];

      for (const [status, detail] of [
        [404, "Not Found: No record was found"],
        [422, "Invalid Attribute: uuid is malformed"],
      ] as const) {
        vi.mocked(console.error).mockClear();
        vi.mocked(fetchRecord).mockRejectedValueOnce(
          new ApiRequestError(detail, status),
        );

        await runGetCommand(["abc-123", "--json"]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed.error).toBe("fetch_failed");
        messages.push(parsed.message);
      }

      expect(messages[0]).toContain("HTTP 404");
      expect(messages[0]).toContain("No record was found");
      expect(messages[1]).toContain("HTTP 422");
      expect(messages[1]).toContain("uuid is malformed");
      expect(messages[0]).not.toBe(messages[1]);
    });

    it("emits a fetch_failed JSON error on stderr for a thrown systemic failure", async () => {
      const { fetchRecord } = await import("#src/libs/records.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(fetchRecord).mockRejectedValue(
        new ApiRequestError("Invalid or missing API token", 401),
      );
      const { runGetCommand } = await import("#src/commands/get.js");

      await runGetCommand(["abc-123", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("fetch_failed");
      expect(parsed.message).toContain("Authentication failed (HTTP 401)");
      expect(process.exitCode).toBe(1);
    });
  });
});
