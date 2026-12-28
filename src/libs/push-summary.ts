import {
  JSON_ERROR_FETCH_FAILED,
  printJsonError,
  toJsonLine,
} from "#src/libs/output.js";
import { messageFromError } from "#src/libs/errors.js";
import { hasSeenAuthFailure, withWaitlistSentence } from "#src/libs/alpha.js";

// The `push --json` document. Its field names are part of the CLI's public
// contract (see README "Push JSON summary") and follow the `sync --json` one.

// `uuid` is absent where no record was created (a dry run).
export type PushedEntry = { uuid?: string; path: string };
export type PushFailureEntry = { path: string; error: string };
export type PushPathEntry = { path: string };

export type PushSummary = {
  dryRun: boolean;
  // Whether this run prints the document (`push --json`).
  json: boolean;
  // False until the config check passed: a failure before that point follows
  // the JSON failure contract on stderr and prints no document.
  started: boolean;
  // The path being sent, so a throw can still be pinned on its file.
  sending: string | null;
  error: string | null;
  pushed: PushedEntry[];
  failed: PushFailureEntry[];
  missing: PushPathEntry[];
  unreadable: PushPathEntry[];
  notAttempted: PushPathEntry[];
};

export const createPushSummary = ({
  dryRun,
  json,
}: {
  dryRun: boolean;
  json: boolean;
}): PushSummary => ({
  dryRun,
  json,
  started: false,
  sending: null,
  error: null,
  pushed: [],
  failed: [],
  missing: [],
  unreadable: [],
  notAttempted: [],
});

const toPathEntries = (paths: string[]): PushPathEntry[] =>
  paths.map((path) => ({ path }));

export const markStarted = (summary: PushSummary): void => {
  summary.started = true;
};

export const recordUnresolved = (
  summary: PushSummary,
  unresolved: { missing: string[]; unreadable: string[] },
): void => {
  summary.missing = toPathEntries(unresolved.missing);
  summary.unreadable = toPathEntries(unresolved.unreadable);
};

export const recordDryRun = (summary: PushSummary, paths: string[]): void => {
  summary.pushed = toPathEntries(paths);
};

export const recordPlanned = (summary: PushSummary, paths: string[]): void => {
  summary.notAttempted = toPathEntries(paths);
};

// Files are sent in the planned order, so the next one is always first.
export const recordSending = (summary: PushSummary, path: string): void => {
  summary.notAttempted.shift();
  summary.sending = path;
};

export const recordPushed = (
  summary: PushSummary,
  entry: PushedEntry,
): void => {
  summary.sending = null;
  summary.pushed.push(entry);
};

export const recordFailed = (
  summary: PushSummary,
  entry: PushFailureEntry,
): void => {
  summary.sending = null;
  summary.failed.push(entry);
};

// `--json` runs skip the closing waitlist notice, so an auth failure carries it
// here, as it does in the JSON failure contract.
export const recordError = (summary: PushSummary, message: string): void => {
  summary.error = hasSeenAuthFailure()
    ? withWaitlistSentence(message)
    : message;
};

// A throw (a request timeout, a refused BASE_URL) ends the run while a file may
// still be in flight.
export const recordThrown = (summary: PushSummary, error: unknown): void => {
  const message = messageFromError(error);

  if (!summary.started) {
    reportFailureBeforeStart(summary, message);
    return;
  }

  recordError(summary, message);

  if (summary.sending === null) {
    return;
  }

  recordFailed(summary, { path: summary.sending, error: message });
};

const reportFailureBeforeStart = (
  summary: PushSummary,
  message: string,
): void => {
  if (!summary.json) {
    return;
  }

  printJsonError(JSON_ERROR_FETCH_FAILED, message);
};

const toPushReport = (summary: PushSummary, exitCode: number) => ({
  dryRun: summary.dryRun,
  exitCode,
  error: summary.error,
  pushed: summary.pushed,
  failed: summary.failed,
  missing: summary.missing,
  unreadable: summary.unreadable,
  notAttempted: summary.notAttempted,
});

// Straight to stdout rather than console.log: during `push --json` console.log
// is rerouted to stderr, so this is the only thing that reaches stdout.
export const printPushSummary = (
  summary: PushSummary,
  exitCode: number,
): void => {
  if (!summary.json || !summary.started) {
    return;
  }

  process.stdout.write(`${toJsonLine(toPushReport(summary, exitCode))}\n`);
};
