import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { authedRequest } from "#src/libs/api.js";
import { messageFromError } from "#src/libs/errors.js";
import { resolveWithinVault } from "#src/libs/filePathSafety.js";
import { hashContent } from "#src/libs/markdown.js";
import {
  getLedgerEntries,
  LedgerEntry,
  removeLedgerEntries,
} from "#src/libs/vault-ledger.js";
import { isSameVaultRoot } from "#src/libs/vault-root.js";
import {
  RecordDeletion,
  RecordDeletionList,
} from "#src/types/records.types.js";
import type { RecordDeletionListQuery } from "#src/types/vendor/markpost-api.types.js";

const DELETIONS_PATH = "/api/records/deletions";
const DELETIONS_PAGE_SIZE = 100;

// Typed against the vendored `RecordDeletionListQuery`, so a renamed or removed
// server query param fails the build (and the drift test) instead of silently
// sending a param the server ignores.
export const DELETIONS_QUERY_KEYS = {
  size: "page[size]",
  after: "page[after]",
  since: "filter[since]",
} as const satisfies { [name: string]: keyof RecordDeletionListQuery };

export type DeletionFeed = {
  tombstones: RecordDeletion[];
  // False when the server could not vouch for the whole window: no `since`
  // was given, or it predates the tombstone retention window (30 days).
  complete: boolean;
};

const buildDeletionsQuery = (since?: string, after?: string): string => {
  const params = new URLSearchParams({
    [DELETIONS_QUERY_KEYS.size]: String(DELETIONS_PAGE_SIZE),
  });

  if (since) {
    params.set(DELETIONS_QUERY_KEYS.since, since);
  }

  if (after) {
    params.set(DELETIONS_QUERY_KEYS.after, after);
  }

  return params.toString();
};

// A row without a usable uuid cannot be matched to a file, and dropping it
// would let the feed look complete, so it fails the whole read instead.
const readTombstones = (page: RecordDeletionList): RecordDeletion[] => {
  if (!Array.isArray(page.data)) {
    throw new Error(
      "The deletions feed returned no data array; refusing to treat it as complete.",
    );
  }

  return page.data.map((resource) => {
    const attributes = resource?.attributes;

    if (typeof attributes?.recordUuid !== "string") {
      throw new Error(
        "The deletions feed returned an entry without a recordUuid; refusing to treat the feed as complete.",
      );
    }

    return attributes;
  });
};

// The server pages by the last `recordUuid` returned. A page that claims more
// but yields no new cursor would loop forever or silently truncate, so it
// throws instead.
const nextCursor = (
  page: RecordDeletionList,
  pageTombstones: RecordDeletion[],
  seenCursors: Set<string>,
): string | undefined => {
  if (!page.meta?.hasMore) {
    return undefined;
  }

  const cursor = pageTombstones.at(-1)?.recordUuid;

  if (!cursor || seenCursors.has(cursor)) {
    throw new Error(
      "The deletions feed reports more pages but gave no new cursor; refusing to treat it as complete.",
    );
  }

  seenCursors.add(cursor);

  return cursor;
};

// Pages through the whole feed or throws: a truncated feed must never be
// mistaken for "nothing else was deleted", so there is no partial result.
export const fetchDeletionFeed = async (
  since?: string,
): Promise<DeletionFeed> => {
  const tombstones: RecordDeletion[] = [];
  const seenCursors = new Set<string>();
  let complete = true;
  let after: string | undefined;

  do {
    const page = (await authedRequest(
      `${DELETIONS_PATH}?${buildDeletionsQuery(since, after)}`,
    )) as RecordDeletionList;
    const pageTombstones = readTombstones(page);

    complete = complete && page.meta?.complete === true;
    tombstones.push(...pageTombstones);
    after = nextCursor(page, pageTombstones, seenCursors);
  } while (after);

  return { tombstones, complete };
};

export type PruneOutcome =
  | "remove" // tracked, untouched since the CLI wrote it
  | "missing" // tracked, but the file is already gone
  | "modified" // tracked, but edited since the CLI wrote it: left alone
  | "unsafe" // tracked, but not a plain file inside the vault: left alone
  | "elsewhere" // written under another output directory: untouched, stays tracked
  | "unlocated" // written before the vault was recorded and not found here: stays tracked
  | "forgotten"; // "unlocated", dropped from the ledger on request

export type PruneItem = {
  uuid: string;
  path: string;
  outcome: PruneOutcome;
  // The vault an "elsewhere" entry was written under.
  root?: string;
};

export type PruneOptions = {
  // Settle "unlocated" entries instead of keeping them.
  forgetUnlocated?: boolean;
};

export type PrunePlan = {
  items: PruneItem[];
  // Tombstones for records the CLI has no file for (never synced here, or
  // deleted by autoDelete); never touched.
  untrackedCount: number;
};

const resolveOrUndefined = (
  vault: string,
  path: string,
): string | undefined => {
  try {
    return resolveWithinVault(vault, path);
  } catch {
    return undefined;
  }
};

// An entry with no recorded root predates this tracking, so a missing file
// proves nothing: it may sit in the vault it was written to.
const classifyTrackedFile = (
  vault: string,
  entry: LedgerEntry,
): PruneOutcome => {
  if (entry.root !== undefined && !isSameVaultRoot(entry.root, vault)) {
    return "elsewhere";
  }

  const absolutePath = resolveOrUndefined(vault, entry.path);

  if (!absolutePath) {
    return "unsafe";
  }

  const stats = lstatSync(absolutePath, { throwIfNoEntry: false });

  if (!stats) {
    return entry.root === undefined ? "unlocated" : "missing";
  }

  if (!stats.isFile()) {
    return "unsafe";
  }

  // A read error (EACCES, EIO) is deliberately not caught: it fails the plan
  // loudly rather than settling the entry, so a transient error cannot make
  // the file permanently untracked.
  const currentHash = hashContent(readFileSync(absolutePath, "utf-8"));

  return currentHash === entry.contentHash ? "remove" : "modified";
};

// Only uuids present in the ledger (files this CLI wrote and left on the
// server) are ever considered; a tombstone's own `filePath` is deliberately
// ignored because it is server-supplied and could name any vault file.
export const planPrune = (
  tombstones: RecordDeletion[],
  vault: string,
  entries: { [uuid: string]: LedgerEntry } = getLedgerEntries(),
): PrunePlan => {
  const items: PruneItem[] = [];
  let untrackedCount = 0;

  for (const { recordUuid } of tombstones) {
    const entry = Object.hasOwn(entries, recordUuid)
      ? entries[recordUuid]
      : undefined;

    if (!entry) {
      untrackedCount += 1;
      continue;
    }

    const outcome = classifyTrackedFile(vault, entry);

    items.push({
      uuid: recordUuid,
      path: entry.path,
      outcome,
      ...(outcome === "elsewhere" ? { root: entry.root } : {}),
    });
  }

  return { items, untrackedCount };
};

const isMissingFileError = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException)?.code === "ENOENT";

const removeFile = (vault: string, path: string): PruneOutcome => {
  try {
    unlinkSync(resolveWithinVault(vault, path));
    return "remove";
  } catch (error) {
    // Vanished between planning and applying: the goal is met, but this run
    // did not remove it, so it is reported as already gone.
    if (!isMissingFileError(error)) {
      throw error;
    }

    return "missing";
  }
};

const settleItem = (
  vault: string,
  item: PruneItem,
  options: PruneOptions,
): PruneOutcome => {
  if (item.outcome === "unlocated" && options.forgetUnlocated) {
    return "forgotten";
  }

  if (item.outcome !== "remove") {
    return item.outcome;
  }

  return removeFile(vault, item.path);
};

export type AppliedItem = {
  uuid: string;
  path: string;
  outcome: PruneOutcome | "failed";
  // The vault an "elsewhere" entry was written under.
  root?: string;
  // Why the file could not be removed; only set when `outcome` is "failed".
  reason?: string;
};

export type PruneResult = {
  items: AppliedItem[];
  failures: AppliedItem[];
  // Set when the ledger could not be saved after files were already handled.
  ledgerError?: string;
};

const applyItem = (
  vault: string,
  item: PruneItem,
  options: PruneOptions,
): AppliedItem => {
  try {
    return { ...item, outcome: settleItem(vault, item, options) };
  } catch (error) {
    return { ...item, outcome: "failed", reason: messageFromError(error) };
  }
};

// Entries that stay tracked: a failed removal is retried by the next run, and a
// file that may belong to another vault (or whose vault was never recorded)
// must not be forgotten on evidence from this one.
const STAYS_TRACKED: AppliedItem["outcome"][] = [
  "failed",
  "elsewhere",
  "unlocated",
];

// Every other entry is settled (removed, already gone, or left for the user
// and reported once): the baseline moves past its tombstone, so keeping it
// would never surface it again.
//
// Entries are settled one by one and the ledger is updated even when a later
// file fails, so a partial run never leaves removed files tracked. The result
// carries every item's real outcome so the caller can report all of them.
export const applyPrune = (
  plan: PrunePlan,
  vault: string,
  options: PruneOptions = {},
): PruneResult => {
  const items = plan.items.map((item) => applyItem(vault, item, options));

  const failures = items.filter(({ outcome }) => outcome === "failed");
  const settled = items
    .filter(({ outcome }) => !STAYS_TRACKED.includes(outcome))
    .map(({ uuid }) => uuid);

  try {
    removeLedgerEntries(settled);
  } catch (error) {
    return { items, failures, ledgerError: messageFromError(error) };
  }

  return { items, failures };
};
