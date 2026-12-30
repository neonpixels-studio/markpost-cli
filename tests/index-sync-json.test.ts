import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Spinner } from "yocto-spinner";

import { Record } from "#src/types/records.types.js";
import { SettingsReadResult } from "#src/libs/settings.js";
import { MARK_FAILED, MARK_SYNCED } from "#src/libs/records.js";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn().mockResolvedValue(true),
  getConfigPath: vi.fn(() => "/markpost-test-config/config.json"),
}));
// The real lock and signal handling are covered with real processes in
// tests/libs/sync-lock.test.ts and tests/commands/sync-process.test.ts; here
// the lock is always free and no process-wide signal handler is installed.
vi.mock("#src/libs/sync-lock.js", () => ({
  acquireSyncLock: vi.fn(() => ({
    acquired: true,
    lock: {
      path: "/markpost-test-config/sync.lock",
      confirmHeld: () => true,
      release: vi.fn(),
    },
  })),
}));
vi.mock("#src/libs/sync-signals.js", () => ({
  NO_SHUTDOWN: {
    shouldStop: () => false,
    expectsAnotherPass: () => false,
    runPass: (pass: () => Promise<boolean>) => pass(),
    dispose: () => {},
  },
  installSyncShutdown: vi.fn(() => ({
    shouldStop: () => false,
    expectsAnotherPass: () => false,
    runPass: (pass: () => Promise<boolean>) => pass(),
    dispose: () => {},
  })),
}));
// Keep the real module's exports (notably the MARK_* outcome constants and
// PENDING_STATUS) so the tests compare against the same literals production
// code does; only the network-touching functions are stubbed.
vi.mock("#src/libs/records.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/libs/records.js")>()),
  fetchAllRecords: vi.fn(),
  deleteRecords: vi.fn(),
  markRecordsSynced: vi.fn(),
}));
vi.mock("#src/libs/markdown.js", () => ({
  writeMarkdown: vi.fn(),
  ensureOutputDirectory: vi.fn(),
  requireExistingOutputDirectory: vi.fn(() => "/mock/output"),
  buildWritePreview: vi.fn(),
  // Identity by default: the absolute-to-vault-relative conversion itself is
  // covered in tests/libs/markdown.test.ts; here it only needs to flow the
  // written path through so the settle/report orchestration can be asserted.
  toVaultRelativePath: vi.fn((path: string) => path),
}));
vi.mock("#src/libs/settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/libs/settings.js")>()),
  fetchSettings: vi.fn(),
}));
vi.mock("#src/libs/vault-root.js", () => ({
  resolveVaultRoot: vi.fn(() => "/resolved/vault"),
}));
// The ledger is a conf-backed store under the developer's real config
// directory; stub its writer so sync tests never touch it.
vi.mock("#src/libs/vault-ledger.js", () => ({
  getLedgerEntries: vi.fn(() => ({})),
  recordLedgerEntries: vi.fn(),
  removeLedgerEntries: vi.fn(),
}));
// Run the sync once synchronously instead of arming a real timer: the
// scheduling decision itself is covered in tests/libs/scheduler.test.ts.
vi.mock("#src/libs/scheduler.js", () => ({
  runSyncWithAutoSchedule: vi.fn(async (runSync: () => Promise<boolean>) => {
    await runSync();
  }),
}));
vi.mock("#src/commands/push.js", () => ({
  runPushCommand: vi.fn(),
  USAGE: "Usage: markpost push <path...>",
}));
vi.mock("#src/commands/get.js", () => ({
  runGetCommand: vi.fn(),
  USAGE: "Usage: markpost get <uuid>",
}));
vi.mock("#src/commands/sources.js", () => ({
  runSourcesCommand: vi.fn(),
  USAGE: "Usage: markpost sources <list|create|update|delete> [uuid]",
}));
vi.mock("#src/commands/records.js", () => ({
  runRecordsCommand: vi.fn(),
  USAGE: "Usage: markpost records <list>",
}));
vi.mock("#src/commands/events.js", () => ({
  runEventsCommand: vi.fn(),
  USAGE: "Usage: markpost events <list>",
}));
vi.mock("#src/commands/export.js", () => ({
  runExportCommand: vi.fn(),
  USAGE: "Usage: markpost export [options]",
}));
vi.mock("#src/commands/config.js", () => ({
  runConfigCommand: vi.fn(),
  USAGE: "Usage: markpost config <get|set|path> [key] [value]",
}));
vi.mock("yocto-spinner", () => ({ default: vi.fn() }));
vi.mock("cli-spinners", () => ({ default: { dots: {} } }));
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((s: unknown) => s),
    dim: vi.fn((s: unknown) => s),
    yellow: vi.fn((s: unknown) => s),
  },
}));

const firstRecord: Record = {
  uuid: "uuid-1",
  title: "First",
  content: "Body",
  createdAt: "2024-01-01T00:00:00Z",
};
const secondRecord: Record = {
  uuid: "uuid-2",
  title: "Second",
  content: "Body",
  createdAt: "2024-01-01T00:00:00Z",
};

const settingsWith = (
  overrides: { autoDelete?: boolean; autoSync?: boolean } = {},
): SettingsReadResult => ({
  ok: true,
  settings: {
    vaultDir: "",
    filenameTemplate: "",
    autoSync: false,
    autoDelete: true,
    frontmatter: true,
    conflictStrategy: "suffix",
    theme: "system",
    accentColor: "violet",
    ...overrides,
  } as never,
});

describe("markpost sync --json", () => {
  const originalArgv = process.argv;
  const originalConsoleLog = console.log;
  const originalConsoleInfo = console.info;
  const originalConsoleDebug = console.debug;
  let spinner: Spinner;
  let stdoutWrites: string[];

  const stderrLines = (): string[] =>
    vi.mocked(console.error).mock.calls.map((call) => String(call[0]));

  const summaries = (): { [key: string]: unknown }[] =>
    stdoutWrites.map((line) => JSON.parse(line));

  const arrange = async ({
    records = [firstRecord],
    settings = settingsWith(),
  }: { records?: Record[]; settings?: SettingsReadResult } = {}) => {
    const recordsModule = await import("#src/libs/records.js");
    const markdownModule = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(spinner);
    vi.mocked(fetchSettings).mockResolvedValue(settings);
    vi.mocked(recordsModule.fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(markdownModule.writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    vi.mocked(recordsModule.deleteRecords).mockImplementation(
      async (uuids) => ({
        meta: { deleted: uuids.length },
        permanentlyFailed: false,
      }),
    );
    vi.mocked(recordsModule.markRecordsSynced).mockImplementation(
      async (items) => ({
        outcomes: items.map(() => MARK_SYNCED),
        abortReason: null,
      }),
    );

    return { ...recordsModule, ...markdownModule };
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValue(true);
    spinner = { start: vi.fn(), success: vi.fn(), error: vi.fn() } as never;
    stdoutWrites = [];
    process.argv = ["node", "index.js", "sync", "--once", "--json"];
    process.exitCode = undefined;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk).trimEnd());
      return true;
    });
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.info = originalConsoleInfo;
    console.debug = originalConsoleDebug;
    process.argv = originalArgv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("prints exactly one JSON object on stdout for a successful pass", async () => {
    await arrange({ records: [firstRecord, secondRecord] });

    await import("#src/index.js");

    expect(stdoutWrites).toHaveLength(1);
    expect(summaries()[0]).toEqual({
      dryRun: false,
      pass: 1,
      exitCode: 0,
      problems: [],
      error: null,
      written: [
        { uuid: "uuid-1", path: "/mock/output/uuid-1.md" },
        { uuid: "uuid-2", path: "/mock/output/uuid-2.md" },
      ],
      skipped: [],
      deferred: [],
      failed: [],
      deleted: [
        { uuid: "uuid-1", path: "/mock/output/uuid-1.md" },
        { uuid: "uuid-2", path: "/mock/output/uuid-2.md" },
      ],
      markedSynced: [],
      unsettled: [],
      senderUnverified: [],
    });
    expect(process.exitCode).toBeFalsy();
  });

  it.each([
    { argv: ["--once"], label: "a real pass" },
    { argv: ["--dry-run"], label: "a dry run" },
  ])("lists and warns about unverified senders in $label", async ({ argv }) => {
    process.argv = ["node", "index.js", "sync", ...argv, "--json"];
    const flagged = {
      ...secondRecord,
      title: "Spoofed\u001b[2J",
      senderUnverified: true,
    };
    const { buildWritePreview } = await arrange({
      records: [firstRecord, flagged],
    });
    vi.mocked(buildWritePreview).mockReturnValue([]);

    await import("#src/index.js");

    expect(stdoutWrites).toHaveLength(1);
    expect(summaries()[0]).toMatchObject({
      exitCode: 0,
      problems: [],
      senderUnverified: [{ uuid: "uuid-2" }],
    });
    expect(stderrLines()).toContain("  ? Spoofed [2J (uuid-2)");
    expect(stderrLines().join("\n")).not.toContain("First (uuid-1)");
  });

  it("still writes a record from an unverified sender", async () => {
    const { writeMarkdown } = await arrange({
      records: [{ ...firstRecord, senderUnverified: true }],
    });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledOnce();
    expect(summaries()[0]).toMatchObject({
      written: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      senderUnverified: [{ uuid: "uuid-1" }],
    });
  });

  it("prints no sender warning when no record is flagged", async () => {
    await arrange({
      records: [firstRecord, { ...secondRecord, senderUnverified: false }],
    });

    await import("#src/index.js");

    expect(stderrLines().join("\n")).not.toContain("sender not verified");
    expect(summaries()[0]).toMatchObject({ senderUnverified: [] });
  });

  it("sends progress lines that normally use console.log to stderr", async () => {
    await arrange();
    const warning = "a warning that normally prints on stdout";
    const { fetchSettings } = await import("#src/libs/settings.js");
    vi.mocked(fetchSettings).mockImplementation(async () => {
      console.log(warning);
      return settingsWith();
    });

    await import("#src/index.js");

    expect(stderrLines()).toContain(warning);
    expect(stdoutWrites).toHaveLength(1);
  });

  it("lists a record whose changed server revision was dropped for a local edit as deferred", async () => {
    const { writeMarkdown } = await arrange();
    vi.mocked(writeMarkdown).mockImplementation(
      (record, _strategy, _slugs, _frontmatter, _state, dropped) => {
        dropped?.add(record.uuid);

        return `/mock/output/${record.uuid}.md`;
      },
    );

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      deferred: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      written: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      deleted: [],
      markedSynced: [],
      unsettled: [],
      problems: [],
    });
  });

  it("reports a pass stopped before writing as stopped", async () => {
    const { installSyncShutdown } = await import("#src/libs/sync-signals.js");
    await arrange({
      records: [{ ...firstRecord, senderUnverified: true }],
    });
    let calls = 0;
    vi.mocked(installSyncShutdown).mockReturnValueOnce({
      shouldStop: () => {
        calls += 1;

        return calls > 1;
      },
      expectsAnotherPass: () => false,
      runPass: (pass: () => Promise<boolean>) => pass(),
      dispose: () => {},
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["stopped"],
      written: [],
      senderUnverified: [{ uuid: "uuid-1" }],
    });
  });

  it("reports an empty sync as an empty, clean summary", async () => {
    await arrange({ records: [] });

    await import("#src/index.js");

    expect(summaries()).toEqual([
      expect.objectContaining({
        exitCode: 0,
        problems: [],
        written: [],
        deleted: [],
        markedSynced: [],
      }),
    ]);
  });

  it("lists marked-synced records when autoDelete is off", async () => {
    await arrange({ settings: settingsWith({ autoDelete: false }) });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      deleted: [],
      markedSynced: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      problems: [],
    });
  });

  it("marks a dry run as a preview and lists the plan", async () => {
    process.argv = ["node", "index.js", "sync", "--dry-run", "--json"];
    const { buildWritePreview } = await arrange({
      records: [firstRecord, secondRecord],
    });
    vi.mocked(buildWritePreview).mockReturnValue([
      { record: firstRecord, path: "/mock/output/first.md", action: "write" },
      { record: secondRecord, path: "/mock/output/second.md", action: "skip" },
    ]);

    await import("#src/index.js");

    expect(stdoutWrites).toHaveLength(1);
    expect(summaries()[0]).toMatchObject({
      dryRun: true,
      problems: [],
      written: [{ uuid: "uuid-1", path: "/mock/output/first.md" }],
      skipped: [{ uuid: "uuid-2", path: "/mock/output/second.md" }],
      deleted: [{ uuid: "uuid-1", path: "/mock/output/first.md" }],
    });
  });

  it("plans markedSynced instead of deleted in a dry run when autoDelete is off", async () => {
    process.argv = ["node", "index.js", "sync", "--dry-run", "--json"];
    const { buildWritePreview } = await arrange({
      settings: settingsWith({ autoDelete: false }),
    });
    vi.mocked(buildWritePreview).mockReturnValue([
      { record: firstRecord, path: "/mock/output/first.md", action: "write" },
    ]);

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      dryRun: true,
      deleted: [],
      markedSynced: [{ uuid: "uuid-1", path: "/mock/output/first.md" }],
    });
  });

  it("plans nothing settled in a dry run when settings are unreadable", async () => {
    process.argv = ["node", "index.js", "sync", "--dry-run", "--json"];
    const { buildWritePreview } = await arrange({ settings: { ok: false } });
    vi.mocked(buildWritePreview).mockReturnValue([
      { record: firstRecord, path: "/mock/output/first.md", action: "write" },
    ]);

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      problems: ["not_settled"],
      deleted: [],
      markedSynced: [],
      unsettled: [{ uuid: "uuid-1", path: "/mock/output/first.md" }],
    });
  });

  it("reports a refused record in a dry run as write_refused with exit code 1", async () => {
    process.argv = ["node", "index.js", "sync", "--dry-run", "--json"];
    const { buildWritePreview } = await arrange();
    vi.mocked(buildWritePreview).mockReturnValue([
      {
        record: firstRecord,
        path: "../escape.md",
        action: "refuse",
        reason: "Path escapes the vault",
      },
    ]);

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      dryRun: true,
      exitCode: 1,
      problems: ["write_refused"],
      failed: [
        {
          uuid: "uuid-1",
          path: "../escape.md",
          error: "Path escapes the vault",
        },
      ],
    });
  });

  it("reports a refused settings read in the summary and writes nothing", async () => {
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { writeMarkdown, fetchAllRecords } = await arrange({
      settings: {
        ok: false,
        deniedBy: new ApiRequestError("Server detail", 403),
      },
    });

    await import("#src/index.js");

    expect(stdoutWrites).toHaveLength(1);
    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["fetch_failed", "error"],
      error: expect.stringContaining("`settings:read` scope"),
      written: [],
    });
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(writeMarkdown).not.toHaveBeenCalled();
  });

  it("reports a failed fetch as fetch_failed", async () => {
    const { fetchAllRecords } = await arrange();
    vi.mocked(fetchAllRecords).mockResolvedValue({ ok: false });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["fetch_failed"],
      written: [],
    });
    expect(process.exitCode).toBe(1);
  });

  it("reports a thrown systemic fetch failure as fetch_failed plus error", async () => {
    const { fetchAllRecords } = await arrange();
    vi.mocked(fetchAllRecords).mockRejectedValue(new Error("401 Unauthorized"));

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["fetch_failed", "error"],
      error: "401 Unauthorized",
      written: [],
      unsettled: [],
      senderUnverified: [],
    });
  });

  it("reports a partial page read as partial_read and still lists what was written", async () => {
    const { fetchAllRecords } = await arrange();
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [firstRecord],
      partial: true,
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["partial_read"],
      written: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      deleted: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
    });
  });

  it("reports a file write failure as write_failed with the record and message", async () => {
    const { writeMarkdown } = await arrange({
      records: [{ ...firstRecord, senderUnverified: true }, secondRecord],
    });
    vi.mocked(writeMarkdown).mockImplementation((record: Record) => {
      if (record.uuid === "uuid-1") {
        throw new Error("EACCES: permission denied");
      }

      return `/mock/output/${record.uuid}.md`;
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["write_failed"],
      failed: [{ uuid: "uuid-1", error: "EACCES: permission denied" }],
      written: [{ uuid: "uuid-2", path: "/mock/output/uuid-2.md" }],
      senderUnverified: [{ uuid: "uuid-1" }],
    });
  });

  it("lists a record the skip strategy left alone", async () => {
    const { writeMarkdown } = await arrange({
      records: [{ ...firstRecord, senderUnverified: true }],
    });
    vi.mocked(writeMarkdown).mockReturnValue(null);

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      skipped: [{ uuid: "uuid-1" }],
      written: [],
      senderUnverified: [{ uuid: "uuid-1" }],
      problems: [],
    });
  });

  it("reports records written but not marked synced as not_settled", async () => {
    const { markRecordsSynced } = await arrange({
      settings: settingsWith({ autoDelete: false }),
    });
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_FAILED],
      abortReason: null,
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["not_settled"],
      written: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
      markedSynced: [],
      unsettled: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
    });
  });

  it("reports records written but not deleted as not_settled", async () => {
    const { deleteRecords } = await arrange();
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: null,
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["not_settled"],
      deleted: [],
      unsettled: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
    });
  });

  it("reports a short delete count as not_settled for every requested record", async () => {
    const { deleteRecords } = await arrange({
      records: [firstRecord, secondRecord],
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["not_settled"],
      deleted: [],
    });
    expect((summaries()[0].unsettled as unknown[]).length).toBe(2);
  });

  it("reports written records as not_settled when settings are unreadable", async () => {
    await arrange({ settings: { ok: false } });

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 0,
      problems: ["not_settled"],
      unsettled: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
    });
  });

  it("reports a thrown error and the written records it left unsettled", async () => {
    const { markRecordsSynced } = await arrange({
      settings: settingsWith({ autoDelete: false }),
    });
    vi.mocked(markRecordsSynced).mockRejectedValue(new Error("socket hang up"));

    await import("#src/index.js");

    expect(summaries()[0]).toMatchObject({
      exitCode: 1,
      problems: ["error", "not_settled"],
      error: "socket hang up",
      unsettled: [{ uuid: "uuid-1", path: "/mock/output/uuid-1.md" }],
    });
  });

  it("prints one summary per autoSync pass, numbered, one per line", async () => {
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    await arrange();
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );
    process.argv = ["node", "index.js", "sync", "--json"];

    await import("#src/index.js");

    expect(stdoutWrites).toHaveLength(2);
    expect(summaries().map((summary) => summary.pass)).toEqual([1, 2]);
  });

  it("passes the json flag to the config check and prints no summary when config is missing", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValue(false);
    await arrange();

    await import("#src/index.js");

    expect(checkConfig).toHaveBeenCalledWith(true);
    expect(stdoutWrites).toEqual([]);
  });

  it("reports a throw before the config check finished as a JSON failure on stderr", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockRejectedValue(
      new Error("config file is corrupt"),
    );
    await arrange();

    await import("#src/index.js");

    expect(stdoutWrites).toEqual([]);
    expect(
      stderrLines().map((line) => line.startsWith("{") && JSON.parse(line)),
    ).toContainEqual(
      expect.objectContaining({
        error: "fetch_failed",
        message: "config file is corrupt",
      }),
    );
    expect(process.exitCode).toBe(1);
  });

  it("reports a held lock as a fetch_failed JSON failure on stderr and prints no summary", async () => {
    const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
    const { fetchAllRecords } = await arrange();
    vi.mocked(acquireSyncLock).mockReturnValueOnce({
      acquired: false,
      path: "/markpost-test-config/sync.lock",
      holder: { pid: 4242, startedAt: "2026-12-13T10:00:00.000Z" },
    });

    await import("#src/index.js");

    const failure = JSON.parse(stderrLines()[0]);
    expect(failure).toMatchObject({
      error: "fetch_failed",
      reason: "sync_lock_held",
    });
    expect(failure.message).toContain("Another sync is running");
    expect(stdoutWrites).toEqual([]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("reports a lock that cannot be taken as a fetch_failed JSON failure", async () => {
    const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
    await arrange();
    vi.mocked(acquireSyncLock).mockImplementationOnce(() => {
      throw new Error("EACCES: config directory is read-only");
    });

    await import("#src/index.js");

    expect(JSON.parse(stderrLines()[0])).toMatchObject({
      error: "fetch_failed",
      reason: "sync_lock_unavailable",
    });
    expect(stdoutWrites).toEqual([]);
  });

  it("rejects unexpected arguments with a usage JSON failure", async () => {
    process.argv = ["node", "index.js", "sync", "--json", "--bogus"];
    const { fetchAllRecords } = await arrange();

    await import("#src/index.js");

    expect(JSON.parse(stderrLines()[0])).toMatchObject({
      error: "usage",
      message: "Unexpected arguments: --bogus",
    });
    expect(stdoutWrites).toEqual([]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("leaves the output without --json unchanged: no summary and console.log intact", async () => {
    process.argv = ["node", "index.js", "sync", "--once"];
    await arrange();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await import("#src/index.js");

    expect(stdoutWrites).toEqual([]);
    expect(console.log).toBe(log);
    expect(log).toHaveBeenCalled();
  });
});
