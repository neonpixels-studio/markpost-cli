#!/usr/bin/env node

import {
  deleteRecords,
  DeleteRecordsResult,
  fetchAllRecords,
  markRecordsSynced,
  MARK_SYNCED,
  MarkSyncedItem,
  MarkAbortReason,
  PENDING_STATUS,
} from "#src/libs/records.js";
import {
  describeApiError,
  isPermanentApiFailure,
  isSystemicApiFailure,
} from "#src/libs/api.js";
import {
  buildWritePreview,
  ensureOutputDirectory,
  requireExistingOutputDirectory,
  toVaultRelativePath,
  writeMarkdown,
  WritePreview,
  WrittenRecordState,
} from "#src/libs/markdown.js";
import { installBrokenPipeHandler } from "#src/libs/broken-pipe.js";
import {
  describeSettingsDenial,
  fetchSettings,
  resolveSyncSettings,
  ResolvedSyncSettings,
  SettingsReadResult,
} from "#src/libs/settings.js";
import { ApiDeleteMeta } from "#src/types/api.types.js";
import { runPushCommand, USAGE as PUSH_USAGE } from "#src/commands/push.js";
import { runGetCommand, USAGE as GET_USAGE } from "#src/commands/get.js";
import {
  runSourcesCommand,
  USAGE as SOURCES_USAGE,
} from "#src/commands/sources.js";
import {
  runTokensCommand,
  USAGE as TOKENS_USAGE,
} from "#src/commands/tokens.js";
import {
  runRecordsCommand,
  USAGE as RECORDS_USAGE,
} from "#src/commands/records.js";
import {
  runEventsCommand,
  USAGE as EVENTS_USAGE,
} from "#src/commands/events.js";
import {
  runExportCommand,
  USAGE as EXPORT_USAGE,
} from "#src/commands/export.js";
import {
  runConfigCommand,
  USAGE as CONFIG_USAGE,
} from "#src/commands/config.js";
import {
  runDoctorCommand,
  USAGE as DOCTOR_USAGE,
} from "#src/commands/doctor.js";
import {
  runSettingsCommand,
  USAGE as SETTINGS_USAGE,
} from "#src/commands/settings.js";
import packageJson from "../package.json" with { type: "json" };
import yoctoSpinner from "yocto-spinner";
import cliSpinners from "cli-spinners";
import chalk from "chalk";
import { dirname } from "node:path";
import { checkConfig, getConfigPath } from "#src/libs/config.js";
import { AUTH_FAILURE_NOTICE, hasSeenAuthFailure } from "#src/libs/alpha.js";
import { warnMessage, messageFromError } from "#src/libs/errors.js";
import {
  getLedgerEntries,
  LedgerEntry,
  recordLedgerEntries,
  removeLedgerEntries,
} from "#src/libs/vault-ledger.js";
import { resolveVaultRoot } from "#src/libs/vault-root.js";
import {
  hasJsonFlag,
  JSON_ERROR_FETCH_FAILED,
  JSON_ERROR_USAGE,
  printJsonError,
  withoutJsonFlag,
} from "#src/libs/output.js";
import {
  createSyncSummary,
  printSyncSummary,
  recordDeferred,
  markFetched,
  markFetching,
  markStarted,
  recordDeleted,
  recordDryRunPlan,
  recordMarkedSynced,
  recordProblem,
  recordSenderUnverified,
  recordThrownError,
  recordUnsettled,
  recordWritePhase,
  reportFailureBeforeStart,
  routeConsoleLogToStderr,
  SYNC_PROBLEM_FETCH_FAILED,
  SYNC_PROBLEM_PARTIAL_READ,
  SYNC_PROBLEM_STOPPED,
  SyncSummary,
} from "#src/libs/sync-summary.js";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import {
  printSenderWarningList,
  unverifiedSenderRecords,
} from "#src/libs/sender-warning.js";
import { runSyncWithAutoSchedule } from "#src/libs/scheduler.js";
import { acquireSyncLock, SyncLock } from "#src/libs/sync-lock.js";
import {
  installSyncShutdown,
  NO_SHUTDOWN,
  SyncShutdown,
} from "#src/libs/sync-signals.js";
import { Record } from "#src/types/records.types.js";
import { ConflictStrategy } from "#src/types/settings.types.js";

type Spinner = ReturnType<typeof yoctoSpinner>;

// Slug ownership (resolved `<slug>.md` path -> the uuid that wrote it), shared
// across every autoSync pass in this process rather than rebuilt per pass.
// autoSync deletes each pass's records server-side, so a later pass fetching a
// *different* same-slug record would, under `overwrite`, clobber the earlier
// pass's on-disk file — and the deleted original is unrecoverable. Persisting
// ownership across passes lets resolveStrategyForSlug downgrade only a different
// record to `suffix`. Lifetime is the CLI process (the autoSync daemon stays up
// across passes); a cron-style loop of separate single-pass `markpost sync`
// invocations starts empty each time and does not get this cross-run guard.
const processSeenSlugs = new Map<string, string>();

// Written-vs-settled bookkeeping (uuid -> the file written for it this process
// plus a hash of its content), shared across autoSync passes like
// processSeenSlugs. A record whose server-side settle (mark-synced/delete) fails
// stays pending and is re-fetched next pass; carrying its written state forward
// lets writeMarkdown reuse that file instead of the suffix strategy dropping a
// fresh `<slug>-2.md`, `<slug>-3.md` duplicate every pass, and lets a suffix/skip
// reuse re-fetch a server-side content change without clobbering a vault edit.
// The orchestrator drops an entry once the record settles (see
// forgetSettledRecords). Lifetime is the CLI process, so a cron-style loop of
// separate single-pass invocations starts empty each time — the same limitation
// processSeenSlugs carries.
const processWrittenState = new Map<string, WrittenRecordState>();

// The last settings read that succeeded in this process. A later failed read
// falls back to it, so it neither ends a running autoSync loop nor writes files
// differently from the passes before it. Stays failed until a read succeeds, so
// a failed first read never starts a loop.
let lastSettingsRead: SettingsReadResult = { ok: false };

// A refused read (401/403) ends the pass before anything is fetched or written:
// those records could never be settled, so each later run would write them
// again. The pass's outer catch reports it and stops autoSync.
function assertSettingsReadAllowed(
  result: SettingsReadResult,
  summary: SyncSummary,
): void {
  if (result.ok || !result.deniedBy) {
    return;
  }

  recordProblem(summary, SYNC_PROBLEM_FETCH_FAILED);
  throw describeSettingsDenial(result.deniedBy);
}

// autoDelete is never carried over from an earlier read: a delete can't be undone.
function resolvePassSettings(result: SettingsReadResult): ResolvedSyncSettings {
  if (result.ok) {
    lastSettingsRead = result;
    return resolveSyncSettings(result);
  }

  return { ...resolveSyncSettings(lastSettingsRead), autoDelete: false };
}

function reportSettingsReadFailure(syncContinues: boolean): void {
  const nextStep = syncContinues
    ? "this pass. Syncing continues unless this pass hits a permanent error."
    : "this run. Re-run once settings are reachable.";
  console.log(
    chalk.yellow(
      `Could not read settings — writing records but skipping the auto-delete ${nextStep}`,
    ),
  );
}

// A uuid left in the written-state map from an earlier pass means that pass's
// server-side settle (mark-synced or delete) was ambiguous or failed outright,
// so the record might still be pending — the map is this process's memory of
// "not yet confirmed settled" (see processWrittenState above). A fresh,
// trustworthy pending-only fetch is the server's own word on what's actually
// still pending: any tracked uuid the fetch no longer returns has settled by
// some means (the earlier ambiguous request went through after all, or the
// record left `pending` some other way) — issue #221's "dropped out of the
// next fetch" signal. Only call this with a *complete* fetch (`!partial`): a
// truncated page can't rule a uuid out just because its page never arrived —
// forgetting it here on incomplete evidence would also drop the reuse guard
// that stops a still-pending record from spawning a suffixed duplicate file
// next pass (issue #110).
function reconcileSettledDrift(
  writtenState: Map<string, WrittenRecordState>,
  currentPendingUuids: ReadonlySet<string>,
): void {
  for (const uuid of writtenState.keys()) {
    if (currentPendingUuids.has(uuid)) {
      continue;
    }

    writtenState.delete(uuid);
  }
}

// Decides, once per pass, whether a sticky exit code from an earlier pass may
// finally clear. `exitCodeSetThisPass` is `process.exitCode` read right after
// runDefaultSync cleared it for the duration of the pass (see there) — a
// falsy value (`undefined`/`0`) means nothing in this pass's call graph
// (fetch, write, settle, even a config check) raised a fresh failure of its
// own; only that case is ever eligible to reset. Compared by truthiness
// rather than `=== 1` so a future non-1 failure code is still treated as a
// fresh failure, not silently swallowed. `unsettledUuidsBeforeThisPass` is a
// snapshot of `writtenState`'s keys taken at the very top of the pass, before
// this pass's own fetch/write could add anything to it — checking the map's
// current keys against only *those* uuids (rather than the map's size) keeps
// a brand-new deferred record from this same pass (issue #110; not a failure
// in its own right) from being mistaken for a leftover from the earlier
// failure. This is deliberately narrower than "reset on any clean pass": a
// pass that's clean by luck but still leaves one of THOSE uuids genuinely
// unresolved (reconcileSettledDrift above only drops entries a trustworthy
// fetch actually disproved) must not have the earlier failure masked
// (issue #221).
function reconcileStickyExitCode(
  exitCodeBeforeThisPass: typeof process.exitCode,
  exitCodeSetThisPass: typeof process.exitCode,
  unsettledUuidsBeforeThisPass: ReadonlySet<string>,
  writtenState: Map<string, WrittenRecordState>,
): void {
  if (exitCodeSetThisPass) {
    // A fresh failure this pass stands as-is — the clear at the top of the
    // pass was only ever a temporary read, never a real reset.
    return;
  }

  if (!exitCodeBeforeThisPass) {
    // Nothing carried in to reconcile.
    return;
  }

  const stillUnresolved = Array.from(unsettledUuidsBeforeThisPass).some(
    (uuid) => writtenState.has(uuid),
  );

  if (stillUnresolved) {
    // At least one uuid tracked before this pass started is still tracked
    // now — restore the sticky failure the temporary clear hid.
    process.exitCode = exitCodeBeforeThisPass;
    return;
  }

  // Every uuid this process was unsure about going into this pass has been
  // confirmed settled, and this pass raised nothing new: the earlier failure
  // has genuinely resolved.
  process.exitCode = 0;
}

const [commandName, ...commandArgs] = process.argv.slice(2);

const SYNC_COMMAND = "sync";

// Previews the exact write/delete plan without touching disk or the server.
// Named so the parse check and usage text share the single literal.
const DRY_RUN_FLAG = "--dry-run";

// Runs a single pass and exits even when the account's autoSync is on, so a
// cron job or script doesn't leave a repeating process behind.
const ONCE_FLAG = "--once";
const SYNC_FLAGS = new Set([DRY_RUN_FLAG, ONCE_FLAG]);

// Reason attached to the JSON failure object when the sync lock stops a run.
const LOCK_HELD_REASON = "sync_lock_held";
const LOCK_UNAVAILABLE_REASON = "sync_lock_unavailable";

// The fetch/write/delete sync is destructive (it can delete server records),
// so it must be requested explicitly by name — never triggered by a bare,
// accidental `markpost`. Its usage lives here because the sync lives here.
const SYNC_USAGE = `Usage: markpost sync [--dry-run] [--once] [--json]

  Fetch all pending records, write each to a markdown file, and (when
  autoDelete is enabled) delete the written records from the server

  --dry-run  Report which files would be written and which records would be
             deleted (or marked synced) without writing or mutating anything
  --once     Run a single pass and exit, even when autoSync is on (by default
             autoSync repeats the sync every 5 minutes until stopped). The
             exit code is non-zero if the pass failed, so cron can act on it:
             */15 * * * * markpost sync --once
  --json     Print one JSON summary object per pass on stdout (one per line
             when autoSync repeats the pass); progress and warnings go to
             stderr. Exit codes are unchanged`;

// Tokens in the command position that print top-level help instead of running
// a command. `help` is only a command word — as a sub-argument it could be a
// real path, so per-command help below accepts flags only.
const HELP_COMMANDS = new Set(["help", "--help", "-h"]);
const HELP_FLAG_ARGS = new Set(["--help", "-h"]);

// Tokens in the command position that print the installed CLI version instead
// of running a command — a globally-installed user's only way to confirm
// which @markpost/cli they're on. `version` is included alongside the flags
// for the same reason `help` sits alongside `--help`/`-h` in HELP_COMMANDS.
// Checked like HELP_COMMANDS: a top-level token, never a per-command
// sub-argument.
const VERSION_COMMANDS = new Set(["version", "--version", "-v"]);
const VERSION_USAGE = "Usage: markpost --version";

interface Command {
  run: (args: string[]) => Promise<void>;
  usage: string;
}

// Single source of truth for dispatch, per-command help, and the aggregated
// top-level help: adding a command here wires up all three. A Map (rather than
// a plain object) means a command named "toString" or "constructor" can't
// resolve to an inherited Object.prototype member instead of falling through
// to the "unknown command" branch.
const COMMANDS = new Map<string, Command>([
  [SYNC_COMMAND, { run: runSyncCommand, usage: SYNC_USAGE }],
  ["push", { run: runPushCommand, usage: PUSH_USAGE }],
  ["get", { run: runGetCommand, usage: GET_USAGE }],
  ["sources", { run: runSourcesCommand, usage: SOURCES_USAGE }],
  ["tokens", { run: runTokensCommand, usage: TOKENS_USAGE }],
  ["records", { run: runRecordsCommand, usage: RECORDS_USAGE }],
  ["events", { run: runEventsCommand, usage: EVENTS_USAGE }],
  ["export", { run: runExportCommand, usage: EXPORT_USAGE }],
  ["config", { run: runConfigCommand, usage: CONFIG_USAGE }],
  ["settings", { run: runSettingsCommand, usage: SETTINGS_USAGE }],
  ["doctor", { run: runDoctorCommand, usage: DOCTOR_USAGE }],
]);

function printUnexpectedArguments(
  unexpectedArgs: string[],
  json: boolean,
): void {
  process.exitCode = 1;

  if (json) {
    printJsonError(
      JSON_ERROR_USAGE,
      `Unexpected arguments: ${unexpectedArgs.join(" ")}`,
      { usage: SYNC_USAGE },
    );
    return;
  }

  console.error(
    chalk.redBright(`Unexpected arguments: ${unexpectedArgs.join(" ")}`),
  );
  console.error(SYNC_USAGE);
}

// The sync is the one destructive command, so it rejects unexpected arguments
// (a typo, a stray flag) rather than ignoring them and silently fetching,
// writing, and deleting server records. `--help`/`-h` are intercepted before
// this runs (see dispatch), so anything reaching here is a genuine mistake.
async function runSyncCommand(args: string[]): Promise<void> {
  const dryRun = args.includes(DRY_RUN_FLAG);
  const once = args.includes(ONCE_FLAG);
  const json = hasJsonFlag(args);
  const unexpectedArgs = withoutJsonFlag(args).filter(
    (arg) => !SYNC_FLAGS.has(arg),
  );

  if (unexpectedArgs.length > 0) {
    printUnexpectedArguments(unexpectedArgs, json);
    return;
  }

  if (json) {
    // Stdout carries the summary and nothing else, so the progress lines the
    // sync prints with console.log go to stderr. Never undone: with autoSync
    // on, later passes run from timers after this function has returned.
    routeConsoleLogToStderr();
  }

  // A dry run writes and deletes nothing, so it neither takes the lock nor is
  // blocked by it, and leaves Ctrl-C to its default behavior.
  if (dryRun) {
    await runSyncPasses({ dryRun, once, json, shutdown: NO_SHUTDOWN });
    return;
  }

  const lock = takeSyncLock(json);

  if (!lock) {
    return;
  }

  const signals = installSyncShutdown({ release: lock.release });
  // A sync that lost its lock (another process took it over after this one
  // stalled) must stop rather than write alongside the new owner.
  const shutdown: SyncShutdown = {
    ...signals,
    shouldStop: () => signals.shouldStop() || reportLostLock(lock),
  };

  try {
    await runSyncPasses({ dryRun, once, json, shutdown });
  } finally {
    // With autoSync on, the scheduler's timer re-enters the sync after this
    // returns. Keep the lock and handlers for that loop: both go at process
    // exit (the lock releases itself on `exit`, and a signal releases it too).
    if (!shutdown.expectsAnotherPass()) {
      shutdown.dispose();
      lock.release();
    }
  }
}

// `jsonReason` is set only for a `--json` run, which reports the failure in the
// JSON failure contract instead of prose.
function printLockError(message: string, jsonReason?: string): void {
  if (jsonReason) {
    printJsonError(JSON_ERROR_FETCH_FAILED, sanitizeForTerminal(message), {
      reason: jsonReason,
    });
    return;
  }

  console.error(chalk.redBright(sanitizeForTerminal(message)));
}

// The lock, or `null` after reporting why this sync must not run: another sync
// holds it, or the config directory cannot be written.
function takeSyncLock(json: boolean): SyncLock | null {
  try {
    const result = acquireSyncLock(dirname(getConfigPath()));

    if (result.acquired) {
      return result.lock;
    }

    const { holder } = result;
    const holderDetail = holder
      ? ` (process ${holder.pid}, started ${holder.startedAt})`
      : "";
    printLockError(
      `Another sync is running${holderDetail}. Nothing was synced. If no sync is running, delete ${result.path} and try again.`,
      json ? LOCK_HELD_REASON : undefined,
    );
  } catch (error) {
    printLockError(
      `Could not take the sync lock: ${extractErrorMessage(error)}`,
      json ? LOCK_UNAVAILABLE_REASON : undefined,
    );
  }

  process.exitCode = 1;
  return null;
}

function reportLostLock(lock: SyncLock): boolean {
  try {
    if (lock.confirmHeld()) {
      return false;
    }

    printLockError(
      "Another process took over the sync lock. Stopping so two syncs never write at once.",
    );
  } catch (error) {
    // Cannot prove the lock is ours, so stop rather than let the error escape
    // the pass and end an autoSync loop with a raw stack.
    printLockError(
      `Could not confirm the sync lock: ${extractErrorMessage(error)}`,
    );
  }

  process.exitCode = 1;
  return true;
}

async function runSyncPasses({
  dryRun,
  once,
  json,
  shutdown,
}: {
  dryRun: boolean;
  once: boolean;
  json: boolean;
  shutdown: SyncShutdown;
}): Promise<void> {
  let passNumber = 0;
  const runPass = (passOptions: { once?: boolean }) =>
    shutdown.runPass(async () => {
      // No pass starts after a stop request or a lost lock, even one that
      // would find nothing to fetch and so never reach the pre-write check.
      if (shutdown.shouldStop()) {
        return false;
      }

      passNumber += 1;

      return runDefaultSync({
        dryRun,
        summary: createSyncSummary({ dryRun, pass: passNumber, json }),
        ...passOptions,
        shouldStop: shutdown.shouldStop,
      });
    });

  // `--once` skips the scheduler entirely: one pass, and the exit code is the
  // pass's own (set by runDefaultSync), same as a single pass without autoSync.
  if (once) {
    await runPass({ once });
    return;
  }

  // The scheduler self-repeats the sync when a run reports `autoSync` on; a
  // single, non-repeating run returns after one pass. A dry run always reports
  // back `false` (see runDefaultSync), so it previews once and never
  // self-schedules — a preview loop would be noise, not a sync.
  await runSyncWithAutoSchedule(() => runPass({}));
}

// Aggregate each command's own USAGE string rather than maintaining a second,
// hand-written help blob that would drift — each command owns the single
// source of truth for its own usage, and this reads straight from COMMANDS.
const HELP_TEXT = [
  "markpost — sync markdown records with your markpost account",
  "",
  "Usage: markpost <command> [options]",
  "",
  "Commands:",
  ...[...COMMANDS.values()].flatMap((command) => ["", command.usage]),
  "",
  "Run `markpost help` (or `--help`) to see this message, or `markpost --version` (or `-v`) for the installed version.",
].join("\n");

// A top-level help request optionally targets one command: `markpost help
// sync` prints just the sync usage. `markpost help version` is handled the
// same way even though `version` isn't in COMMANDS — without this it would
// fall through to the full HELP_TEXT, which contradicts the line HELP_TEXT
// itself prints about `markpost --version`. An unrecognized topic falls back
// to the full help rather than erroring — a help request should stay
// helpful.
function printHelp(topic: string | undefined): void {
  if (topic !== undefined && VERSION_COMMANDS.has(topic)) {
    console.log(VERSION_USAGE);
    return;
  }

  const command = topic ? COMMANDS.get(topic) : undefined;
  console.log(command ? command.usage : HELP_TEXT);
}

// A version request takes no further arguments — unlike `help <topic>`,
// there's no sub-argument for it to mean anything, so `markpost --version
// sync` is a genuine usage mistake (a stray extra word), not a request to
// version *and* sync. Fails loud (stderr + exit 1) like the sync command's
// own unexpected-argument guard, rather than silently printing the version
// and ignoring the rest of the line.
function runVersionCommand(args: string[]): void {
  // `markpost version --help` must print usage like every other command's
  // `--help`/`-h` sub-argument does (see the centralized HELP_FLAG_ARGS check
  // in dispatch) — checked here, before the arity guard, because version
  // bypasses that centralized check by returning early from dispatch itself.
  if (args.some((arg) => HELP_FLAG_ARGS.has(arg))) {
    console.log(VERSION_USAGE);
    return;
  }

  if (args.length > 0) {
    console.error(chalk.redBright(`Unexpected arguments: ${args.join(" ")}`));
    console.error(VERSION_USAGE);
    process.exitCode = 1;
    return;
  }

  // Fail loud rather than printing the literal string "undefined": the one
  // thing this command exists to answer, it must not answer wrong while
  // still exiting 0.
  if (!packageJson.version) {
    console.error(
      chalk.redBright("Unable to determine the installed CLI version."),
    );
    process.exitCode = 1;
    return;
  }

  console.log(packageJson.version);
}

async function dispatch(): Promise<void> {
  // An explicit version request is a success: print to stdout, exit 0. Checked
  // before help so `--version`/`-v`/`version` is dispatched the same way
  // `--help`/`-h`/`help` is, rather than falling through to the unknown-command
  // branch. This does mean a future `version` entry in COMMANDS would be
  // permanently shadowed — the same precedence tradeoff HELP_COMMANDS already
  // makes for `help`.
  if (VERSION_COMMANDS.has(commandName)) {
    runVersionCommand(commandArgs);
    return;
  }

  // An explicit top-level help request is a success: print to stdout, exit 0.
  if (HELP_COMMANDS.has(commandName)) {
    printHelp(commandArgs[0]);
    return;
  }

  // A bare `markpost` (no command, or an empty-string arg) prints help but
  // fails loud (stderr + non-zero exit): it never runs the destructive sync,
  // and because bare `markpost` used to be the sync trigger, a silent exit 0
  // would let a cron job or wrapper "succeed" while quietly syncing nothing.
  // Run `markpost sync` to sync on purpose.
  if (!commandName) {
    console.error(HELP_TEXT);
    console.error(
      chalk.redBright("No command given. Run `markpost sync` to sync records."),
    );
    process.exitCode = 1;
    return;
  }

  const command = COMMANDS.get(commandName);

  // An unrecognized command errors out rather than falling through to the
  // sync that deletes server records.
  if (!command) {
    console.error(chalk.redBright(`Unknown command: ${commandName}`));
    console.error(
      chalk.dim("Run `markpost help` to see the available commands."),
    );
    process.exitCode = 1;
    return;
  }

  // Per-command help: `markpost <command> --help` prints that command's usage
  // with no side effects (no config check, no API call). Handled centrally so
  // every command supports it, not just the ones that happen to print usage on
  // a bad sub-argument.
  if (commandArgs.some((arg) => HELP_FLAG_ARGS.has(arg))) {
    console.log(command.usage);
    return;
  }

  await command.run(commandArgs);
}

// Printed once, after whatever the command already reported, rather than at
// each failure site: many commands swallow the API error and report a generic
// message, so only this process-wide flag knows a 401/403 happened. `--json`
// gets the waitlist sentence inside its `fetch_failed` message instead.
function printAuthFailureNotice(): void {
  if (!hasSeenAuthFailure() || hasJsonFlag(process.argv.slice(2))) {
    return;
  }

  console.error(chalk.yellow(AUTH_FAILURE_NOTICE));
}

installBrokenPipeHandler();

await dispatch();
printAuthFailureNotice();

type WrittenRecord = { record: Record; filePath: string };
type FailedRecord = { record: Record; error: unknown };

// The three ways a single record's write can end: it landed at a path, the
// `skip` strategy left an existing file untouched (`null` from writeMarkdown),
// or the write threw (e.g. EACCES/EISDIR). Modeling all three as one tagged
// result lets writeRecords sort each record without a nested try/if.
type WriteOutcome =
  | { status: "written"; filePath: string }
  | { status: "skipped" }
  | { status: "failed"; error: unknown };

type WriteRecordsResult = {
  written: WrittenRecord[];
  failed: FailedRecord[];
  skippedRecords: Record[];
  // uuids whose changed server revision was dropped in favor of a local vault
  // edit during a suffix/skip reuse. The caller warns about these and holds them
  // back from the server-side delete/mark-synced so the revision isn't lost
  // silently (issue #110).
  droppedServerChangeUuids: Set<string>;
};

// A function declaration (not a `const` arrow) so it's hoisted above the
// top-level `await dispatch()` that kicks off the sync — the same reason
// writeRecords/runDefaultSync are declarations. A `const` here sits in the
// temporal dead zone when reportWriteFailures runs mid-sync.
function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type WritePlanInputs = {
  // A Map, so a server uuid such as "constructor" finds nothing.
  ledgerEntries: ReadonlyMap<string, LedgerEntry>;
  conflictStrategy: ConflictStrategy;
};

// The ledger tells a write which files the user has edited. Without it,
// `overwrite` could replace one of them, so that pass uses `suffix` instead.
function readWritePlanInputs(
  conflictStrategy: ConflictStrategy,
): WritePlanInputs {
  try {
    const ledgerEntries = new Map(Object.entries(getLedgerEntries()));
    return { ledgerEntries, conflictStrategy };
  } catch (error) {
    const fallback =
      conflictStrategy === "overwrite" ? "suffix" : conflictStrategy;
    warnMessage(
      `Could not read the written-files ledger, so edited records may be written as new files (conflict strategy for this pass: ${fallback}): ${messageFromError(error)}`,
    );
    return { ledgerEntries: new Map(), conflictStrategy: fallback };
  }
}

// One record's write, contained: a throw (EACCES/EISDIR, a full disk, ...) is
// caught and returned as a `failed` outcome so a single bad record can't abort
// the batch and hide files already written for the records around it.
function writeRecordSafely(
  record: Record,
  conflictStrategy: ConflictStrategy,
  seenSlugs: Map<string, string>,
  includeFrontmatter: boolean,
  writtenState: Map<string, WrittenRecordState>,
  droppedServerChanges: Set<string>,
  ledgerEntry: LedgerEntry | undefined,
): WriteOutcome {
  try {
    const filePath = writeMarkdown(
      record,
      conflictStrategy,
      seenSlugs,
      includeFrontmatter,
      writtenState,
      droppedServerChanges,
      ledgerEntry,
    );

    if (filePath === null) {
      return { status: "skipped" };
    }

    return { status: "written", filePath };
  } catch (error) {
    return { status: "failed", error };
  }
}

// Writes each record with the user's conflict strategy, keeping the record
// alongside the path it landed at. A `skipped` outcome means the `skip`
// strategy left an existing file untouched, so that record never reaches the
// delete step — deleting a record the CLI never persisted would lose it for
// good. A `failed` outcome is collected (not thrown) so the rest of the batch
// still writes; the caller surfaces the failures and exits non-zero.
function writeRecords(
  records: Record[],
  { conflictStrategy, ledgerEntries }: WritePlanInputs,
  includeFrontmatter: boolean,
  seenSlugs: Map<string, string>,
  writtenState: Map<string, WrittenRecordState>,
): WriteRecordsResult {
  // `seenSlugs` (the module-scope `processSeenSlugs`) is threaded in so this
  // stays a function of its inputs. A sequential loop preserves order and shares
  // the one Map across every record; ownership semantics live in writeMarkdown.
  const written: WrittenRecord[] = [];
  const failed: FailedRecord[] = [];
  // One collector shared across the batch: writeMarkdown adds a uuid whenever a
  // suffix/skip reuse drops a changed server revision for a local vault edit.
  const droppedServerChangeUuids = new Set<string>();
  const skippedRecords: Record[] = [];

  for (const record of records) {
    const outcome = writeRecordSafely(
      record,
      conflictStrategy,
      seenSlugs,
      includeFrontmatter,
      writtenState,
      droppedServerChangeUuids,
      ledgerEntries.get(record.uuid),
    );

    if (outcome.status === "written") {
      written.push({ record, filePath: outcome.filePath });
      continue;
    }

    if (outcome.status === "skipped") {
      skippedRecords.push(record);
      continue;
    }

    failed.push({ record, error: outcome.error });
  }

  return { written, failed, skippedRecords, droppedServerChangeUuids };
}

// End the write phase on the right indicator. A run where every record threw
// is an error, not a success checkmark. An all-skipped run (the `skip` strategy
// found every file already on disk) stays a success: nothing failed and the
// records are intentionally left on the server, reported separately by the
// yellow "Skipped N" line — so only an all-failed run flips to spinner.error.
function reportWriteOutcome(
  spinner: ReturnType<typeof yoctoSpinner>,
  writtenCount: number,
  failedCount: number,
): void {
  if (writtenCount === 0 && failedCount > 0) {
    spinner.error(`Wrote 0 records — all ${failedCount} failed.`);
    return;
  }

  spinner.success(`Wrote ${writtenCount} records!`);
}

// Fail loud on per-record write errors: name every record that couldn't be
// written (with its error) and set a non-zero exit so a cron run notices,
// rather than swallowing the failures. The failed records were never added to
// `written`, so they're excluded from the delete step and stay on the server
// for the next sync to retry. A no-op when nothing failed.
function reportWriteFailures(failedRecords: FailedRecord[]): void {
  if (failedRecords.length === 0) {
    return;
  }

  console.error(
    chalk.redBright(
      `Failed to write ${failedRecords.length} record(s) — left on the server:`,
    ),
  );
  failedRecords.forEach(({ record, error }) => {
    // Sanitize the whole composed line: the uuid comes from the same untrusted
    // API response as the title, and a filesystem error message embeds the
    // (user-configured) target path — any of them could carry an escape.
    console.error(
      chalk.redBright(
        sanitizeForTerminal(
          `  -> ${record.title} (${record.uuid}): ${extractErrorMessage(error)}`,
        ),
      ),
    );
  });

  process.exitCode = 1;
}

// Split written records into the ones safe to settle server-side and the ones
// whose changed server revision was dropped for a local vault edit. The latter
// are held back from the delete/mark-synced so the server keeps the revision the
// user hasn't reconciled yet — deleting it would lose it for good (issue #110).
function partitionDeferredRecords(
  writtenRecords: WrittenRecord[],
  droppedServerChangeUuids: Set<string>,
): { settleable: WrittenRecord[]; deferred: WrittenRecord[] } {
  const settleable = writtenRecords.filter(
    ({ record }) => !droppedServerChangeUuids.has(record.uuid),
  );
  const deferred = writtenRecords.filter(({ record }) =>
    droppedServerChangeUuids.has(record.uuid),
  );

  return { settleable, deferred };
}

// Surface dropped server revisions loudly rather than deleting them silently: the
// server copy changed while the user also edited the local file, so the local
// edit was kept and the record is left on the server (excluded from the delete)
// for the user to reconcile. A warning, not an error — this is an expected,
// recoverable conflict state, mirroring how the `skip` count is reported. A no-op
// when nothing was deferred.
function reportDeferredServerChanges(deferredRecords: WrittenRecord[]): void {
  if (deferredRecords.length === 0) {
    return;
  }

  console.log(
    chalk.yellow(
      `Deferred ${deferredRecords.length} record(s): the server copy changed but your local file has edits — left on the server so the server version isn't lost. Reconcile each file, then re-run.`,
    ),
  );
  deferredRecords.forEach(({ record, filePath }) => {
    // Sanitize the composed line: record.title/uuid come from the untrusted API
    // response and filePath embeds the user-configured output path — any could
    // carry an escape sequence, same guard as the write/mark failure reporters.
    console.log(
      chalk.yellow(
        sanitizeForTerminal(
          `  ~ ${record.title} (${record.uuid}) -> ${filePath}`,
        ),
      ),
    );
  });
}

// Projects each written record down to the `{ uuid, filePath }` shape the bulk
// mark-synced call needs, preserving order so the returned outcomes stay aligned
// to `writtenRecords` by index. The absolute path writeMarkdown returned is
// converted to a vault-relative path (with `/` separators) here, so the value
// sent to markpost carries no home directory and round-trips as
// `record.filePath` on a re-queue (see toVaultRelativePath and
// buildBulkRecordPayload). Chunking and the stop-on-abort logic (timeout, a
// systemic failure with a permanent one also stopping the daemon, or a repeated
// request-shape 4xx) live in
// `markRecordsSynced` (the records lib), keeping the API surface isolated there.
function toMarkSyncedItems(writtenRecords: WrittenRecord[]): MarkSyncedItem[] {
  return writtenRecords.map(({ record, filePath }) => ({
    uuid: record.uuid,
    filePath: toVaultRelativePath(filePath),
  }));
}

// Headline for the mark-synced failure report. A permanent, timeout, transient, or
// request-shape abort all stop the run early (so the count can include records
// never attempted) and each reads differently from a scatter of per-record
// failures. Every daemon-aware clause is derived from the SAME (`abortReason`,
// `autoSyncEnabled`) the caller's returned stop signal uses, so the message can't
// claim a stop — or a "next run" — that won't happen (a one-shot `markpost sync`
// never had a daemon; mirroring the delete path, which says nothing about
// auto-sync). `hasUnattempted` is whether the abort left a trailing chunk unsent,
// so the wording only claims records were skipped when some actually were.
function markFailureHeadline(
  pendingCount: number,
  abortReason: MarkAbortReason,
  {
    autoSyncEnabled,
    hasUnattempted,
  }: {
    autoSyncEnabled: boolean;
    hasUnattempted: boolean;
  },
): string {
  if (abortReason === "permanent") {
    const daemonClause = autoSyncEnabled ? ", so auto-sync was stopped;" : ";";
    // Note the unattempted tail like the transient branch does — the abort left
    // later chunks unsent, so the count is more than just the records that failed.
    const skipped = hasUnattempted ? " (some were never attempted)" : "";
    // Don't prescribe `markpost config` — a 403 (plan limit / sign-ups disabled)
    // isn't a token problem. markRecordsSynced already logged the failing chunk's
    // case-specific reason to stderr; point the user at that.
    return `Failed to mark ${pendingCount} record(s) synced${skipped} — a permanent error (authentication or a forbidden account) will recur every pass${daemonClause} the record(s) remain pending on the server. Fix the cause reported above and sync again.`;
  }

  if (abortReason === "timeout") {
    return `Timed out marking records synced — stopped after the batch that first timed out; ${pendingCount} record(s) still pending on the server, they may be re-written next run.`;
  }

  if (abortReason === "transient") {
    // A systemic error (rate limit / 5xx) aborted the run to back off. Only claim
    // records were skipped if a trailing chunk was actually unsent; the "re-written
    // next run" hedge matches the timeout/generic branches (soft — true whenever
    // the user next syncs, daemon or not), so it isn't gated on autoSyncEnabled.
    const skipped = hasUnattempted ? ", so some were never attempted" : "";
    return `Failed to mark ${pendingCount} record(s) synced — a systemic error stopped the run early${skipped}; they remain pending on the server, they may be re-written next run.`;
  }

  if (abortReason === "request-shape") {
    // Two consecutive chunks were rejected the same categorical way (a 400/422),
    // so the request envelope itself is wrong and every record would fail alike.
    const notAttemptedClause = hasUnattempted
      ? " and the rest were not attempted"
      : "";
    return `Aborted marking records synced — the server rejected the request wholesale (a 400/422), so every record would fail the same way${notAttemptedClause}; ${pendingCount} record(s) still pending on the server, they may be re-written next run.`;
  }

  return `Failed to mark ${pendingCount} record(s) synced — written locally but still pending on the server; they may be re-written next run.`;
}

// Surfaces mark-synced failures loudly (never as success): an unmarked record
// stays pending and gets re-written as a duplicate next run, so the user needs
// to know which files are affected. Still reports how many succeeded so a
// single failure in a large batch doesn't hide that the rest went through.
function reportMarkFailures(
  failures: WrittenRecord[],
  markedCount: number,
  headline: string,
  spinner: Spinner,
): void {
  spinner.error(headline);
  failures.forEach(({ record, filePath }) => {
    // Sanitize the composed line: record.uuid comes from the same untrusted API
    // response as a title, and filePath embeds the user-configured output path —
    // either could carry an escape sequence. Route to stderr like the write-
    // failure list so `2>` captures exactly which files are still pending.
    console.error(
      chalk.dim(sanitizeForTerminal(`  ! ${record.uuid} -> ${filePath}`)),
    );
  });

  if (markedCount > 0) {
    console.log(
      chalk.dim(`  Marked ${markedCount} record(s) synced despite the above.`),
    );
  }

  process.exitCode = 1;
}

// Settled bookkeeping: a record whose server-side step (mark-synced or delete)
// succeeded will never be re-fetched as pending, so drop it from the written-
// path map. This is the "settled" half of the written-vs-settled split —
// keeping the entry would only leak memory across a long-running autoSync
// daemon, and a settled record no longer needs its file reused. Takes the map
// as an argument (like writeRecords threads processSeenSlugs) so it stays a
// function of its inputs.
function forgetSettledRecords(
  writtenState: Map<string, WrittenRecordState>,
  uuids: string[],
): void {
  uuids.forEach((uuid) => writtenState.delete(uuid));
}

// The vault the files were just written under. Without it an entry is still
// recorded, but `records deletions` can no longer tell which vault it belongs
// to, so the failure is reported instead of hidden.
function currentVaultRoot(): string | undefined {
  try {
    return resolveVaultRoot(requireExistingOutputDirectory());
  } catch (error) {
    warnMessage(
      `Could not resolve the output directory for \`records deletions\`: ${messageFromError(error)}`,
    );
    return undefined;
  }
}

// Ledger records whose write can be saved before mark-synced: it landed on the
// file the ledger names, or on the path the server already asks for. A `-2`
// copy beside an edited file waits, because the server still names the old path
// and moving the entry early would let `overwrite` replace the edit next run.
function savableBeforeSettle(
  records: WrittenRecord[],
  ledgerEntries: WritePlanInputs["ledgerEntries"],
): WrittenRecord[] {
  return records.filter(({ record, filePath }) => {
    const entry = ledgerEntries.get(record.uuid);

    if (!entry) {
      return false;
    }

    const writtenPath = toVaultRelativePath(filePath);

    return writtenPath === entry.path || writtenPath === record.filePath;
  });
}

// Persists which vault file each record landed in (the written-state map is
// process-memory only), so a later edit rewrites that file and `markpost records
// deletions` can remove exactly the files this CLI wrote. Only mark-synced
// records, and earlier writes of ledger records (savableBeforeSettle), qualify: a record the CLI itself deleted (autoDelete) also leaves a server
// tombstone, and must never be pruned. A ledger failure warns instead of
// failing a sync whose real work already succeeded.
function rememberWrittenFiles(
  writtenState: Map<string, WrittenRecordState>,
  records: WrittenRecord[],
): void {
  const entries: { [uuid: string]: LedgerEntry } = {};

  for (const { record } of records) {
    const state = writtenState.get(record.uuid);

    if (!state) {
      continue;
    }

    entries[record.uuid] = {
      path: toVaultRelativePath(state.path),
      contentHash: state.contentHash,
    };
  }

  if (Object.keys(entries).length === 0) {
    return;
  }

  const root = currentVaultRoot();

  if (root !== undefined) {
    Object.values(entries).forEach((entry) => {
      entry.root = root;
    });
  }

  try {
    recordLedgerEntries(entries);
  } catch (error) {
    warnMessage(
      `Could not record written files for \`records deletions\`: ${messageFromError(error)}`,
    );
  }
}

// A record the CLI is deleting (autoDelete) leaves a server tombstone, so it
// must not stay in the ledger from an earlier autoDelete-off sync: a later
// `records deletions --apply` would otherwise prune a file the user chose to
// keep. Done before the outcome is known, since a delete that is reported as
// failed may still have gone through.
function forgetDeletedRecordsInLedger(records: WrittenRecord[]): void {
  try {
    removeLedgerEntries(records.map(({ record }) => record.uuid));
  } catch (error) {
    warnMessage(
      `Could not update the written-files ledger: ${messageFromError(error)}`,
    );
  }
}

// Reports the outcome of a delete call and decides whether the written-path
// map may forget these uuids. deleteRecords returns a bare count, not
// per-uuid results, so only an exact match (`deleted === requested`) confirms
// every uuid actually settled — forgetting a path on anything else would drop
// the reuse guard for a record that's still pending and, without its tracked
// path, the next pass would write a fresh `<slug>-2.md` duplicate (#110).
// Any mismatch (short, negative, or an impossible over-count — uuids are sent
// in disjoint chunks, so a well-behaved server can never report more deletes
// than requested) means the count can't be trusted to say which uuids
// survived, so every path stays and the run fails loud instead of silently
// reporting success with records still pending on the server (#185).
function reportDeleteOutcome(
  deleteMeta: ApiDeleteMeta,
  settleableRecords: WrittenRecord[],
  spinner: Spinner,
  writtenState: Map<string, WrittenRecordState>,
  summary: SyncSummary,
): void {
  const requested = settleableRecords.length;

  if (deleteMeta.deleted === requested) {
    recordDeleted(summary, settleableRecords);
    forgetSettledRecords(
      writtenState,
      settleableRecords.map(({ record }) => record.uuid),
    );
    spinner.success(`Deleted ${deleteMeta.deleted} records!`);
    return;
  }

  // The server returns a bare count, so which records survived is unknown:
  // every requested record is reported as unsettled.
  recordUnsettled(summary, settleableRecords);

  if (deleteMeta.deleted > requested || deleteMeta.deleted < 0) {
    spinner.error(
      `Server reported ${deleteMeta.deleted} deletes for ${requested} records — the count can't be trusted, so no records were marked settled.`,
    );
    process.exitCode = 1;
    return;
  }

  spinner.error(
    `Deleted ${deleteMeta.deleted} of ${requested} records — the rest were not confirmed deleted; they may already be gone from the server, or may still be pending.`,
  );
  process.exitCode = 1;
}

// Marks every written record synced on the server after a write, so the next
// run's pending-only fetch skips them — the autoDelete-off path's
// non-destructive equivalent of the delete step. Returns whether the autoSync
// daemon should stop: true only when a permanent failure (dead token / forbidden
// account) struck AND a daemon was running (`autoSyncEnabled`), so the caller can
// break the loop into the same doomed PATCH every pass — the mark-synced
// counterpart of the delete path's `deletePermanentlyFailed`.
async function markWrittenRecordsSynced(
  writtenRecords: WrittenRecord[],
  spinner: Spinner,
  writtenState: Map<string, WrittenRecordState>,
  {
    autoSyncEnabled,
    summary,
  }: { autoSyncEnabled: boolean; summary: SyncSummary },
): Promise<boolean> {
  if (writtenRecords.length === 0) {
    return false;
  }

  spinner.start("Marking records synced...");

  const { outcomes, abortReason } = await markRecordsSynced(
    toMarkSyncedItems(writtenRecords),
  );
  const permanentlyFailed = abortReason === "permanent";
  // A record is settled only when its mark-synced outcome is MARK_SYNCED; it is
  // pending if its mark failed or was never attempted (its outcome is undefined
  // because an abort — a timeout, a systemic failure, or a request-shape 4xx —
  // stopped the run before its chunk). Evict settled records from the written-
  // path map so a long-running autoSync daemon doesn't leak memory — the
  // "settled" half of the written-vs-settled split.
  const settled = writtenRecords.filter(
    (_written, index) => outcomes[index] === MARK_SYNCED,
  );
  const pending = writtenRecords.filter(
    (_written, index) => outcomes[index] !== MARK_SYNCED,
  );

  recordMarkedSynced(summary, settled);
  recordUnsettled(summary, pending);
  rememberWrittenFiles(writtenState, settled);
  forgetSettledRecords(
    writtenState,
    settled.map(({ record }) => record.uuid),
  );

  // The daemon-stop signal the caller returns. The headline derives its
  // daemon-aware clauses from the same (abortReason, autoSyncEnabled), so the
  // message can never claim a stop — or a "next run" — that won't happen.
  const stoppingAutoSync = permanentlyFailed && autoSyncEnabled;

  if (pending.length > 0) {
    // An abort leaves a trailing chunk unsent, so `outcomes` is shorter than the
    // input — the headline uses this to only claim records were skipped when some
    // actually were.
    const hasUnattempted = outcomes.length < writtenRecords.length;
    // Compose the headline here — this function holds the abort reason and the
    // daemon state — so reportMarkFailures takes a ready string instead of
    // drilling several adjacent, transposable args.
    const headline = markFailureHeadline(pending.length, abortReason, {
      autoSyncEnabled,
      hasUnattempted,
    });
    reportMarkFailures(
      pending,
      writtenRecords.length - pending.length,
      headline,
      spinner,
    );
    return stoppingAutoSync;
  }

  spinner.success(`Marked ${writtenRecords.length} records synced!`);
  // Return the same stop signal from both exits so the daemon-stop decision has a
  // single source. With zero pending this is always false (a permanent abort maps
  // its chunk to MARK_FAILED, so it can't reach here), but deriving it rather than
  // hardcoding keeps the two paths from drifting.
  return stoppingAutoSync;
}

// Ends a truncated sync on the truncation warning, never on a green success
// line — otherwise the last thing on screen reads as a clean run even though a
// page failed and records remain on the server (exit code is already 1). Called
// before every path that would otherwise finish on a success mark.
function reportIncompleteSync(partial: boolean): void {
  if (!partial) {
    return;
  }

  console.error(
    chalk.yellow(
      "Sync was incomplete — a later page failed to fetch. Re-run to collect the remaining records.",
    ),
  );
}

function reportUnverifiedSenders(
  records: Record[],
  summary: SyncSummary,
): void {
  const flagged = unverifiedSenderRecords(records);
  printSenderWarningList(flagged);
  recordSenderUnverified(summary, flagged);
}

// The real sync fails every refused record (non-zero exit), so the dry run does
// too.
function hasRefusals(previews: WritePreview[]): boolean {
  return previews.some((preview) => preview.action === "refuse");
}

// The records a dry run would actually persist. A `skip` leaves the existing
// file untouched and the record on the server, so it never reaches the delete
// or mark-synced step — mirroring the real sync, which excludes skipped records
// from both.
function previewedWrites(previews: WritePreview[]): WritePreview[] {
  return previews.filter(
    (preview) => preview.action !== "skip" && preview.action !== "refuse",
  );
}

// Records whose server file path is unsafe: the real sync would fail them
// (non-zero exit) and leave them on the server. Sanitized like every other
// server-derived value.
function printPreviewRefusals(refusals: WritePreview[]): void {
  if (refusals.length === 0) {
    return;
  }

  console.log(
    chalk.redBright(
      `Would refuse ${refusals.length} record(s), left on the server:`,
    ),
  );
  refusals.forEach(({ record, path, reason }) => {
    console.log(
      chalk.redBright(
        sanitizeForTerminal(
          `  -> ${record.title} (${record.uuid}): ${reason ?? path}`,
        ),
      ),
    );
  });
}

// Prints the local write plan: each record that would be written (with its
// target path and whether it's a fresh write or an overwrite), then a separate
// yellow line for records the `skip` strategy would leave on disk and on the
// server — matching the real sync's write/skip reporting. Paths are sanitized
// like the real write output: the resolved path embeds the user-configured
// output directory and a title-derived slug, either of which could carry an
// escape.
function printWritePreview(previews: WritePreview[]): void {
  const writes = previewedWrites(previews);
  const skips = previews.filter((preview) => preview.action === "skip");
  const refusals = previews.filter((preview) => preview.action === "refuse");

  console.log(chalk.dim(`Would write ${writes.length} record(s):`));
  writes.forEach((preview) => {
    console.log(
      chalk.dim(
        sanitizeForTerminal(`  -> ${preview.path} (${preview.action})`),
      ),
    );
  });

  printPreviewRefusals(refusals);

  if (skips.length === 0) {
    return;
  }

  console.log(
    chalk.yellow(
      `Would skip ${skips.length} record(s): a file already exists at their path — left on the server.`,
    ),
  );
  skips.forEach((preview) => {
    console.log(chalk.yellow(sanitizeForTerminal(`  -> ${preview.path}`)));
  });
}

// Lists the records a server-side step would touch. Sanitized because both the
// uuid and title come from the untrusted API response.
function printPreviewedServerRecords(writes: WritePreview[]): void {
  writes.forEach(({ record }) => {
    console.log(
      chalk.dim(sanitizeForTerminal(`  ! ${record.uuid} (${record.title})`)),
    );
  });
}

// Prints the server-side plan for a dry run. Unreadable settings force the real
// sync to mutate nothing (autoDelete off and no mark-synced), so the preview
// says exactly that. Otherwise autoDelete decides between a delete preview and
// the mark-synced preview — the same branch the real sync takes.
function printServerPreview(
  previews: WritePreview[],
  autoDelete: boolean,
  settingsOk: boolean,
): void {
  if (!settingsOk) {
    console.log(
      chalk.yellow(
        "Settings unreadable — would write records but mutate nothing on the server this run.",
      ),
    );
    return;
  }

  const writes = previewedWrites(previews);

  if (writes.length === 0) {
    return;
  }

  if (autoDelete) {
    console.log(
      chalk.dim(`Would delete ${writes.length} record(s) from the server:`),
    );
    printPreviewedServerRecords(writes);
    return;
  }

  console.log(
    chalk.dim(`Would mark ${writes.length} record(s) synced on the server:`),
  );
  printPreviewedServerRecords(writes);
}

// The whole dry run: announce it, build the read-only write plan (honoring the
// user's conflict strategy), then print the local and server-side plans. No
// spinner phase — nothing runs, so this is plain informational output.
// buildWritePreview may throw (e.g. output directory unset); the caller's outer
// catch surfaces it, same as the real write path.
function reportDryRunPlan(
  records: Record[],
  conflictStrategy: ConflictStrategy,
  autoDelete: boolean,
  settingsOk: boolean,
  summary: SyncSummary,
): void {
  console.log(
    chalk.yellow(
      `Dry run — previewing ${records.length} record(s); nothing will be written or deleted.`,
    ),
  );

  const inputs = readWritePlanInputs(conflictStrategy);
  const previews = buildWritePreview(
    records,
    inputs.conflictStrategy,
    inputs.ledgerEntries,
  );
  printWritePreview(previews);
  printServerPreview(previews, autoDelete, settingsOk);
  recordDryRunPlan(summary, {
    writes: previewedWrites(previews),
    skips: previews.filter((preview) => preview.action === "skip"),
    refusals: previews.filter((preview) => preview.action === "refuse"),
    autoDelete,
    settingsOk,
  });

  if (hasRefusals(previews)) {
    process.exitCode = 1;
  }
}

// Default behavior when no subcommand is given: read the user's markpost
// settings, fetch all records, write each to a markdown file honoring the
// conflict strategy, then (only if autoDelete is on) delete the records that
// were actually written from the server. Returns whether `autoSync` is on so
// the scheduler can decide to repeat the sync (see runSyncWithAutoSchedule).
// `dryRun` short-circuits every mutation: it fetches and reports the exact
// write/delete plan, then returns `false` so the run never writes, deletes,
// marks synced, or self-schedules.
// `once` forces a single pass: autoSync is treated as off so the failure
// messages don't claim a daemon was stopped.
async function runDefaultSync({
  dryRun = false,
  once = false,
  summary,
  shouldStop = () => false,
}: {
  dryRun?: boolean;
  once?: boolean;
  summary: SyncSummary;
  shouldStop?: () => boolean;
}): Promise<boolean> {
  // The spinner's own SIGINT/SIGTERM handler would exit mid-pass on the first
  // signal; the sync's shutdown handler decides when to exit instead. A dry run
  // installs no shutdown handler, so it keeps the spinner's cursor cleanup.
  const spinner = yoctoSpinner({
    spinner: cliSpinners.dots,
    handleSignals: dryRun,
  });

  // Hoisted to function scope so the outer catch can honor it: a transient
  // systemic failure (rate-limit/5xx) should let an autoSync daemon retry next
  // pass rather than shut it down. Defaults off so an early crash (before
  // settings are read) never spins a daemon that just keeps crashing.
  let autoSync = false;

  // Snapshot the incoming exit code, then clear it for the pass's duration so
  // reconcileStickyExitCode (called in the `finally` below) can tell whether
  // this pass raised a fresh failure of its own. Also snapshot which uuids
  // were already tracked as unsettled going in, before this pass's own
  // fetch/write can add to that map — only THOSE uuids count toward "still
  // unresolved" there, so a brand-new deferred record from this same pass
  // can't be mistaken for a leftover from the earlier failure.
  const exitCodeBeforeThisPass = process.exitCode;
  const unsettledUuidsBeforeThisPass = new Set(processWrittenState.keys());
  process.exitCode = undefined;

  try {
    // A missing-config exit must never arm the auto-sync daemon, so return a
    // literal false rather than the `autoSync` initializer that merely happens
    // to still be false here.
    if (!(await checkConfig(summary.json))) {
      return false;
    }

    markStarted(summary);

    // Read settings up front so both write and delete honor the user's
    // markpost preferences. A refused read (401/403) stops the pass (see
    // assertSettingsReadAllowed). Any other failed read (`ok: false`) still writes (with the
    // preferences of the last good read in this process, `overwrite` included,
    // or the non-destructive suffix default when there was none) but never
    // auto-deletes — deleting
    // server records is irreversible, so an unknown state must not fall
    // through to "delete". A successful read with no saved row (`settings:
    // null`) is a real account default, so it uses markpost's defaults
    // silently.
    // A temporary settings read failure (including a timeout) is deliberately
    // non-fatal: the conservative `ok: false` branch below still writes
    // records and only skips the irreversible auto-delete. Degrade a settings
    // timeout here rather than letting it abort the whole sync — writing was
    // never the risky operation, so a slow settings endpoint must not cost
    // the user their records.
    const settingsResult = await fetchSettings().catch(
      (error: unknown): SettingsReadResult => {
        // Sanitize before printing: a propagated timeout's message embeds the
        // (env-controlled) base URL, and any future API-derived rethrow could
        // carry an escape sequence — same guard as the outer catch below.
        console.error(
          chalk.redBright(sanitizeForTerminal(extractErrorMessage(error))),
        );

        return { ok: false };
      },
    );
    assertSettingsReadAllowed(settingsResult, summary);
    const passSettings = resolvePassSettings(settingsResult);
    const { conflictStrategy, autoDelete, includeFrontmatter } = passSettings;
    // A dry run never self-schedules, so it is treated like `once` here: every
    // early return below (empty queue, fetch failure, empty partial) would
    // otherwise hand `autoSync` back to the scheduler and loop the preview.
    autoSync = !once && !dryRun && passSettings.autoSync;

    if (!settingsResult.ok) {
      reportSettingsReadFailure(autoSync);
    }

    // Fetch records. Scope the sync to pending only: markpost returns every
    // status when unfiltered, so without this the server hands back records
    // already written to disk and they get re-fetched and re-written as endless
    // `-2`/`-3` duplicates. The mark-synced step below moves each written
    // record out of `pending` so the next run skips it.
    spinner.start("Fetching records...");
    markFetching(summary);
    const recordsResult = await fetchAllRecords({ status: PENDING_STATUS });
    markFetched(summary);

    // A failed fetch must fail loud: reporting "No new records" and exiting 0
    // on a network/auth error silently masks a broken sync in cron. An empty
    // account still succeeds via the `ok: true` branch below.
    if (!recordsResult.ok) {
      spinner.error(
        "Failed to fetch records from the server — nothing synced.",
      );
      recordProblem(summary, SYNC_PROBLEM_FETCH_FAILED);
      process.exitCode = 1;
      return autoSync;
    }

    const allRecords = recordsResult.records;

    // See reconcileSettledDrift for why this is gated on a complete fetch.
    if (!recordsResult.partial) {
      reconcileSettledDrift(
        processWrittenState,
        new Set(allRecords.map((record) => record.uuid)),
      );
    }

    // A later page failed mid-pagination: sync what was fetched, but fail loud
    // (error mark + non-zero exit) so cron never treats a truncated sync as a
    // clean one. The unfetched pages stay on the server for a later run.
    if (recordsResult.partial) {
      recordProblem(summary, SYNC_PROBLEM_PARTIAL_READ);
      spinner.error(
        `Fetched ${allRecords.length} record(s), but a later page failed — more remain on the server. Re-run to collect them.`,
      );
      process.exitCode = 1;

      // Nothing was fetched, so there's nothing to write or delete — return
      // rather than running the write path and printing a confusing
      // "Wrote 0 records!" right after the error mark.
      if (allRecords.length === 0) {
        return autoSync;
      }
    } else if (allRecords.length === 0) {
      spinner.success("No new records, exiting...");
      return autoSync;
    } else {
      spinner.success(`Fetched ${allRecords.length} records!`);
    }

    // Ahead of the dry run and write branches, so every fetched record is
    // flagged whether it ends up written, skipped, or failed.
    reportUnverifiedSenders(allRecords, summary);

    // Dry run: report the exact write/delete plan and stop before any mutation
    // — no directory creation, no file writes, no server delete or mark-synced.
    // Placed after the fetch and settings read so the preview reflects the real
    // record set and the user's conflict strategy / autoDelete preference.
    // Returns `false` unconditionally so a dry run previews once and never
    // self-schedules.
    if (dryRun) {
      reportDryRunPlan(
        allRecords,
        conflictStrategy,
        autoDelete,
        settingsResult.ok,
        summary,
      );
      reportIncompleteSync(recordsResult.partial);
      return false;
    }

    // A Ctrl-C/SIGTERM that arrived while fetching stops here, before any
    // record is written. Past this point the pass runs to its settle step.
    if (shouldStop()) {
      console.log(
        chalk.yellow(
          "Stopped before writing anything — the records stay pending on the server.",
        ),
      );
      // Incomplete, so a `sync --once && next-step` chain must not carry on.
      recordProblem(summary, SYNC_PROBLEM_STOPPED);
      process.exitCode = 1;
      return false;
    }

    // Write Records
    spinner.start("Writing records...");
    // A batch-wide precondition (unset/un-creatable output directory) throws
    // here into the outer catch and is reported once, before the per-record
    // loop — so a systemic error can't masquerade as N per-record failures.
    ensureOutputDirectory();
    const writePlanInputs = readWritePlanInputs(conflictStrategy);
    const {
      written: writtenRecords,
      failed: failedRecords,
      skippedRecords,
      droppedServerChangeUuids,
    } = writeRecords(
      allRecords,
      writePlanInputs,
      includeFrontmatter,
      processSeenSlugs,
      processWrittenState,
    );
    // Saved now, not at mark-synced: if that step fails, the next run would take
    // this write for a user's edit, or miss a later edit to a moved note.
    rememberWrittenFiles(
      processWrittenState,
      savableBeforeSettle(writtenRecords, writePlanInputs.ledgerEntries),
    );
    recordWritePhase(summary, {
      written: writtenRecords,
      skipped: skippedRecords,
      failed: failedRecords,
    });
    reportWriteOutcome(spinner, writtenRecords.length, failedRecords.length);
    writtenRecords.forEach(({ filePath }) => {
      console.log(chalk.dim(`  -> ${filePath}`));
    });

    // Surface records the `skip` strategy left unwritten: they stay on the
    // server (they're excluded from the delete below), so the user needs to
    // know they weren't synced rather than silently losing count of them.
    const skippedCount = skippedRecords.length;

    if (skippedCount > 0) {
      console.log(
        chalk.yellow(
          `Skipped ${skippedCount} record(s): a file already exists at their path — left on the server.`,
        ),
      );
    }

    reportWriteFailures(failedRecords);

    // Hold back any record whose changed server revision was dropped for a local
    // edit: warn about it and exclude it from the delete/mark-synced below so the
    // server keeps the unreconciled revision (issue #110). Everything else is
    // safe to settle.
    const { settleable: settleableRecords, deferred: deferredRecords } =
      partitionDeferredRecords(writtenRecords, droppedServerChangeUuids);
    recordDeferred(summary, deferredRecords);
    reportDeferredServerChanges(deferredRecords);

    // Settings unreadable: autoDelete is forced off above and we don't know
    // the user's real preference, so mutate nothing on the server. Marking
    // synced here would be permanent and unrecoverable — a user whose real
    // setting is autoDelete on would have these records flipped to `synced`,
    // and the next pending-only fetch would never see them again, so the
    // deferred delete the warning above promises could never happen. Skipping
    // the mark risks writing these records again on every fresh run until
    // settings are readable (with the suffix default, as `-2`/`-3` files), which
    // we warn about explicitly below — the lesser, recoverable evil versus a
    // permanent strand.
    if (!settingsResult.ok) {
      console.log(
        chalk.yellow(
          "  Settings unreadable — records left pending; their files are reused while this process runs and re-created on a fresh run, until settings are readable.",
        ),
      );
      recordUnsettled(summary, settleableRecords);
      reportIncompleteSync(recordsResult.partial);
      return autoSync;
    }

    // autoDelete off (settings known): mark the written records synced so the
    // next run's pending-only fetch skips them instead of re-writing duplicate
    // files.
    if (!autoDelete) {
      const markStopsAutoSync = await markWrittenRecordsSynced(
        settleableRecords,
        spinner,
        processWrittenState,
        { autoSyncEnabled: autoSync, summary },
      );
      reportIncompleteSync(recordsResult.partial);
      // A permanent mark-synced failure (dead token / forbidden account) recurs
      // every pass, so — like the delete path — stop the autoSync daemon instead
      // of rescheduling into the same doomed PATCH; a transient one keeps
      // autoSync alive to retry next pass.
      return markStopsAutoSync ? false : autoSync;
    }

    // Delete Records — skipped when nothing is settleable (a bare DELETE with an
    // empty uuid list would be a wasted, possibly-rejected request reported as
    // success). Deferred records are excluded so their changed server revision
    // survives (issue #110).
    if (settleableRecords.length === 0) {
      reportIncompleteSync(recordsResult.partial);
      return autoSync;
    }

    spinner.start("Deleting records...");
    // deleteRecords swallows its own per-request errors to null but re-throws a
    // timeout and any systemic auth/5xx failure. Describe the reason
    // (deleteRecords never got to log a re-thrown error, since the rethrow
    // happens before its logger — and `describeApiError` classifies a systemic
    // failure) and route it to the same null branch below, so the user gets
    // both the "why" and the specific "remain on the server" consequence with a
    // non-zero exit — not the generic outer catch's "Something went wrong!".
    // A PERMANENT delete failure will recur on every pass, so it must also stop
    // the autoSync self-scheduling below — otherwise the daemon wakes every few
    // minutes, re-fetches the same pending records, and re-writes them as
    // `-2`/`-3` duplicates against a server it already knows it can't delete
    // from. Two shapes count as permanent: a thrown dead-token / forbidden
    // account (classified here via `isPermanentApiFailure`), and a returned
    // categorical request-shape abort — a repeated 400/422 whose envelope is
    // wrong and fails identically every pass (`permanentlyFailed`, #204). A
    // transient failure (rate-limit/5xx, timeout, a plain per-chunk failure) is
    // worth another pass, so it keeps autoSync alive.
    forgetDeletedRecordsInLedger(settleableRecords);

    const deleteResult = await deleteRecords(
      settleableRecords.map(({ record }) => record.uuid),
    ).catch((error: unknown): DeleteRecordsResult => {
      // Sanitize before printing, same threat as the outer catch: a
      // server- or API-derived message can embed an escape.
      console.error(
        chalk.redBright(sanitizeForTerminal(describeApiError(error))),
      );

      return { meta: null, permanentlyFailed: isPermanentApiFailure(error) };
    });

    const { meta: deleteMeta, permanentlyFailed: deletePermanentlyFailed } =
      deleteResult;

    // Reporting success here would lie (records still on the server,
    // re-fetched and duplicated next run). Surface the failure loudly instead.
    if (!deleteMeta) {
      // A permanent failure stops the daemon; say so when one was running, so
      // the message can't imply a "next run" that won't happen.
      const daemonClause =
        deletePermanentlyFailed && autoSync
          ? " A permanent error (a dead token, a forbidden account, or a rejected request shape) will recur every pass, so auto-sync was stopped; fix the cause reported above and sync again."
          : "";
      spinner.error(
        `Failed to delete records from the server — they were written locally but remain on the server.${daemonClause}`,
      );
      recordUnsettled(summary, settleableRecords);
      process.exitCode = 1;
      // Don't keep rescheduling into a known-permanent failure; a transient one
      // still retries next pass.
      return deletePermanentlyFailed ? false : autoSync;
    }

    // See reportDeleteOutcome for the full rationale (#110, #185): only an
    // exact `deleted === requested` count may forget these uuids' tracked
    // paths; anything else (short, negative, or an impossible over-count)
    // can't be trusted and fails the run loud instead of silently reporting
    // success with records still pending on the server.
    reportDeleteOutcome(
      deleteMeta,
      settleableRecords,
      spinner,
      processWrittenState,
      summary,
    );

    reportIncompleteSync(recordsResult.partial);
    return autoSync;
  } catch (error) {
    process.exitCode = 1;
    recordThrownError(summary, error);
    reportFailureBeforeStart(summary, error);

    // A systemic API failure (expired/invalid token, rate limit, 5xx) doomed
    // the whole read. Route the classified, actionable detail (e.g. "run
    // `markpost config`") through console.error so it prints unconditionally —
    // `spinner.error` no-ops when no spinner is active — and a cron log always
    // says *why* the sync died; the spinner headline is just the interactive
    // cue. Sanitize — the message is server-derived and can embed an escape.
    if (isSystemicApiFailure(error)) {
      spinner.error("Sync failed.");
      // `describeApiError` yields the classified `describeSystemicFailure`
      // text inside this guard, so we don't call the latter directly.
      console.error(
        chalk.redBright(sanitizeForTerminal(describeApiError(error))),
      );
      // A permanent failure (dead token, forbidden account) won't clear on
      // retry — stop the autoSync daemon. A transient one (rate-limit/5xx) is
      // worth another pass, so keep autoSync alive to retry ("retry shortly").
      // Go through the shared guard (like the mark-synced and delete paths) so
      // the permanence rule stays in the API seam, not re-derived here.
      return isPermanentApiFailure(error) ? false : autoSync;
    }

    spinner.error("Something went wrong!");
    // Other errors surface here (unset output dir, a non-systemic failure).
    // Sanitize before printing: a server- or API-derived message can embed an
    // escape sequence, same threat the per-record failure path guards against.
    // `describeApiError` returns the bare message for these non-systemic cases.
    console.error(
      chalk.redBright(sanitizeForTerminal(describeApiError(error))),
    );
    // Don't self-schedule after an unexpected failure — a crashing run
    // shouldn't spin a daemon that just keeps crashing.
    return false;
  } finally {
    reconcileStickyExitCode(
      exitCodeBeforeThisPass,
      process.exitCode,
      unsettledUuidsBeforeThisPass,
      processWrittenState,
    );

    printSyncSummary(summary, Number(process.exitCode ?? 0));
  }
}
