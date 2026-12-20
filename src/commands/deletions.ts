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
  Adoption,
  isMissingPath,
  planAdoption,
} from "#src/libs/vault-adoption.js";
import {
  getLastDeletionSync,
  getLedgerEntries,
  recordLedgerEntries,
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
  --adopt-root <old-path>
                    Treat ledger entries recorded under <old-path> as part of the
                    current output directory, for a vault folder that was moved or
                    renamed. Refused when <old-path> still exists, is the current
                    output directory, or has no ledger entries. Without --apply it
                    only reports; with --apply the entries are saved under the
                    current directory, so the flag is needed only once. Edited
                    files are still never removed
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
  adoptRoot?: string;
  since?: string;
};

const parseAdoptRoot = (values: string[] | undefined): string | undefined => {
  if (values === undefined) {
    return undefined;
  }

  if (values.length > 1) {
    throw new Error("--adopt-root can only be given once.");
  }

  if (values[0].trim() === "") {
    throw new Error("--adopt-root needs the old vault directory.");
  }

  return values[0];
};

const parseDeletionsArgs = (args: string[]): DeletionsArgs => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      apply: { type: "boolean" },
      "forget-unlocated": { type: "boolean" },
      "adopt-root": { type: "string", multiple: true },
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

  return {
    apply: values.apply ?? false,
    forgetUnlocated,
    adoptRoot: parseAdoptRoot(values["adopt-root"]),
    since,
  };
};

type AdoptionReport = { from: string; count: number };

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

// PowerShell also treats the typographic single quotes as quote characters.
const POWERSHELL_QUOTES = /['\u2018\u2019\u201A\u201B]/g;

// Single quotes stop a POSIX shell and PowerShell from expanding `$` and
// backticks in the path; they differ only in how an embedded quote is escaped.
// (cmd.exe does not honor them: the path is also printed in the report above.)
const shellQuote = (value: string): string => {
  if (process.platform === "win32") {
    return `'${value.replace(POWERSHELL_QUOTES, "$&$&")}'`;
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
};

// Only runs once files are already handled, so an unreadable root counts as
// "not known to be gone" instead of failing the report.
const isGoneRoot = (root: string): boolean => {
  try {
    return isMissingPath(root);
  } catch {
    return false;
  }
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

// Switching back is impossible once the old directory is gone for good, so the
// way out is to adopt its entries. An unmounted drive is also "gone", which is
// why this stays an alternative to switching back rather than replacing it.
const movedRootNote = (
  items: AppliedItem[],
  rerun: string,
): string | undefined => {
  const roots = [
    ...new Set(
      items
        .filter(({ outcome, root }) => outcome === "elsewhere" && root)
        .map(({ root }) => root as string),
    ),
  ].filter(isGoneRoot);

  if (roots.length === 0) {
    return undefined;
  }

  const commands = roots
    .map(
      (root) =>
        `--adopt-root ${shellQuote(sanitizeForTerminal(root))} --since ${rerun}`,
    )
    .join(" or ");

  return `If the old output directory no longer exists because it was moved or renamed to the current one, re-run with ${commands} to preview adopting its entries, then add --apply to adopt and prune them. If it is on a drive that is not mounted, mount it and switch back instead: adopting re-points the entries at the current directory for good.`;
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

const adoptionLine = (
  adoption: AdoptionReport | undefined,
  apply: boolean,
): string | undefined => {
  if (!adoption) {
    return undefined;
  }

  const outcome = apply
    ? "saved under the current output directory. Files for deletions before the recorded sync point are only pruned when --since reaches back to them"
    : "not saved: re-run with --apply to save them";

  return `Adopting ${adoption.count} ledger entr${adoption.count === 1 ? "y" : "ies"} recorded under ${sanitizeForTerminal(adoption.from)} (${outcome}).`;
};

const printReport = (
  items: AppliedItem[],
  feed: DeletionFeed,
  since: string | undefined,
  apply: boolean,
  adoption: AdoptionReport | undefined,
): void => {
  if (!feed.complete) {
    warnMessage(incompleteWarning(since));
  }

  console.log(
    `${feed.tombstones.length} deleted record(s) on the server, ${items.length} with a file the CLI wrote.`,
  );
  items.forEach((item) => console.log(describeItem(item, apply)));

  const rerun = rerunSince(since, feed.tombstones);

  [
    adoptionLine(adoption, apply),
    keptElsewhereNote(items, rerun),
    movedRootNote(items, rerun),
    keptUnlocatedNote(items, rerun),
  ].forEach((note) => note && console.log(chalk.yellow(note)));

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
  adoption: AdoptionReport | undefined,
): void => {
  printJson({
    applied: apply,
    since: since ?? null,
    complete: feed.complete,
    deletedOnServer: feed.tombstones.length,
    untracked: plan.untrackedCount,
    ...(adoption === undefined ? {} : { adopted: adoption }),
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

const adoptionReport = (adoption: Adoption): AdoptionReport => {
  return { from: adoption.from, count: Object.keys(adoption.entries).length };
};

const planForVault = (
  feed: DeletionFeed,
  vault: string,
  adoption: Adoption | undefined,
  ledger: ReturnType<typeof getLedgerEntries>,
): PrunePlan => {
  if (!adoption) {
    return planPrune(feed.tombstones, vault);
  }

  return planPrune(feed.tombstones, vault, {
    ...ledger,
    ...adoption.entries,
  });
};

// Saved before any file is removed: a ledger that cannot be written stops the
// run with nothing deleted.
const saveAdoption = (adoption: Adoption | undefined, apply: boolean): void => {
  if (apply && adoption) {
    recordLedgerEntries(adoption.entries);
  }
};

const runDeletions = async (
  { apply, forgetUnlocated, adoptRoot, since: explicitSince }: DeletionsArgs,
  json: boolean,
): Promise<void> => {
  const startedAt = Date.now();
  const storedSince = getLastDeletionSync();
  const since = explicitSince ?? storedSince;
  const vault = requireExistingOutputDirectory();
  const ledger = adoptRoot ? getLedgerEntries() : {};

  // Refused before the feed is read, so a bad flag fails offline too.
  const adoption = adoptRoot
    ? planAdoption(adoptRoot, vault, ledger)
    : undefined;
  const feed = await fetchDeletionFeed(since);
  const plan = planForVault(feed, vault, adoption, ledger);

  saveAdoption(adoption, apply);

  const result = apply
    ? applyPrune(plan, vault, { forgetUnlocated })
    : undefined;
  const items = result?.items ?? plan.items;
  const report = adoption && adoptionReport(adoption);

  if (json) {
    printJsonReport(plan, items, feed, since, apply, report);
  } else {
    printReport(items, feed, since, apply, report);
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
