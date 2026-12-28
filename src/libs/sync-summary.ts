import {
  JSON_ERROR_FETCH_FAILED,
  printJsonError,
  toJsonLine,
} from "#src/libs/output.js";
import { messageFromError } from "#src/libs/errors.js";
import type { Record } from "#src/types/records.types.js";

// Machine-readable reasons a pass was not clean, for `sync --json`. A wrapper
// switches on these, so they are part of the CLI's public contract (see README
// "Sync JSON summary") and must stay stable.
export const SYNC_PROBLEM_FETCH_FAILED = "fetch_failed";
export const SYNC_PROBLEM_PARTIAL_READ = "partial_read";
const SYNC_PROBLEM_WRITE_FAILED = "write_failed";
// Dry run only: the real sync would fail these records.
const SYNC_PROBLEM_WRITE_REFUSED = "write_refused";
const SYNC_PROBLEM_NOT_SETTLED = "not_settled";
export const SYNC_PROBLEM_STOPPED = "stopped";
const SYNC_PROBLEM_ERROR = "error";

export type SyncProblem =
  | typeof SYNC_PROBLEM_FETCH_FAILED
  | typeof SYNC_PROBLEM_PARTIAL_READ
  | typeof SYNC_PROBLEM_WRITE_FAILED
  | typeof SYNC_PROBLEM_WRITE_REFUSED
  | typeof SYNC_PROBLEM_NOT_SETTLED
  | typeof SYNC_PROBLEM_STOPPED
  | typeof SYNC_PROBLEM_ERROR;

export type SyncEntry = { uuid: string; path?: string };
export type SyncFailureEntry = SyncEntry & { error: string };

const DRY_RUN_REFUSED_MESSAGE = "Refused: unsafe output path";

type WrittenLike = { record: Pick<Record, "uuid">; filePath: string };

export type SyncSummary = {
  dryRun: boolean;
  pass: number;
  // Whether this pass prints its summary (`sync --json`).
  json: boolean;
  // False until the config check passed: a failure before that point follows
  // the JSON failure contract on stderr and prints no summary.
  started: boolean;
  // A throw while `fetching` and not yet `fetched` is a fetch failure.
  fetching: boolean;
  fetched: boolean;
  problems: Set<SyncProblem>;
  error: string | null;
  written: SyncEntry[];
  skipped: SyncEntry[];
  deferred: SyncEntry[];
  failed: SyncFailureEntry[];
  deleted: SyncEntry[];
  markedSynced: SyncEntry[];
  unsettled: SyncEntry[];
  senderUnverified: SyncEntry[];
};

export const createSyncSummary = ({
  dryRun,
  pass,
  json,
}: {
  dryRun: boolean;
  pass: number;
  json: boolean;
}): SyncSummary => ({
  dryRun,
  pass,
  json,
  started: false,
  fetching: false,
  fetched: false,
  problems: new Set(),
  error: null,
  written: [],
  skipped: [],
  deferred: [],
  failed: [],
  deleted: [],
  markedSynced: [],
  unsettled: [],
  senderUnverified: [],
});

const toSyncEntries = (records: WrittenLike[]): SyncEntry[] =>
  records.map(({ record, filePath }) => ({
    uuid: record.uuid,
    path: filePath,
  }));

export const markStarted = (summary: SyncSummary): void => {
  summary.started = true;
};

export const markFetching = (summary: SyncSummary): void => {
  summary.fetching = true;
};

export const markFetched = (summary: SyncSummary): void => {
  summary.fetched = true;
};

// A throw before the config check finished means no summary will print, so a
// `--json` run reports it in the JSON failure contract instead.
export const reportFailureBeforeStart = (
  summary: SyncSummary,
  error: unknown,
): void => {
  if (!summary.json || summary.started) {
    return;
  }

  printJsonError(JSON_ERROR_FETCH_FAILED, messageFromError(error));
};

export const recordProblem = (
  summary: SyncSummary,
  problem: SyncProblem,
): void => {
  summary.problems.add(problem);
};

export const recordSenderUnverified = (
  summary: SyncSummary,
  records: Pick<Record, "uuid">[],
): void => {
  summary.senderUnverified = records.map(({ uuid }) => ({ uuid }));
};

export const recordWritePhase = (
  summary: SyncSummary,
  phase: {
    written: WrittenLike[];
    skipped: Pick<Record, "uuid">[];
    failed: { record: Pick<Record, "uuid">; error: unknown }[];
  },
): void => {
  summary.written = toSyncEntries(phase.written);
  summary.skipped = phase.skipped.map(({ uuid }) => ({ uuid }));
  summary.failed = phase.failed.map(({ record, error }) => ({
    uuid: record.uuid,
    error: messageFromError(error),
  }));

  if (phase.failed.length > 0) {
    recordProblem(summary, SYNC_PROBLEM_WRITE_FAILED);
  }
};

export const recordDeferred = (
  summary: SyncSummary,
  records: WrittenLike[],
): void => {
  summary.deferred = toSyncEntries(records);
};

export const recordDeleted = (
  summary: SyncSummary,
  records: WrittenLike[],
): void => {
  summary.deleted.push(...toSyncEntries(records));
};

export const recordMarkedSynced = (
  summary: SyncSummary,
  records: WrittenLike[],
): void => {
  summary.markedSynced.push(...toSyncEntries(records));
};

export const recordUnsettled = (
  summary: SyncSummary,
  records: WrittenLike[],
): void => {
  if (records.length === 0) {
    return;
  }

  summary.unsettled.push(...toSyncEntries(records));
  recordProblem(summary, SYNC_PROBLEM_NOT_SETTLED);
};

// A throw after the write phase can leave written records neither settled nor
// deliberately deferred; say so instead of leaving them out of the summary.
export const recordUnsettledAfterError = (summary: SyncSummary): void => {
  const accounted = new Set(
    [...summary.deferred, ...summary.deleted, ...summary.markedSynced].map(
      ({ uuid }) => uuid,
    ),
  );
  const alreadyUnsettled = new Set(summary.unsettled.map(({ uuid }) => uuid));
  const stranded = summary.written.filter(
    ({ uuid }) => !accounted.has(uuid) && !alreadyUnsettled.has(uuid),
  );

  if (stranded.length === 0) {
    return;
  }

  summary.unsettled.push(...stranded);
  recordProblem(summary, SYNC_PROBLEM_NOT_SETTLED);
};

export const recordThrownError = (
  summary: SyncSummary,
  error: unknown,
): void => {
  if (summary.fetching && !summary.fetched) {
    recordProblem(summary, SYNC_PROBLEM_FETCH_FAILED);
  }

  summary.error = messageFromError(error);
  recordProblem(summary, SYNC_PROBLEM_ERROR);
  recordUnsettledAfterError(summary);
};

const recordDryRunUnsettled = (
  summary: SyncSummary,
  entries: SyncEntry[],
): void => {
  summary.unsettled = entries;

  if (entries.length === 0) {
    return;
  }

  recordProblem(summary, SYNC_PROBLEM_NOT_SETTLED);
};

type DryRunPreview = {
  record: Pick<Record, "uuid">;
  path: string;
  reason?: string;
};

// A dry run reports the plan in the same lists as a real pass: `written` holds
// what would be written, `deleted`/`markedSynced` what would be settled.
export const recordDryRunPlan = (
  summary: SyncSummary,
  plan: {
    writes: DryRunPreview[];
    skips: DryRunPreview[];
    refusals: DryRunPreview[];
    autoDelete: boolean;
    settingsOk: boolean;
  },
): void => {
  const toEntries = (previews: DryRunPreview[]): SyncEntry[] =>
    previews.map(({ record, path }) => ({ uuid: record.uuid, path }));

  summary.written = toEntries(plan.writes);
  summary.skipped = toEntries(plan.skips);
  summary.failed = plan.refusals.map(({ record, path, reason }) => ({
    uuid: record.uuid,
    path,
    error: reason ?? DRY_RUN_REFUSED_MESSAGE,
  }));

  if (plan.refusals.length > 0) {
    recordProblem(summary, SYNC_PROBLEM_WRITE_REFUSED);
  }

  if (!plan.settingsOk) {
    recordDryRunUnsettled(summary, toEntries(plan.writes));
    return;
  }

  if (plan.autoDelete) {
    summary.deleted = toEntries(plan.writes);
    return;
  }

  summary.markedSynced = toEntries(plan.writes);
};

export const toSyncReport = (summary: SyncSummary, exitCode: number) => ({
  dryRun: summary.dryRun,
  pass: summary.pass,
  exitCode,
  problems: [...summary.problems],
  error: summary.error,
  written: summary.written,
  skipped: summary.skipped,
  deferred: summary.deferred,
  failed: summary.failed,
  deleted: summary.deleted,
  markedSynced: summary.markedSynced,
  unsettled: summary.unsettled,
  senderUnverified: summary.senderUnverified,
});

// Straight to stdout rather than console.log: during `sync --json` console.log
// is rerouted to stderr, so this is the only thing that reaches stdout.
export const printSyncSummary = (
  summary: SyncSummary,
  exitCode: number,
): void => {
  if (!summary.json || !summary.started) {
    return;
  }

  process.stdout.write(`${toJsonLine(toSyncReport(summary, exitCode))}\n`);
};

// Reroutes console.log to stderr for the rest of the process, so progress
// lines and warnings never share stdout with the summary.
export const routeConsoleLogToStderr = (): void => {
  const toStderr = (...args: unknown[]) => console.error(...args);

  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
};
