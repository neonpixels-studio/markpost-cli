import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Spinner } from "yocto-spinner";

import { Record } from "#src/types/records.types.js";
import { UserSettings, ConflictStrategy } from "#src/types/settings.types.js";
import { SettingsReadResult } from "#src/libs/settings.js";
import {
  MARK_ABORTED,
  MARK_FAILED,
  MARK_SYNCED,
  MARK_TIMED_OUT,
  MarkSyncedOutcome,
  MarkSyncedResult,
  type FetchAllRecordsResult,
} from "#src/libs/records.js";
import type { WrittenRecordState } from "#src/libs/markdown.js";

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

const mockRecord: Record = {
  uuid: "abc-123",
  title: "Test Title",
  content: "Test Content",
  createdAt: "2024-01-01T00:00:00Z",
};

// The bulk mark-synced call resolves one outcome per input record in order.
// These build that `MarkSyncedResult` for the mocked `markRecordsSynced` so
// index-level tests drive the settle/report logic without re-deriving chunking
// (chunk boundaries and the timeout abort are covered in tests/libs/records.test.ts).
// `markResultBy` maps each item's uuid to an outcome; `markResultAll` is the
// common "every record shares one outcome" shorthand. Both always report every
// record attempted (`abortReason: null`, full-length outcomes) — an abort produces
// a SHORTER outcomes array, so timeout/permanent/request-shape abort cases use an
// explicit `mockResolvedValue({ outcomes: [...], abortReason: 'timeout' |
// 'permanent' | 'request-shape' })` instead of these.
const markResultBy =
  (outcomeFor: (uuid: string) => MarkSyncedOutcome) =>
  async (
    items: { uuid: string; filePath: string }[],
  ): Promise<MarkSyncedResult> => ({
    outcomes: items.map((item) => outcomeFor(item.uuid)),
    abortReason: null,
  });

const markResultAll = (outcome: MarkSyncedOutcome) =>
  markResultBy(() => outcome);

describe("index", () => {
  // The production code only calls start/success/error on the spinner, so the
  // mock implements just those three. Typed as the full Spinner it satisfies
  // yoctoSpinner's mocked return type without stubbing methods nothing calls.
  let mockSpinner: Spinner;
  const originalArgv = process.argv;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockSpinner = {
      start: vi.fn(),
      success: vi.fn(),
      error: vi.fn(),
    } as unknown as Spinner;
    // The sync now runs only under the explicit `sync` subcommand, so the
    // default-sync tests below invoke it that way. Dispatch, help, and
    // no-arg tests override process.argv themselves.
    process.argv = ["node", "index.js", "sync"];
    process.exitCode = undefined;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    process.argv = originalArgv;
  });

  it('dispatches to runSourcesCommand and skips the sync flow when the "sources" command is given', async () => {
    process.argv = [...originalArgv.slice(0, 2), "sources", "list"];
    const { runSourcesCommand } = await import("#src/commands/sources.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);

    await import("#src/index.js");

    expect(runSourcesCommand).toHaveBeenCalledWith(["list"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalled();
  });

  // The command modules now treat an unknown subcommand as a usage error
  // (stderr, exit 1). This pins the invariant their comments rely on: a
  // subcommand-position help flag is intercepted here and never reaches the
  // handler, so it still prints usage to stdout and exits 0.
  it.each(["--help", "-h"])(
    'prints a subcommand group\'s usage and exits 0 for "sources %s" without invoking the handler',
    async (helpFlag) => {
      process.argv = [...originalArgv.slice(0, 2), "sources", helpFlag];
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await import("#src/index.js");

      expect(runSourcesCommand).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(process.exitCode).toBeUndefined();
    },
  );

  it('dispatches to runRecordsCommand and skips the sync flow when the "records" command is given', async () => {
    process.argv = [...originalArgv.slice(0, 2), "records", "list"];
    const { runRecordsCommand } = await import("#src/commands/records.js");
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);

    await import("#src/index.js");

    expect(runRecordsCommand).toHaveBeenCalledWith(["list"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalled();
  });

  it('dispatches to runEventsCommand and skips the sync flow when the "events" command is given', async () => {
    process.argv = [...originalArgv.slice(0, 2), "events", "list"];
    const { runEventsCommand } = await import("#src/commands/events.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);

    await import("#src/index.js");

    expect(runEventsCommand).toHaveBeenCalledWith(["list"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalled();
  });

  it('dispatches to runExportCommand and skips the sync flow when the "export" command is given', async () => {
    process.argv = [...originalArgv.slice(0, 2), "export", "--json"];
    const { runExportCommand } = await import("#src/commands/export.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);

    await import("#src/index.js");

    expect(runExportCommand).toHaveBeenCalledWith(["--json"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalled();
  });

  it("dispatches to runPushCommand and skips the default sync when the push command is given", async () => {
    process.argv = ["node", "index.js", "push", "./notes/test.md"];
    const { runPushCommand } = await import("#src/commands/push.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    await import("#src/index.js");

    expect(runPushCommand).toHaveBeenCalledWith(["./notes/test.md"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(yoctoSpinner).not.toHaveBeenCalled();
  });

  it("dispatches to runGetCommand and skips the default sync when the get command is given", async () => {
    process.argv = ["node", "index.js", "get", "abc-123"];
    const { runGetCommand } = await import("#src/commands/get.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    await import("#src/index.js");

    expect(runGetCommand).toHaveBeenCalledWith(["abc-123"]);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(yoctoSpinner).not.toHaveBeenCalled();
  });

  it("errors out on an unrecognized command instead of falling through to the default sync", async () => {
    process.argv = ["node", "index.js", "puhs", "file.md"];
    const { runPushCommand } = await import("#src/commands/push.js");
    const { runGetCommand } = await import("#src/commands/get.js");
    const { runSourcesCommand } = await import("#src/commands/sources.js");
    const { runRecordsCommand } = await import("#src/commands/records.js");
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    await import("#src/index.js");

    expect(runPushCommand).not.toHaveBeenCalled();
    expect(runGetCommand).not.toHaveBeenCalled();
    expect(runSourcesCommand).not.toHaveBeenCalled();
    expect(runRecordsCommand).not.toHaveBeenCalled();
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(yoctoSpinner).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Unknown command: puhs"),
    );
    expect(process.exitCode).toBe(1);
  });

  it.each(["toString", "constructor", "hasOwnProperty", "__proto__"])(
    'treats "%s" as an unknown command rather than resolving it off Object.prototype',
    async (command) => {
      process.argv = ["node", "index.js", command];
      const { runPushCommand } = await import("#src/commands/push.js");
      const { runGetCommand } = await import("#src/commands/get.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");
      const { runRecordsCommand } = await import("#src/commands/records.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");

      await import("#src/index.js");

      expect(runPushCommand).not.toHaveBeenCalled();
      expect(runGetCommand).not.toHaveBeenCalled();
      expect(runSourcesCommand).not.toHaveBeenCalled();
      expect(runRecordsCommand).not.toHaveBeenCalled();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(`Unknown command: ${command}`),
      );
      expect(process.exitCode).toBe(1);
    },
  );

  it.each(["--help", "help", "-h"])(
    'prints aggregated usage and exits 0 for "%s" without touching the sync',
    async (helpFlag) => {
      process.argv = ["node", "index.js", helpFlag];
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      await import("#src/index.js");

      // Aggregates every subcommand's own USAGE string.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sync"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost push"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost get"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost records"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost events"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost export"),
      );
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(yoctoSpinner).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  it('prints only the targeted command usage for "help <command>"', async () => {
    process.argv = ["node", "index.js", "help", "sync"];

    await import("#src/index.js");

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost sync"),
    );
    expect(console.log).not.toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost push"),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("falls back to the full help for an unknown help topic", async () => {
    process.argv = ["node", "index.js", "help", "bogus"];

    await import("#src/index.js");

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost <command>"),
    );
    expect(process.exitCode).toBeUndefined();
  });

  // `version` isn't a COMMANDS entry, so without a special case this would
  // fall through to the full HELP_TEXT — contradicting the line HELP_TEXT
  // itself prints about `markpost --version`.
  it.each(["version", "--version", "-v"])(
    'prints only the version usage for "help %s" instead of the full help',
    async (versionTopic) => {
      process.argv = ["node", "index.js", "help", versionTopic];

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith("Usage: markpost --version");
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost <command>"),
      );
      expect(process.exitCode).toBeUndefined();
    },
  );

  it.each(["--version", "-v", "version"])(
    'prints only the installed package version and exits 0 for "%s" without touching the sync',
    async (versionFlag) => {
      process.argv = ["node", "index.js", versionFlag];
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");
      const packageJson = await import("../package.json", {
        with: { type: "json" },
      });

      await import("#src/index.js");

      // Exactly one console.log call, and it's the bare version string — pins
      // the version path against accidentally also dumping HELP_TEXT.
      expect(console.log).toHaveBeenCalledTimes(1);
      expect(console.log).toHaveBeenCalledWith(packageJson.default.version);
      // Also pin the shape (semver-ish), not just "whatever package.json
      // currently says" — a dropped/blanked `version` field would still pass
      // the exact-match assertion above but must fail here.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringMatching(/^\d+\.\d+\.\d+/),
      );
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(yoctoSpinner).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  // A version request takes no further arguments — unlike `help <topic>`, a
  // trailing word after `--version` isn't meaningful, so it must be treated as
  // a genuine usage mistake (fail loud) rather than silently printing the
  // version and ignoring the rest of the line.
  it.each(["--version", "-v", "version"])(
    'rejects extra arguments after "%s" instead of printing the version',
    async (versionToken) => {
      process.argv = ["node", "index.js", versionToken, "sync"];
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Unexpected arguments: sync"),
      );
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost --version"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    },
  );

  // Version bypasses the centralized per-command HELP_FLAG_ARGS check in
  // dispatch (it returns early, before that check runs), so it needs its own
  // — otherwise `markpost version --help` would fall into the
  // unexpected-arguments guard instead of behaving like every other
  // command's `--help`.
  it.each(["--help", "-h"])(
    'prints version usage for "version %s" instead of rejecting it as an unexpected argument',
    async (helpFlag) => {
      process.argv = ["node", "index.js", "version", helpFlag];
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith("Usage: markpost --version");
      expect(console.error).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    },
  );

  // VERSION_COMMANDS is only checked against the command position — a
  // per-command sub-argument that happens to collide with a version token
  // must still reach the handler untouched, exactly like HELP_FLAG_ARGS
  // doesn't intercept a `-h`/`--help` sub-argument outside its own check.
  it('passes "-v" through to the command handler when it is a sub-argument, not the command itself', async () => {
    process.argv = ["node", "index.js", "push", "-v"];
    const { runPushCommand } = await import("#src/commands/push.js");

    await import("#src/index.js");

    expect(runPushCommand).toHaveBeenCalledWith(["-v"]);
  });

  // The sync command rejects unexpected arguments outright (see
  // runSyncCommand), so `--version` used as a sub-argument here must not be
  // silently swallowed as a version request or as a no-op — it's a genuine
  // usage mistake and must fail loud like any other unrecognized sync flag.
  it('rejects "--version" as a sync sub-argument instead of printing the version', async () => {
    process.argv = ["node", "index.js", "sync", "--version"];
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Unexpected arguments: --version"),
    );
    expect(process.exitCode).toBe(1);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
  });

  it("prints help, fails loud, and never runs the destructive sync when invoked with no arguments", async () => {
    process.argv = ["node", "index.js"];
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    await import("#src/index.js");

    // A bare invocation is a missing-command error: help goes to stderr and
    // the exit code is non-zero so a cron job or wrapper can't "succeed"
    // while silently syncing nothing.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost <command>"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("No command given"),
    );
    expect(process.exitCode).toBe(1);
    // The whole point of the fix: a bare invocation must not fetch, write, or
    // delete anything.
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(yoctoSpinner).not.toHaveBeenCalled();
  });

  it.each(["--help", "-h"])(
    'prints sync usage instead of syncing for "sync %s"',
    async (helpFlag) => {
      process.argv = ["node", "index.js", "sync", helpFlag];
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sync"),
      );
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(yoctoSpinner).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  it.each([
    ["push", "--help"],
    ["get", "-h"],
    ["sources", "--help"],
    ["records", "-h"],
    ["events", "--help"],
    ["export", "-h"],
  ])(
    'prints %s usage for "%s %s" without invoking the command handler',
    async (name, helpFlag) => {
      process.argv = ["node", "index.js", name, helpFlag];
      const pushModule = await import("#src/commands/push.js");
      const getModule = await import("#src/commands/get.js");
      const sourcesModule = await import("#src/commands/sources.js");
      const recordsModule = await import("#src/commands/records.js");
      const eventsModule = await import("#src/commands/events.js");
      const exportModule = await import("#src/commands/export.js");

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(`Usage: markpost ${name}`),
      );
      // A help flag must short-circuit before the handler runs, so no config
      // check or API call happens.
      expect(pushModule.runPushCommand).not.toHaveBeenCalled();
      expect(getModule.runGetCommand).not.toHaveBeenCalled();
      expect(sourcesModule.runSourcesCommand).not.toHaveBeenCalled();
      expect(recordsModule.runRecordsCommand).not.toHaveBeenCalled();
      expect(eventsModule.runEventsCommand).not.toHaveBeenCalled();
      expect(exportModule.runExportCommand).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  it("errors and skips the sync when the sync command is given unexpected arguments", async () => {
    process.argv = ["node", "index.js", "sync", "oops"];
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Unexpected arguments: oops"),
    );
    expect(process.exitCode).toBe(1);
    expect(fetchAllRecords).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(yoctoSpinner).not.toHaveBeenCalled();
  });

  it('runs the sync only under the explicit "sync" command', async () => {
    process.argv = ["node", "index.js", "sync"];
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    // Scoped to pending so the sync never re-fetches already-synced records
    // (regression guard for the `-2`/`-3` duplicate bug).
    expect(fetchAllRecords).toHaveBeenCalledWith({ status: "pending" });
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
  });

  // checkConfig now signals failure by resolving false rather than terminating
  // the process, so the sync must abort before reading settings or fetching
  // records instead of falling through with unconfigured credentials.
  it("aborts the sync without fetching when checkConfig resolves false", async () => {
    process.argv = ["node", "index.js", "sync"];
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    // Once so the false result can't leak past this test's single sync call
    // (beforeEach clears call history, not implementations).
    vi.mocked(checkConfig).mockResolvedValueOnce(false);

    await import("#src/index.js");

    expect(fetchSettings).not.toHaveBeenCalled();
    expect(fetchAllRecords).not.toHaveBeenCalled();
  });

  it("fetches all records and writes each as markdown", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(mockSpinner.start).toHaveBeenCalledWith("Fetching records...");
    expect(fetchAllRecords).toHaveBeenCalled();
    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    expect(mockSpinner.success).toHaveBeenCalledWith("Fetched 1 records!");
    expect(mockSpinner.start).toHaveBeenCalledWith("Writing records...");
    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("/mock/output/test-title.md"),
    );
    expect(mockSpinner.start).toHaveBeenCalledWith("Deleting records...");
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
  });

  // Shared arrange for the two-record delete-count scenarios below: two
  // records fetched and written, then handed to deleteRecords, varying only
  // how many the server actually reports deleted. Extracted once a third
  // call site (the full-delete and short-count tests for issue #185) would
  // otherwise have duplicated this same seven-line setup a third time.
  const arrangeTwoRecordDelete = async ({ deleted }: { deleted: number }) => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown)
      .mockReturnValueOnce("/mock/output/test-title.md")
      .mockReturnValueOnce("/mock/output/title-2.md");
    vi.mocked(deleteRecords).mockResolvedValueOnce({
      meta: { deleted },
      permanentlyFailed: false,
    });

    return { mockRecord2, fetchAllRecords, deleteRecords, writeMarkdown };
  };

  it("writes one markdown file per record", async () => {
    // Full delete — this test is about the write fan-out, not the delete
    // count, so it stays on the clean-exit path rather than incidentally
    // exercising the partial-delete branch covered below.
    const { mockRecord2, writeMarkdown, deleteRecords } =
      await arrangeTwoRecordDelete({ deleted: 2 });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledTimes(2);
    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord2,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    // The whole reason seenSlugs is threaded is that every record in a batch
    // shares one Set — assert the exact same instance reaches both calls, so
    // a regression to a per-record Set (which would disable the overwrite
    // clobber guard) fails here.
    const [firstCall, secondCall] = vi.mocked(writeMarkdown).mock.calls;
    expect(secondCall[2]).toBe(firstCall[2]);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("/mock/output/test-title.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("/mock/output/title-2.md"),
    );
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123", "def-456"]);
  });

  // Issue #185: a full delete must still exit clean. Locks down the happy
  // path so the partial-count test below is a meaningful contrast, not just
  // an assertion no other test would catch either way.
  it("exits 0 on a full delete", async () => {
    await arrangeTwoRecordDelete({ deleted: 2 });

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith("Deleted 2 records!");
    // Exact (not scoped by message) so a regression that reroutes a full
    // delete into either fail-loud branch still fails this assertion, not
    // just the exitCode check below.
    expect(mockSpinner.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  // Issue #185: markpost silently drops nonexistent/foreign uuids per delete
  // chunk, so a non-null but short count (`deleted < written`) is a real,
  // legitimate outcome — not an error `deleteRecords` would throw for. Before
  // this fix the branch only checked `!deleteMeta`, so a short count still
  // hit the plain `spinner.success` and exit 0, silently lying about records
  // left pending on the server.
  it("treats a non-null short delete count as partial success and exits non-zero", async () => {
    // Both records were written and are settleable, but only one was
    // actually deleted server-side.
    const { deleteRecords } = await arrangeTwoRecordDelete({ deleted: 1 });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123", "def-456"]);
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Deleted"),
    );
    // "remain pending" would overclaim: markpost also silently drops
    // nonexistent/foreign uuids per chunk, so an undeleted uuid may already
    // be gone rather than pending — the message only asserts what the bare
    // count can support.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Deleted 1 of 2 records — the rest were not confirmed deleted",
      ),
    );
    expect(process.exitCode).toBe(1);
  });

  // A server that reports more deletes than uuids requested can't be trusted
  // (chunks are disjoint, so no uuid can be legitimately double-counted) —
  // guards the `> settleableRecords.length` branch added alongside the
  // short-count fix so it can't quietly regress back to treating any
  // non-strict-match count as a full delete.
  it("treats an impossible over-count as untrustworthy and exits non-zero", async () => {
    const { deleteRecords } = await arrangeTwoRecordDelete({ deleted: 3 });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123", "def-456"]);
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Deleted"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Server reported 3 deletes for 2 records — the count can't be trusted",
      ),
    );
    expect(process.exitCode).toBe(1);
  });

  // deleteRecords only guarantees Number.isFinite on the summed count (see
  // src/libs/records.ts), so a malformed server response could sum to
  // negative. A negative count is exactly as untrustworthy as an over-count —
  // it must not fall through to the short-count branch and get framed as a
  // legitimate "may still be pending" partial settle.
  it("treats a negative delete count as untrustworthy and exits non-zero", async () => {
    const { deleteRecords } = await arrangeTwoRecordDelete({ deleted: -1 });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123", "def-456"]);
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Deleted"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Server reported -1 deletes for 2 records — the count can't be trusted",
      ),
    );
    expect(process.exitCode).toBe(1);
  });

  it("warns about and excludes a dropped-server-change record from the delete", async () => {
    const droppedRecord: Record = {
      uuid: "dropped-1",
      title: "Dropped",
      content: "x",
      createdAt: "2024-01-03T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, droppedRecord],
      partial: false,
    });
    // The second record's changed server revision is dropped for a local vault
    // edit; writeMarkdown signals that by adding the uuid to the collector Set.
    vi.mocked(writeMarkdown).mockImplementation(
      (record, _strategy, _seen, _frontmatter, _state, dropped) => {
        if (record.uuid === droppedRecord.uuid) {
          dropped?.add(record.uuid);
        }

        return `/mock/output/${record.uuid}.md`;
      },
    );
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    // Only the clean record is deleted; the dropped one is held back so its
    // server revision survives.
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Deferred 1 record(s)"),
    );
  });

  it("warns about and excludes a dropped-server-change record from the mark-synced step", async () => {
    const droppedRecord: Record = {
      uuid: "dropped-1",
      title: "Dropped",
      content: "x",
      createdAt: "2024-01-03T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, droppedRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record, _strategy, _seen, _frontmatter, _state, dropped) => {
        if (record.uuid === droppedRecord.uuid) {
          dropped?.add(record.uuid);
        }

        return `/mock/output/${record.uuid}.md`;
      },
    );
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    // Only the clean record is marked synced; the dropped one is held back from
    // the bulk call so it stays pending and a later run can re-surface the
    // unreconciled server revision.
    expect(markRecordsSynced).toHaveBeenCalledTimes(1);
    expect(markRecordsSynced).toHaveBeenCalledWith([
      { uuid: "abc-123", filePath: "/mock/output/abc-123.md" },
    ]);
    // The written path is routed through toVaultRelativePath so the stored value
    // is vault-relative (no home directory) and round-trips on a re-queue.
    const { toVaultRelativePath } = await import("#src/libs/markdown.js");
    expect(toVaultRelativePath).toHaveBeenCalledWith("/mock/output/abc-123.md");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Deferred 1 record(s)"),
    );
  });

  it("passes the same seenSlugs map instance to every autoSync pass", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const SHARED_SLUG = "same-title";
    const passOneRecord: Record = {
      uuid: "pass-1",
      title: "Same Title",
      content: "One",
      createdAt: "2024-01-01T00:00:00Z",
    };
    const passTwoRecord: Record = {
      uuid: "pass-2",
      title: "Same Title",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ conflictStrategy: "overwrite" }),
    );
    // Each pass fetches a distinct record that slugifies to the same slug.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [passOneRecord],
        partial: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        records: [passTwoRecord],
        partial: false,
      });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    // Stand-in for writeMarkdown that records the first writer of the shared
    // slug and snapshots the owner the map reports at each call, so the test can
    // prove pass two sees the entry pass one wrote into the *same* map instance.
    // (This is not the real ownership rule — it only needs to observe cross-pass
    // map identity.) `Once` twice (writeMarkdown runs exactly once per pass) so
    // this implementation can't leak into later tests, whose implementations
    // persist across the suite.
    const ownerAtCall: (string | undefined)[] = [];
    const recordOwnership = (
      record: Record,
      _conflictStrategy?: ConflictStrategy,
      seenSlugs?: Map<string, string>,
    ): string | null => {
      ownerAtCall.push(seenSlugs?.get(SHARED_SLUG));
      if (seenSlugs && !seenSlugs.has(SHARED_SLUG)) {
        seenSlugs.set(SHARED_SLUG, record.uuid);
      }
      return `/mock/output/${SHARED_SLUG}.md`;
    };
    vi.mocked(writeMarkdown)
      .mockImplementationOnce(recordOwnership)
      .mockImplementationOnce(recordOwnership);

    // Drive two sequential autoSync passes through the scheduler seam. `Once` so
    // this two-pass behavior reverts to the factory default (one pass) and can't
    // leak into later tests, whose implementations persist across the suite
    // (beforeEach clears call history, not implementations).
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = vi.mocked(writeMarkdown).mock.calls;
    // The exact same Map instance reaches both passes — a per-pass map would be a
    // new object and this fails. Assert it's a real Map first so the identity
    // check can't pass vacuously on two `undefined` args.
    expect(firstCall[2]).toBeInstanceOf(Map);
    expect(secondCall[2]).toBe(firstCall[2]);
    // Pass one recorded pass-1 as the slug's owner; pass two still sees it, so a
    // different record is downgraded to suffix (behavior proven end-to-end in
    // markdown.test.ts). A per-pass map would make this [undefined, undefined].
    expect(ownerAtCall).toEqual([undefined, "pass-1"]);
  });

  it("exits early when no records are fetched", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [],
      partial: false,
    });

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
  });

  // A failed fetch (`ok: false`) must fail loud with a non-zero exit — never
  // report "No new records" and exit 0, which would silently mask a broken
  // sync in cron (issue #63). It must also write and delete nothing.
  it("fails loud and exits non-zero when the record fetch fails", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({ ok: false });

    await import("#src/index.js");

    // Pin the fail-loud branch specifically: assert its exact message rather
    // than a bare `spinner.error` call, so deleting this branch (and letting
    // the generic catch's "Something went wrong!" fire instead) fails here.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      "Failed to fetch records from the server — nothing synced.",
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // The core of issue #89: an expired/invalid token surfaces as a systemic
  // ApiRequestError (401) re-thrown from fetchAllRecords. The sync must fail
  // loud — a classified, actionable spinner message and a non-zero exit —
  // never report "No new records, exiting..." and exit 0 (a silent failure a
  // cron job would treat as success). It must also write and delete nothing,
  // and stop autoSync from rescheduling into the same dead token.
  it("fails loud and exits non-zero on an expired-token (401) sync — not a silent success", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    let scheduledAutoSync: boolean | undefined;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    // autoSync on by default — the failure must still return `false`.
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    // A leading ESC (0x1b) stands in for a server-derived escape sequence in
    // the message, so this also pins the sync-path sanitize wrap.
    const escape = String.fromCharCode(0x1b);
    vi.mocked(fetchAllRecords).mockRejectedValue(
      new ApiRequestError(
        `${escape}[2JInvalid or missing API token — run \`markpost config\` to set a valid one`,
        401,
      ),
    );

    await import("#src/index.js");

    // The classified systemic message prints via console.error (guaranteed
    // output), not the generic "Something went wrong!" — so a cron log says the
    // token is the problem.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 401)"),
    );
    // The server-derived escape must be stripped before printing.
    const printedEscape = vi
      .mocked(console.error)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes(escape),
      );
    expect(printedEscape).toBe(false);
    expect(mockSpinner.error).not.toHaveBeenCalledWith("Something went wrong!");
    // The silent-success path must never fire.
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    // A dead token recurs, so the scheduler must not spin another pass.
    expect(scheduledAutoSync).toBe(false);
  });

  // The same fail-fast holds for a non-auth systemic failure (a 5xx): its
  // classified message surfaces and the run never reports "No new records".
  // BUT a 5xx is transient, so — unlike a dead token — it must NOT kill the
  // autoSync daemon: the run reports autoSync back so the scheduler retries.
  it("fails loud on a systemic server (503) fetch failure but keeps autoSync alive to retry", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    let scheduledAutoSync: boolean | undefined;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoSync: true }),
    );
    vi.mocked(fetchAllRecords).mockRejectedValue(
      new ApiRequestError("Service unavailable", 503),
    );

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Server error (HTTP 503)"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(process.exitCode).toBe(1);
    // Transient failure: the daemon must retry, so autoSync is preserved.
    expect(scheduledAutoSync).toBe(true);
  });

  // A partial read (a later page failed mid-pagination) must fail loud too —
  // exit non-zero and mark the spinner errored — while still syncing the pages
  // that were fetched, so cron never treats a truncated sync as clean.
  it("fails loud but still syncs the fetched pages on a partial fetch", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: true,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("a later page failed"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    // The fetched page is still written and (with autoDelete on) deleted.
    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    // The run ends on the truncation warning, not the green delete-success line.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Sync was incomplete"),
    );
    expect(process.exitCode).toBe(1);
  });

  // A partial read that fetched zero records must fail loud and return without
  // running the write path (no confusing "Wrote 0 records!" after the error).
  it("fails loud and writes nothing on a partial fetch that returned no records", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [],
      partial: true,
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("a later page failed"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("calls spinner.error and logs to console.error when fetchAllRecords throws", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchAllRecords).mockRejectedValue(new Error("Network error"));

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  const mockSettings = (
    overrides: Partial<UserSettings> = {},
  ): SettingsReadResult => ({
    ok: true,
    settings: {
      vaultDir: "",
      filenameTemplate: "",
      autoSync: true,
      autoDelete: true,
      frontmatter: true,
      conflictStrategy: "suffix",
      theme: "system",
      accentColor: "violet",
      updatedAt: "2024-01-01T00:00:00Z",
      ...overrides,
    },
  });

  it("writes but mutates nothing on the server (no delete, no mark) when settings cannot be read", async () => {
    const { fetchAllRecords, deleteRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue({ ok: false });
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Could not read settings"),
    );
    // With an unknown autoDelete preference the run must not mutate the server
    // at all: marking synced would be permanent and could strand records a
    // user with autoDelete on wanted deleted. They stay pending for a later
    // run instead.
    expect(mockSpinner.start).not.toHaveBeenCalledWith("Deleting records...");
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalledWith(
      "Marking records synced...",
    );
    expect(markRecordsSynced).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Settings unreadable"),
    );
  });

  const refusedRead = async (status: number): Promise<SettingsReadResult> => {
    const { ApiRequestError } = await import("#src/libs/api.js");

    return {
      ok: false,
      deniedBy: new ApiRequestError("Server detail", status),
    };
  };

  it.each([
    [401, false, []],
    [403, true, []],
    [403, true, ["--dry-run"]],
  ])(
    "fetches and writes nothing when the settings read returns %i (names the scope: %s, %j)",
    async (status, namesScope, flags) => {
      const { fetchAllRecords, deleteRecords, markRecordsSynced } =
        await import("#src/libs/records.js");
      const { writeMarkdown, ensureOutputDirectory, buildWritePreview } =
        await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      process.argv = ["node", "markpost", "sync", ...flags];
      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(await refusedRead(status));

      await import("#src/index.js");

      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(ensureOutputDirectory).not.toHaveBeenCalled();
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(buildWritePreview).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(markRecordsSynced).not.toHaveBeenCalled();
      const errors = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(errors).toContain("nothing was written");
      expect(errors).toContain("Server detail");
      expect(errors.includes("`settings:read` scope")).toBe(namesScope);
    },
  );

  describe("a settings read failure during autoSync", () => {
    const SYNC_CONTINUES = "Syncing continues";
    const failedRead: SettingsReadResult = { ok: false };

    // Runs the real scheduler with a captured timer, so the number of passes is
    // whatever the sync itself asked for. `reads` supplies one settings read per
    // pass; returns how many passes ran and whether another was still scheduled.
    const runPasses = async (
      reads: (SettingsReadResult | Error)[],
      arrange: () => void = () => {},
    ): Promise<{ passes: number; stillScheduled: boolean }> => {
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      const actualScheduler = await vi.importActual<
        typeof import("#src/libs/scheduler.js")
      >("#src/libs/scheduler.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      arrange();
      reads.forEach((read) => {
        if (read instanceof Error) {
          vi.mocked(fetchSettings).mockRejectedValueOnce(read);
          return;
        }

        vi.mocked(fetchSettings).mockResolvedValueOnce(read);
      });

      let passes = 0;
      let pending: (() => void) | undefined;
      let settled = () => {};
      vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
        async (runSync) => {
          await actualScheduler.runSyncWithAutoSchedule(
            async () => {
              const again = await runSync();
              passes += 1;
              settled();
              return again;
            },
            (callback) => {
              pending = callback;
            },
          );
        },
      );

      await import("#src/index.js");
      await vi.waitFor(() => expect(passes).toBe(1));

      while (pending && passes < reads.length) {
        const passFinished = new Promise<void>((resolve) => {
          settled = resolve;
        });
        const next = pending;
        pending = undefined;
        next();
        await passFinished;
        // Let the scheduler act on the pass result before looking at `pending`.
        await new Promise((resolve) => setImmediate(resolve));
      }

      return { passes, stillScheduled: pending !== undefined };
    };

    const expectNothingSettled = async () => {
      const { deleteRecords, markRecordsSynced } =
        await import("#src/libs/records.js");

      expect(deleteRecords).not.toHaveBeenCalled();
      expect(markRecordsSynced).not.toHaveBeenCalled();
    };

    const continueMessageCount = () =>
      vi
        .mocked(console.log)
        .mock.calls.filter(([message]) =>
          String(message).includes(SYNC_CONTINUES),
        ).length;

    beforeEach(async () => {
      const { deleteRecords, markRecordsSynced } =
        await import("#src/libs/records.js");

      vi.mocked(deleteRecords).mockResolvedValue({
        meta: { deleted: 1 },
        permanentlyFailed: false,
      });
      vi.mocked(markRecordsSynced).mockImplementation(
        markResultAll(MARK_SYNCED),
      );
    });

    // A loop that ends early leaves queued reads behind, which clearAllMocks
    // keeps; drop them so they can't leak into the next test.
    afterEach(async () => {
      const { fetchSettings } = await import("#src/libs/settings.js");
      vi.mocked(fetchSettings).mockReset();
    });

    it.each([
      ["autoDelete on", true],
      ["autoDelete off", false],
    ])(
      "keeps the loop going without settling anything, then recovers (%s)",
      async (_name, autoDelete) => {
        const { deleteRecords, markRecordsSynced } =
          await import("#src/libs/records.js");
        const settle = autoDelete ? deleteRecords : markRecordsSynced;

        const result = await runPasses([
          mockSettings({ autoDelete }),
          failedRead,
          mockSettings({ autoDelete }),
        ]);

        expect(result).toEqual({ passes: 3, stillScheduled: true });
        // Passes one and three settle; the failed pass does not.
        expect(settle).toHaveBeenCalledTimes(2);
        expect(continueMessageCount()).toBe(1);
        expect(console.log).toHaveBeenCalledWith(
          expect.stringContaining("Could not read settings"),
        );
      },
    );

    it("writes with the last confirmed preferences while settings are unreadable", async () => {
      const { writeMarkdown } = await import("#src/libs/markdown.js");

      await runPasses([
        mockSettings({ conflictStrategy: "skip", frontmatter: false }),
        failedRead,
      ]);

      expect(
        vi
          .mocked(writeMarkdown)
          .mock.calls.map(([, strategy, , frontmatter]) => [
            strategy,
            frontmatter,
          ]),
      ).toEqual([
        ["skip", false],
        ["skip", false],
      ]);
    });

    it("keeps the loop going when a later settings read times out", async () => {
      const { deleteRecords } = await import("#src/libs/records.js");

      const result = await runPasses([
        mockSettings(),
        new Error("Request timed out"),
        mockSettings(),
      ]);

      expect(result).toEqual({ passes: 3, stillScheduled: true });
      expect(deleteRecords).toHaveBeenCalledTimes(2);
      expect(continueMessageCount()).toBe(1);
    });

    it("still ends the loop when the unreadable pass hits a permanent error", async () => {
      const { ApiRequestError } = await import("#src/libs/api.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(fetchAllRecords).mockReset();

      const result = await runPasses(
        [mockSettings(), failedRead, mockSettings()],
        () => {
          vi.mocked(fetchAllRecords)
            .mockResolvedValueOnce({ ok: true, records: [], partial: false })
            .mockRejectedValueOnce(new ApiRequestError("Unauthorized", 401));
        },
      );

      expect(result).toEqual({ passes: 2, stillScheduled: false });
    });

    it("ends the loop without writing when a later read is refused", async () => {
      const { writeMarkdown } = await import("#src/libs/markdown.js");

      const result = await runPasses([
        mockSettings(),
        await refusedRead(403),
        mockSettings(),
      ]);

      expect(result).toEqual({ passes: 2, stillScheduled: false });
      expect(writeMarkdown).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    });

    it("ends the loop when a later successful read has autoSync off", async () => {
      const result = await runPasses([
        mockSettings(),
        failedRead,
        mockSettings({ autoSync: false }),
        mockSettings(),
      ]);

      expect(result).toEqual({ passes: 3, stillScheduled: false });
    });

    it("keeps scheduling through several failed reads in a row", async () => {
      const { deleteRecords } = await import("#src/libs/records.js");

      const result = await runPasses([
        mockSettings(),
        failedRead,
        failedRead,
        failedRead,
      ]);

      expect(result).toEqual({ passes: 4, stillScheduled: true });
      expect(deleteRecords).toHaveBeenCalledTimes(1);
      expect(continueMessageCount()).toBe(3);
    });

    it("starts no loop when the first read fails", async () => {
      const result = await runPasses([failedRead, mockSettings()]);

      expect(result).toEqual({ passes: 1, stillScheduled: false });
      expect(continueMessageCount()).toBe(0);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Re-run once settings are reachable"),
      );
      await expectNothingSettled();
    });
  });

  it("passes the user's conflict strategy from settings to writeMarkdown", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ conflictStrategy: "overwrite" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "overwrite",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
  });

  it("normalizes an unknown conflict strategy from settings to suffix", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ conflictStrategy: "bogus-value" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
  });

  it("passes includeFrontmatter=false to writeMarkdown when the frontmatter setting is off", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ frontmatter: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      false,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
  });

  it("drives the default sync through the auto-sync scheduler", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [],
      partial: false,
    });

    await import("#src/index.js");

    expect(runSyncWithAutoSchedule).toHaveBeenCalledWith(expect.any(Function));
  });

  it("marks records synced (not deleted) when autoDelete is false", async () => {
    const { fetchAllRecords, deleteRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    expect(mockSpinner.start).not.toHaveBeenCalledWith("Deleting records...");
    expect(deleteRecords).not.toHaveBeenCalled();
    // The whole fix for #50: written records must be marked synced so the next
    // pending-only fetch skips them instead of re-writing duplicates.
    expect(mockSpinner.start).toHaveBeenCalledWith("Marking records synced...");
    expect(markRecordsSynced).toHaveBeenCalledWith([
      { uuid: "abc-123", filePath: "/mock/output/test-title.md" },
    ]);
    expect(mockSpinner.success).toHaveBeenCalledWith(
      "Marked 1 records synced!",
    );
  });

  it("marks every written record synced, not just the first", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown)
      .mockReturnValueOnce("/mock/output/test-title.md")
      .mockReturnValueOnce("/mock/output/title-2.md");
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    // Both written records go up in a single bulk call, in write order.
    expect(markRecordsSynced).toHaveBeenCalledTimes(1);
    expect(markRecordsSynced).toHaveBeenCalledWith([
      { uuid: "abc-123", filePath: "/mock/output/test-title.md" },
      { uuid: "def-456", filePath: "/mock/output/title-2.md" },
    ]);
    expect(mockSpinner.success).toHaveBeenCalledWith(
      "Marked 2 records synced!",
    );
  });

  it("excludes skipped records (null write result) from the mark-synced calls", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false, conflictStrategy: "skip" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown)
      .mockReturnValueOnce("/mock/output/test-title.md")
      .mockReturnValueOnce(null);
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    // The skipped record never lands on disk, so it must not appear in the bulk
    // payload — only the one written record is sent.
    expect(markRecordsSynced).toHaveBeenCalledTimes(1);
    expect(markRecordsSynced).toHaveBeenCalledWith([
      { uuid: "abc-123", filePath: "/mock/output/test-title.md" },
    ]);
  });

  it("does not mark synced when every record was skipped", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false, conflictStrategy: "skip" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue(null);

    await import("#src/index.js");

    expect(mockSpinner.start).not.toHaveBeenCalledWith(
      "Marking records synced...",
    );
    expect(markRecordsSynced).not.toHaveBeenCalled();
  });

  it("reports a mark-synced failure loudly instead of claiming success", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_FAILED));

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 1 record(s) synced"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Marked"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("reports only the records whose mark-synced failed, not the whole batch", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown)
      .mockReturnValueOnce("/mock/output/test-title.md")
      .mockReturnValueOnce("/mock/output/title-2.md");
    // First record succeeds, second fails — the bulk response reports only
    // def-456 as unmatched, so the count and listed path must reflect exactly
    // the one failure, guarding against an off-by-one in the settle partition.
    vi.mocked(markRecordsSynced).mockImplementation(
      markResultBy((uuid) => (uuid === "abc-123" ? MARK_SYNCED : MARK_FAILED)),
    );

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 1 record(s) synced"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Marked"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("/mock/output/title-2.md"),
    );
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining("! abc-123"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("sends every written record in one bulk call and pinpoints a single failure", async () => {
    const records: Record[] = Array.from({ length: 11 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // Every record goes up in a single bulk request; only uuid-10 comes back
    // unmatched, exercising the per-record settle/report over one bulk response.
    vi.mocked(markRecordsSynced).mockImplementation(
      markResultBy((uuid) => (uuid === "uuid-10" ? MARK_FAILED : MARK_SYNCED)),
    );

    await import("#src/index.js");

    expect(markRecordsSynced).toHaveBeenCalledTimes(1);
    expect(markRecordsSynced).toHaveBeenCalledWith(
      records.map((record) => ({
        uuid: record.uuid,
        filePath: `/mock/output/${record.uuid}.md`,
      })),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 1 record(s) synced"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-10 -> /mock/output/uuid-10.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 10 record(s) synced despite"),
    );
    expect(process.exitCode).toBe(1);
  });

  // A timeout aborts inside markRecordsSynced (chunk boundaries + the abort are
  // covered in tests/libs/records.test.ts); here the bulk call resolves a short
  // outcomes array — a timed-out record plus a trailing record with no outcome
  // because its chunk was never sent. Both must be reported pending.
  it("reports timed-out and never-attempted records as pending after an abort", async () => {
    const records: Record[] = Array.from({ length: 3 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // uuid-0 synced, uuid-1 timed out (abort), uuid-2 never attempted (no
    // outcome). The short outcomes array models the real timeout abort.
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_SYNCED, MARK_TIMED_OUT],
      abortReason: "timeout",
    });

    await import("#src/index.js");

    // Timed-out (uuid-1) plus the never-attempted uuid-2 = two pending.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("2 record(s) still pending"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-1 -> /mock/output/uuid-1.md"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-2 -> /mock/output/uuid-2.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 1 record(s) synced despite"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("uses the abort wording when a request-shape 4xx stops the run", async () => {
    const records: Record[] = Array.from({ length: 3 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // uuid-0 synced, uuid-1's chunk was rejected as a request-shape 4xx (abort),
    // uuid-2 never attempted (no outcome) — the short outcomes array models the
    // real abort, and abortReason drives the abort-specific headline.
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_SYNCED, MARK_ABORTED],
      abortReason: "request-shape",
    });

    await import("#src/index.js");

    // Rejected uuid-1 plus the never-attempted uuid-2 = two pending.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("2 record(s) still pending"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Aborted marking records synced"),
    );
    // The abort headline must not read as a timeout or a plain scatter of
    // failures — guards the reason wiring.
    expect(mockSpinner.error).not.toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(mockSpinner.error).not.toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-1 -> /mock/output/uuid-1.md"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-2 -> /mock/output/uuid-2.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 1 record(s) synced despite"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("omits the not-attempted clause when the abort left nothing unattempted", async () => {
    const records: Record[] = Array.from({ length: 2 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // Both records have an outcome (the abort landed on the last chunk), so there
    // is no un-attempted tail — the headline must not claim "the rest were not
    // attempted."
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_ABORTED, MARK_ABORTED],
      abortReason: "request-shape",
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Aborted marking records synced"),
    );
    expect(mockSpinner.error).not.toHaveBeenCalledWith(
      expect.stringContaining("the rest were not attempted"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("notes never-attempted records when a systemic stop ends the run early", async () => {
    const records: Record[] = Array.from({ length: 3 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // A transient systemic abort (rate-limit/5xx) stops early: only uuid-0 was
    // attempted, so uuid-1 and uuid-2 were never sent and the transient headline
    // must say some were skipped.
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_FAILED],
      abortReason: "transient",
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 3 record(s) synced"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("so some were never attempted"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("does not use the timeout wording for a plain (non-timeout) failure", async () => {
    const records: Record[] = Array.from({ length: 4 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // uuid-3 comes back unmatched (a plain failure, not a timeout). The report
    // must use the failure wording, never the timeout wording, and every record
    // still had an outcome — nothing was aborted.
    vi.mocked(markRecordsSynced).mockImplementation(
      markResultBy((uuid) => (uuid === "uuid-3" ? MARK_FAILED : MARK_SYNCED)),
    );

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 1 record(s) synced"),
    );
    expect(mockSpinner.error).not.toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-3 -> /mock/output/uuid-3.md"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 3 record(s) synced despite"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("reports only the timed-out record when nothing was left unattempted", async () => {
    const records: Record[] = Array.from({ length: 2 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // The abort lands on the last record, so every record has an outcome and
    // only the timed-out one is pending — no never-attempted tail.
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_SYNCED, MARK_TIMED_OUT],
      abortReason: "timeout",
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("1 record(s) still pending"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 1 record(s) synced despite"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("counts both a failed and a timed-out record as pending in one run", async () => {
    const records: Record[] = Array.from({ length: 4 }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    // uuid-1 failed and uuid-2 timed out (abort), so uuid-3 was never attempted.
    // All three non-synced records are pending and the run uses timeout wording.
    vi.mocked(markRecordsSynced).mockResolvedValue({
      outcomes: [MARK_SYNCED, MARK_FAILED, MARK_TIMED_OUT],
      abortReason: "timeout",
    });

    await import("#src/index.js");

    // uuid-1 failed, uuid-2 timed out, uuid-3 never attempted = three pending.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("3 record(s) still pending"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-1 -> /mock/output/uuid-1.md"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("warns the sync was incomplete on the mark-synced path when a page failed", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    // A later page failed mid-pagination but the fetched page still marks synced.
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: true,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    // The run must not finish on the green "Marked" line while a page is still
    // outstanding — the truncation warning has the last word and the exit is 1.
    expect(mockSpinner.success).toHaveBeenCalledWith(
      "Marked 1 records synced!",
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Sync was incomplete"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("sanitizes control characters in a failed mark-synced record line", async () => {
    // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
    const escape = String.fromCharCode(0x1b);
    const evilRecord: Record = {
      uuid: `evil${escape}[2J-uuid`,
      title: "Evil",
      content: "c",
      createdAt: "2024-01-07T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [evilRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/evil.md");
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_FAILED));

    await import("#src/index.js");

    // The ESC in the API-supplied uuid must never reach the terminal raw, where
    // it could drive an ANSI clear/overwrite and hide the failure.
    const escapePrinted = vi
      .mocked(console.error)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes(escape),
      );
    expect(escapePrinted).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("/mock/output/evil.md"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("warns the sync was incomplete on the autoDelete path when a page failed and nothing was written", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true, conflictStrategy: "skip" }),
    );
    // A later page failed and every fetched record is skipped, so nothing is
    // written and no delete is issued — but the user must still be told a page
    // failed rather than seeing a bare "Wrote 0 records!" as the last word.
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: true,
    });
    vi.mocked(writeMarkdown).mockReturnValue(null);

    await import("#src/index.js");

    expect(deleteRecords).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Sync was incomplete"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("deletes records (never marks synced) when autoDelete is true", async () => {
    const { fetchAllRecords, deleteRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    // The delete path must not also PATCH records that are about to be removed.
    expect(markRecordsSynced).not.toHaveBeenCalled();
    expect(mockSpinner.start).not.toHaveBeenCalledWith(
      "Marking records synced...",
    );
  });

  it("excludes skipped records (null write result) from the delete call", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ conflictStrategy: "skip" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown)
      .mockReturnValueOnce("/mock/output/test-title.md")
      .mockReturnValueOnce(null);
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Skipped 1 record(s)"),
    );
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
  });

  it("does not issue a delete request when every record was skipped", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ conflictStrategy: "skip" }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue(null);

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 0 records!");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Skipped 2 record(s)"),
    );
    expect(mockSpinner.start).not.toHaveBeenCalledWith("Deleting records...");
    expect(deleteRecords).not.toHaveBeenCalled();
  });

  it("reports a delete failure loudly instead of claiming success", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: null,
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete records"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Deleted"),
    );
    expect(process.exitCode).toBe(1);
  });

  // A systemic delete failure (dead token) re-throws from deleteRecords: the
  // sync must surface its classified message, fail loud, AND stop rescheduling
  // the autoSync daemon — otherwise it wakes every few minutes and re-writes
  // the same records as duplicates against a server it can't delete from.
  it("surfaces a systemic delete failure and stops autoSync from rescheduling", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    let scheduledAutoSync: boolean | undefined;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    // autoSync on, so a naive delete-failure path would return `true` and keep
    // the daemon alive.
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoSync: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockRejectedValue(
      new ApiRequestError("Invalid or missing API token", 401),
    );

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed (HTTP 401)"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete records"),
    );
    expect(process.exitCode).toBe(1);
    // The run reported autoSync off, so the scheduler won't spin another pass.
    expect(scheduledAutoSync).toBe(false);
  });

  // A TRANSIENT delete failure (5xx) also fails loud, but must keep autoSync
  // alive — the server may recover, and the records are still pending, so the
  // next pass should retry rather than the daemon shutting down permanently.
  it("keeps autoSync alive after a transient (503) delete failure", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    let scheduledAutoSync: boolean | undefined;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoSync: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockRejectedValue(
      new ApiRequestError("Service unavailable", 503),
    );

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete records"),
    );
    expect(process.exitCode).toBe(1);
    expect(scheduledAutoSync).toBe(true);
  });

  // A CATEGORICAL request-shape delete abort (a repeated 400/422 whose envelope
  // is wrong) doesn't throw — deleteRecords RETURNS `{ meta: null,
  // permanentlyFailed: true }`. It recurs identically every pass, so the sync
  // must fail loud AND stop autoSync from rescheduling, exactly like a thrown
  // permanent (401) failure — otherwise the daemon re-fetches and re-writes the
  // same records as duplicates against a server that keeps rejecting the same
  // doomed DELETEs forever (#204). This would fail if the run passed the
  // permanence bit through as `autoSync` (true) rather than stopping.
  it("stops autoSync after a permanent (request-shape) delete abort that did not throw", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    let scheduledAutoSync: boolean | undefined;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    // autoSync on, so a run that ignored `permanentlyFailed` would return `true`
    // and keep the daemon alive on a doomed delete.
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoSync: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: null,
      permanentlyFailed: true,
    });

    await import("#src/index.js");

    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete records"),
    );
    // The failure message must name the stopped daemon so it can't imply a
    // "next run" that won't happen.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("auto-sync was stopped"),
    );
    expect(process.exitCode).toBe(1);
    // The run reported autoSync off, so the scheduler won't spin another pass.
    expect(scheduledAutoSync).toBe(false);
  });

  // A request-shape delete abort with autoSync OFF (a one-shot `markpost sync`)
  // still fails loud, but there's no daemon to stop — the message must NOT claim
  // auto-sync was stopped when it was never running.
  it("does not claim auto-sync was stopped for a request-shape abort when autoSync is off", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoSync: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: null,
      permanentlyFailed: true,
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete records"),
    );
    expect(mockSpinner.error).not.toHaveBeenCalledWith(
      expect.stringContaining("auto-sync was stopped"),
    );
    expect(process.exitCode).toBe(1);
  });

  // Drives a mark-sync (autoDelete off) of `count` records where the bulk
  // `markRecordsSynced` resolves the given `result`, capturing what the run
  // reports back to the scheduler. The chunking + abort itself lives in the
  // records lib (covered in tests/libs/records.test.ts); here we pin index's own
  // job — turning a `MarkSyncedResult` into the settle/report and the daemon-stop
  // decision. A `result` with a SHORTER `outcomes` array than `count` models the
  // real abort, where trailing chunks were never sent.
  const arrangeMarkSync = async ({
    count,
    result,
    autoSync,
  }: {
    count: number;
    result: MarkSyncedResult;
    autoSync: boolean;
  }): Promise<{ scheduledAutoSync: boolean | undefined }> => {
    const records: Record[] = Array.from({ length: count }, (_item, index) => ({
      uuid: `uuid-${index}`,
      title: `Title ${index}`,
      content: `Content ${index}`,
      createdAt: "2024-01-01T00:00:00Z",
    }));
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const capture: { scheduledAutoSync: boolean | undefined } = {
      scheduledAutoSync: undefined,
    };
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        capture.scheduledAutoSync = await runSync();
      },
    );
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false, autoSync }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records,
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(
      (record: Record) => `/mock/output/${record.uuid}.md`,
    );
    vi.mocked(markRecordsSynced).mockResolvedValue(result);

    return capture;
  };

  // The mark-synced counterpart of the delete-permanent-failure test: with
  // autoDelete off, a permanent mark-synced failure (dead token / forbidden
  // account) surfaces as `abortReason: 'permanent'`. The sync must fail loud AND
  // stop rescheduling the autoSync daemon — otherwise it wakes every few minutes
  // and re-PATCHes the same records against a server it already knows will
  // reject, re-writing them as duplicates every pass (issue #133).
  it("stops autoSync from rescheduling on a permanent mark-synced failure", async () => {
    const capture = await arrangeMarkSync({
      count: 1,
      autoSync: true,
      result: { outcomes: [MARK_FAILED], abortReason: "permanent" },
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("auto-sync was stopped"),
    );
    expect(process.exitCode).toBe(1);
    // A permanent failure recurs, so the scheduler must not spin another pass.
    expect(capture.scheduledAutoSync).toBe(false);
  });

  // A per-chunk NON-systemic failure (a per-record MARK_FAILED inside an
  // otherwise-successful response, or a non-systemic 4xx) is `abortReason: null`:
  // it doesn't abort and must keep autoSync alive — the record is still pending
  // and the next pass retries. The systemic-blip (5xx/429) case now maps to
  // `'transient'`, covered by the test below.
  it("keeps autoSync alive after a per-chunk (non-systemic) mark-synced failure", async () => {
    const capture = await arrangeMarkSync({
      count: 1,
      autoSync: true,
      result: { outcomes: [MARK_FAILED], abortReason: null },
    });

    await import("#src/index.js");

    // Match text unique to the generic headline — 'still pending on the server'
    // alone also appears in the timeout headline, so it wouldn't catch a
    // failure wrongly routed through the timeout branch.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "written locally but still pending on the server",
      ),
    );
    expect(process.exitCode).toBe(1);
    // A non-aborting failure: the daemon must retry, so autoSync is preserved.
    expect(capture.scheduledAutoSync).toBe(true);
  });

  // The other side of the discriminant: a TIMEOUT abort must NOT stop the daemon
  // — the server may un-hang, so the next pass should retry. Guards against a
  // regression that treats any abort reason as a stop. The short outcomes array
  // (2 outcomes for 3 records) models the real abort leaving a trailing chunk
  // unsent.
  it("keeps autoSync alive on a timeout abort", async () => {
    const capture = await arrangeMarkSync({
      count: 3,
      autoSync: true,
      result: {
        outcomes: [MARK_SYNCED, MARK_TIMED_OUT],
        abortReason: "timeout",
      },
    });

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Timed out marking records synced"),
    );
    expect(process.exitCode).toBe(1);
    // A timeout can clear, so the daemon must retry next pass.
    expect(capture.scheduledAutoSync).toBe(true);
  });

  // A TRANSIENT systemic abort (a 429/5xx that stopped the run to back off) must
  // read differently from a scatter of per-record failures — some records were
  // never attempted — yet keep the daemon alive to retry. The short outcomes
  // array models the aborted run leaving a trailing chunk unsent.
  it("reports a transient abort as stopped-early and keeps autoSync alive", async () => {
    const capture = await arrangeMarkSync({
      count: 3,
      autoSync: true,
      result: {
        outcomes: [MARK_SYNCED, MARK_FAILED],
        abortReason: "transient",
      },
    });

    await import("#src/index.js");

    // uuid-1 failed plus uuid-2 never attempted = two pending, with the
    // stopped-early wording (not the generic per-record failure line).
    const headline = vi
      .mocked(mockSpinner.error)
      .mock.calls.map(([message]) => String(message))
      .find((message) =>
        message.includes("a systemic error stopped the run early"),
      );
    expect(headline).toBeDefined();
    expect(headline).toContain("2 record(s)");
    // A trailing chunk was unsent, so the "never attempted" clause appears.
    expect(headline).toContain("so some were never attempted");
    expect(process.exitCode).toBe(1);
    // A transient error can clear, so the daemon must retry next pass.
    expect(capture.scheduledAutoSync).toBe(true);
  });

  // The transient headline's "never attempted" clause is conditional: when the
  // abort lands on the LAST chunk (outcomes length == count, no unattempted tail),
  // it must NOT claim records were skipped — the same false-claim guard the
  // permanent branch has for its daemon clause.
  it("does not claim records were skipped on a transient abort with no unattempted tail", async () => {
    await arrangeMarkSync({
      count: 2,
      autoSync: true,
      result: {
        outcomes: [MARK_SYNCED, MARK_FAILED],
        abortReason: "transient",
      },
    });

    await import("#src/index.js");

    const headline = vi
      .mocked(mockSpinner.error)
      .mock.calls.map(([message]) => String(message))
      .find((message) =>
        message.includes("a systemic error stopped the run early"),
      );
    expect(headline).toBeDefined();
    // Only uuid-1 is pending, and it was attempted — no skipped tail to claim.
    expect(headline).toContain("1 record(s)");
    expect(headline).not.toContain("never attempted");
    expect(process.exitCode).toBe(1);
  });

  // A permanent mark-synced failure on a plain one-shot `markpost sync`
  // (autoDelete off, autoSync off) must NOT claim "auto-sync was stopped" — there
  // was no daemon. The headline still guides the user to fix the cause, but a
  // cron log must not read a false statement about what the tool did.
  it("does not claim auto-sync was stopped when it was never on", async () => {
    await arrangeMarkSync({
      count: 1,
      autoSync: false,
      result: { outcomes: [MARK_FAILED], abortReason: "permanent" },
    });

    await import("#src/index.js");

    const headline = vi
      .mocked(mockSpinner.error)
      .mock.calls.map(([message]) => String(message))
      .find((message) => message.includes("a permanent error"));
    expect(headline).toBeDefined();
    expect(headline).not.toContain("auto-sync was stopped");
    expect(process.exitCode).toBe(1);
  });

  // Guards index's `outcomes[index]` alignment when a permanent abort leaves a
  // trailing tail unattended. The bulk call is mocked to return a deliberately
  // short outcomes array (20 entries for 25 records) standing in for an abort —
  // chunk boundaries themselves live in tests/libs/records.test.ts — with uuid-13
  // failed inside it. index must count uuid-13 plus the five never-attempted
  // (uuid-20..24) as six pending, list uuid-13 (not a settled record like
  // uuid-0), report 19 marked, and stop the daemon. An off-by-one in the settle
  // filter would strand the wrong records.
  it("counts pending correctly and stops the daemon on a permanent abort", async () => {
    const outcomes: MarkSyncedOutcome[] = Array.from(
      { length: 20 },
      (_item, index) => (index === 13 ? MARK_FAILED : MARK_SYNCED),
    );
    const capture = await arrangeMarkSync({
      count: 25,
      autoSync: true,
      result: { outcomes, abortReason: "permanent" },
    });

    await import("#src/index.js");

    // uuid-13 failed plus the five never-attempted (uuid-20..24) = six pending.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to mark 6 record(s) synced"),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Marked 19 record(s) synced despite the above."),
    );
    // The failed record is listed pending; a settled record (uuid-0) is not —
    // proving the outcome/index alignment holds when the outcomes array is
    // truncated by an abort.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("! uuid-13 -> /mock/output/uuid-13.md"),
    );
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining("! uuid-0 -> /mock/output/uuid-0.md"),
    );
    expect(capture.scheduledAutoSync).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  // Tests 1 and 2 share the same arrange: two records where mockRecord's write
  // throws and the second (def-456) succeeds. Extracted per rule of three so
  // the two assertions read on their own. The write outcome is keyed off the
  // record (not call order) to match the other write tests in this file.
  const arrangeFailingFirstWrite = async (): Promise<void> => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation((record) => {
      if (record.uuid === "abc-123") {
        throw new Error("EACCES: permission denied");
      }

      return "/mock/output/title-2.md";
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
  };

  it("contains a per-record write failure: keeps writing the rest and deletes only the written ones", async () => {
    await arrangeFailingFirstWrite();
    const { deleteRecords } = await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");

    await import("#src/index.js");

    // Both records are attempted — the first throwing does not short-circuit
    // the second.
    expect(writeMarkdown).toHaveBeenCalledTimes(2);
    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    // The failed record is left on the server (excluded from the delete); only
    // the successfully-written one is deleted.
    expect(deleteRecords).toHaveBeenCalledWith(["def-456"]);
  });

  it("surfaces per-record write failures loudly and exits non-zero", async () => {
    await arrangeFailingFirstWrite();

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to write 1 record(s)"),
    );
    // The failing record's title, uuid, and error message are named so the
    // user knows exactly what didn't sync.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Test Title (abc-123): EACCES: permission denied",
      ),
    );
    // Non-zero exit so a cron run notices the partial failure.
    expect(process.exitCode).toBe(1);
  });

  it("refuses a record whose server filePath is unsafe, naming it, continuing with the rest, and exiting non-zero", async () => {
    const { FilePathViolationError } =
      await import("#src/libs/filePathSafety.js");
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation((record) => {
      if (record.uuid === "abc-123") {
        throw new FilePathViolationError(
          'Refusing to write: server file path "../x.md" is invalid (traversal).',
          "traversal",
        );
      }

      return "/mock/output/title-2.md";
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Test Title (abc-123): Refusing to write: server file path "../x.md" is invalid (traversal).',
      ),
    );
    expect(deleteRecords).toHaveBeenCalledWith(["def-456"]);
    expect(process.exitCode).toBe(1);
  });

  it("exits non-zero, shows an error (not a green checkmark), and issues no delete when every record fails to write", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(() => {
      throw new Error("EISDIR: illegal operation on a directory");
    });

    await import("#src/index.js");

    // A run that wrote nothing must not end the write phase on a success
    // checkmark; it reports an error instead.
    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("all 2 failed"),
    );
    expect(mockSpinner.success).not.toHaveBeenCalledWith(
      expect.stringContaining("Wrote"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to write 2 record(s)"),
    );
    // Nothing was written, so no delete request is issued.
    expect(mockSpinner.start).not.toHaveBeenCalledWith("Deleting records...");
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("sanitizes control characters in a failed record title before printing it", async () => {
    // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
    const escape = String.fromCharCode(0x1b);
    const evilRecord: Record = {
      uuid: "evil-1",
      title: `Bad${escape}[2JTitle`,
      content: "c",
      createdAt: "2024-01-05T00:00:00Z",
    };
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [evilRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    await import("#src/index.js");

    // The ESC is replaced with a space so it can't drive an ANSI clear/overwrite
    // sequence; the visible characters and the uuid survive intact.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Bad [2JTitle (evil-1)"),
    );
    const escapePrinted = vi
      .mocked(console.error)
      .mock.calls.some(
        ([arg]) => typeof arg === "string" && arg.includes(escape),
      );
    expect(escapePrinted).toBe(false);
  });

  it.each([
    ["DEL", "0x7f", 0x7f],
    ["C1 CSI", "0x9b", 0x9b],
    ["C1 OSC", "0x9d", 0x9d],
  ])(
    "strips the %s control character (%s) from a failed record title",
    async (_name, _hex, codePoint) => {
      const control = String.fromCharCode(codePoint);
      const evilRecord: Record = {
        uuid: "evil-2",
        title: `A${control}B`,
        content: "c",
        createdAt: "2024-01-06T00:00:00Z",
      };
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [evilRecord],
        partial: false,
      });
      vi.mocked(writeMarkdown).mockImplementation(() => {
        throw new Error("EACCES: permission denied");
      });

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("A B (evil-2)"),
      );
      const controlPrinted = vi
        .mocked(console.error)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(controlPrinted).toBe(false);
    },
  );

  it("reports a systemic output-directory failure once, not as a per-record failure list", async () => {
    const mockRecord2: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown, ensureOutputDirectory } =
      await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, mockRecord2],
      partial: false,
    });
    // A batch-wide precondition failure throws before the per-record loop.
    // `Once` so this throw can't leak into later tests (beforeEach's
    // clearAllMocks resets call history but not implementations).
    vi.mocked(ensureOutputDirectory).mockImplementationOnce(() => {
      throw new Error("Output directory is not set!");
    });

    await import("#src/index.js");

    // The systemic error routes through the outer catch and is reported once —
    // never per record, and no record is even attempted.
    expect(writeMarkdown).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining("Failed to write 2 record(s)"),
    );
    expect(mockSpinner.error).toHaveBeenCalledWith("Something went wrong!");
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("reports written, skipped, and failed records as three distinct outcomes", async () => {
    const recordSkipped: Record = {
      uuid: "skip-1",
      title: "Skip Me",
      content: "c",
      createdAt: "2024-01-03T00:00:00Z",
    };
    const recordFailed: Record = {
      uuid: "fail-1",
      title: "Fail Me",
      content: "c",
      createdAt: "2024-01-04T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, recordSkipped, recordFailed],
      partial: false,
    });
    // Written, skipped (null), failed (throw) — one of each, keyed off the
    // record so the outcome doesn't depend on call order.
    vi.mocked(writeMarkdown).mockImplementation((record) => {
      if (record.uuid === "skip-1") {
        return null;
      }

      if (record.uuid === "fail-1") {
        throw new Error("EACCES: permission denied");
      }

      return "/mock/output/test-title.md";
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    // Skipped and failed are counted separately, not lumped together — a
    // regression to `skipped = total - written` would report "Skipped 2" here.
    expect(mockSpinner.success).toHaveBeenCalledWith("Wrote 1 records!");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Skipped 1 record(s)"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to write 1 record(s)"),
    );
    // Only the written record is deleted; skipped and failed stay on the server.
    expect(deleteRecords).toHaveBeenCalledWith(["abc-123"]);
    expect(process.exitCode).toBe(1);
  });

  it("surfaces the message when a record write throws a non-Error value", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    // A thrown string (not an Error) must still render its text, never
    // "[object Object]" — exercises extractErrorMessage's String(error) branch.
    vi.mocked(writeMarkdown).mockImplementation(() => {
      throw "raw string failure";
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 0 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("raw string failure"),
    );
    expect(process.exitCode).toBe(1);
  });

  // A delete timeout (deleteRecords re-throws it) must land in the specific
  // "remain on the server" branch with a non-zero exit and log its reason,
  // not fall through to the generic outer catch that would hide the detail.
  it("reports a delete timeout with the specific consequence and its reason", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
    vi.mocked(deleteRecords).mockRejectedValue(
      new Error("Request to https://example.com/api/records timed out"),
    );

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith(
      expect.stringContaining("remain on the server"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("timed out"),
    );
    expect(process.exitCode).toBe(1);
  });

  // A settings timeout must degrade like any settings read failure — write
  // records, skip the auto-delete, warn — not abort the whole sync. Writing
  // was never the risky operation.
  it("degrades to writing records and skipping delete when settings times out", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockRejectedValue(
      new Error("Request to https://example.com/api/settings timed out"),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledWith(
      mockRecord,
      "suffix",
      expect.any(Map),
      true,
      expect.any(Map),
      expect.any(Set),
      undefined,
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Could not read settings"),
    );
    expect(deleteRecords).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  // Snapshots the writtenPaths map each writeMarkdown call receives (before it
  // writes), then records the path for the record — the same shape as the real
  // writeMarkdown's own tracking — so a later pass can observe what the shared
  // map carried forward. `writtenPaths` is optional in the signature, so guard.
  const captureWrittenPaths =
    (snapshots: Array<Map<string, WrittenRecordState>>) =>
    (
      record: Record,
      _conflictStrategy?: ConflictStrategy,
      _seenSlugs?: Map<string, string>,
      _includeFrontmatter?: boolean,
      writtenState?: Map<string, WrittenRecordState>,
    ): string | null => {
      const filePath = `/mock/output/${record.uuid}.md`;
      snapshots.push(new Map(writtenState));
      writtenState?.set(record.uuid, {
        path: filePath,
        outputDirectory: "/mock/output",
        contentHash: "hash",
        identity: { deviceId: 1n, inode: 1n },
      });
      return filePath;
    };

  it("records mark-synced files in the vault ledger for `records deletions`", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));

    await import("#src/index.js");

    expect(recordLedgerEntries).toHaveBeenCalledWith({
      "abc-123": {
        path: "/mock/output/abc-123.md",
        contentHash: "hash",
        root: "/resolved/vault",
      },
    });
  });

  it("still ledgers a file, without a root, when the vault root cannot be resolved", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
    const { resolveVaultRoot } = await import("#src/libs/vault-root.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_SYNCED));
    vi.mocked(resolveVaultRoot).mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });

    await import("#src/index.js");

    expect(recordLedgerEntries).toHaveBeenCalledWith({
      "abc-123": { path: "/mock/output/abc-123.md", contentHash: "hash" },
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Could not resolve the output directory"),
    );
  });

  it("does not ledger a record whose mark-synced failed", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_FAILED));

    await import("#src/index.js");

    expect(recordLedgerEntries).not.toHaveBeenCalled();
  });

  it("drops a record from the ledger when autoDelete deletes it", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { removeLedgerEntries } = await import("#src/libs/vault-ledger.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(removeLedgerEntries).toHaveBeenCalledWith(["abc-123"]);
  });

  it("never ledgers records the CLI deleted itself (autoDelete)", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { recordLedgerEntries } = await import("#src/libs/vault-ledger.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });

    await import("#src/index.js");

    expect(recordLedgerEntries).not.toHaveBeenCalled();
  });

  it("passes the same writtenPaths map instance to every autoSync pass", async () => {
    const passTwoRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord],
        partial: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        records: [passTwoRecord],
        partial: false,
      });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    expect(writeMarkdown).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = vi.mocked(writeMarkdown).mock.calls;
    // A per-pass map would be a fresh object and this identity check fails,
    // disabling the cross-pass reuse that stops duplicate accumulation.
    expect(firstCall[4]).toBeInstanceOf(Map);
    expect(secondCall[4]).toBe(firstCall[4]);
    // writtenPaths (uuid-keyed reuse) and seenSlugs (path-keyed ownership) must
    // be distinct instances — passing one map for both collapses both guards.
    expect(firstCall[4]).not.toBe(firstCall[2]);
  });

  it("forgets a record from the written-path map once it settles (deleted) so a later pass no longer carries it", async () => {
    const passTwoRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const snapshots: Array<Map<string, WrittenRecordState>> = [];
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord],
        partial: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        records: [passTwoRecord],
        partial: false,
      });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths(snapshots));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Pass one wrote abc-123, then its delete succeeded, so the map handed to
    // pass two no longer carries it — the "settled" half of the split.
    expect(snapshots[1].has("abc-123")).toBe(false);
  });

  it("keeps an unsettled record in the written-path map so a later pass reuses its file", async () => {
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const snapshots: Array<Map<string, WrittenRecordState>> = [];
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    // The mark-synced step fails both passes, so the record stays pending and is
    // re-fetched — exactly the case that used to drop a suffixed duplicate.
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(markRecordsSynced).mockImplementation(markResultAll(MARK_FAILED));
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths(snapshots));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Pass one wrote abc-123 and its mark-synced failed (unsettled), so pass two
    // still sees its path in the shared map and reuses the file.
    expect(snapshots[1].get("abc-123")?.path).toBe("/mock/output/abc-123.md");
    // The reused record must still flow through to the settle step each pass —
    // reuse that dropped it from writtenRecords would never converge.
    expect(markRecordsSynced).toHaveBeenCalledTimes(2);
    expect(markRecordsSynced).toHaveBeenNthCalledWith(1, [
      { uuid: "abc-123", filePath: "/mock/output/abc-123.md" },
    ]);
    expect(markRecordsSynced).toHaveBeenNthCalledWith(2, [
      { uuid: "abc-123", filePath: "/mock/output/abc-123.md" },
    ]);
  });

  it("forgets only the mark-synced record that succeeded, keeping the failed one for reuse", async () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, markRecordsSynced } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const snapshots: Array<Map<string, WrittenRecordState>> = [];
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    // Both records are fetched again next pass; only def-456's mark fails, so it
    // must stay in the map while abc-123 is forgotten — pins the index alignment
    // between the settled and failed filters over the bulk response.
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord, secondRecord],
      partial: false,
    });
    vi.mocked(markRecordsSynced).mockImplementation(
      markResultBy((uuid) => (uuid === "abc-123" ? MARK_SYNCED : MARK_FAILED)),
    );
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths(snapshots));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Snapshots 0/1 are pass one (both records fresh, map empty). Snapshots 2/3
    // are pass two: abc-123 settled (forgotten), def-456 unsettled (retained).
    expect(snapshots[2].has("abc-123")).toBe(false);
    expect(snapshots[2].get("def-456")?.path).toBe("/mock/output/def-456.md");
  });

  // A bare delete count can't say which uuids survived whenever it isn't an
  // exact match, whether short (some really are still pending) or an
  // impossible over-count (the response can't be trusted) — either way no
  // path may be forgotten, or a still-pending record would drop a suffixed
  // duplicate next pass.
  it.each([
    { deleted: 1, scenario: "settles fewer records than were written" },
    { deleted: 3, scenario: "exceeds what was requested" },
  ])(
    "retains all written paths when the delete count $scenario",
    async ({ deleted }) => {
      const secondRecord: Record = {
        uuid: "def-456",
        title: "Title 2",
        content: "Two",
        createdAt: "2024-01-02T00:00:00Z",
      };
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      const snapshots: Array<Map<string, WrittenRecordState>> = [];
      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(
        mockSettings({ autoDelete: true }),
      );
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      });
      vi.mocked(deleteRecords).mockResolvedValue({
        meta: { deleted },
        permanentlyFailed: false,
      });
      vi.mocked(writeMarkdown).mockImplementation(
        captureWrittenPaths(snapshots),
      );
      vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
        async (runSync) => {
          await runSync();
          await runSync();
        },
      );

      await import("#src/index.js");

      // Pass two (snapshot index 2) still carries both uuids.
      expect(snapshots[2].has("abc-123")).toBe(true);
      expect(snapshots[2].has("def-456")).toBe(true);
      // Both uuids are still reported pending on pass two's fetch, so neither
      // has genuinely settled — the sticky exit code from pass one's ambiguous
      // delete must NOT be downgraded just because pass two itself ran clean
      // (issue #221: a clean pass alone is not enough evidence).
      expect(process.exitCode).toBe(1);
    },
  );

  // Issue #221: once a pass sets process.exitCode = 1 (here, pass one's
  // ambiguous delete count leaves both uuids tracked as unsettled), nothing
  // used to reset it even after the condition that caused it had genuinely
  // resolved. A later fetch that no longer reports a tracked uuid as pending
  // is the server's own confirmation it settled — the narrow signal this fix
  // relies on to downgrade the sticky failure.
  it("resets the sticky exit code once every previously-unsettled uuid drops out of a later, complete fetch", async () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    // Pass one: both records fetched and written; the delete count (1 of 2) is
    // ambiguous, so both uuids stay tracked as unsettled and the run fails.
    // Pass two: a complete fetch reports neither uuid pending anymore — both
    // genuinely settled since (the delete actually went through, or the
    // records left `pending` some other way) — and nothing else fails.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      })
      .mockResolvedValueOnce({ ok: true, records: [], partial: false });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths([]));
    let exitCodeAfterPassOne: typeof process.exitCode;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        exitCodeAfterPassOne = process.exitCode;
        await runSync();
      },
    );

    await import("#src/index.js");

    expect(mockSpinner.success).toHaveBeenCalledWith(
      "No new records, exiting...",
    );
    expect(deleteRecords).toHaveBeenCalledTimes(1);
    // Pins that pass two actually downgraded a real 1, not that it was never
    // set in the first place.
    expect(exitCodeAfterPassOne).toBe(1);
    expect(process.exitCode).toBe(0);
  });

  // Reconciliation must be selective, per uuid — not "any drift clears
  // everything." A later fetch that still reports one previously-unsettled
  // uuid pending (it genuinely didn't settle) must leave that uuid tracked
  // even while a sibling uuid that really did drop out gets forgotten.
  it("forgets only the previously-unsettled uuid that drops out of a later fetch, keeping a sibling that is still reported pending", async () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const snapshots: Array<Map<string, WrittenRecordState>> = [];
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    // Pass one: both records written; an ambiguous delete (1 of 2) leaves both
    // tracked. Pass two: a complete fetch reports only def-456 still pending —
    // abc-123 genuinely settled, def-456 didn't.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        records: [secondRecord],
        partial: false,
      });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths(snapshots));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Snapshot 2 is pass two's only write (def-456), taken right after
    // reconciliation and before this pass's own delete. abc-123 is already
    // gone (it dropped out of the fetch); def-456 is still there (the fetch
    // still reports it pending, so reconciliation must not have touched it).
    expect(snapshots[2].has("abc-123")).toBe(false);
    expect(snapshots[2].get("def-456")?.path).toBe("/mock/output/def-456.md");
  });

  // Pins the "restore" branch specifically: a pass that is itself clean (no
  // fresh failure) but still carries a genuinely-unresolved uuid — here, one
  // deferred from the delete step entirely because its server revision was
  // dropped for an unreconciled local edit (issue #110) — must have the prior
  // sticky failure restored, not left cleared by the temporary reset at the
  // top of the pass.
  it("restores the sticky exit code when a previously-unsettled uuid is deferred (neither settled nor dropped from the fetch) on an otherwise clean pass", async () => {
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    // Pass one: an ambiguous delete (0 of 1) leaves abc-123 tracked and fails
    // the run. Pass two fetches the same still-pending record again (so
    // reconciliation must not touch it), but this time it's deferred from the
    // delete step — held back, not attempted, not a failure in its own right.
    vi.mocked(fetchAllRecords).mockResolvedValue({
      ok: true,
      records: [mockRecord],
      partial: false,
    });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 0 },
      permanentlyFailed: false,
    });
    // Mirrors captureWrittenPaths (the file is genuinely written either way),
    // plus optionally marking the record dropped for pass two.
    const writeAndTrack = (
      record: Record,
      state: Map<string, WrittenRecordState> | undefined,
      dropped: Set<string> | undefined,
    ): string => {
      const filePath = `/mock/output/${record.uuid}.md`;
      state?.set(record.uuid, {
        path: filePath,
        outputDirectory: "/mock/output",
        contentHash: "hash",
        identity: { deviceId: 1n, inode: 1n },
      });
      dropped?.add(record.uuid);
      return filePath;
    };
    vi.mocked(writeMarkdown)
      .mockImplementationOnce((record, _strategy, _seen, _frontmatter, state) =>
        writeAndTrack(record, state, undefined),
      )
      .mockImplementationOnce(
        (record, _strategy, _seen, _frontmatter, state, dropped) =>
          writeAndTrack(record, state, dropped),
      );
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Pass two never attempted a delete at all — the record was deferred, so
    // deleteRecords is only called once (pass one's ambiguous attempt).
    expect(deleteRecords).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  // The reconciliation isn't limited to the delete/mark-synced ambiguity: any
  // failure that never tracked a uuid as unsettled (nothing was fetched to
  // write) also clears once a later pass genuinely re-proves the operation
  // works — here, a fetch failure (e.g. an expired token since refreshed).
  // The written-state map was already empty going in, so there's nothing left
  // to reconcile except the exit code itself.
  it("resets the sticky exit code once a later pass cleanly re-proves a fetch that previously failed outright", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    // Pass one: the fetch fails outright (nothing written, nothing tracked).
    // Pass two: the same fetch succeeds cleanly with no pending records.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, records: [], partial: false });
    let exitCodeAfterPassOne: typeof process.exitCode;
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        exitCodeAfterPassOne = process.exitCode;
        await runSync();
      },
    );

    await import("#src/index.js");

    // Pins that pass two actually downgraded a real 1, not that it was never
    // set in the first place.
    expect(exitCodeAfterPassOne).toBe(1);
    expect(process.exitCode).toBe(0);
  });

  // If a later pass throws instead of running cleanly, the sticky failure it
  // inherited must never be silently cleared — a crash is the opposite of
  // genuine resolution, even though the temporary clear at the top of the
  // pass means process.exitCode briefly reads as unset while it runs.
  it("does not reset the sticky exit code when a later pass throws", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(mockSettings());
    // Pass one: the fetch fails outright. Pass two: an unexpected error (not
    // a classified API failure) throws from inside the try block.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({ ok: false })
      .mockRejectedValueOnce(new Error("unexpected"));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    expect(mockSpinner.error).toHaveBeenCalledWith("Something went wrong!");
    expect(process.exitCode).toBe(1);
  });

  // The restore check must only count uuids that were ALREADY tracked before
  // this pass started, never ones this same pass adds — otherwise a brand-new
  // deferred record (issue #110; not a failure) would be mistaken for a
  // leftover from a completely unrelated earlier failure, and the earlier
  // failure would never get to clear even after it genuinely resolved.
  it("resets the sticky exit code from an earlier fetch failure even when this pass defers a brand-new, unrelated record", async () => {
    const { fetchAllRecords } = await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: false }),
    );
    // Pass one: the fetch fails outright — nothing written, nothing tracked.
    // Pass two: the fetch succeeds (the earlier failure genuinely resolved),
    // but writes a brand-new record whose server revision was dropped for an
    // unreconciled local edit, so it's deferred — tracked in the written-state
    // map for the first time this pass, unrelated to pass one's failure.
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
    vi.mocked(writeMarkdown).mockImplementation(
      (record, _strategy, _seen, _frontmatter, state, dropped) => {
        const filePath = `/mock/output/${record.uuid}.md`;
        state?.set(record.uuid, {
          path: filePath,
          outputDirectory: "/mock/output",
          contentHash: "hash",
          identity: { deviceId: 1n, inode: 1n },
        });
        dropped?.add(record.uuid);
        return filePath;
      },
    );
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    expect(process.exitCode).toBe(0);
  });

  // A mid-pagination failure means the fetch is incomplete — a genuinely
  // still-pending uuid could simply live on the unfetched page, so its
  // disappearance from THIS pass's (partial) list proves nothing. The sticky
  // exit code must stay put even though nothing else about this pass failed.
  it("does not drop previously-unsettled uuids from the written-state map on a partial fetch that omits them", async () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Two",
      createdAt: "2024-01-02T00:00:00Z",
    };
    const thirdRecord: Record = {
      uuid: "ghi-789",
      title: "Title 3",
      content: "Three",
      createdAt: "2024-01-03T00:00:00Z",
    };
    const { fetchAllRecords, deleteRecords } =
      await import("#src/libs/records.js");
    const { writeMarkdown } = await import("#src/libs/markdown.js");
    const { fetchSettings } = await import("#src/libs/settings.js");
    const { runSyncWithAutoSchedule } = await import("#src/libs/scheduler.js");
    const { default: yoctoSpinner } = await import("yocto-spinner");

    const snapshots: Array<Map<string, WrittenRecordState>> = [];
    vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
    vi.mocked(fetchSettings).mockResolvedValue(
      mockSettings({ autoDelete: true }),
    );
    vi.mocked(fetchAllRecords)
      .mockResolvedValueOnce({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      })
      // Pass two: a different record on this (incomplete) page — `partial:
      // true` means a later page failed, so abc-123/def-456's absence here is
      // not trustworthy evidence they settled. A third record still fetches
      // and writes so writeMarkdown fires and the map can be observed.
      .mockResolvedValueOnce({
        ok: true,
        records: [thirdRecord],
        partial: true,
      });
    vi.mocked(deleteRecords).mockResolvedValue({
      meta: { deleted: 1 },
      permanentlyFailed: false,
    });
    vi.mocked(writeMarkdown).mockImplementation(captureWrittenPaths(snapshots));
    vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
      async (runSync) => {
        await runSync();
        await runSync();
      },
    );

    await import("#src/index.js");

    // Pass one wrote abc-123 and def-456 (snapshots 0 and 1); pass two writes
    // ghi-789 (snapshot 2). If the partial guard were missing, reconciliation
    // would have already dropped abc-123/def-456 by the time pass two's
    // writeMarkdown call is snapshotted, since neither appears in its
    // (incomplete) fetch.
    expect(snapshots[2].has("abc-123")).toBe(true);
    expect(snapshots[2].has("def-456")).toBe(true);
    // The sticky failure from pass one's ambiguous delete must also still
    // stand — nothing about pass two (itself an incomplete fetch) resolves it.
    expect(process.exitCode).toBe(1);
  });

  describe("sync --dry-run", () => {
    const secondRecord: Record = {
      uuid: "def-456",
      title: "Title 2",
      content: "Content 2",
      createdAt: "2024-01-02T00:00:00Z",
    };

    // Arranges a two-record dry run: fetch succeeds and the write preview
    // reports both records landing on fresh paths.
    const arrangeDryRun = async (
      settingsOverrides: Partial<UserSettings> = {},
    ) => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { buildWritePreview } = await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(
        mockSettings(settingsOverrides),
      );
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      });
      vi.mocked(buildWritePreview).mockReturnValue([
        {
          record: mockRecord,
          path: "/mock/output/test-title.md",
          action: "write",
        },
        {
          record: secondRecord,
          path: "/mock/output/title-2.md",
          action: "write",
        },
      ]);
    };

    it("writes nothing, deletes nothing, and marks nothing under --dry-run", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      const { fetchAllRecords, deleteRecords, markRecordsSynced } =
        await import("#src/libs/records.js");
      const { writeMarkdown, ensureOutputDirectory, buildWritePreview } =
        await import("#src/libs/markdown.js");
      await arrangeDryRun();

      await import("#src/index.js");

      // The fetch (a read) still runs — the preview needs the real record set.
      expect(fetchAllRecords).toHaveBeenCalledWith({ status: "pending" });
      expect(buildWritePreview).toHaveBeenCalledWith(
        [mockRecord, secondRecord],
        "suffix",
        new Map(),
      );
      // Every mutation path must be short-circuited.
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(ensureOutputDirectory).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(markRecordsSynced).not.toHaveBeenCalled();
      expect(mockSpinner.start).not.toHaveBeenCalledWith("Writing records...");
      expect(mockSpinner.start).not.toHaveBeenCalledWith("Deleting records...");
      // A successful preview exits 0.
      expect(process.exitCode).toBeUndefined();
    });

    it("reports records with an unsafe server filePath as refused under --dry-run and exits non-zero", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      const { buildWritePreview } = await import("#src/libs/markdown.js");
      await arrangeDryRun({ autoDelete: true });
      vi.mocked(buildWritePreview).mockReturnValue([
        {
          record: mockRecord,
          path: "../x.md",
          action: "refuse",
          reason:
            'Refusing to write: server file path "../x.md" is invalid (traversal).',
        },
        {
          record: secondRecord,
          path: "/mock/output/title-2.md",
          action: "write",
        },
      ]);

      await import("#src/index.js");

      const logged = vi
        .mocked(console.log)
        .mock.calls.map((call) => String(call[0]))
        .join("\n");
      expect(logged).toContain("Would refuse 1 record(s)");
      expect(logged).toContain(
        'Test Title (abc-123): Refusing to write: server file path "../x.md" is invalid (traversal).',
      );
      expect(logged).toContain("Would write 1 record(s)");
      // The refused record stays on the server: only the written one is listed
      // for deletion.
      expect(logged).toContain("Would delete 1 record(s)");
      expect(logged).toContain("! def-456");
      expect(logged).not.toContain("! abc-123");
      expect(process.exitCode).toBe(1);
    });

    it("lists the intended writes and the server-side deletes under --dry-run", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      await arrangeDryRun({ autoDelete: true });

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Dry run — previewing 2 record(s)"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would write 2 record(s):"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("/mock/output/test-title.md (write)"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("/mock/output/title-2.md (write)"),
      );
      // autoDelete on → the server plan is a delete, listing each record.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would delete 2 record(s) from the server:"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("abc-123 (Test Title)"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("def-456 (Title 2)"),
      );
    });

    it("previews a mark-synced (not a delete) when autoDelete is off", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      await arrangeDryRun({ autoDelete: false });

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would mark 2 record(s) synced on the server:"),
      );
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("Would delete"),
      );
    });

    it("excludes skipped records from the server-side plan under --dry-run", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { buildWritePreview } = await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(
        mockSettings({ autoDelete: true, conflictStrategy: "skip" }),
      );
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord, secondRecord],
        partial: false,
      });
      vi.mocked(buildWritePreview).mockReturnValue([
        {
          record: mockRecord,
          path: "/mock/output/test-title.md",
          action: "write",
        },
        {
          record: secondRecord,
          path: "/mock/output/title-2.md",
          action: "skip",
        },
      ]);

      await import("#src/index.js");

      // Only the one non-skipped record is written and (would be) deleted.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would write 1 record(s):"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would skip 1 record(s)"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Would delete 1 record(s) from the server:"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("abc-123 (Test Title)"),
      );
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("def-456 (Title 2)"),
      );
    });

    it("mutates nothing on the server preview when settings cannot be read", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { buildWritePreview } = await import("#src/libs/markdown.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue({ ok: false });
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
      vi.mocked(buildWritePreview).mockReturnValue([
        {
          record: mockRecord,
          path: "/mock/output/test-title.md",
          action: "write",
        },
      ]);

      await import("#src/index.js");

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Settings unreadable"),
      );
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("Would delete"),
      );
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("Would mark"),
      );
    });

    // Sets process.argv (so call it before importing the CLI) and returns a
    // getter for what the pass reported back, i.e. whether the scheduler would
    // re-run it.
    const captureScheduledAutoSync = async (argv: string[]) => {
      process.argv = ["node", "index.js", ...argv];
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      let scheduledAutoSync: boolean | undefined;
      vi.mocked(runSyncWithAutoSchedule).mockImplementationOnce(
        async (runSync) => {
          scheduledAutoSync = await runSync();
        },
      );

      return () => scheduledAutoSync;
    };

    it("previews once and never self-schedules, even with autoSync on", async () => {
      const getScheduledAutoSync = await captureScheduledAutoSync([
        "sync",
        "--dry-run",
      ]);
      await arrangeDryRun({ autoSync: true });

      await import("#src/index.js");

      // A dry run reports back `false` so the scheduler won't loop a preview.
      expect(getScheduledAutoSync()).toBe(false);
    });

    it("reports an empty queue and does not reschedule the dry run", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const getScheduledAutoSync = await captureScheduledAutoSync([
        "sync",
        "--dry-run",
      ]);
      await arrangeDryRun({ autoSync: true });
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });

      await import("#src/index.js");

      expect(mockSpinner.success).toHaveBeenCalledWith(
        "No new records, exiting...",
      );
      expect(getScheduledAutoSync()).toBe(false);
    });

    it.each<[string, FetchAllRecordsResult]>([
      ["a fetch failure", { ok: false }],
      ["an empty partial fetch", { ok: true, records: [], partial: true }],
    ])(
      "fails loud and does not reschedule the dry run after %s, even with autoSync on",
      async (_label, fetchResult) => {
        const { fetchAllRecords } = await import("#src/libs/records.js");
        const getScheduledAutoSync = await captureScheduledAutoSync([
          "sync",
          "--dry-run",
        ]);
        await arrangeDryRun({ autoSync: true });
        vi.mocked(fetchAllRecords).mockResolvedValue(fetchResult);

        await import("#src/index.js");

        expect(process.exitCode).toBe(1);
        expect(getScheduledAutoSync()).toBe(false);
      },
    );

    it("still reschedules a non-dry-run pass with an empty queue when autoSync is on", async () => {
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const getScheduledAutoSync = await captureScheduledAutoSync(["sync"]);
      // arrangeDryRun is shared setup (fetch/settings mocks); only argv decides
      // whether this pass is a dry run.
      await arrangeDryRun({ autoSync: true });
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [],
        partial: false,
      });

      await import("#src/index.js");

      expect(getScheduledAutoSync()).toBe(true);
    });

    it("still rejects an unexpected argument alongside --dry-run", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run", "oops"];
      const { fetchAllRecords } = await import("#src/libs/records.js");

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Unexpected arguments: oops"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
    });
  });

  describe("sync lock", () => {
    const arrangeSync = async () => {
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      vi.mocked(fetchSettings).mockResolvedValue(mockSettings({}));
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
      vi.mocked(deleteRecords).mockResolvedValue({
        meta: { deleted: 1 },
        permanentlyFailed: false,
      });

      return { fetchAllRecords, writeMarkdown, deleteRecords };
    };

    it("exits non-zero without fetching or writing when another sync holds the lock", async () => {
      process.argv = ["node", "index.js", "sync"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      const { fetchAllRecords, writeMarkdown, deleteRecords } =
        await arrangeSync();
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: false,
        path: "/markpost-test-config/sync.lock",
        holder: { pid: 4242, startedAt: "2026-12-13T10:00:00.000Z" },
      });

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Another sync is running (process 4242"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    });

    it.each([["sync"], ["sync", "--once"]])(
      "takes the lock for `%s` and releases it afterwards",
      async (...args) => {
        process.argv = ["node", "index.js", ...args];
        const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
        const release = vi.fn();
        vi.mocked(acquireSyncLock).mockReturnValueOnce({
          acquired: true,
          lock: {
            path: "/markpost-test-config/sync.lock",
            confirmHeld: () => true,
            release,
          },
        });
        await arrangeSync();

        await import("#src/index.js");

        expect(acquireSyncLock).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalled();
      },
    );

    it("exits non-zero and syncs nothing when the lock cannot be created", async () => {
      process.argv = ["node", "index.js", "sync"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      const { fetchAllRecords } = await arrangeSync();
      vi.mocked(acquireSyncLock).mockImplementationOnce(() => {
        throw new Error("EROFS: read-only file system");
      });

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Could not take the sync lock: EROFS"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
    });

    it("sanitizes the lock holder's details before printing them", async () => {
      process.argv = ["node", "index.js", "sync"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      await arrangeSync();
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: false,
        path: "/markpost-test-config/sync.lock",
        holder: { pid: 1, startedAt: "\u001B[2Jcleared" },
      });

      await import("#src/index.js");

      const printed = vi
        .mocked(console.error)
        .mock.calls.map((call) => String(call[0]))
        .join("\n");
      expect(printed).toContain("Another sync is running");
      expect(printed).not.toContain("\u001B[2J");
    });

    it("starts no pass when another process took the lock over", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: true,
        lock: {
          path: "/markpost-test-config/sync.lock",
          confirmHeld: () => false,
          release: vi.fn(),
        },
      });
      const { fetchAllRecords, writeMarkdown, deleteRecords } =
        await arrangeSync();

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("took over the sync lock"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    });

    it("stops cleanly when confirming the lock throws an I/O error", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: true,
        lock: {
          path: "/markpost-test-config/sync.lock",
          confirmHeld: () => {
            throw new Error("EBUSY: resource busy");
          },
          release: vi.fn(),
        },
      });
      const { fetchAllRecords, writeMarkdown, deleteRecords } =
        await arrangeSync();

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Could not confirm the sync lock: EBUSY"),
      );
      expect(console.error).not.toHaveBeenCalledWith(
        expect.stringContaining("took over the sync lock"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    });

    it("stops before writing when the lock is taken over during the fetch", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      // Held when the pass starts, gone by the time it is about to write.
      const confirmHeld = vi
        .fn()
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: true,
        lock: {
          path: "/markpost-test-config/sync.lock",
          confirmHeld,
          release: vi.fn(),
        },
      });
      const { fetchAllRecords, writeMarkdown, deleteRecords } =
        await arrangeSync();

      await import("#src/index.js");

      expect(fetchAllRecords).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
    });

    it.each([
      [["sync"], false],
      [["sync", "--dry-run"], true],
    ])(
      "leaves signals to the spinner only when no shutdown handler is installed (%j)",
      async (args, spinnerHandlesSignals) => {
        process.argv = ["node", "index.js", ...args];
        const { default: yoctoSpinner } = await import("yocto-spinner");
        const { buildWritePreview } = await import("#src/libs/markdown.js");
        await arrangeSync();
        vi.mocked(buildWritePreview).mockReturnValue([]);

        await import("#src/index.js");

        expect(yoctoSpinner).toHaveBeenCalledWith(
          expect.objectContaining({ handleSignals: spinnerHandlesSignals }),
        );
      },
    );

    it("neither takes nor checks the lock under --dry-run", async () => {
      process.argv = ["node", "index.js", "sync", "--dry-run"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      const { buildWritePreview } = await import("#src/libs/markdown.js");
      await arrangeSync();
      vi.mocked(buildWritePreview).mockReturnValue([]);

      await import("#src/index.js");

      expect(acquireSyncLock).not.toHaveBeenCalled();
    });

    it("releases the lock when the pass fails", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { acquireSyncLock } = await import("#src/libs/sync-lock.js");
      const release = vi.fn();
      vi.mocked(acquireSyncLock).mockReturnValueOnce({
        acquired: true,
        lock: {
          path: "/markpost-test-config/sync.lock",
          confirmHeld: () => true,
          release,
        },
      });
      const { fetchAllRecords } = await arrangeSync();
      vi.mocked(fetchAllRecords).mockRejectedValue(new Error("boom"));

      await import("#src/index.js");

      expect(process.exitCode).toBe(1);
      expect(release).toHaveBeenCalled();
    });
  });

  describe("sync --once", () => {
    const arrangeOnce = async (autoSync: boolean) => {
      const { fetchAllRecords, deleteRecords } =
        await import("#src/libs/records.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      vi.mocked(fetchSettings).mockResolvedValue(mockSettings({ autoSync }));
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
      vi.mocked(deleteRecords).mockResolvedValue({
        meta: { deleted: 1 },
        permanentlyFailed: false,
      });
    };

    it.each([true, false])(
      "runs one pass without the scheduler when autoSync is %s",
      async (autoSync) => {
        process.argv = ["node", "index.js", "sync", "--once"];
        const { fetchAllRecords, deleteRecords } =
          await import("#src/libs/records.js");
        const { writeMarkdown } = await import("#src/libs/markdown.js");
        const { runSyncWithAutoSchedule } =
          await import("#src/libs/scheduler.js");
        await arrangeOnce(autoSync);

        await import("#src/index.js");

        expect(fetchAllRecords).toHaveBeenCalledTimes(1);
        expect(writeMarkdown).toHaveBeenCalledTimes(1);
        expect(deleteRecords).toHaveBeenCalledWith([mockRecord.uuid]);
        expect(runSyncWithAutoSchedule).not.toHaveBeenCalled();
        expect(process.exitCode).toBeUndefined();
      },
    );

    it("still goes through the scheduler without --once", async () => {
      process.argv = ["node", "index.js", "sync"];
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      await arrangeOnce(true);

      await import("#src/index.js");

      expect(runSyncWithAutoSchedule).toHaveBeenCalledTimes(1);
    });

    it("combines with --dry-run and writes nothing", async () => {
      process.argv = ["node", "index.js", "sync", "--once", "--dry-run"];
      const { deleteRecords, markRecordsSynced } =
        await import("#src/libs/records.js");
      const { writeMarkdown, buildWritePreview } =
        await import("#src/libs/markdown.js");
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      await arrangeOnce(true);
      vi.mocked(buildWritePreview).mockReturnValue([
        {
          record: mockRecord,
          path: "/mock/output/test-title.md",
          action: "write",
        },
      ]);

      await import("#src/index.js");

      expect(buildWritePreview).toHaveBeenCalled();
      expect(writeMarkdown).not.toHaveBeenCalled();
      expect(deleteRecords).not.toHaveBeenCalled();
      expect(markRecordsSynced).not.toHaveBeenCalled();
      expect(runSyncWithAutoSchedule).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it("exits non-zero after a failed pass and does not schedule another", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { fetchAllRecords } = await import("#src/libs/records.js");
      const { runSyncWithAutoSchedule } =
        await import("#src/libs/scheduler.js");
      await arrangeOnce(true);
      vi.mocked(fetchAllRecords).mockResolvedValue({ ok: false });

      await import("#src/index.js");

      expect(process.exitCode).toBe(1);
      expect(runSyncWithAutoSchedule).not.toHaveBeenCalled();
    });

    it("exits non-zero on a partly failed pass (mark-synced) without claiming auto-sync was stopped", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { markRecordsSynced } = await import("#src/libs/records.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      await arrangeOnce(true);
      vi.mocked(fetchSettings).mockResolvedValue(
        mockSettings({ autoSync: true, autoDelete: false }),
      );
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      vi.mocked(markRecordsSynced).mockResolvedValue({
        outcomes: [MARK_FAILED],
        abortReason: "permanent",
      });

      await import("#src/index.js");

      expect(process.exitCode).toBe(1);
      expect(mockSpinner.error).toHaveBeenCalled();
      expect(mockSpinner.error).not.toHaveBeenCalledWith(
        expect.stringContaining("auto-sync was stopped"),
      );
    });

    it("exits non-zero on a partly failed pass (delete) without claiming auto-sync was stopped", async () => {
      process.argv = ["node", "index.js", "sync", "--once"];
      const { deleteRecords } = await import("#src/libs/records.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      await arrangeOnce(true);
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      vi.mocked(deleteRecords).mockResolvedValue({
        meta: null,
        permanentlyFailed: true,
      });

      await import("#src/index.js");

      expect(process.exitCode).toBe(1);
      expect(mockSpinner.error).toHaveBeenCalled();
      expect(mockSpinner.error).not.toHaveBeenCalledWith(
        expect.stringContaining("auto-sync was stopped"),
      );
    });

    it("rejects unexpected arguments alongside --once", async () => {
      process.argv = ["node", "index.js", "sync", "--once", "oops"];
      const { fetchAllRecords } = await import("#src/libs/records.js");

      await import("#src/index.js");

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Unexpected arguments: oops"),
      );
      expect(process.exitCode).toBe(1);
      expect(fetchAllRecords).not.toHaveBeenCalled();
    });
  });
  // Invite-only alpha: a 401/403 most likely means the user has no invited
  // account. The mocked `records` command hits the real `assertApiSuccess`
  // seam and reports through the real `failWithMessage`, the same path every
  // command takes, so this exercises the whole flow in both output modes.
  describe("invite-only alpha auth failure notice", () => {
    const failRecordsWithStatus = async (status: number) => {
      const { runRecordsCommand } = await import("#src/commands/records.js");
      const { assertApiSuccess, describeApiError } =
        await import("#src/libs/api.js");
      const { failWithMessage } = await import("#src/libs/errors.js");
      const { hasJsonFlag } = await import("#src/libs/output.js");

      vi.mocked(runRecordsCommand).mockImplementation(async (args) => {
        try {
          assertApiSuccess(new Response(null, { status }), {});
        } catch (error) {
          failWithMessage(describeApiError(error), hasJsonFlag(args));
        }
      });
    };

    const stderrLines = (): string[] =>
      vi.mocked(console.error).mock.calls.map(([line]) => String(line));

    it.each([401, 403])(
      "prints the waitlist notice after a %i in human output",
      async (status) => {
        process.argv = [...originalArgv.slice(0, 2), "records", "list"];
        await failRecordsWithStatus(status);
        const { AUTH_FAILURE_NOTICE } = await import("#src/libs/alpha.js");

        await import("#src/index.js");

        expect(stderrLines()).toContain(AUTH_FAILURE_NOTICE);
        expect(stderrLines().at(-1)).toBe(AUTH_FAILURE_NOTICE);
        expect(process.exitCode).toBe(1);
      },
    );

    it.each([401, 403])(
      "appends the waitlist sentence to the fetch_failed message after a %i in --json mode",
      async (status) => {
        process.argv = [
          ...originalArgv.slice(0, 2),
          "records",
          "list",
          "--json",
        ];
        await failRecordsWithStatus(status);
        const { AUTH_FAILURE_NOTICE, WAITLIST_SENTENCE } =
          await import("#src/libs/alpha.js");

        await import("#src/index.js");

        const lines = stderrLines();
        expect(lines).toHaveLength(1);
        expect(lines).not.toContain(AUTH_FAILURE_NOTICE);
        const parsed = JSON.parse(lines[0]);
        expect(parsed.error).toBe("fetch_failed");
        expect(parsed.message.endsWith(` ${WAITLIST_SENTENCE}`)).toBe(true);
      },
    );

    it("says nothing about the waitlist after a 500 in --json mode", async () => {
      process.argv = [...originalArgv.slice(0, 2), "records", "list", "--json"];
      await failRecordsWithStatus(500);
      const { WAITLIST_URL } = await import("#src/libs/alpha.js");

      await import("#src/index.js");

      const lines = stderrLines();
      expect(JSON.parse(lines[0]).error).toBe("fetch_failed");
      expect(lines.some((line) => line.includes(WAITLIST_URL))).toBe(false);
    });

    it("says nothing about the waitlist after a 500 in human output", async () => {
      process.argv = [...originalArgv.slice(0, 2), "records", "list"];
      await failRecordsWithStatus(500);
      const { WAITLIST_URL } = await import("#src/libs/alpha.js");

      await import("#src/index.js");

      expect(stderrLines().some((line) => line.includes(WAITLIST_URL))).toBe(
        false,
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe("written-files ledger passed to the write", () => {
    const heldEntry = { path: "test-title.md", contentHash: "hash" };

    const runOverwriteSync = async ({
      outcome = MARK_SYNCED,
      beforeRun = () => {},
    }: {
      outcome?: MarkSyncedOutcome;
      beforeRun?: () => void;
    } = {}): Promise<void> => {
      const { fetchAllRecords, markRecordsSynced } =
        await import("#src/libs/records.js");
      const { fetchSettings } = await import("#src/libs/settings.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { default: yoctoSpinner } = await import("yocto-spinner");

      vi.mocked(yoctoSpinner).mockReturnValue(mockSpinner);
      vi.mocked(fetchSettings).mockResolvedValue(
        mockSettings({ conflictStrategy: "overwrite", autoDelete: false }),
      );
      vi.mocked(fetchAllRecords).mockResolvedValue({
        ok: true,
        records: [mockRecord],
        partial: false,
      });
      vi.mocked(writeMarkdown).mockReturnValue("/mock/output/test-title.md");
      vi.mocked(markRecordsSynced).mockImplementation(markResultAll(outcome));
      beforeRun();

      await import("#src/index.js");
    };

    it("hands writeMarkdown the record's ledger entry", async () => {
      const { getLedgerEntries } = await import("#src/libs/vault-ledger.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      vi.mocked(getLedgerEntries).mockReturnValue({
        [mockRecord.uuid]: heldEntry,
      });

      await runOverwriteSync();

      const [call] = vi.mocked(writeMarkdown).mock.calls;
      expect(call[1]).toBe("overwrite");
      expect(call[6]).toEqual(heldEntry);
    });

    it("saves a held record's new hash even when mark-synced fails", async () => {
      const { getLedgerEntries, recordLedgerEntries } =
        await import("#src/libs/vault-ledger.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { markRecordsSynced } = await import("#src/libs/records.js");
      vi.mocked(getLedgerEntries).mockReturnValue({
        [mockRecord.uuid]: heldEntry,
      });

      await runOverwriteSync({
        outcome: MARK_FAILED,
        beforeRun: () => {
          vi.mocked(writeMarkdown).mockImplementation((...args) => {
            args[4]?.set(mockRecord.uuid, {
              path: heldEntry.path,
              outputDirectory: "/mock/output",
              contentHash: "new-hash",
            });
            return heldEntry.path;
          });
        },
      });

      expect(markRecordsSynced).toHaveBeenCalled();
      expect(recordLedgerEntries).toHaveBeenCalledWith({
        [mockRecord.uuid]: expect.objectContaining({
          contentHash: "new-hash",
        }),
      });
    });

    it("leaves the entry on the edited file when a copy is not mark-synced", async () => {
      const { getLedgerEntries, recordLedgerEntries } =
        await import("#src/libs/vault-ledger.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      vi.mocked(getLedgerEntries).mockReturnValue({
        [mockRecord.uuid]: heldEntry,
      });

      await runOverwriteSync({
        outcome: MARK_FAILED,
        beforeRun: () => {
          vi.mocked(writeMarkdown).mockImplementation((...args) => {
            args[4]?.set(mockRecord.uuid, {
              path: "test-title-2.md",
              outputDirectory: "/mock/output",
              contentHash: "new-hash",
            });
            return "test-title-2.md";
          });
        },
      });

      expect(recordLedgerEntries).not.toHaveBeenCalled();
    });

    it("saves a moved note's new path even when mark-synced fails", async () => {
      const { getLedgerEntries, recordLedgerEntries } =
        await import("#src/libs/vault-ledger.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      const { fetchAllRecords } = await import("#src/libs/records.js");
      vi.mocked(getLedgerEntries).mockReturnValue({
        [mockRecord.uuid]: heldEntry,
      });

      await runOverwriteSync({
        outcome: MARK_FAILED,
        beforeRun: () => {
          vi.mocked(fetchAllRecords).mockResolvedValue({
            ok: true,
            records: [{ ...mockRecord, filePath: "moved.md" }],
            partial: false,
          });
          vi.mocked(writeMarkdown).mockImplementation((...args) => {
            args[4]?.set(mockRecord.uuid, {
              path: "moved.md",
              outputDirectory: "/mock/output",
              contentHash: "new-hash",
            });
            return "moved.md";
          });
        },
      });

      expect(recordLedgerEntries).toHaveBeenCalledWith({
        [mockRecord.uuid]: expect.objectContaining({ path: "moved.md" }),
      });
    });

    it("warns and writes with suffix instead of overwrite when the ledger cannot be read", async () => {
      const { getLedgerEntries } = await import("#src/libs/vault-ledger.js");
      const { writeMarkdown } = await import("#src/libs/markdown.js");
      vi.mocked(getLedgerEntries).mockImplementation(() => {
        throw new Error("corrupt ledger");
      });

      await runOverwriteSync();

      const [call] = vi.mocked(writeMarkdown).mock.calls;
      expect(call[1]).toBe("suffix");
      expect(call[6]).toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("corrupt ledger"),
      );
    });
  });
});
