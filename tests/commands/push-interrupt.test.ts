import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Record } from "#src/types/records.types.js";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn(async () => true),
}));
vi.mock("#src/libs/records.js", () => ({ createRecord: vi.fn() }));
vi.mock("#src/libs/markdown.js", () => ({
  readMarkdown: vi.fn((filePath: string) => ({
    title: filePath,
    content: "Content",
    tags: [],
  })),
}));
vi.mock("#src/libs/files.js", () => ({
  resolveMarkdownInputs: vi.fn((paths: string[]) => ({
    files: paths,
    missing: [],
    skipped: [],
  })),
}));
vi.mock("#src/libs/vault-ledger.js", () => ({
  forgetLedgerEntriesAtPath: vi.fn(),
}));
vi.mock("#src/libs/vault-placement.js", () => ({
  findVaultPlacement: vi.fn(() => null),
}));
vi.mock("chalk", () => ({
  default: {
    yellow: (line: string) => line,
    greenBright: (line: string) => line,
    redBright: (line: string) => line,
    dim: (line: string) => line,
  },
}));

const FILES = ["a.md", "b.md", "c.md"];
const RETRY_AFTER_MS = 42_000;
const SIGNALS = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const;

const recordFor = (title: string): Record => ({
  uuid: `uuid-${title}`,
  status: "pending",
  title,
  content: "Content",
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("markpost push stopped by a signal", () => {
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  let stdoutWrites: string[];
  let exit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    stdoutWrites = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.assign(console, originalConsole);
    process.exitCode = undefined;
  });

  const load = async () => {
    const { createRecord } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runPushCommand } = await import("#src/commands/push.js");

    vi.mocked(createRecord).mockReset();
    vi.mocked(createRecord).mockImplementation(async (title) =>
      recordFor(title),
    );

    return {
      createRecord: vi.mocked(createRecord),
      ApiRequestError,
      runPushCommand,
    };
  };

  // Signals while the request for `title` is in flight, then settles it.
  const signalDuring = (
    createRecord: Awaited<ReturnType<typeof load>>["createRecord"],
    title: string,
    signals: NodeJS.Signals[],
    failure?: Error,
  ): void => {
    createRecord.mockImplementation(async (sent) => {
      if (sent !== title) {
        return recordFor(sent);
      }

      signals.forEach((signal) => process.emit(signal, signal));

      if (failure) {
        throw failure;
      }

      return recordFor(sent);
    });
  };

  const linesOf = (spy: unknown): string[] =>
    vi
      .mocked(spy as typeof console.log)
      .mock.calls.map(([line]) => String(line));

  it.each(SIGNALS)(
    "finishes the request in progress on %s and lists both sets of files",
    async (signal, exitCode) => {
      const { createRecord, runPushCommand } = await load();
      signalDuring(createRecord, "b.md", [signal]);

      await runPushCommand(FILES);

      expect(createRecord).toHaveBeenCalledTimes(2);
      expect(exit).not.toHaveBeenCalled();
      expect(linesOf(console.log).slice(-4)).toEqual([
        "Pushed 2/3 file(s) successfully.",
        "Pushed (2 file(s)):",
        "  -> a.md",
        "  -> b.md",
      ]);
      expect(linesOf(console.error).slice(-3)).toEqual([
        `Stopped by ${signal} after "b.md". 1 file(s) not attempted.`,
        "Not pushed (1 file(s)):",
        "  -> c.md",
      ]);
      expect(process.exitCode).toBe(exitCode);
    },
  );

  it("exits with the signal's code when the last file was in flight", async () => {
    const { createRecord, runPushCommand } = await load();
    signalDuring(createRecord, "c.md", ["SIGINT"]);

    await runPushCommand(FILES);

    expect(linesOf(console.error)).toContain('Stopped by SIGINT after "c.md".');
    expect(linesOf(console.log)).toContain("Pushed (3 file(s)):");
    expect(process.exitCode).toBe(130);
  });

  it.each([
    [
      "timed out",
      async () => {
        const { ApiTimeoutError } = await import("#src/libs/api.js");
        return new ApiTimeoutError("https://markpost.example.test/api/records");
      },
    ],
    [
      "failed on the server",
      async () => {
        const { ApiRequestError } = await import("#src/libs/api.js");
        return new ApiRequestError("Broken", 500);
      },
    ],
    [
      "answered 200 with errors",
      async () => {
        const { ApiRequestError } = await import("#src/libs/api.js");
        return new ApiRequestError("Odd", 200);
      },
    ],
  ])(
    "does not call a request that %s after the signal not pushed",
    async (_outcome, buildFailure) => {
      const { createRecord, runPushCommand } = await load();
      signalDuring(createRecord, "b.md", ["SIGINT"], await buildFailure());

      await runPushCommand(FILES);

      expect(linesOf(console.error).slice(-4)).toEqual([
        "Not pushed (1 file(s)):",
        "  -> c.md",
        "May have been pushed, check markpost before pushing again (1 file(s)):",
        "  -> b.md",
      ]);
      expect(process.exitCode).toBe(130);
    },
  );

  it("does not call a request whose connection was lost not pushed", async () => {
    const { createRecord, runPushCommand } = await load();
    createRecord.mockImplementation(async (title) => {
      if (title !== "b.md") {
        return recordFor(title);
      }

      process.emit("SIGINT", "SIGINT");
      return null;
    });

    await runPushCommand(FILES);

    expect(linesOf(console.error).slice(-4)).toEqual([
      "Not pushed (1 file(s)):",
      "  -> c.md",
      "May have been pushed, check markpost before pushing again (1 file(s)):",
      "  -> b.md",
    ]);
    expect(process.exitCode).toBe(130);
  });

  it("counts a file that could not be read after the signal as not pushed", async () => {
    const { createRecord, runPushCommand } = await load();
    const { readMarkdown } = await import("#src/libs/markdown.js");
    vi.mocked(readMarkdown).mockImplementationOnce(() => {
      throw new Error("unreadable");
    });
    signalDuring(createRecord, "b.md", ["SIGINT"]);

    await runPushCommand(FILES);

    expect(linesOf(console.error).slice(-3)).toEqual([
      "Not pushed (2 file(s)):",
      "  -> a.md",
      "  -> c.md",
    ]);
  });

  it("keeps the failure reason when the request in progress fails for good", async () => {
    const { createRecord, runPushCommand, ApiRequestError } = await load();
    signalDuring(
      createRecord,
      "b.md",
      ["SIGTERM"],
      new ApiRequestError("Broken", 500),
    );

    await runPushCommand(FILES);

    expect(linesOf(console.error)).toContainEqual(
      expect.stringMatching(/^Aborted on "b\.md": Server error.*not attempted/),
    );
    expect(linesOf(console.error)).toContain("  -> c.md");
    expect(process.exitCode).toBe(143);
  });

  it("does not wait to retry a request refused after the signal", async () => {
    vi.useFakeTimers();
    const { createRecord, runPushCommand, ApiRequestError } = await load();
    signalDuring(
      createRecord,
      "b.md",
      ["SIGINT"],
      new ApiRequestError("Too many requests", 429, RETRY_AFTER_MS),
    );

    await runPushCommand(FILES);

    expect(vi.getTimerCount()).toBe(0);
    expect(createRecord).toHaveBeenCalledTimes(2);
    expect(linesOf(console.error)).toContain(
      'Aborted on "b.md": Interrupted by SIGINT while rate limited. 1 file(s) not attempted.',
    );
    expect(process.exitCode).toBe(130);
  });

  it("lists what was pushed when the signal arrives during a rate limit wait", async () => {
    vi.useFakeTimers();
    const { createRecord, runPushCommand, ApiRequestError } = await load();
    createRecord
      .mockResolvedValueOnce(recordFor("a.md"))
      .mockRejectedValue(
        new ApiRequestError("Too many requests", 429, RETRY_AFTER_MS),
      );

    const run = runPushCommand(FILES);
    await vi.advanceTimersByTimeAsync(1);
    // Signalling before the wait has started would miss it.
    expect(vi.getTimerCount()).toBe(1);
    process.emit("SIGINT", "SIGINT");
    await run;

    expect(linesOf(console.log).slice(-2)).toEqual([
      "Pushed (1 file(s)):",
      "  -> a.md",
    ]);
    expect(process.exitCode).toBe(130);
  });

  it("exits at once on a second signal", async () => {
    const { createRecord, runPushCommand } = await load();
    signalDuring(createRecord, "b.md", ["SIGINT", "SIGINT"]);

    await runPushCommand(FILES);

    expect(exit).toHaveBeenCalledWith(130);
    expect(linesOf(console.error)).toContain(
      "Exiting now. The request in progress may still create a record.",
    );
  });

  it("keeps the first signal's exit code when the terminal then closes", async () => {
    const { createRecord, runPushCommand } = await load();
    signalDuring(createRecord, "b.md", ["SIGINT", "SIGHUP"]);

    await runPushCommand(FILES);

    expect(exit).not.toHaveBeenCalled();
    expect(linesOf(console.error)).toContain(
      'Stopped by SIGINT after "b.md". 1 file(s) not attempted.',
    );
    expect(process.exitCode).toBe(130);
  });

  it("prints a complete JSON result with both lists", async () => {
    const { createRecord, runPushCommand } = await load();
    signalDuring(createRecord, "b.md", ["SIGINT"]);

    await runPushCommand(["--json", ...FILES]);

    expect(stdoutWrites).toHaveLength(1);
    expect(JSON.parse(stdoutWrites[0])).toEqual({
      dryRun: false,
      exitCode: 130,
      error: 'Stopped by SIGINT after "b.md". 1 file(s) not attempted.',
      pushed: [
        { uuid: "uuid-a.md", path: "a.md" },
        { uuid: "uuid-b.md", path: "b.md" },
      ],
      failed: [],
      missing: [],
      unreadable: [],
      notAttempted: [{ path: "c.md" }],
    });
  });

  it("stops handling signals once the run is over", async () => {
    const { runPushCommand } = await load();

    await runPushCommand(FILES);

    expect(process.listenerCount("SIGINT")).toBe(0);
    expect(process.listenerCount("SIGTERM")).toBe(0);
    expect(process.listenerCount("SIGHUP")).toBe(0);
  });
});
