import { parseArgs } from "node:util";
import chalk from "chalk";
import { describeApiError } from "#src/libs/api.js";
import { checkConfig } from "#src/libs/config.js";
import {
  AppliedItem,
  applyPrune,
  DeletionFeed,
  fetchDeletionFeed,
  planPrune,
  PrunePlan,
  PruneResult,
} from "#src/libs/deletions.js";
import {
  failWithMessage,
  warnMessage,
  warnPartialRead,
} from "#src/libs/errors.js";
import { requireExistingOutputDirectory } from "#src/libs/markdown.js";
import { printJson } from "#src/libs/output.js";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import { parseOrFailWithUsage } from "#src/libs/usage.js";
import {
  getLastDeletionSync,
  setLastDeletionSync,
} from "#src/libs/vault-ledger.js";

export const DELETIONS_USAGE = `Deletions options:
  --apply           Remove the vault files the CLI wrote for records deleted on the
                    server. Without it nothing is changed: the command only reports
                    what it would remove (dry run)
  --forget-unlocated
                    With --apply (and --since reaching back to the deletion),
                    also drop ledger entries that were written before the CLI
                    recorded their output directory and whose file is not in the
                    current one. Without it they are kept, since the file may sit
                    in another output directory
  --since <time>    ISO 8601 timestamp to read deletions from. Defaults to the last
                    time --apply completed. Markpost keeps deletions for 30 days; if
                    the window is older (or unknown) the command warns that the vault
                    may still hold notes deleted earlier
  --json            Print the result as JSON instead of formatted text`;

// The next pass starts a little before this one began, so a deletion that
// committed while this pass was reading is not missed (the feed's `since` is
// inclusive, and re-seeing a tombstone is harmless: its ledger entry is gone).
const BASELINE_OVERLAP_MS = 60_000;

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const isIsoTimestamp = (value: string): boolean =>
  ISO_TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value));

type DeletionsArgs = {
  apply: boolean;
  forgetUnlocated: boolean;
  since?: string;
};

const parseDeletionsArgs = (args: string[]): DeletionsArgs => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      apply: { type: "boolean" },
      "forget-unlocated": { type: "boolean" },
      since: { type: "string" },
      json: { type: "boolean" },
    },
  });

  // positionals[0] is the `deletions` subcommand itself.
  if (positionals.length > 1) {
    throw new Error(`Unexpected argument "${positionals[1]}".`);
  }

  const { since } = values;

  if (since !== undefined && !isIsoTimestamp(since)) {
    throw new Error(
      "--since must be an ISO 8601 timestamp with a timezone, e.g. 2026-11-01T00:00:00Z.",
    );
  }

  const forgetUnlocated = values["forget-unlocated"] ?? false;

  if (forgetUnlocated && !values.apply) {
    throw new Error("--forget-unlocated only works together with --apply.");
  }

  return { apply: values.apply ?? false, forgetUnlocated, since };
};

const OUTCOME_LABELS = {
  remove: { applied: "Removed", preview: "Would remove" },
  missing: { applied: "Already gone", preview: "Already gone" },
  modified: {
    applied: "Kept (edited since sync)",
    preview: "Would keep (edited since sync)",
  },
  unsafe: {
    applied: "Kept (not a plain file inside the vault)",
    preview: "Would keep (not a plain file inside the vault)",
  },
  elsewhere: {
    applied: "Kept (written under another output directory)",
    preview: "Would keep (written under another output directory)",
  },
  unlocated: {
    applied: "Kept (not found; its output directory was never recorded)",
    preview: "Would keep (not found; its output directory was never recorded)",
  },
  forgotten: {
    applied: "Forgotten (not found; its output directory was never recorded)",
    preview: "Forgotten (not found; its output directory was never recorded)",
  },
  failed: { applied: "Could not remove", preview: "Could not remove" },
} as const;

const describeItem = (item: AppliedItem, apply: boolean): string => {
  const label = OUTCOME_LABELS[item.outcome][apply ? "applied" : "preview"];
  const reason = item.reason ? ` (${sanitizeForTerminal(item.reason)})` : "";

  const root = item.root
    ? ` [output directory: ${sanitizeForTerminal(item.root)}]`
    : "";

  return `  ${label}: ${sanitizeForTerminal(item.path)}${root}${reason}`;
};

const incompleteWarning = (since: string | undefined): string => {
  const reason = since
    ? "older than the 30 days markpost keeps deletions"
    : "unknown (no earlier deletion sync was recorded and --since was not given)";

  return `Deletion history is not complete: the starting point is ${reason}. Notes deleted before the retained window may still be in your vault; compare it against \`markpost export\` if that matters.`;
};

const countOutcome = (
  items: AppliedItem[],
  outcome: AppliedItem["outcome"],
): number => items.filter((item) => item.outcome === outcome).length;

const earliestDeletion = (
  tombstones: DeletionFeed["tombstones"],
): string | undefined => {
  // `deletedAt` comes from the server and ends up in a command the user is
  // told to run, so only a well-formed timestamp is ever echoed.
  return tombstones
    .map(({ deletedAt }) => deletedAt)
    .filter(isIsoTimestamp)
    .sort((first, second) => Date.parse(first) - Date.parse(second))[0];
};

const rerunSince = (
  since: string | undefined,
  tombstones: DeletionFeed["tombstones"],
): string => {
  return since ?? earliestDeletion(tombstones) ?? "<time of the deletion>";
};

const keptElsewhereNote = (
  items: AppliedItem[],
  rerun: string,
): string | undefined => {
  const count = countOutcome(items, "elsewhere");

  if (count === 0) {
    return undefined;
  }

  return `${count} file(s) belong to another output directory and were left alone; their ledger entries are kept. Switch the output directory back to it and re-run with --apply --since ${rerun} to prune them (markpost only keeps deletions for 30 days).`;
};

const keptUnlocatedNote = (
  items: AppliedItem[],
  rerun: string,
): string | undefined => {
  if (countOutcome(items, "unlocated") === 0) {
    return undefined;
  }

  return `Some files were not found, but the CLI never recorded which output directory they were written to, so they are kept. If they are really gone, re-run with --apply --forget-unlocated --since ${rerun} to drop them (markpost only keeps deletions for 30 days).`;
};

const printReport = (
  items: AppliedItem[],
  feed: DeletionFeed,
  since: string | undefined,
  apply: boolean,
): void => {
  if (!feed.complete) {
    warnMessage(incompleteWarning(since));
  }

  console.log(
    `${feed.tombstones.length} deleted record(s) on the server, ${items.length} with a file the CLI wrote.`,
  );
  items.forEach((item) => console.log(describeItem(item, apply)));

  const rerun = rerunSince(since, feed.tombstones);

  [keptElsewhereNote(items, rerun), keptUnlocatedNote(items, rerun)].forEach(
    (note) => note && console.log(chalk.yellow(note)),
  );

  if (apply) {
    console.log(`Removed ${countOutcome(items, "remove")} file(s).`);
  }

  if (!apply && items.some((item) => item.outcome === "remove")) {
    console.log(chalk.yellow("Dry run: re-run with --apply to remove them."));
  }
};

const printJsonReport = (
  plan: PrunePlan,
  items: AppliedItem[],
  feed: DeletionFeed,
  since: string | undefined,
  apply: boolean,
): void => {
  printJson({
    applied: apply,
    since: since ?? null,
    complete: feed.complete,
    deletedOnServer: feed.tombstones.length,
    untracked: plan.untrackedCount,
    files: items.map(({ uuid, path, outcome, reason, root }) => ({
      uuid,
      path,
      outcome,
      ...(root === undefined ? {} : { root }),
      ...(reason === undefined ? {} : { reason }),
    })),
  });
};

// Only a fully paged feed gets here (fetchDeletionFeed throws otherwise), but
// an explicit --since later than the stored baseline (or with none stored)
// skipped the deletions before it, so moving the baseline to "now" would orphan
// those files for good. The overlap assumes the local clock is within a minute
// of the server's.
const skipsUnreadDeletions = (
  explicitSince: string | undefined,
  storedSince: string | undefined,
): boolean => {
  if (explicitSince === undefined) {
    return false;
  }

  return (
    storedSince === undefined ||
    Date.parse(explicitSince) > Date.parse(storedSince)
  );
};

const advanceBaseline = (
  explicitSince: string | undefined,
  storedSince: string | undefined,
  startedAt: number,
): void => {
  if (skipsUnreadDeletions(explicitSince, storedSince)) {
    warnMessage(
      "--since starts after deletions that were never read, so the recorded sync point was not moved. Run without --since to record one.",
    );
    return;
  }

  setLastDeletionSync(new Date(startedAt - BASELINE_OVERLAP_MS).toISOString());
};

const applyFailureMessage = (
  result: PruneResult,
  explicitSince?: string,
): string => {
  const goal =
    result.failures.length > 0
      ? "try the failed files again"
      : "save the ledger";
  const retry = explicitSince
    ? `re-run with the same --since to ${goal}`
    : `the next run will ${goal}`;
  const parts = [];

  if (result.failures.length > 0) {
    parts.push(`${result.failures.length} file(s) could not be removed`);
  }

  if (result.ledgerError) {
    parts.push(`the ledger could not be saved (${result.ledgerError})`);
  }

  return `${parts.join(" and ")}; the sync point was not moved, so ${retry}.`;
};

const finishApply = (
  result: PruneResult,
  json: boolean,
  explicitSince: string | undefined,
  storedSince: string | undefined,
  startedAt: number,
): void => {
  if (result.failures.length > 0 || result.ledgerError) {
    warnPartialRead(
      json,
      sanitizeForTerminal(applyFailureMessage(result, explicitSince)),
    );
    return;
  }

  advanceBaseline(explicitSince, storedSince, startedAt);
};

const runDeletions = async (
  { apply, forgetUnlocated, since: explicitSince }: DeletionsArgs,
  json: boolean,
): Promise<void> => {
  const startedAt = Date.now();
  const storedSince = getLastDeletionSync();
  const since = explicitSince ?? storedSince;
  const feed = await fetchDeletionFeed(since);
  const vault = requireExistingOutputDirectory();
  const plan = planPrune(feed.tombstones, vault);
  const result = apply
    ? applyPrune(plan, vault, { forgetUnlocated })
    : undefined;
  const items = result?.items ?? plan.items;

  if (json) {
    printJsonReport(plan, items, feed, since, apply);
  } else {
    printReport(items, feed, since, apply);
  }

  if (result) {
    finishApply(result, json, explicitSince, storedSince, startedAt);
  }
};

export const runDeletionsCommand = async (
  args: string[],
  json: boolean,
  usage: string,
): Promise<void> => {
  const parsed = parseOrFailWithUsage(
    () => parseDeletionsArgs(args),
    usage,
    json,
  );

  if (!parsed) {
    return;
  }

  try {
    if (!(await checkConfig(json))) {
      return;
    }

    await runDeletions(parsed, json);
  } catch (error) {
    failWithMessage(sanitizeForTerminal(describeApiError(error)), json);
  }
};
