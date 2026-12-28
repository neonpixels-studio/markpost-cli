import { parseArgs } from "node:util";
import chalk from "chalk";
import { ERROR_STATUS, fetchRecord } from "#src/libs/records.js";
import {
  describeApiError,
  describeRequestRejection,
  isPerRecordRejection,
} from "#src/libs/api.js";
import { checkConfig } from "#src/libs/config.js";
import { printSenderWarningLine } from "#src/libs/sender-warning.js";
import { failWithMessage } from "#src/libs/errors.js";
import {
  sanitizeBlockForTerminal,
  sanitizeForTerminal,
} from "#src/libs/terminal.js";
import { failWithUsage, parseOrFailWithUsage } from "#src/libs/usage.js";
import { hasJsonFlag, printJson } from "#src/libs/output.js";
import { Record } from "#src/types/records.types.js";

export const USAGE = `Usage: markpost get <uuid...> [--json]

  uuid    One or more UUIDs of records to fetch and display
  --json  Print the record(s) as JSON instead of formatted text`;

export const runGetCommand = async (args: string[]): Promise<void> => {
  // Read `--json` straight from argv so every failure below — including an
  // unknown flag that makes `parseGetArgs` throw before it can report the
  // flag — is rendered in whichever contract the caller asked for.
  const json = hasJsonFlag(args);

  // Parse via parseOrFailWithUsage, before the fetch path, so a bad flag reports
  // the `usage` JSON code (and the usage block without --json) rather than the
  // fetch path's `fetch_failed`/generic prose — a usage error is not a fetch
  // failure (issue #208), mirroring records.ts/events.ts.
  const parsed = parseOrFailWithUsage(() => parseGetArgs(args), USAGE, json);

  if (!parsed) {
    return;
  }

  const { uuids, requestedCount } = parsed;

  if (requestedCount === 0) {
    failWithUsage("No uuid given.", USAGE, json);
    return;
  }

  try {
    if (!(await checkConfig(json))) {
      return;
    }

    // Fetch every uuid, one at a time (mirroring push's per-file loop): a
    // batch lookup is cheap since `fetchRecord` is already a single-uuid
    // request, and sequential requests keep output ordered and the server
    // unhammered. A systemic failure (auth/5xx) re-throws from `fetchRecord`,
    // aborting any not-yet-fetched uuids exactly like the single-uuid path
    // already did — but the `finally` still reports whatever was already
    // fetched before the throw, so a real result already paid for isn't
    // thrown away along with the abort (the outer catch below then reports
    // the systemic failure itself, after these partial results are out).
    const results: GetResult[] = [];

    try {
      for (const uuid of uuids) {
        results.push(await fetchResult(uuid, json));
      }
    } finally {
      reportResultsSafely(results, json, requestedCount);
    }
  } catch (error) {
    // A systemic auth/5xx failure now re-throws from fetchRecord (issue #89):
    // surface its classified, actionable message with a non-zero exit rather
    // than the generic "Failed to fetch record" a not-found (null) produces.
    // Sanitize — the message can be server-derived.
    failWithMessage(sanitizeForTerminal(describeApiError(error)), json);
  }
};

// `parseArgs` accepts any number of uuids and `--json` in either order and
// throws on an unknown flag (the command's usage catch surfaces it as a
// `usage` error, not `fetch_failed`). Every distinct positional is a
// requested uuid — none are silently dropped (issue #173). Positionals are
// filtered for blanks so a stray empty-string argument can't masquerade as a
// requested uuid (matching push's identical blank-filtering of its own
// positionals). `uuids` is deduplicated (`Set`
// preserves insertion order) so a repeated uuid — e.g. from a copy-paste or a
// shell glob — is fetched and printed once, not once per repetition; but
// `requestedCount` stays the pre-dedupe count, because it drives the
// `--json` single-object-vs-array shape decision below and that shape must
// depend only on how many uuids the caller *typed*, not on whether any of
// them happened to collide after fetching.
const parseGetArgs = (
  args: string[],
): { uuids: string[]; requestedCount: number } => {
  // `--json` is still declared so `parseArgs` accepts it rather than rejecting
  // it as unknown; its value is read from argv by `hasJsonFlag` in the caller,
  // which also survives an unrelated bad flag that makes this throw.
  const { positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
    },
  });

  const requestedUuids = positionals.filter(
    (positional) => positional.length > 0,
  );

  return {
    uuids: [...new Set(requestedUuids)],
    requestedCount: requestedUuids.length,
  };
};

// One requested uuid's outcome: the record it resolved to, or `null` when it
// couldn't be fetched. `failure` carries the server's status + error detail
// when it rejected just this uuid (a 404 vs a 422), so each reads differently;
// it is absent for a null with no server rejection (a network error, already
// logged by `fetchRecord`). A systemic failure throws instead and is handled
// by the caller's try/catch, not this shape.
interface GetResult {
  uuid: string;
  record: Record | null;
  failure?: string;
}

// A per-record server rejection becomes that uuid's own failure so the rest of
// the batch still fetches; a systemic one (auth/5xx) aborts the batch.
const fetchResult = async (uuid: string, json: boolean): Promise<GetResult> => {
  try {
    return { uuid, record: await fetchRecord(uuid, json) };
  } catch (error) {
    if (!isPerRecordRejection(error)) {
      throw error;
    }

    return { uuid, record: null, failure: describeRequestRejection(error) };
  }
};

const reportMissing = ({ uuid, failure }: GetResult, json: boolean): void => {
  const reason = failure ? `: ${sanitizeForTerminal(failure)}` : ".";

  failWithMessage(`Failed to fetch record "${uuid}"${reason}`, json);
};

// Reporting runs from the fetch loop's `finally` so a mid-batch abort still
// surfaces whatever was already fetched (see the loop's comment) — but a
// failure *while reporting* (e.g. a non-serializable record reaching
// `printJson`) must still fail loud with a non-zero exit, exactly like a
// throw straight under the outer `try` used to, rather than being swallowed
// as a log line that leaves the command exiting 0 with a stray stderr line.
// `failWithMessage` only sets `process.exitCode` and never throws, so it
// can't itself clobber a systemic error already unwinding through this
// `finally`.
const reportResultsSafely = (
  results: GetResult[],
  json: boolean,
  requestedCount: number,
): void => {
  if (results.length === 0) {
    return;
  }

  try {
    reportResults(results, json, requestedCount);
  } catch (reportError) {
    failWithMessage(
      sanitizeForTerminal(
        reportError instanceof Error
          ? reportError.message
          : String(reportError),
      ),
      json,
    );
  }
};

// A single *requested* uuid keeps the original, unwrapped shapes (one printed
// record, or nothing on stdout when it's missing) so an existing
// `markpost get <uuid> --json | jq '.title'` script or a single-record
// terminal read keeps working unchanged. Two or more requested uuids print
// every found record — as a JSON array in `--json` mode, or one after another
// separated by a blank line in text mode — and report each missing uuid
// without dropping the rest of the batch. The shape decision is keyed on how
// many uuids were *requested*, not how many results are in hand yet: a
// systemic failure can abort the batch after only one of several requested
// uuids resolved, and that partial result must still report as an array, not
// silently collapse into the single-uuid shape.
const reportResults = (
  results: GetResult[],
  json: boolean,
  requestedCount: number,
): void => {
  if (json) {
    reportJsonResults(results, requestedCount);
    return;
  }

  reportTextResults(results);
};

const reportSingleJsonResult = (result: GetResult): void => {
  const { record } = result;

  if (!record) {
    reportMissing(result, true);
    return;
  }

  printJson(record);
};

const reportJsonResults = (
  results: GetResult[],
  requestedCount: number,
): void => {
  if (requestedCount === 1) {
    reportSingleJsonResult(results[0]);
    return;
  }

  results
    .filter((result) => !result.record)
    .forEach((result) => reportMissing(result, true));

  const records = results
    .filter((result): result is GetResult & { record: Record } =>
      Boolean(result.record),
    )
    .map((result) => result.record);

  // Mirrors the single-uuid failure contract: a batch that resolved no
  // records yet (every uuid so far missing, or aborted before any success)
  // writes nothing to stdout rather than an empty `[]` a script might
  // mistake for "found nothing" instead of "failed".
  if (records.length === 0) {
    return;
  }

  printJson(records);
};

// Prints one result and returns whether a record has now been printed at
// least once — the caller threads that through `reduce` so a missing result
// (which prints nothing) doesn't shift when the next printed record's leading
// blank-line separator appears.
const printTextResult = (printedFirst: boolean, result: GetResult): boolean => {
  if (!result.record) {
    reportMissing(result, false);
    return printedFirst;
  }

  // Separate multiple printed records with a blank line; the very first one
  // (and the only one, in the single-uuid case) prints with no leading gap,
  // matching the prior single-uuid output exactly.
  if (printedFirst) {
    console.log("");
  }

  printRecord(result.record);
  return true;
};

const reportTextResults = (results: GetResult[]): void => {
  results.reduce(printTextResult, false);
};

// Every field here comes from the untrusted API response, so each is stripped
// of control/ANSI escapes before printing (see terminal.ts). The single-line
// fields use the strict sanitizer; the multi-line markdown body uses the block
// sanitizer so its newlines and indentation survive (a run-on single line would
// also break `markpost get <uuid> > note.md`).
const printRecord = (record: Record): void => {
  console.log(chalk.bold(sanitizeForTerminal(record.title)));
  console.log(`  uuid:       ${sanitizeForTerminal(record.uuid)}`);
  console.log(`  created at: ${sanitizeForTerminal(record.createdAt)}`);

  // status and syncedAt are printed only when present: markpost sends both on
  // every record, but they stay optional in the type for off-contract
  // responses, and a missing value shouldn't print a blank label.
  if (record.status) {
    console.log(`  status:     ${sanitizeForTerminal(record.status)}`);
  }

  if (record.syncedAt) {
    console.log(`  synced at:  ${sanitizeForTerminal(record.syncedAt)}`);
  }

  // Gated on CURRENT status, not presence alone: markpost's PATCH endpoint
  // only clears errorMessage when a caller explicitly sends `null` for it
  // (see the doc comment on ERROR_STATUS), so a record that has since synced
  // can still carry a stale errorMessage from an earlier failure. Printing it
  // unconditionally would show a resolved failure as if it were live.
  if (record.status === ERROR_STATUS && record.errorMessage) {
    console.log(`  error:      ${sanitizeForTerminal(record.errorMessage)}`);
  }

  printSenderWarningLine(record);

  console.log("");
  console.log(sanitizeBlockForTerminal(record.content));
};
