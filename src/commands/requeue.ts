import { parseArgs } from "node:util";
import chalk from "chalk";
import { PENDING_STATUS, updateRecord } from "#src/libs/records.js";
import {
  describeApiError,
  describeRequestRejection,
  isPerRecordRejection,
} from "#src/libs/api.js";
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

const NOT_ATTEMPTED_REASON = "not attempted after an earlier systemic failure";
const REQUEST_FAILED_REASON = "the request failed";

type RequeueOutcome =
  | { uuid: string; title: string }
  | { uuid: string; reason: string; systemic: boolean };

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

const attemptRequeue = async (
  uuid: string,
  json: boolean,
): Promise<RequeueOutcome> => {
  try {
    const updated = await updateRecord(uuid, { status: PENDING_STATUS }, json);

    if (!updated) {
      return { uuid, reason: REQUEST_FAILED_REASON, systemic: false };
    }

    return { uuid, title: updated.title };
  } catch (error) {
    // A 404 is about this record only. Anything else thrown (auth, a missing
    // scope, rate limit, 5xx, timeout) would recur for every later uuid.
    const systemic = !isPerRecordRejection(error);
    const describe = systemic ? describeApiError : describeRequestRejection;

    return { uuid, reason: sanitizeForTerminal(describe(error)), systemic };
  }
};

// One PATCH per record: the single-record endpoint answers an unknown uuid with
// its own 404, so each result can be reported by name.
const requeueEach = async (
  uuids: string[],
  json: boolean,
): Promise<RequeueOutcome[]> => {
  const outcomes: RequeueOutcome[] = [];

  for (const uuid of uuids) {
    const outcome = await attemptRequeue(uuid, json);
    outcomes.push(outcome);

    if ("systemic" in outcome && outcome.systemic) {
      break;
    }
  }

  const notAttempted = uuids.slice(outcomes.length).map((uuid) => ({
    uuid,
    reason: NOT_ATTEMPTED_REASON,
    systemic: false,
  }));

  return [...outcomes, ...notAttempted];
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

const listFailures = (outcomes: RequeueOutcome[]): RequeueFailure[] =>
  outcomes.flatMap((outcome) =>
    "reason" in outcome ? [{ uuid: outcome.uuid, reason: outcome.reason }] : [],
  );

const reportFailures = (
  failed: RequeueFailure[],
  requested: number,
  json: boolean,
): void => {
  const requeued = requested - failed.length;
  const reasons = [...new Set(failed.map(({ reason }) => reason))].join("; ");
  const message = `Requeued ${requeued} of ${requested} requested record(s). Failed: ${reasons}. Re-run to retry (requeuing a record twice is harmless).`;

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

const reportOutcomes = (outcomes: RequeueOutcome[], json: boolean): void => {
  if (!json) {
    outcomes.forEach(printOutcome);
  }

  const failed = listFailures(outcomes);

  if (failed.length > 0) {
    reportFailures(failed, outcomes.length, json);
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
