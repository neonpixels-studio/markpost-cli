import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Record } from "#src/types/records.types.js";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn().mockResolvedValue(true),
}));
vi.mock("#src/libs/records.js", () => ({ createRecord: vi.fn() }));
vi.mock("#src/libs/markdown.js", () => ({
  readMarkdown: vi.fn(),
  getOutputDirectory: vi.fn(),
}));
vi.mock("#src/libs/files.js", () => ({ resolveMarkdownInputs: vi.fn() }));
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    greenBright: vi.fn((value: unknown) => value),
    dim: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
  },
}));

const mockRecord: Record = {
  uuid: "abc-123",
  title: "Test Title",
  content: "Test Content",
  createdAt: "2024-01-01T00:00:00Z",
};

const recordFor = (title: string, uuid: string): Record => ({
  ...mockRecord,
  title,
  uuid,
});

describe("runPushCommand when the API rate limits it", () => {
  const RETRY_AFTER_MS = 42_000;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { createRecord } = await import("#src/libs/records.js");
    const { readMarkdown } = await import("#src/libs/markdown.js");
    const { resolveMarkdownInputs } = await import("#src/libs/files.js");
    vi.mocked(createRecord).mockReset();
    vi.mocked(resolveMarkdownInputs).mockImplementation((paths) => ({
      files: paths,
      missing: [],
      skipped: [],
    }));
    vi.mocked(readMarkdown).mockImplementation((filePath: string) => ({
      title: filePath,
      content: "Content",
      tags: [],
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    process.exitCode = undefined;
  });

  const load = async () => {
    const { createRecord } = await import("#src/libs/records.js");
    const { readMarkdown } = await import("#src/libs/markdown.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runPushCommand } = await import("#src/commands/push.js");
    const rateLimit = (retryAfterMs: number | null = RETRY_AFTER_MS) =>
      new ApiRequestError("Too many requests", 429, retryAfterMs);
    const sentTitles = () =>
      vi.mocked(createRecord).mock.calls.map(([title]) => title);

    return {
      createRecord: vi.mocked(createRecord),
      readMarkdown: vi.mocked(readMarkdown),
      ApiRequestError,
      runPushCommand,
      rateLimit,
      sentTitles,
    };
  };

  const errorLines = (): string[] =>
    vi.mocked(console.error).mock.calls.map(([line]) => String(line));

  it("waits for Retry-After, then resumes with the same file", async () => {
    const { createRecord, runPushCommand, rateLimit, sentTitles } =
      await load();
    createRecord
      .mockResolvedValueOnce(recordFor("A", "uuid-a"))
      .mockRejectedValueOnce(rateLimit())
      .mockResolvedValueOnce(recordFor("B", "uuid-b"))
      .mockResolvedValueOnce(recordFor("C", "uuid-c"));

    const run = runPushCommand(["a.md", "b.md", "c.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS - 1);
    expect(sentTitles()).toEqual(["a.md", "b.md"]);

    await vi.advanceTimersByTimeAsync(1);
    await run;

    expect(sentTitles()).toEqual(["a.md", "b.md", "b.md", "c.md"]);
    expect(errorLines()).toEqual([
      'Rate limited on "b.md". Waiting 42s before retry 1 of 3 (Ctrl-C to stop).',
    ]);
    expect(console.log).toHaveBeenCalledWith(
      "Pushed 3/3 file(s) successfully.",
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("waits the whole window when Retry-After is missing", async () => {
    const { createRecord, runPushCommand, rateLimit } = await load();
    createRecord
      .mockRejectedValueOnce(rateLimit(null))
      .mockResolvedValue(mockRecord);

    const run = runPushCommand(["a.md"]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(createRecord).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(createRecord).toHaveBeenCalledTimes(2);
    await run;
  });

  it("stops after three retries and lists every file not pushed", async () => {
    const { createRecord, runPushCommand, rateLimit, sentTitles } =
      await load();
    const { ApiRequestError } = await import("#src/libs/api.js");
    createRecord
      .mockRejectedValueOnce(new ApiRequestError("Title is too long", 422))
      .mockResolvedValueOnce(recordFor("A", "uuid-a"))
      .mockRejectedValue(rateLimit());

    const run = runPushCommand(["bad.md", "a.md", "b.md", "c.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS * 3);
    await run;

    expect(sentTitles()).toEqual([
      "bad.md",
      "a.md",
      "b.md",
      "b.md",
      "b.md",
      "b.md",
    ]);
    expect(errorLines().slice(-5)).toEqual([
      'Aborted on "b.md": Rate limited (HTTP 429): Too many requests. 1 file(s) not attempted.',
      "Not pushed (3 file(s)):",
      "  -> bad.md",
      "  -> b.md",
      "  -> c.md",
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("gives each file its own three retries", async () => {
    const { createRecord, runPushCommand, rateLimit } = await load();
    const refusedThrice = () => {
      createRecord
        .mockRejectedValueOnce(rateLimit())
        .mockRejectedValueOnce(rateLimit())
        .mockRejectedValueOnce(rateLimit())
        .mockResolvedValueOnce(mockRecord);
    };
    refusedThrice();
    refusedThrice();

    const run = runPushCommand(["a.md", "b.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS * 6);
    await run;

    expect(createRecord).toHaveBeenCalledTimes(8);
    expect(process.exitCode).toBeUndefined();
  });

  it("does not retry a failure other than 429 that follows a wait", async () => {
    const { createRecord, ApiRequestError, runPushCommand, rateLimit } =
      await load();
    createRecord
      .mockRejectedValueOnce(rateLimit())
      .mockRejectedValueOnce(new ApiRequestError("Server fell over", 503));

    const run = runPushCommand(["a.md", "b.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    await run;

    expect(createRecord).toHaveBeenCalledTimes(2);
    expect(errorLines().at(-1)).toBe(
      'Aborted on "a.md": Server error (HTTP 503): Server fell over. 1 file(s) not attempted.',
    );
    expect(errorLines().join("\n")).not.toContain("Not pushed (");
  });

  it("warns about an unreadable tags line once across retries", async () => {
    const { createRecord, readMarkdown, runPushCommand, rateLimit } =
      await load();
    readMarkdown.mockReturnValue({
      title: "A",
      content: "Content",
      tags: [],
      tagsLineUnparseable: true,
    });
    createRecord
      .mockRejectedValueOnce(rateLimit())
      .mockResolvedValueOnce(mockRecord);

    const run = runPushCommand(["a.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    await run;

    expect(
      errorLines().filter((line) => line.startsWith("Warning: tags")),
    ).toHaveLength(1);
  });

  it("retries with the note as first read", async () => {
    const { createRecord, readMarkdown, runPushCommand, rateLimit } =
      await load();
    readMarkdown
      .mockReturnValueOnce({ title: "A", content: "First", tags: ["kept"] })
      .mockReturnValue({ title: "A", content: "Edited", tags: [] });
    createRecord
      .mockRejectedValueOnce(rateLimit())
      .mockResolvedValueOnce(mockRecord);

    const run = runPushCommand(["a.md"]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS);
    await run;

    expect(readMarkdown).toHaveBeenCalledTimes(1);
    expect(createRecord.mock.calls[1]?.slice(0, 3)).toEqual([
      "A",
      "First",
      ["kept"],
    ]);
  });

  it("lists an earlier lost request apart once the retries run out", async () => {
    const { createRecord, runPushCommand, rateLimit } = await load();
    createRecord.mockResolvedValueOnce(null).mockRejectedValue(rateLimit());

    const run = runPushCommand(["a.md", "b.md"]);
    await vi.runAllTimersAsync();
    await run;

    expect(errorLines().slice(-4)).toEqual([
      "Not pushed (1 file(s)):",
      "  -> b.md",
      "May have been pushed, check markpost before pushing again (1 file(s)):",
      "  -> a.md",
    ]);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "stops at once on %s during a wait and reports what was pushed",
    async (signal, exitCode) => {
      const { createRecord, runPushCommand, rateLimit } = await load();
      const listenersBefore = process.listenerCount(signal);
      createRecord
        .mockResolvedValueOnce(recordFor("A", "uuid-a"))
        .mockRejectedValue(rateLimit());

      const run = runPushCommand(["a.md", "b.md", "c.md"]);
      await vi.advanceTimersByTimeAsync(1);
      // Signalling before the wait has started would kill the test worker.
      expect(vi.getTimerCount()).toBe(1);
      process.emit(signal, signal);
      await run;

      expect(createRecord).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(process.listenerCount(signal)).toBe(listenersBefore);
      expect(console.log).toHaveBeenCalledWith(
        "Pushed 1/3 file(s) successfully.",
      );
      expect(errorLines().slice(-4)).toEqual([
        `Aborted on "b.md": Interrupted by ${signal} while rate limited. 1 file(s) not attempted.`,
        "Not pushed (2 file(s)):",
        "  -> b.md",
        "  -> c.md",
      ]);
      expect(process.exitCode).toBe(exitCode);
    },
  );
});
