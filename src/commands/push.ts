import chalk from "chalk";
import { createRecord } from "#src/libs/records.js";
import {
  ApiRequestError,
  describeRequestRejection,
  describeSystemicFailure,
  isSystemicApiFailure,
  MAX_RATE_LIMIT_RETRIES_PER_FILE,
  rateLimitWaitMs,
  rethrowIfTimeout,
} from "#src/libs/api.js";
import { waitUnlessInterrupted } from "#src/libs/interruptible-wait.js";
import {
  installSyncShutdown,
  SIGNAL_EXIT_CODES,
} from "#src/libs/sync-signals.js";
import type { ShutdownMessages } from "#src/libs/sync-signals.js";
import { readMarkdown } from "#src/libs/markdown.js";
import { resolveMarkdownInputs } from "#src/libs/files.js";
import { checkConfig } from "#src/libs/config.js";
import { failWithUsage } from "#src/libs/usage.js";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import {
  parseStdinNote,
  readStdinText,
  STDIN_ARGUMENT,
  STDIN_LABEL,
} from "#src/libs/stdin.js";
import { findVaultPlacement } from "#src/libs/vault-placement.js";
import { forgetLedgerEntriesAtPath } from "#src/libs/vault-ledger.js";
import { hasJsonFlag, JSON_FLAG } from "#src/libs/output.js";
import { routeConsoleLogToStderr } from "#src/libs/sync-summary.js";
import {
  createPushSummary,
  markStarted,
  printPushSummary,
  recordDryRun,
  recordError,
  recordFailed,
  recordPlanned,
  recordPushed,
  recordSending,
  recordThrown,
  recordUnresolved,
} from "#src/libs/push-summary.js";
import type { PushSummary } from "#src/libs/push-summary.js";
import type { VaultPlacement } from "#src/libs/vault-placement.js";
import type { ReadInput, ParsedNote } from "#src/libs/stdin.js";

export const USAGE = `Usage: markpost push [--dry-run] [--json] <path...>
       markpost push [--dry-run] [--json] -

  path       One or more markdown files, directories (recursed for .md files),
             or glob patterns to create records from. A file inside the
             output directory is saved as already synced; other files and stdin
             stay pending for the next sync
  -          Read a single note from stdin (e.g. \`pbpaste | markpost push -\`).
             The title is the note's first "# " heading, else "Note <timestamp>".
             Frontmatter and tags are handled as for a file. Use it at most once
             and not alongside other paths (\`--\` makes a literal "-" file)
  --dry-run  Preview the resolved files (and any missing/unreadable inputs)
             without creating any records
  --json     Print one JSON summary object on stdout with the uuid of each
             pushed file and the paths that were not pushed; everything else
             goes to stderr. Exit codes are unchanged`;

// Preview flag: resolve the inputs and print the exact push plan without
// creating any server records. Named so the parse check and usage text share
// the one literal, mirroring sync's --dry-run.
const DRY_RUN_FLAG = "--dry-run";

const NO_FILES_MESSAGE = "No markdown files to push.";

const PUSH_FLAGS = new Set([DRY_RUN_FLAG, JSON_FLAG]);

const MS_PER_SECOND = 1000;

const SHUTDOWN_MESSAGES: ShutdownMessages = {
  stopping:
    "Finishing the current request, then stopping. Press Ctrl-C again to exit now.",
  exitingNow: "Exiting now. The request in progress may still create a record.",
};

// A leading `--` marks a long flag, not a path — used to reject a stray or
// mistyped long flag before it's mistaken for a file to push. A genuine
// dash-leading filename is still pushable after the OPTIONS_END separator below.
const FLAG_PREFIX = "--";

// POSIX end-of-options separator: everything after the first bare `--` is a
// literal path, even if it starts with dashes — the standard escape hatch for a
// file whose name would otherwise look like a flag (e.g. `push -- --notes.md`).
const OPTIONS_END = "--";

// markpost answers 409 when another record already uses the file path sent.
const CONFLICT_STATUS_CODE = 409;

const CLIENT_ERROR_MIN_STATUS = 400;

// `uuid` is set on a pushed file, `error` on a failed one. `mayHaveCreated`
// marks a failed request the server may still have saved.
// `systemicError` is set only when this file failed for a reason that will
// recur for every other file (auth/5xx). Carrying it on the result rather than
// throwing lets `pushFiles` decide to abort with a flat check instead of a
// try/catch hop.
interface PushResult {
  filePath: string;
  pushed: boolean;
  uuid?: string;
  error?: string;
  mayHaveCreated?: boolean;
  systemicError?: ApiRequestError;
}

// The first signal that asked the run to stop, or null while none has.
type StopSignal = () => NodeJS.Signals | null;

// Set only when a systemic failure or a signal stopped the run early.
// `unattempted` counts the files never sent because of it, so the summary can
// report them honestly. When a signal or a rate limit stopped the run,
// `notPushed` names the files left behind, `unconfirmed` those that may have
// been saved, and `pushed` (signal only) those sent.
interface PushAbort {
  headline: string;
  unattempted: number;
  pushed: string[];
  notPushed: string[];
  unconfirmed: string[];
  exitCode: number;
}

// Outcome of a whole batch. `abort` is null on a run that finished (even one
// with per-file failures); `total` is the resolved file count so the summary
// stays honest even when the run stopped short.
interface PushRun {
  results: PushResult[];
  abort: PushAbort | null;
  total: number;
}

const toMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error);
};

// A hand-edited tags line markpost's frontmatter no longer reads as a valid
// tag list (e.g. `tags: urgent`, an unbalanced quote) still produces a
// successful push — dropping to no tags rather than failing the file — so
// warn here rather than in readMarkdown/frontmatter.ts: this is the one place
// that decides what reaches the terminal, keeping the parsing libs free of
// presentation concerns (issue #195). Mirrors export.ts's warning convention
// (stderr via console.error + chalk.yellow, not console.warn) but — unlike
// export's truncation/malformed-row warnings — deliberately leaves exitCode
// alone: the record itself still pushed successfully, so this is a warning,
// not a failure.
const warnIfTagsLineUnparseable = (
  filePath: string,
  tagsLineUnparseable: boolean | undefined,
): void => {
  if (!tagsLineUnparseable) {
    return;
  }

  console.error(
    chalk.yellow(
      sanitizeForTerminal(
        `Warning: tags in "${filePath}" could not be parsed; pushing with no tags.`,
      ),
    ),
  );
};

const warnIfPathUnstorable = (
  filePath: string,
  placement: VaultPlacement | null,
): void => {
  if (!placement || placement.filePath !== null) {
    return;
  }

  console.error(
    chalk.yellow(
      sanitizeForTerminal(
        `Warning: markpost cannot store the path of "${filePath}" (${placement.violation}); it was saved as synced without one, so pushing it again creates another record.`,
      ),
    ),
  );
};

// `sync` may have tracked this file for a record since deleted on the server;
// `records deletions` must not prune it now that a new record owns it.
const releaseFromLedger = (placement: VaultPlacement | null): void => {
  if (!placement?.filePath) {
    return;
  }

  try {
    forgetLedgerEntriesAtPath(placement.filePath);
  } catch (error) {
    console.error(
      chalk.yellow(
        sanitizeForTerminal(
          `Warning: could not update the written-files ledger for "${placement.filePath}"; \`records deletions --apply\` may still remove it: ${toMessage(error)}`,
        ),
      ),
    );
  }
};

// A timeout, a 5xx or a lost response can follow a create the server saved; only
// a 4xx proves there is no new record.
// An error body on a 2xx response proves nothing either.
const mayHaveCreatedRecord = (error: unknown): boolean =>
  !(error instanceof ApiRequestError) ||
  error.isServerError ||
  error.statusCode < CLIENT_ERROR_MIN_STATUS;

const isPathConflict = (
  error: unknown,
  placement: VaultPlacement | null,
): boolean =>
  Boolean(placement?.filePath) &&
  error instanceof ApiRequestError &&
  error.statusCode === CONFLICT_STATUS_CODE;

const describePushFailure = (
  filePath: string,
  error: unknown,
  placement: VaultPlacement | null,
): string => {
  if (isPathConflict(error, placement)) {
    return `Not pushed "${filePath}": already pushed or synced, since a record uses the vault path "${placement?.filePath}" (letter case is ignored). No second record was created and nothing was updated. If this note was never pushed or synced, another record holds that path: rename the file and push again.`;
  }

  return `Failed to push "${filePath}": ${describeRequestRejection(error)}`;
};

// One thing to push: a label for output plus loaders, so files and piped
// stdin share the same push, error and summary handling. `locate` finds a note
// that is already in the vault; stdin never is.
interface PushTarget {
  filePath: string;
  load: () => ParsedNote;
  locate: () => VaultPlacement | null;
}

const fileTarget = (filePath: string): PushTarget => ({
  filePath,
  load: () => readMarkdown(filePath),
  locate: () => findVaultPlacement(filePath),
});

const pushFile = async (
  { filePath, load, locate }: PushTarget,
  stopSignal: StopSignal,
): Promise<PushResult> => {
  let placement: VaultPlacement | null = null;
  let requestSent = false;

  try {
    const { title, content, tags, tagsLineUnparseable } = load();
    warnIfTagsLineUnparseable(filePath, tagsLineUnparseable);

    placement = locate();
    requestSent = true;

    const record = await createRecord(title, content, tags, placement);

    if (!record) {
      releaseFromLedger(placement);
      const message = `Failed to push "${filePath}".`;
      console.error(chalk.redBright(sanitizeForTerminal(message)));
      return { filePath, pushed: false, error: message, mayHaveCreated: true };
    }

    // record.title/uuid come from the API response (untrusted, see terminal.ts),
    // and filePath can be a directory-walk name the user never typed — sanitize
    // every push output line so a crafted title or filename can't inject a live
    // escape into the terminal.
    console.log(
      chalk.greenBright(
        sanitizeForTerminal(`Pushed "${record.title}" (${record.uuid})`),
      ),
    );
    releaseFromLedger(placement);
    warnIfPathUnstorable(filePath, placement);
    return { filePath, pushed: true, uuid: record.uuid };
  } catch (error) {
    if (mayHaveCreatedRecord(error)) {
      releaseFromLedger(placement);
    }

    const mayHaveCreated = requestSent && mayHaveCreatedRecord(error);

    // A timeout must abort the whole batch, not be logged per-file and
    // retried on the next one: 50 stalled files would otherwise burn
    // 50 × the timeout before reporting. `runPushCommand`'s catch reports it
    // with a non-zero exit. After a signal no file follows, so it is reported
    // for this one and the lists of what was and was not pushed still print.
    if (!stopSignal()) {
      rethrowIfTimeout(error);
    }

    // A systemic failure (auth/5xx/429) isn't this file's fault and will recur
    // for every other file, so hand it back for the batch to abort on rather
    // than logging it as a per-file failure and pressing on.
    if (isSystemicApiFailure(error)) {
      return {
        filePath,
        pushed: false,
        error: describeSystemicFailure(error),
        mayHaveCreated,
        systemicError: error,
      };
    }

    const message = describePushFailure(filePath, error, placement);
    console.error(chalk.redBright(sanitizeForTerminal(message)));
    return { filePath, pushed: false, error: message, mayHaveCreated };
  }
};

// `interruptedBy` is set when a signal cut a rate-limit wait short; one that
// arrived during a request is read from the shutdown handler instead.
interface PushAttempt extends PushResult {
  interruptedBy?: NodeJS.Signals;
}

const announceRateLimitWait = (
  filePath: string,
  waitMs: number,
  retry: number,
): void => {
  const seconds = Math.ceil(waitMs / MS_PER_SECOND);

  // stderr, so stdout stays the list of what was pushed.
  console.error(
    chalk.yellow(
      sanitizeForTerminal(
        `Rate limited on "${filePath}". Waiting ${seconds}s before retry ${retry} of ${MAX_RATE_LIMIT_RETRIES_PER_FILE} (Ctrl-C to stop).`,
      ),
    ),
  );
};

// Retries send the note as it was first read, whatever happens to the file
// during a wait, and do not repeat the warning about its tags.
const readingOnce = (target: PushTarget): PushTarget => {
  let firstRead: ParsedNote | undefined;

  return {
    ...target,
    load: () => {
      if (firstRead) {
        return { ...firstRead, tagsLineUnparseable: false };
      }

      firstRead = target.load();
      return firstRead;
    },
  };
};

// A 429 is refused before markpost creates anything, so sending the same file
// again cannot duplicate it. Every other outcome is returned as it is.
const pushWithRateLimitRetry = async (
  target: PushTarget,
  stopSignal: StopSignal,
  retry = 1,
): Promise<PushAttempt> => {
  const result = await pushFile(target, stopSignal);
  const { systemicError } = result;

  if (
    !systemicError?.isRateLimited ||
    stopSignal() ||
    retry > MAX_RATE_LIMIT_RETRIES_PER_FILE
  ) {
    return result;
  }

  const waitMs = rateLimitWaitMs(systemicError);
  announceRateLimitWait(target.filePath, waitMs, retry);
  const interruptedBy = await waitUnlessInterrupted(waitMs);

  if (interruptedBy) {
    return { ...result, interruptedBy };
  }

  return pushWithRateLimitRetry(target, stopSignal, retry + 1);
};

const describeStop = (
  filePath: string,
  systemicError: ApiRequestError | undefined,
  signal: NodeJS.Signals | null,
): string => {
  if (!systemicError) {
    return `Stopped by ${signal} after "${filePath}".`;
  }

  const reason =
    signal && systemicError.isRateLimited
      ? `Interrupted by ${signal} while rate limited`
      : describeSystemicFailure(systemicError);

  return `Aborted on "${filePath}": ${reason}.`;
};

const buildAbort = (
  { filePath, systemicError }: PushAttempt,
  signal: NodeJS.Signals | null,
  results: PushResult[],
  unattempted: PushTarget[],
): PushAbort => {
  const failed = results.filter((result) => !result.pushed);
  const unsaved = failed.filter((result) => !result.mayHaveCreated);
  const listsLeftBehind = Boolean(signal) || systemicError?.isRateLimited;
  const sent = results.filter((result) => result.pushed);
  const toPaths = (entries: { filePath: string }[]): string[] =>
    entries.map((entry) => entry.filePath);

  return {
    headline: describeStop(filePath, systemicError, signal),
    unattempted: unattempted.length,
    pushed: signal ? toPaths(sent) : [],
    notPushed: listsLeftBehind ? toPaths([...unsaved, ...unattempted]) : [],
    unconfirmed: listsLeftBehind
      ? toPaths(failed.filter((result) => result.mayHaveCreated))
      : [],
    exitCode: (signal && SIGNAL_EXIT_CODES[signal]) || 1,
  };
};

const recordResult = (
  summary: PushSummary,
  { filePath, pushed, uuid, error = "" }: PushResult,
): void => {
  if (pushed) {
    recordPushed(summary, { uuid, path: filePath });
    return;
  }

  recordFailed(summary, { path: filePath, error });
};

// Push each file in turn rather than in parallel: a bulk import can be large
// and sequential requests keep the output ordered and the server unhammered.
// A systemic failure stops the run immediately — the remaining files would all
// hit the same wall, so firing those requests only wastes time and hammers a
// server that's already failing (or rejecting an expired token). A rate limit
// does that only once its retries are spent. A signal stops it after the request
// in progress.
const pushInTurn = async (
  targets: PushTarget[],
  summary: PushSummary,
  stopSignal: StopSignal,
): Promise<PushRun> => {
  recordPlanned(
    summary,
    targets.map((target) => target.filePath),
  );

  const results: PushResult[] = [];
  const total = targets.length;

  for (const [index, target] of targets.entries()) {
    recordSending(summary, target.filePath);
    const result = await pushWithRateLimitRetry(
      readingOnce(target),
      stopSignal,
    );
    results.push(result);
    recordResult(summary, result);

    const signal = result.interruptedBy ?? stopSignal();

    if (signal || result.systemicError) {
      const unattempted = targets.slice(index + 1);
      const abort = buildAbort(result, signal, results, unattempted);
      return { results, abort, total };
    }
  }

  return { results, abort: null, total };
};

// The whole batch is one pass of the signal handling `sync` uses: a first signal
// is recorded for the loop to act on, a second exits at once.
const pushFiles = async (
  targets: PushTarget[],
  summary: PushSummary,
): Promise<PushRun> => {
  let stopSignal: NodeJS.Signals | null = null;
  // `push` holds no lock, so there is nothing to release.
  const shutdown = installSyncShutdown({
    release: () => {},
    messages: SHUTDOWN_MESSAGES,
    onStopRequest: (signal) => {
      stopSignal ??= signal;
    },
  });
  let run: PushRun = { results: [], abort: null, total: targets.length };

  try {
    await shutdown.runPass(async () => {
      run = await pushInTurn(targets, summary, () => stopSignal);
      return false;
    });
  } finally {
    shutdown.dispose();
  }

  return run;
};

const abortLine = (abort: PushAbort): string => {
  if (abort.unattempted === 0) {
    return abort.headline;
  }

  return `${abort.headline} ${abort.unattempted} file(s) not attempted.`;
};

// The push dry run mirrors sync's --dry-run output style (a yellow preview
// header over a dim "would" list) and, like reportSummary, owns the failure
// exit code the real run would set for unresolved inputs — so a script
// previewing a wrong glob still learns it matched nothing. It can't reuse sync's
// reportDryRunPlan: that previews server records written to local files, whereas
// push previews local files sent to the server — disjoint inputs, so only the
// visual style is shared. Paths are sanitized like sync's printWritePreview: a
// directory/glob walk can surface a filename the user never typed and doesn't
// control (a synced folder, a cloned repo), so an escape sequence in a name
// can't reach the terminal live.
const reportPushDryRun = (
  filePaths: string[],
  unresolvedCount: number,
): void => {
  console.log(
    chalk.yellow(
      `Dry run — previewing ${filePaths.length} file(s); nothing will be pushed.`,
    ),
  );
  console.log(chalk.dim(`Would push ${filePaths.length} file(s):`));
  filePaths.forEach((filePath) => {
    console.log(chalk.dim(sanitizeForTerminal(`  -> ${filePath}`)));
  });

  // A wrong glob (missing/unreadable inputs) is exactly what --dry-run exists to
  // catch, so it exits non-zero like the real run would — minus the per-file
  // push failures a dry run can't produce.
  if (unresolvedCount === 0) {
    return;
  }

  process.exitCode = 1;
};

const reportFileList = (
  label: string,
  filePaths: string[],
  print: (line: string) => void,
): void => {
  if (filePaths.length === 0) {
    return;
  }

  print(`${label} (${filePaths.length} file(s)):`);
  filePaths.forEach((filePath) => {
    print(sanitizeForTerminal(`  -> ${filePath}`));
  });
};

const reportSummary = (
  run: PushRun,
  unresolvedCount: number,
  summary: PushSummary,
): void => {
  const { results, abort, total } = run;
  const succeeded = results.filter((result) => result.pushed).length;
  const failed = results.length - succeeded;

  console.log(chalk.dim(`Pushed ${succeeded}/${total} file(s) successfully.`));

  if (abort) {
    // The headline's file path and server-classified failure are both
    // untrusted, so sanitize the composed line like the per-file output above.
    console.error(chalk.redBright(sanitizeForTerminal(abortLine(abort))));
    recordError(summary, abortLine(abort));
    reportFileList("Pushed", abort.pushed, (line) =>
      console.log(chalk.greenBright(line)),
    );
    reportFileList("Not pushed", abort.notPushed, (line) =>
      console.error(chalk.redBright(line)),
    );
    reportFileList(
      "May have been pushed, check markpost before pushing again",
      abort.unconfirmed,
      (line) => console.error(chalk.yellow(line)),
    );
  }

  // A signal can stop a run whose every attempted file was pushed, so an abort
  // must force the exit code even when nothing failed.
  if (failed > 0 || unresolvedCount > 0 || abort) {
    process.exitCode = abort?.exitCode ?? 1;
  }
};

// `-` is only the stdin marker among the option args; after `--` it is a
// literal filename like any other path.
const validateStdinUsage = (
  optionArgs: string[],
  paths: string[],
): string | null => {
  const stdinCount = optionArgs.filter((arg) => arg === STDIN_ARGUMENT).length;

  if (stdinCount === 0) {
    return null;
  }

  if (stdinCount > 1) {
    return `"${STDIN_ARGUMENT}" (stdin) can only be given once.`;
  }

  if (paths.length > 1) {
    return `"${STDIN_ARGUMENT}" (stdin) cannot be combined with other paths.`;
  }

  return null;
};

const reportStdinDryRun = (note: ParsedNote): void => {
  console.log(
    chalk.yellow(
      "Dry run — previewing 1 note from stdin; nothing will be pushed.",
    ),
  );
  console.log(
    chalk.dim(
      sanitizeForTerminal(`Would push ${STDIN_LABEL} as "${note.title}"`),
    ),
  );
};

const pushStdin = async (
  readInput: ReadInput,
  summary: PushSummary,
): Promise<void> => {
  const { dryRun, json } = summary;

  if (!dryRun && !(await checkConfig(json))) {
    return;
  }

  markStarted(summary);

  const note = parseStdinNote(await readInput());

  if (dryRun) {
    warnIfTagsLineUnparseable(STDIN_LABEL, note.tagsLineUnparseable);
    reportStdinDryRun(note);
    recordDryRun(summary, [STDIN_LABEL]);
    return;
  }

  const run = await pushFiles(
    [{ filePath: STDIN_LABEL, load: () => note, locate: () => null }],
    summary,
  );
  reportSummary(run, 0, summary);
};

const pushPaths = async (
  paths: string[],
  summary: PushSummary,
): Promise<void> => {
  const { dryRun, json } = summary;

  // A dry run makes no network calls, so it doesn't need a configured token or
  // output directory — let a user confirm which files a glob matches before
  // setting up auth. The real push still requires config.
  if (!dryRun && !(await checkConfig(json))) {
    return;
  }

  markStarted(summary);

  const { files, missing, skipped } = resolveMarkdownInputs(paths);

  // Sanitize both unresolved-input lines: a `skipped` path is discovered by
  // walking a directory (resolveMarkdownInputs), so it can carry a filename
  // the user never typed and doesn't control — an escape sequence in that name
  // must not reach the terminal live. `missing` echoes a user-typed glob (lower
  // risk), but keeping both branches identical stops a reader having to work
  // out which one is trusted.
  for (const input of missing) {
    console.error(
      chalk.redBright(
        sanitizeForTerminal(`No markdown files found for "${input}".`),
      ),
    );
  }

  for (const path of skipped) {
    console.error(
      chalk.redBright(
        sanitizeForTerminal(`Skipped unreadable path "${path}".`),
      ),
    );
  }

  recordUnresolved(summary, { missing, unreadable: skipped });

  if (files.length === 0) {
    console.error(chalk.redBright(NO_FILES_MESSAGE));
    recordError(summary, NO_FILES_MESSAGE);
    process.exitCode = 1;
    return;
  }

  const unresolvedCount = missing.length + skipped.length;

  // A dry run stops before any createRecord call: report the resolved plan
  // (which sets its own failure exit code for unresolved inputs) and return.
  if (dryRun) {
    reportPushDryRun(files, unresolvedCount);
    recordDryRun(summary, files);
    return;
  }

  const run = await pushFiles(files.map(fileTarget), summary);
  reportSummary(run, unresolvedCount, summary);
};

// Split on the first `--`: args before it are flag-checked, args after it
// are literal paths (so a dash-leading filename stays pushable). The
// separator itself belongs to neither slice.
const splitArguments = (
  args: string[],
): { optionArgs: string[]; literalPaths: string[] } => {
  const separatorIndex = args.indexOf(OPTIONS_END);

  if (separatorIndex === -1) {
    return { optionArgs: args, literalPaths: [] };
  }

  return {
    optionArgs: args.slice(0, separatorIndex),
    literalPaths: args.slice(separatorIndex + 1),
  };
};

export const runPushCommand = async (
  args: string[],
  readInput: ReadInput = readStdinText,
): Promise<void> => {
  const { optionArgs, literalPaths } = splitArguments(args);

  const summary = createPushSummary({
    dryRun: args.includes(DRY_RUN_FLAG),
    json: hasJsonFlag(optionArgs),
  });
  const { json } = summary;

  if (json) {
    // Stdout carries the document and nothing else.
    routeConsoleLogToStderr();
  }

  try {
    // Reject a stray or mistyped flag (`--dryrun`, `--dry-run=1`) rather than
    // letting it fall through as a bogus path: push creates server records, so a
    // fat-fingered --dry-run must fail loud, never silently run the real push
    // when the user asked for a preview — the guard sync gives its one
    // destructive command.
    const unexpectedFlags = optionArgs.filter(
      (arg) => arg.startsWith(FLAG_PREFIX) && !PUSH_FLAGS.has(arg),
    );

    if (unexpectedFlags.length > 0) {
      failWithUsage(
        `Unexpected arguments: ${unexpectedFlags.join(" ")}`,
        USAGE,
        json,
      );
      return;
    }

    const paths = [
      ...optionArgs.filter((arg) => arg.length > 0 && !PUSH_FLAGS.has(arg)),
      ...literalPaths.filter((arg) => arg.length > 0),
    ];

    if (paths.length === 0) {
      failWithUsage("No path given.", USAGE, json);
      return;
    }

    const stdinProblem = validateStdinUsage(optionArgs, paths);

    if (stdinProblem) {
      failWithUsage(stdinProblem, USAGE, json);
      return;
    }

    if (optionArgs.includes(STDIN_ARGUMENT)) {
      await pushStdin(readInput, summary);
      return;
    }

    await pushPaths(paths, summary);
  } catch (error) {
    // Before the start, `--json` owes stderr the failure object and no prose.
    if (summary.started || !summary.json) {
      console.error(chalk.redBright(toMessage(error)));
    }

    process.exitCode = 1;
    recordThrown(summary, error);
  } finally {
    printPushSummary(summary, Number(process.exitCode ?? 0));
  }
};
