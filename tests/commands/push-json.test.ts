import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Record } from "#src/types/records.types.js";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn().mockResolvedValue(true),
}));
vi.mock("#src/libs/records.js", () => ({ createRecord: vi.fn() }));
vi.mock("#src/libs/markdown.js", () => ({ readMarkdown: vi.fn() }));
vi.mock("#src/libs/files.js", () => ({ resolveMarkdownInputs: vi.fn() }));
vi.mock("#src/libs/vault-ledger.js", () => ({
  forgetLedgerEntriesAtPath: vi.fn(),
}));
vi.mock("#src/libs/vault-placement.js", () => ({
  findVaultPlacement: vi.fn(() => null),
}));

vi.mock("#src/libs/interruptible-wait.js", () => ({
  waitUnlessInterrupted: vi.fn(),
}));

const TOO_MANY_REQUESTS = 429;
const UNPROCESSABLE_CONTENT = 422;
const UNAUTHORIZED = 401;
const SERVER_ERROR = 500;

const recordWithUuid = (uuid: string): Record => ({
  uuid,
  title: "Title",
  content: "Content",
  createdAt: "2024-01-01T00:00:00Z",
});

describe("markpost push --json", () => {
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  let stdoutWrites: string[];
  // Loaded after each module reset so `instanceof` in push matches.
  let api: typeof import("#src/libs/api.js");

  const documents = () => stdoutWrites.map((line) => JSON.parse(line));

  const arrange = async ({
    files = ["a.md", "b.md", "c.md"],
    missing = [] as string[],
    skipped = [] as string[],
  } = {}) => {
    const { resolveMarkdownInputs } = await import("#src/libs/files.js");
    const { readMarkdown } = await import("#src/libs/markdown.js");
    const { createRecord } = await import("#src/libs/records.js");
    const { checkConfig } = await import("#src/libs/config.js");
    const { runPushCommand } = await import("#src/commands/push.js");

    vi.mocked(resolveMarkdownInputs).mockReturnValue({
      files,
      missing,
      skipped,
    });
    vi.mocked(readMarkdown).mockReturnValue({
      title: "Title",
      content: "Content",
      tags: [],
    });
    vi.mocked(createRecord).mockImplementation(async () =>
      recordWithUuid("uuid-1"),
    );

    return { runPushCommand, createRecord, checkConfig };
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValue(true);
    api = await import("#src/libs/api.js");
    process.exitCode = undefined;
    stdoutWrites = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.assign(console, originalConsole);
    process.exitCode = undefined;
  });

  it("prints one document with every uuid on full success", async () => {
    const { runPushCommand, createRecord, checkConfig } = await arrange({
      files: ["a.md", "b.md"],
    });
    vi.mocked(createRecord)
      .mockResolvedValueOnce(recordWithUuid("uuid-a"))
      .mockResolvedValueOnce(recordWithUuid("uuid-b"));

    await runPushCommand(["--json", "notes"]);

    expect(checkConfig).toHaveBeenCalledWith(true);
    expect(documents()).toEqual([
      {
        dryRun: false,
        exitCode: 0,
        error: null,
        pushed: [
          { uuid: "uuid-a", path: "a.md" },
          { uuid: "uuid-b", path: "b.md" },
        ],
        failed: [],
        missing: [],
        unreadable: [],
        notAttempted: [],
      },
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("lists failed, missing and unreadable paths on a partial failure", async () => {
    const { runPushCommand, createRecord } = await arrange({
      files: ["a.md", "b.md", "c.md"],
      missing: ["typo/*.md"],
      skipped: ["locked.md"],
    });
    vi.mocked(createRecord)
      .mockResolvedValueOnce(recordWithUuid("uuid-a"))
      .mockRejectedValueOnce(
        new api.ApiRequestError("bad title", UNPROCESSABLE_CONTENT),
      )
      .mockResolvedValueOnce(null);

    await runPushCommand(["notes", "--json"]);

    expect(documents()).toEqual([
      {
        dryRun: false,
        exitCode: 1,
        error: null,
        pushed: [{ uuid: "uuid-a", path: "a.md" }],
        failed: [
          { path: "b.md", error: expect.stringContaining("bad title") },
          { path: "c.md", error: 'Failed to push "c.md".' },
        ],
        missing: [{ path: "typo/*.md" }],
        unreadable: [{ path: "locked.md" }],
        notAttempted: [],
      },
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("lists the files not attempted when a systemic failure aborts", async () => {
    const { runPushCommand, createRecord } = await arrange();
    vi.mocked(createRecord)
      .mockResolvedValueOnce(recordWithUuid("uuid-a"))
      .mockRejectedValueOnce(new api.ApiRequestError("boom", SERVER_ERROR));

    await runPushCommand(["--json", "notes"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: 1,
        error: expect.stringContaining('Aborted on "b.md"'),
        pushed: [{ uuid: "uuid-a", path: "a.md" }],
        failed: [{ path: "b.md", error: expect.stringContaining("boom") }],
        notAttempted: [{ path: "c.md" }],
      }),
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("lists a file once when a retry after a 429 succeeds", async () => {
    const { runPushCommand, createRecord } = await arrange({
      files: ["a.md"],
    });
    vi.mocked(createRecord)
      .mockRejectedValueOnce(
        new api.ApiRequestError("slow down", TOO_MANY_REQUESTS),
      )
      .mockResolvedValueOnce(recordWithUuid("uuid-a"));

    await runPushCommand(["--json", "a.md"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: 0,
        error: null,
        pushed: [{ uuid: "uuid-a", path: "a.md" }],
        failed: [],
        notAttempted: [],
      }),
    ]);
  });

  it("carries the signal exit code when a rate-limit wait is interrupted", async () => {
    const { runPushCommand, createRecord } = await arrange();
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    const { SIGNAL_EXIT_CODES } = await import("#src/libs/sync-signals.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue("SIGINT");
    vi.mocked(createRecord).mockRejectedValue(
      new api.ApiRequestError("slow down", TOO_MANY_REQUESTS),
    );

    await runPushCommand(["--json", "notes"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: SIGNAL_EXIT_CODES.SIGINT,
        error: expect.stringContaining("Interrupted by SIGINT"),
        failed: [{ path: "a.md", error: expect.any(String) }],
        notAttempted: [{ path: "b.md" }, { path: "c.md" }],
      }),
    ]);
    expect(process.exitCode).toBe(SIGNAL_EXIT_CODES.SIGINT);
  });

  it("keeps the uuids already created when a request times out", async () => {
    const { runPushCommand, createRecord } = await arrange();
    vi.mocked(createRecord)
      .mockResolvedValueOnce(recordWithUuid("uuid-a"))
      .mockRejectedValueOnce(new api.ApiTimeoutError("https://example.test"));

    await runPushCommand(["--json", "notes"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: 1,
        error: expect.stringContaining("timed out"),
        pushed: [{ uuid: "uuid-a", path: "a.md" }],
        failed: [{ path: "b.md", error: expect.stringContaining("timed out") }],
        notAttempted: [{ path: "c.md" }],
      }),
    ]);
  });

  it("lists the current file as failed when BASE_URL is refused", async () => {
    const { runPushCommand, createRecord } = await arrange();
    vi.mocked(createRecord).mockRejectedValue(
      new api.InvalidBaseUrlError("it is not a valid URL."),
    );

    await runPushCommand(["--json", "notes"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: 1,
        failed: [{ path: "a.md", error: expect.stringContaining("BASE_URL") }],
        notAttempted: [{ path: "b.md" }, { path: "c.md" }],
      }),
    ]);
  });

  it("points an auth failure at the waitlist", async () => {
    const { runPushCommand, createRecord } = await arrange();
    const { recordAuthFailure, withWaitlistSentence } =
      await import("#src/libs/alpha.js");
    vi.mocked(createRecord).mockImplementation(async () => {
      recordAuthFailure();
      throw new api.ApiRequestError("bad token", UNAUTHORIZED);
    });

    await runPushCommand(["--json", "notes"]);

    expect(documents()[0].error).toContain(withWaitlistSentence(""));
    expect(documents()[0].notAttempted).toEqual([
      { path: "b.md" },
      { path: "c.md" },
    ]);
  });

  it("says nothing was sent on a dry run", async () => {
    const { runPushCommand, createRecord } = await arrange({
      files: ["a.md"],
      missing: ["typo.md"],
    });

    await runPushCommand(["--dry-run", "--json", "notes"]);

    expect(createRecord).not.toHaveBeenCalled();
    expect(documents()).toEqual([
      {
        dryRun: true,
        exitCode: 1,
        error: null,
        pushed: [{ path: "a.md" }],
        failed: [],
        missing: [{ path: "typo.md" }],
        unreadable: [],
        notAttempted: [],
      },
    ]);
  });

  it("prints the document when there is nothing to push", async () => {
    const { runPushCommand } = await arrange({
      files: [],
      missing: ["typo.md"],
    });

    await runPushCommand(["--json", "typo.md"]);

    expect(documents()).toEqual([
      expect.objectContaining({
        exitCode: 1,
        error: "No markdown files to push.",
        missing: [{ path: "typo.md" }],
      }),
    ]);
  });

  it.each([
    { args: ["--json", "-"], dryRun: false, uuid: { uuid: "uuid-1" } },
    { args: ["--json", "--dry-run", "-"], dryRun: true, uuid: {} },
  ])("reports a stdin note ($args)", async ({ args, dryRun, uuid }) => {
    const { runPushCommand } = await arrange();

    await runPushCommand(args, async () => "# Note\n\nBody");

    expect(documents()).toEqual([
      expect.objectContaining({
        dryRun,
        exitCode: 0,
        pushed: [{ ...uuid, path: "<stdin>" }],
      }),
    ]);
  });

  it("prints the document when stdin cannot be read", async () => {
    const { runPushCommand } = await arrange();

    await runPushCommand(["--json", "-"], async () => {
      throw new Error("No input");
    });

    expect(documents()).toEqual([
      expect.objectContaining({ exitCode: 1, error: "No input", pushed: [] }),
    ]);
  });

  it("sends progress lines to stderr", async () => {
    const { runPushCommand } = await arrange({ files: ["a.md"] });
    const logSpy = vi.mocked(console.log);

    await runPushCommand(["--json", "notes"]);

    expect(logSpy).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Pushed 1/1"),
    );
  });

  it.each([
    { args: ["--json"] },
    { args: ["--json", "--dryrun", "a.md"] },
    { args: ["--json", "-", "a.md"] },
  ])("reports a usage mistake on stderr only ($args)", async ({ args }) => {
    const { runPushCommand } = await arrange();

    await runPushCommand(args);

    expect(documents()).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"error":"usage"'),
    );
    expect(process.exitCode).toBe(1);
  });

  it("prints no document when the config check fails", async () => {
    const { runPushCommand, checkConfig } = await arrange();
    vi.mocked(checkConfig).mockResolvedValue(false);

    await runPushCommand(["--json", "a.md"]);

    expect(documents()).toEqual([]);
  });

  it("reports a failed config check throw in the failure contract", async () => {
    const { runPushCommand, checkConfig } = await arrange();
    vi.mocked(checkConfig).mockRejectedValue(new Error("store unwritable"));

    await runPushCommand(["--json", "a.md"]);

    expect(documents()).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String(vi.mocked(console.error).mock.calls[0][0])),
    ).toEqual({ error: "fetch_failed", message: "store unwritable" });
  });

  it("treats --json after -- as a file and prints no document", async () => {
    const { runPushCommand } = await arrange({ files: ["--json"] });

    await runPushCommand(["--", "--json"]);

    expect(documents()).toEqual([]);
  });
});
