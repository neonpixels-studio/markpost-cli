import { parseArgs } from "node:util";
import chalk from "chalk";
import { PENDING_STATUS, sendRecordUpdate } from "#src/libs/records.js";
import {
  ApiRequestError,
  describeApiError,
  describeRequestRejection,
  isFatalRequestError,
  isPerRecordRejection,
  isSystemicApiFailure,
  MAX_RATE_LIMIT_RETRIES_PER_FILE,
  rateLimitWaitMs,
} from "#src/libs/api.js";
import { waitUnlessInterrupted } from "#src/libs/interruptible-wait.js";
import { SIGNAL_EXIT_CODES } from "#src/libs/sync-signals.js";
import { checkConfig } from "#src/libs/config.js";
import { failWithMessage } from "#src/libs/errors.js";
import {
  JSON_ERROR_FETCH_FAILED,
  printJson,
  printJsonError,
} from "#src/libs/output.js";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import { parseOrFailWithUsage } from "#src/libs/usage.js";
import { parseUuidArguments } from "#src/libs/uuid-arguments.js";

const NOT_ATTEMPTED_REASON = "not attempted because the run stopped early";
const NO_RECORD_REASON = "the server returned no record";
const NOT_PENDING_REASON = "the server did not set the record to pending";
const MS_PER_SECOND = 1000;

type RequeueFailedOutcome = {
  uuid: string;
  reason: string;
  // The failure would recur for every later uuid, so the run stops.
  stopsRun: boolean;
  rateLimit?: ApiRequestError;
  interruptedBy?: NodeJS.Signals;
};

type RequeueOutcome = { uuid: string; title: string } | RequeueFailedOutcome;

type RequeueFailure = { uuid: string; reason: string };

// positionals[0] is the `requeue` subcommand itself.
const parseRequeueArgs = (args: string[]): string[] => {
  const { positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });

  const [, ...rawUuids] = positionals;

  return parseUuidArguments(rawUuids, {
    usageLine: "markpost records requeue <uuid...>",
    nothingDone: "Nothing was requeued.",
  });
};

// A rejection such as a 404 is about this record only. Anything else thrown
// (auth, a missing scope, rate limit, 5xx, timeout, no network) would recur for
// every later uuid, as would a 400/422, since every request has the same body.
const describeThrown = (uuid: string, error: unknown): RequeueFailedOutcome => {
  const stopsRun = !isPerRecordRejection(error) || isFatalRequestError(error);
  const reason = sanitizeForTerminal(describeRequestRejection(error));

  if (!isSystemicApiFailure(error) || !error.isRateLimited) {
    return { uuid, reason, stopsRun };
  }

  return { uuid, reason, stopsRun, rateLimit: error };
};

const attemptRequeue = async (uuid: string): Promise<RequeueOutcome> => {
  try {
    const updated = await sendRecordUpdate(uuid, { status: PENDING_STATUS });

    if (!updated) {
      return { uuid, reason: NO_RECORD_REASON, stopsRun: false };
    }

    if (updated.status !== PENDING_STATUS) {
      return { uuid, reason: NOT_PENDING_REASON, stopsRun: false };
    }

    return { uuid, title: updated.title };
  } catch (error) {
    return describeThrown(uuid, error);
  }
};

// Silent under --json, where stderr carries only the failure object.
const announceRateLimitWait = (
  waitMs: number,
  retry: number,
  json: boolean,
): void => {
  if (json) {
    return;
  }

  const seconds = Math.ceil(waitMs / MS_PER_SECOND);

  console.error(
    chalk.yellow(
      `Rate limited. Waiting ${seconds}s before retry ${retry} of ${MAX_RATE_LIMIT_RETRIES_PER_FILE} (Ctrl-C to stop).`,
    ),
  );
};

// Setting `pending` twice is harmless, so a 429 is waited out and sent again.
const requeueWithRateLimitRetry = async (
  uuid: string,
  json: boolean,
  retry = 1,
): Promise<RequeueOutcome> => {
  const outcome = await attemptRequeue(uuid);

  if (!("rateLimit" in outcome) || !outcome.rateLimit) {
    return outcome;
  }

  if (retry > MAX_RATE_LIMIT_RETRIES_PER_FILE) {
    return outcome;
  }

  const waitMs = rateLimitWaitMs(outcome.rateLimit);
  announceRateLimitWait(waitMs, retry, json);
  const interruptedBy = await waitUnlessInterrupted(waitMs);

  if (interruptedBy) {
    const reason = `interrupted by ${interruptedBy} while rate limited`;

    return { ...outcome, reason, interruptedBy };
  }

  return requeueWithRateLimitRetry(uuid, json, retry + 1);
};

const printOutcome = (outcome: RequeueOutcome): void => {
  if ("reason" in outcome) {
    console.error(
      chalk.redBright(`Failed to requeue ${outcome.uuid}: ${outcome.reason}`),
    );
    return;
  }

  console.log(
    chalk.greenBright(
      sanitizeForTerminal(`Requeued "${outcome.title}" (${outcome.uuid})`),
    ),
  );
};

// Printed as each result arrives, so a killed run still shows what it did.
const reportProgress = (outcome: RequeueOutcome, json: boolean): void => {
  if (json) {
    return;
  }

  printOutcome(outcome);
};

const skipRemaining = (uuids: string[], json: boolean): RequeueOutcome[] => {
  const skipped = uuids.map((uuid) => ({
    uuid,
    reason: NOT_ATTEMPTED_REASON,
    stopsRun: false,
  }));
  skipped.forEach((outcome) => reportProgress(outcome, json));

  return skipped;
};

// One PATCH per record: the single-record endpoint answers an unknown uuid with
// its own 404, so each result can be reported by name.
const requeueEach = async (
  uuids: string[],
  json: boolean,
): Promise<RequeueOutcome[]> => {
  const outcomes: RequeueOutcome[] = [];

  for (const [index, uuid] of uuids.entries()) {
    const outcome = await requeueWithRateLimitRetry(uuid, json);
    reportProgress(outcome, json);
    outcomes.push(outcome);

    if ("stopsRun" in outcome && outcome.stopsRun) {
      return [...outcomes, ...skipRemaining(uuids.slice(index + 1), json)];
    }
  }

  return outcomes;
};

const listFailures = (outcomes: RequeueOutcome[]): RequeueFailure[] =>
  outcomes.flatMap((outcome) =>
    "reason" in outcome ? [{ uuid: outcome.uuid, reason: outcome.reason }] : [],
  );

// Each distinct cause once; the uuids skipped after a stop add none of their own.
const summarizeReasons = (failed: RequeueFailure[]): string => {
  const reasons = failed
    .filter(({ reason }) => reason !== NOT_ATTEMPTED_REASON)
    .map(({ reason }) => reason.replace(/\.$/, ""));

  return [...new Set(reasons)].join("; ");
};

const reportFailures = (
  failed: RequeueFailure[],
  requested: number,
  json: boolean,
): void => {
  const requeued = requested - failed.length;
  const message = `Requeued ${requeued} of ${requested} requested record(s). Failed: ${summarizeReasons(failed)}. Re-run to retry (requeuing a record twice is harmless).`;

  if (!json) {
    failWithMessage(message);
    return;
  }

  process.exitCode = 1;
  printJsonError(JSON_ERROR_FETCH_FAILED, message, {
    requeued,
    requested,
    failed,
  });
};

const exitForInterruption = (outcomes: RequeueOutcome[]): void => {
  const interruptedBy = outcomes
    .map((outcome) =>
      "interruptedBy" in outcome ? outcome.interruptedBy : null,
    )
    .find(Boolean);

  if (!interruptedBy) {
    return;
  }

  process.exitCode = SIGNAL_EXIT_CODES[interruptedBy];
};

const reportOutcomes = (outcomes: RequeueOutcome[], json: boolean): void => {
  const failed = listFailures(outcomes);

  if (failed.length > 0) {
    reportFailures(failed, outcomes.length, json);
    exitForInterruption(outcomes);
    return;
  }

  if (json) {
    printJson({ requeued: outcomes.length, requested: outcomes.length });
    return;
  }

  console.log(
    chalk.yellow(
      `${outcomes.length} record(s) pending for the next sync run (see the README for files that still exist locally).`,
    ),
  );
};

// `requeue <uuid...>` sets records back to pending so the next sync writes them
// again. The written-files ledger is left alone: sync uses it to rewrite an
// untouched file in place and to keep an edited one.
export const runRequeueCommand = async (
  args: string[],
  json: boolean,
  usage: string,
): Promise<void> => {
  const uuids = parseOrFailWithUsage(() => parseRequeueArgs(args), usage, json);

  if (!uuids) {
    return;
  }

  try {
    if (!(await checkConfig(json))) {
      return;
    }

    reportOutcomes(await requeueEach(uuids, json), json);
  } catch (error) {
    failWithMessage(sanitizeForTerminal(describeApiError(error)), json);
  }
};
