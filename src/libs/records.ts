import {
  ApiRequestError,
  ApiTimeoutError,
  authedRequest,
  isFatalRequestError,
  isPermanentApiFailure,
  isSystemicApiFailure,
  logApiFailure,
  rethrowIfTimeout,
  unwrapResourceAttributes,
  unwrapResourceCollection,
  InvalidBaseUrlError,
} from "#src/libs/api.js";
import { logErrorMessage } from "#src/libs/errors.js";
import {
  ApiDeleteMeta,
  ApiDeleteResponse,
  ApiPaginationLinks,
} from "#src/types/api.types.js";
import {
  Record,
  PaginatedRecordsMeta,
  RecordApiResponse,
  RecordListApiResponse,
} from "#src/types/records.types.js";

// markpost's record lifecycle statuses (server/db/schema.ts RECORD_STATUSES).
// The sync only ever wants records not yet written to disk, so it fetches
// `pending` and, once a record is written, PATCHes it to `synced`.
export const PENDING_STATUS = "pending";
const SYNCED_STATUS = "synced";
// markpost's PATCH /api/records only touches fields present in the request
// body (server/api/records/index.patch.ts `buildItemPayload`) — moving a
// record's status away from `error` does NOT itself clear `errorMessage`,
// and `buildBulkRecordPayload` below never sends it. So `errorMessage` can
// stay populated on the server after a record has since synced; printing it
// must gate on the record's CURRENT status, not on `errorMessage` alone, to
// avoid showing a resolved failure as if it were live (mirrors markpost's own
// `isErrorRecord` gate in `app/components/RecordDetailModal.vue`).
export const ERROR_STATUS = "error";

// Per-record result of a bulk mark-synced run (see `markRecordsSynced`, which
// PATCHes records in chunks of up to MAX_MARK_SYNCED_BATCH_SIZE). `MARK_SYNCED`
// — the server returned this record among the ones it updated. `MARK_FAILED` —
// the record's chunk failed (a non-timeout, non-request-shape error), or the
// server didn't return this uuid (partial success); it stays pending to re-sync
// next run. A plain chunk failure doesn't stop the run, but a systemic one
// (auth/rate-limit/5xx) aborts the remaining chunks — see `markSyncedChunk`.
// `MARK_TIMED_OUT` — the record's chunk hit the request timeout, a signal the
// server is hung; the run stops there rather than paying the full timeout on
// every remaining chunk. `MARK_ABORTED` — the chunk was rejected with a
// request-shape 4xx (a malformed-payload 400 or a contract-validation 422, NOT
// an auth 401/403 or a transient 429): the CLI builds every chunk's payload
// identically, so once a SECOND chunk is rejected the same way with nothing
// synced the run aborts rather than fire the same doomed request again (a lone
// rejection isn't enough — see `markRecordsSynced`).
//
// Whether an abort ALSO stops the autoSync daemon is a run-level decision, not a
// per-record tag: a permanent systemic failure (dead token / forbidden account:
// 401/403) recurs every pass, so the run reports `abortReason: 'permanent'` (see
// `MarkAbortReason`) and the caller shuts the daemon down. A transient systemic
// failure (429/5xx) still aborts the remaining chunks but keeps the daemon alive
// to retry next pass. Either way the affected records stay `MARK_FAILED`.
//
// Values are prefixed (`mark-*`) so they never collide with the wire
// `SYNCED_STATUS = 'synced'` above: these are internal outcome tags, not the
// status string sent to the server, and an accidental cross-comparison should
// not silently type-check as equal.
export const MARK_SYNCED = "mark-synced";
export const MARK_FAILED = "mark-failed";
export const MARK_TIMED_OUT = "mark-timed-out";
export const MARK_ABORTED = "mark-aborted";

export type MarkSyncedOutcome =
  | typeof MARK_SYNCED
  | typeof MARK_FAILED
  | typeof MARK_TIMED_OUT
  | typeof MARK_ABORTED;

// markpost paginates with a cursor: each response's `links.next` embeds the
// `page[after]` cursor to request the following page, and is `null` once
// `meta.hasMore` is false. Extracting it from the link (rather than
// re-deriving it from the last record) keeps the CLI decoupled from the
// server's cursor implementation.
//
// This intentionally avoids `URLSearchParams`, which decodes
// `application/x-www-form-urlencoded` and would turn a literal `+` in the
// cursor value into a space; a plain percent-decode of the raw param
// preserves the cursor exactly as the server sent it. The key itself is
// matched after percent-decoding too, since markpost's own link builder
// (`server/utils/response.ts`) produces it as `page%5Bafter%5D=...` via
// `URLSearchParams`, not the literal `page[after]=...`.
// A malformed percent-encoding (e.g. a lone `%`) throws from
// `decodeURIComponent`. Treat that as "no cursor" rather than letting it
// crash `fetchAllRecords` and discard every page already collected.
const decodePercentEncoding = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

const extractAfterCursor = (
  next: string | null | undefined,
): string | undefined => {
  if (!next) {
    return undefined;
  }

  const queryString = next.slice(next.indexOf("?") + 1);

  for (const pair of queryString.split("&")) {
    // Split on the first `=` only, so a value that itself contains an
    // unencoded `=` (e.g. base64 padding) isn't truncated.
    const separatorIndex = pair.indexOf("=");
    const rawKey = separatorIndex === -1 ? pair : pair.slice(0, separatorIndex);

    if (decodePercentEncoding(rawKey) !== "page[after]") {
      continue;
    }

    const rawValue =
      separatorIndex === -1 ? "" : pair.slice(separatorIndex + 1);

    return decodePercentEncoding(rawValue);
  }

  return undefined;
};

// markpost's allowed `sort` values (server/utils/recordListQuery.ts).
export const RECORD_SORTS = ["createdAt", "-createdAt"] as const;
export type RecordSort = (typeof RECORD_SORTS)[number];

// The list filters markpost's `GET /api/records` validates and applies (see
// markpost `server/api/records/index.get.ts`): `filter[source]`,
// `filter[status]`, and `filter[q]`. The CLI passes the raw values straight
// through and does not re-implement the server's validation logic here (an
// invalid `filter[source]` is rejected server-side and surfaced); markpost
// stays the single source of truth for which values are allowed, so the two
// can't drift.
//
// Exceptions, mirrored on purpose: `tags` (repeated `filter[tag]`, AND
// semantics) is checked client-side for empty values and commas, and `sort`
// against RECORD_SORTS, so a typo fails before a request is sent. Update
// RECORD_SORTS when markpost's allowed sorts change.
export type RecordListFilters = {
  source?: string;
  status?: string;
  search?: string;
  tags?: string[];
  sort?: RecordSort;
};

// The scalar filters, one query param each. `tags` and `sort` are emitted
// separately in `buildRecordsQuery`.
type ScalarFilterKey = Exclude<keyof RecordListFilters, "tags" | "sort">;

// markpost splits each `filter[tag]` value on this (server/utils/recordListQuery.ts),
// so a tag containing it can't be matched.
export const TAG_DELIMITER = ",";
const TAG_QUERY_KEY = "filter[tag]";
const SORT_QUERY_KEY = "sort";

// A read either succeeded (`ok: true`) or the INITIAL page fetch failed
// (`ok: false`). Collapsing a failed initial fetch to an empty array — the old
// behavior — made a network/auth error indistinguishable from "no pending
// records", so `sync` reported success and exited 0 while syncing nothing: a
// fail-loud violation that silently masked sync failures in cron. This mirrors
// `fetchSettings`'s `SettingsReadResult` so the caller must handle the failure
// explicitly rather than reading a bare array that hides it.
//
// On success, `records` may be empty (a legitimately empty account) and
// `partial` reports whether a LATER page failed mid-pagination. We keep the
// pages already collected (discarding them would be worse), but flag the read
// incomplete rather than silently returning a truncated result the caller
// can't tell apart from a complete one — the same fail-loud concern one page
// in. The caller surfaces `partial` (warn + non-zero exit); the unfetched
// pages stay on the server for a later run.
//
// `partial` covers only NON-systemic later-page failures (a transient network
// blip, a malformed page). A systemic failure (auth/5xx) or a request timeout
// on ANY page — including a later one — rejects instead: `fetchPaginatedRecords`
// re-throws it and this function has no catch, so the whole read fails loud and
// discards the pages already collected (a dead token or down server will only
// keep failing). Those cases never reach the `{ ok: true, partial: true }`
// shape; the caller's catch surfaces the classified cause.
export type FetchAllRecordsResult =
  { ok: true; records: Record[]; partial: boolean } | { ok: false };

// Maps each CLI filter to the exact query-param name markpost expects. `q`
// (not `search`) is markpost's title/content search parameter.
// A mapped type, not `Record<...>`: this module imports a `Record` record
// type from records.types.js, which shadows TypeScript's global `Record`
// utility.
const FILTER_QUERY_KEYS: { [Key in ScalarFilterKey]-?: string } = {
  source: "filter[source]",
  status: "filter[status]",
  search: "filter[q]",
};

const DEFAULT_PAGE_SIZE = 100;

// `json` is threaded straight through to `fetchPaginatedRecords` (see its doc
// comment) so a page-level failure stays silent on stderr under `--json`,
// matching the command's own JSON failure contract for the read as a whole.
export const fetchAllRecords = async (
  filters: RecordListFilters = {},
  json = false,
): Promise<FetchAllRecordsResult> => {
  const initial = await fetchPaginatedRecords(
    undefined,
    DEFAULT_PAGE_SIZE,
    filters,
    json,
  );

  // Return `{ ok: false }` rather than `[]` so the caller can tell a failed
  // request apart from a genuinely empty result. This matters most for
  // filtered listings: markpost rejects an invalid `filter[source]` with a
  // 400, and returning `[]` here would render that as "No records found.", a
  // silent failure. fetchPaginatedRecords has already logged the underlying
  // cause; the command surfaces the failure and exits non-zero. A NON-systemic
  // subsequent-page failure (`null`) still returns the pages already collected
  // and flags `partial` so progress isn't discarded; a systemic failure or a
  // timeout on any page instead re-throws (see the type doc above), so the
  // whole read fails loud rather than writing/deleting a partial set.
  if (!initial) {
    return { ok: false };
  }

  const records = [initial.records];
  const seenCursors = new Set<string>();
  let partial = false;

  // Resolve the next cursor from a page. The server signals "more pages" via
  // either `links.next` or `meta.hasMore` — and since `fetchPaginatedRecords`
  // defaults a malformed `links` to `next: null`, `hasMore` can be the only
  // surviving signal. If the page says there's more but yields no usable cursor
  // (null/malformed link, missing `page[after]`, or the `hasMore`-only case),
  // the server had pages we can't follow, so flag the read incomplete rather
  // than treating it as a clean end of pagination.
  const nextCursorFrom = (page: {
    meta: PaginatedRecordsMeta;
    links: ApiPaginationLinks;
  }): string | undefined => {
    const cursor = extractAfterCursor(page.links.next);

    if ((page.links.next || page.meta.hasMore) && !cursor) {
      partial = true;
    }

    return cursor;
  };

  let after = nextCursorFrom(initial);

  while (after) {
    // `seenCursors` bounds the loop against any repeating cursor (not just an
    // immediate repeat), so a misbehaving server can't hang the CLI. A repeat
    // means the server looped us over already-fetched pages while still
    // advertising more, so stop but flag the truncation.
    if (seenCursors.has(after)) {
      partial = true;
      break;
    }

    seenCursors.add(after);
    const subsequent = await fetchPaginatedRecords(
      after,
      DEFAULT_PAGE_SIZE,
      filters,
      json,
    );

    if (!subsequent) {
      // A later page failed NON-systemically (`fetchPaginatedRecords` already
      // logged why, unless `json` suppressed it). Stop, but mark the read
      // incomplete so the caller doesn't present a truncated set as the
      // whole. A systemic failure or timeout on this page wouldn't reach
      // here — it re-throws out of this loop instead.
      partial = true;
      break;
    }

    records.push(subsequent.records);
    after = nextCursorFrom(subsequent);
  }

  return { ok: true, records: records.flat(1) as Record[], partial };
};

// Emits `page[size]`/`page[after]` plus whichever of markpost's list filters
// (`filter[source]`, `filter[status]`, `filter[q]`, repeated `filter[tag]`) and
// `sort` the caller supplied.
// markpost's GET /api/records returns every status when no `filter[status]` is
// given (server/api/records/index.get.ts), so scoping the sync to pending is
// the caller's job (see the `PENDING_STATUS` call in src/index.ts) — this keeps
// `records list` free to page any status the user asks for.
const buildRecordsQuery = (
  size: number,
  after: string | undefined,
  filters: RecordListFilters,
): string => {
  const params = [`page[size]=${size}`];

  if (after) {
    params.push(`page[after]=${encodeURIComponent(after)}`);
  }

  const filterKeys = Object.keys(FILTER_QUERY_KEYS) as ScalarFilterKey[];

  for (const filterKey of filterKeys) {
    const value = filters[filterKey];

    if (!value) {
      continue;
    }

    params.push(`${FILTER_QUERY_KEYS[filterKey]}=${encodeURIComponent(value)}`);
  }

  // Repeated `filter[tag]` params: markpost ANDs them (a record must carry
  // every tag).
  for (const tag of filters.tags ?? []) {
    params.push(`${TAG_QUERY_KEY}=${encodeURIComponent(tag)}`);
  }

  if (filters.sort) {
    params.push(`${SORT_QUERY_KEY}=${encodeURIComponent(filters.sort)}`);
  }

  return params.join("&");
};

// `json` suppresses the plain-text `logApiFailure` diagnostic below for a
// non-systemic failure: under `--json`, stderr must carry only the unified
// `{ error, message }` object the command layer writes once the read
// settles (see the JSON failure contract in the README), not this
// function's own prose line ahead of it. A systemic failure still throws
// unconditionally either way — that path is handled by the command's outer
// catch, which already respects `--json`.
export const fetchPaginatedRecords = async (
  after?: string,
  size: number = DEFAULT_PAGE_SIZE,
  filters: RecordListFilters = {},
  json = false,
): Promise<{
  records: Record[];
  meta: PaginatedRecordsMeta;
  links: ApiPaginationLinks;
} | null> => {
  try {
    const body = (await authedRequest(
      `/api/records?${buildRecordsQuery(size, after, filters)}`,
    )) as RecordListApiResponse;

    const records = unwrapResourceCollection(
      "fetchPaginatedRecords",
      body,
      "record",
    );

    // `meta`/`links` fall back to conservative defaults, field by field
    // (rather than an unchecked cast of a possibly-partial object), if a
    // response is ever malformed: `hasMore: false` and `next: null` both
    // stop pagination instead of the caller crashing on `undefined.hasMore`
    // or looping forever chasing a cursor that was never there.
    //
    // `total` falls back to the pre-filter resource count (not
    // `records.length`, which has already dropped any unusable resources) —
    // when `meta` is also missing, the fallback should still describe how
    // many resources the server actually sent, not how many survived the
    // attributes check.
    const resourceCount = (body.data ?? []).length;
    const rawMeta = body.meta as Partial<PaginatedRecordsMeta> | undefined;
    const meta: PaginatedRecordsMeta = {
      total: rawMeta?.total ?? resourceCount,
      size: rawMeta?.size ?? size,
      hasMore: rawMeta?.hasMore ?? false,
    };
    const rawLinks = body.links as Partial<ApiPaginationLinks> | undefined;
    const links: ApiPaginationLinks = {
      next: rawLinks?.next ?? null,
      prev: rawLinks?.prev ?? null,
    };

    return { records, meta, links };
  } catch (error) {
    // Auth (401/403), rate-limit (429), and 5xx failures doom every page of
    // the read, not just this one, so surface them to the caller to fail-fast
    // (mirroring createRecord) instead of collapsing them to null — which
    // fetchAllRecords can't tell apart from a genuinely empty result and would
    // report as a silent "No new records" success (issue #89).
    if (isSystemicApiFailure(error)) {
      throw error;
    }

    // Config error, not a per-page failure: surface it in --json mode too so
    // the reason isn't collapsed into the generic failure message.
    if (error instanceof InvalidBaseUrlError) {
      throw error;
    }

    if (!json) {
      logApiFailure(`fetchPaginatedRecords`, error);
    }

    return null;
  }
};

// markpost's POST /api/records validates `tags` as an array when present
// (server/api/records/index.post.ts validateTagsShape) but treats it as fully
// optional — an absent key is not the same as an empty array to the caller
// (`push` created a record with no tags key at all before issue #170), so an
// empty/absent `tags` is omitted here rather than sent as `[]`, preserving
// that prior shape for the common tagless push.
type CreateRecordAttributes = {
  title: string;
  content: string;
  tags?: string[];
  status?: string;
  syncedAt?: string;
  filePath?: string;
};

// A note that is already a file in the vault: created as synced so the next
// sync neither writes it again nor deletes it. `filePath` is null when markpost
// cannot store the note's path.
export type SyncedFile = {
  filePath: string | null;
};

// Unlike PATCH, which stamps `syncedAt` itself and rejects a client value,
// markpost's POST stores what is sent and never fills it in.
const buildSyncedAttributes = ({ filePath }: SyncedFile) => {
  const synced = { status: SYNCED_STATUS, syncedAt: new Date().toISOString() };

  if (filePath === null) {
    return synced;
  }

  return { ...synced, filePath };
};

const buildCreateRecordAttributes = (
  title: string,
  content: string,
  tags: string[],
  syncedFile: SyncedFile | null,
): CreateRecordAttributes => {
  const attributes: CreateRecordAttributes = { title, content };

  if (tags.length > 0) {
    attributes.tags = tags;
  }

  if (!syncedFile) {
    return attributes;
  }

  return { ...attributes, ...buildSyncedAttributes(syncedFile) };
};

export const createRecord = async (
  title: string,
  content: string,
  tags: string[] = [],
  syncedFile: SyncedFile | null = null,
): Promise<Record | null> => {
  try {
    const body = (await authedRequest("/api/records", {
      method: "POST",
      headers: {
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "records",
          attributes: buildCreateRecordAttributes(
            title,
            content,
            tags,
            syncedFile,
          ),
        },
      }),
    })) as RecordApiResponse;

    return unwrapResourceAttributes(body);
  } catch (error) {
    // Any server rejection is re-thrown with its status and error detail so
    // the caller can report it: a systemic one (auth/5xx) dooms every other
    // record in a bulk push so the caller aborts on it, while a per-file 4xx
    // (a 422 on this record's own value) is reported for just that file —
    // returning null would collapse both into one generic failure.
    if (error instanceof ApiRequestError) {
      throw error;
    }

    // `logApiFailure` re-throws a timeout (fail loud) and logs everything else.
    logApiFailure(`createRecord["${title}"]`, error);

    return null;
  }
};

// markpost's bulk update handler (server/api/records/index.patch.ts) caps each
// PATCH /api/records request at this many records (`MAX_UPDATE_BATCH_SIZE`); a
// larger `records[]` array is rejected with a 422. The CLI chunks to this size
// so a first sync of hundreds of records settles in `ceil(N / 100)` requests
// instead of one PATCH per record — the whole point of moving off the per-uuid
// endpoint (issue #123).
export const MAX_MARK_SYNCED_BATCH_SIZE = 100;

// One record the CLI wants marked synced: the uuid to update and the
// vault-relative path (with `/` separators) markpost stores so its UI can show
// where the note landed. Relative, not absolute, so the stored value carries no
// home directory and round-trips as `record.filePath` on a re-queue (see
// `buildBulkRecordPayload`); the caller derives it from the absolute write path
// via `toVaultRelativePath`.
export type MarkSyncedItem = {
  uuid: string;
  filePath: string;
};

// Why a mark-synced run stopped early, or `null` if it ran every chunk. One
// discriminant (not adjacent booleans) so the reason can't be self-contradictory.
// `'timeout'` — a chunk hit the request timeout (hung server), retried next pass.
// `'permanent'` — a chunk hit a permanent systemic failure (dead token / forbidden
// account: 401/403) that recurs every pass, so the caller ALSO stops the autoSync
// daemon. `'transient'` — a chunk hit a transient systemic failure (429/5xx): the
// run stops early to back off (trailing chunks skipped) but the daemon stays alive
// to retry, and the caller can say the run stopped short. `'request-shape'` — two
// consecutive chunks were rejected with the SAME request-shape 4xx (400/422) and
// nothing had synced, so the payload envelope itself is wrong: the run aborts (its
// stopping chunk re-tagged `MARK_ABORTED`) but the daemon stays alive, since the
// next pass may build a valid request. `null` — the run completed every chunk (any
// failures were per-chunk, not systemic).
export type MarkAbortReason =
  "timeout" | "permanent" | "transient" | "request-shape" | null;

// Outcome of a whole bulk mark-synced run. `outcomes` holds one entry per
// record in the ORIGINAL input order, so the caller can align each result back
// to its record by index. On an abort (a timeout, a systemic auth/rate-limit/
// 5xx failure, or a repeated request-shape 4xx) it's shorter than the input: the
// chunk that aborted and every chunk after it were never confirmed, so those
// trailing records have no outcome and the caller treats them as still pending.
// `abortReason` records why (if) the run stopped early — the caller words its
// report from it and, in particular, stops the daemon only on `'permanent'`.
export type MarkSyncedResult = {
  outcomes: MarkSyncedOutcome[];
  abortReason: MarkAbortReason;
};

// The `records[]` item markpost's bulk PATCH expects: the uuid to match plus
// the attributes to set. The CLI always sets `status` and `filePath` together
// — moving a written record out of `pending` so the next run's pending-only
// fetch skips it. `filePath` is the vault-relative path the record was written
// to (with `/` separators), sent deliberately: markpost stores it so its UI can
// show where a synced note landed, and hands it back as `record.filePath` when
// the record is re-queued so the next sync writes to the same place. Relative,
// not absolute, so the stored value never embeds the user's home directory (see
// `MarkSyncedItem`). `syncedAt` is
// deliberately NOT sent: markpost's PATCH /api/records rejects any request
// that includes a client-supplied `syncedAt` with a 422 (markpost#271 on this
// bulk endpoint, markpost#297 on the single-uuid endpoint) and stamps it
// itself when the update moves a record to "synced" — the server, not the
// client clock, is authoritative for when a record actually synced.
const buildBulkRecordPayload = (item: MarkSyncedItem) => {
  return {
    uuid: item.uuid,
    status: SYNCED_STATUS,
    filePath: item.filePath,
  };
};

// Reads the `meta.updated` count off a bulk-PATCH response, if present. markpost
// sends it alongside `data` (server/api/records/index.patch.ts); it's the
// corroborating signal used only when `data` itself is unreadable.
const updatedCountFromMeta = (
  body: RecordListApiResponse,
): number | undefined => {
  const meta = body.meta as { updated?: unknown } | undefined;

  return typeof meta?.updated === "number" ? meta.updated : undefined;
};

// Maps one chunk's request outcome to a per-item result. markpost returns the
// records it actually updated as the `data` collection (always an array;
// foreign/nonexistent uuids are silently dropped, mirroring the bulk delete
// endpoint), so a uuid present there was synced and one absent stays `pending`
// and is reported `MARK_FAILED` — that per-uuid diff is what gives the CLI real
// partial-failure detection across a 100-record chunk, rather than trusting a
// bare 2xx.
//
// If `data` is ever NOT an array (an off-contract or proxied response the
// declared contract never produces), the per-uuid diff can't run, so fall back
// to the corroborating `meta.updated` count: a full count means the whole chunk
// was accepted (all `MARK_SYNCED`); anything else fails the chunk loud so its
// records retry next run rather than being silently reported synced.
const outcomesFromResponse = (
  items: MarkSyncedItem[],
  body: RecordListApiResponse,
): MarkSyncedOutcome[] => {
  if (!Array.isArray(body.data)) {
    const wholeChunkAccepted = updatedCountFromMeta(body) === items.length;

    return items.map(() => (wholeChunkAccepted ? MARK_SYNCED : MARK_FAILED));
  }

  const updated = unwrapResourceCollection("markRecordsSynced", body, "record");
  const updatedUuids = new Set(updated.map((record) => record.uuid));

  return items.map((item) =>
    updatedUuids.has(item.uuid) ? MARK_SYNCED : MARK_FAILED,
  );
};

// The result of PATCHing one chunk, from the chunk's OWN perspective: a per-item
// outcome list, why (if) the chunk failed in a way that bears on the run, and (for
// a `'request-shape'` failure only) the server's error message. `abortReason`
// carries WHY: `'timeout'` and `'permanent'` distinguish the hung-server and
// dead-token cases (the latter also stops the daemon), `'transient'` a systemic
// 429/5xx (aborts this run, daemon lives), and `'request-shape'` a 400/422 whose
// envelope looks wrong. `'timeout' | 'permanent' | 'transient'` each doom every
// remaining chunk, so `markRecordsSynced` aborts on them immediately; a lone
// `'request-shape'` does NOT — the run aborts only once a SECOND consecutive chunk
// is rejected with the SAME `message` (see `markRecordsSynced`), so `message` lets
// the caller compare a categorical envelope rejection (same message twice) against
// two isolated per-record rejections that only happen to both 4xx. `null` is the
// plain success/per-chunk-failure case that doesn't abort. `message` is null for
// every non-request-shape result.
type MarkSyncedChunkResult = {
  outcomes: MarkSyncedOutcome[];
  abortReason: MarkAbortReason;
  message: string | null;
};

// PATCHes one chunk (<= MAX_MARK_SYNCED_BATCH_SIZE records) synced in a single
// bulk request. Routes through the shared `authedRequest` seam (like every
// other call): it attaches the bearer token, asserts success (throwing on a
// non-2xx, an errors-carrying 2xx, or an unparseable body such as an HTML error
// page behind a 200), and inherits the request timeout so a stalled connection
// can't hang the sync forever. A failure here is logged, not re-thrown — this
// is non-critical post-write bookkeeping (the files are already on disk), so a
// failed chunk simply leaves its records `pending` to re-sync next run.
//
// A timeout maps every item to `MARK_TIMED_OUT` and reports `abortReason:
// 'timeout'` (a hung server would burn the full request timeout on every
// remaining chunk). A PERMANENT systemic failure (dead token / forbidden account:
// 401/403) maps every item to `MARK_FAILED` and reports `'permanent'` so the
// caller aborts AND additionally stops the autoSync daemon, which can't clear it
// on retry (matching the delete path). A transient systemic failure (rate-limit/
// 5xx) reports `'transient'` — the caller aborts to back off rather than hammering
// a server that just rejected the burst (the same rule the fetch helpers apply via
// `isSystemicApiFailure`), but keeps the daemon alive. A request-shape 4xx (a
// malformed-payload 400 or a contract-validation 422) maps every item to
// `MARK_FAILED` and reports `'request-shape'` plus the server's error message: the
// chunk was attempted and rejected, so its records are a plain failure UNLESS the
// run actually aborts — `markRecordsSynced` aborts only on a SECOND consecutive
// same-message rejection and re-tags just the chunk it stops on to `MARK_ABORTED`,
// so a completed run never leaves a stray `MARK_ABORTED`. Any other (per-chunk)
// failure maps to `MARK_FAILED` with `abortReason: null` — a later chunk may still
// succeed. A 4xx delivered as an HTML error page (a WAF/proxy interstitial) throws
// unparseable before it can be classified, so it degrades to that plain failure
// rather than aborting on a misread status.
const markSyncedChunk = async (
  items: MarkSyncedItem[],
): Promise<MarkSyncedChunkResult> => {
  try {
    const body = (await authedRequest("/api/records", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "records",
          attributes: {
            records: items.map(buildBulkRecordPayload),
          },
        },
      }),
    })) as RecordListApiResponse;

    return {
      outcomes: outcomesFromResponse(items, body),
      abortReason: null,
      message: null,
    };
  } catch (error) {
    // Identify the chunk by its uuid range so a stderr reader can tell which
    // records this failure left pending without cross-referencing the caller's
    // own per-record report.
    const firstUuid = items[0]?.uuid;
    const lastUuid = items[items.length - 1]?.uuid;
    logErrorMessage(
      `markRecordsSynced[${firstUuid}..${lastUuid}, ${items.length} record(s)]`,
      error instanceof Error ? error.message : String(error),
    );

    // A timeout gets its own outcome and aborts so the caller doesn't pay the
    // full request timeout on every remaining chunk.
    if (error instanceof ApiTimeoutError) {
      return {
        outcomes: items.map(() => MARK_TIMED_OUT),
        abortReason: "timeout",
        message: null,
      };
    }

    // Every failed record in the chunk stays `MARK_FAILED` (pending, retried next
    // run); only the `abortReason` classification differs. A PERMANENT failure
    // (dead token / forbidden account: 401/403) reports `'permanent'` and also
    // stops the daemon. A transient systemic failure (rate-limit/5xx that may be a
    // blip) reports `'transient'` to back off — a sustained 429 stops after the
    // first chunk rather than firing the whole burst — but keeps the daemon alive.
    // A request-shape 4xx (400/422) reports `'request-shape'` plus the server's
    // message so the caller can abort only on a SECOND consecutive same-message
    // rejection. A plain per-chunk failure is `null` and doesn't abort, since a
    // later chunk may still succeed.
    const failedOutcomes: MarkSyncedOutcome[] = items.map(() => MARK_FAILED);

    if (isPermanentApiFailure(error)) {
      return {
        outcomes: failedOutcomes,
        abortReason: "permanent",
        message: null,
      };
    }

    if (isSystemicApiFailure(error)) {
      return {
        outcomes: failedOutcomes,
        abortReason: "transient",
        message: null,
      };
    }

    if (isFatalRequestError(error)) {
      return {
        outcomes: failedOutcomes,
        abortReason: "request-shape",
        message: error.message,
      };
    }

    return { outcomes: failedOutcomes, abortReason: null, message: null };
  }
};

// Whether a categorical (request-shape) chunk rejection is CONFIRMED by a
// SECOND consecutive chunk repeating the exact same server error message,
// while `anyPriorSuccess` is false. Shared by `markRecordsSynced` (bulk PATCH)
// and `deleteRecords` (bulk DELETE): both chunk their input into requests
// built identically from one call to the next, so two consecutive chunks
// rejected the same categorical way is strong evidence the payload envelope
// itself is wrong — not two isolated per-record rejections that only happen to
// both be 4xx. A lone rejection, two rejections with DIFFERENT messages, or
// any rejection once `anyPriorSuccess` is true must NOT confirm. Each caller
// defines its own "success" for that flag — PATCH's per-uuid diff and DELETE's
// bulk count answer "did the envelope get accepted" differently, so this
// helper takes the caller's precomputed boolean rather than re-deriving it.
// Callers are responsible for resetting `lastMessage` to `null` between chunks
// that aren't a request-shape rejection — a clean or plain-failure chunk
// between two identical rejections breaks the "envelope is wrong" evidence, so
// it must not count toward the two-in-a-row abort.
const confirmsRequestShapeAbort = (
  message: string | null,
  lastMessage: string | null,
  anyPriorSuccess: boolean,
): boolean => message !== null && !anyPriorSuccess && message === lastMessage;

// Re-tag the final `count` outcomes as `MARK_ABORTED` — the chunk whose repeated
// request-shape rejection actually stopped the run. Returns a new array so the
// caller stays free of in-place mutation; earlier outcomes are untouched.
const withAbortedTail = (
  outcomes: MarkSyncedOutcome[],
  count: number,
): MarkSyncedOutcome[] => {
  const firstAbortedIndex = outcomes.length - count;

  return outcomes.map((outcome, index) =>
    index >= firstAbortedIndex ? MARK_ABORTED : outcome,
  );
};

// Marks written records synced after the CLI has written them to disk, via
// markpost's bulk PATCH /api/records (server/api/records/index.patch.ts). This
// is the non-destructive counterpart to `deleteRecords`: with autoDelete off,
// moving each record out of `pending` is what stops the next run's pending-only
// fetch from re-writing it. The request never includes `syncedAt` — the server
// stamps it itself (see `buildBulkRecordPayload`) — so the CLI has no local
// timestamp to compute or pin here.
//
// Chunks the input into `ceil(N / MAX_MARK_SYNCED_BATCH_SIZE)` requests so a
// large first sync settles up to 100 records per PATCH instead of one request
// per record — the rate-limit/connection pressure that motivated issue #123.
// Chunks run sequentially (not in parallel): the previous per-record path
// bounded concurrency for exactly this reason, and one request per 100 records
// is already few enough that firing them serially keeps the burst small without
// a concurrency limiter.
//
// Returns one outcome per record in input order. A timeout or a systemic failure
// (auth/rate-limit/5xx) stops the run at that chunk rather than firing a burst
// that's already doomed. A request-shape 4xx (a 400/422) stops the run only once
// a SECOND chunk is rejected with the SAME error message and nothing has synced
// yet: the CLI builds every chunk's payload identically, so two chunks failing
// the same categorical way is strong evidence the envelope shape itself is wrong.
// A lone rejection, two rejections with DIFFERENT messages (which look like two
// isolated per-record problems, not one envelope fault), or any rejection after a
// success (a success proves the shape valid) all keep the run going rather than
// strand syncable records behind an unconfirmed abort. On any stop the trailing
// records get no outcome and stay `pending` (their outcome index is `undefined`,
// which the caller reads as not-synced). A plain per-chunk failure doesn't abort —
// a later chunk may still succeed. `abortReason` carries why (if) the run stopped
// early — the caller words its report from it and stops the autoSync daemon only
// on `'permanent'` (see `MarkAbortReason`).
export const markRecordsSynced = async (
  items: MarkSyncedItem[],
): Promise<MarkSyncedResult> => {
  const outcomes: MarkSyncedOutcome[] = [];
  let anySynced = false;
  let lastRequestShapeMessage: string | null = null;

  for (
    let start = 0;
    start < items.length;
    start += MAX_MARK_SYNCED_BATCH_SIZE
  ) {
    const chunk = items.slice(start, start + MAX_MARK_SYNCED_BATCH_SIZE);
    const {
      outcomes: chunkOutcomes,
      abortReason,
      message,
    } = await markSyncedChunk(chunk);

    outcomes.push(...chunkOutcomes);
    anySynced = anySynced || chunkOutcomes.includes(MARK_SYNCED);

    // A timeout or a systemic failure (permanent or transient) dooms every
    // remaining chunk, so abort here and surface why, leaving the trailing chunks
    // unsent (their records get no outcome, read as pending). Only `'permanent'`
    // additionally stops the daemon; that decision lives in the caller.
    if (
      abortReason === "timeout" ||
      abortReason === "permanent" ||
      abortReason === "transient"
    ) {
      return { outcomes, abortReason };
    }

    if (abortReason !== "request-shape") {
      // Non-abort chunk breaks consecutiveness — see `confirmsRequestShapeAbort`.
      lastRequestShapeMessage = null;
      continue;
    }

    // `confirmsRequestShapeAbort` decides whether this is the SECOND consecutive
    // request-shape rejection with the same message and nothing synced. Re-tag
    // this stopping chunk's records `MARK_ABORTED` (they were `MARK_FAILED` until now)
    // so the outcome reflects that the run stopped here, while the earlier chunks
    // it ran past stay `MARK_FAILED`.
    if (
      confirmsRequestShapeAbort(message, lastRequestShapeMessage, anySynced)
    ) {
      return {
        outcomes: withAbortedTail(outcomes, chunkOutcomes.length),
        abortReason: "request-shape",
      };
    }

    lastRequestShapeMessage = message;
  }

  return { outcomes, abortReason: null };
};

// `json` suppresses the plain-text `logApiFailure` diagnostic for a
// non-systemic failure so `--json` stderr carries only the command's single
// `{ error, message }` object (mirrors `fetchPaginatedRecords`). A timeout
// still throws either way.
export const fetchRecord = async (
  uuid: string,
  json = false,
): Promise<Record | null> => {
  try {
    const body = (await authedRequest(
      `/api/records/${encodeURIComponent(uuid)}`,
    )) as RecordApiResponse;

    return unwrapResourceAttributes(body);
  } catch (error) {
    // Any server rejection is re-thrown (mirroring createRecord) so `get`
    // reports the real cause — a systemic auth/5xx aborts the batch, while a
    // per-record 404/422 carries the server's own error detail so the two
    // read differently instead of both collapsing to a generic null.
    if (error instanceof ApiRequestError) {
      throw error;
    }

    rethrowIfTimeout(error);

    if (!json) {
      logApiFailure(`fetchRecord["${uuid}"]`, error);
    }

    return null;
  }
};

// The attributes the CLI may send to the single-record
// PATCH /api/records/{uuid} (server/api/records/[uuid].patch.ts): `records
// update` edits title, content and/or tags (the whole list is replaced; `[]`
// clears it), and `records requeue` sets status back to pending. `syncedAt` is deliberately never part of this type — the endpoint
// rejects a client-supplied value with a 422 (mirroring the bulk endpoint's
// own contract, see buildBulkRecordPayload above) and stamps it itself.
export type UpdateRecordAttributes = {
  status?: typeof PENDING_STATUS;
  title?: string;
  content?: string;
  tags?: string[];
};

// The PATCH itself, throwing every failure (a server rejection, a timeout, a
// network error). Resolves null only for a 2xx with no record attributes.
export const sendRecordUpdate = async (
  uuid: string,
  attributes: UpdateRecordAttributes,
): Promise<Record | null> => {
  const body = (await authedRequest(
    `/api/records/${encodeURIComponent(uuid)}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "records",
          attributes,
        },
      }),
    },
  )) as RecordApiResponse;

  return unwrapResourceAttributes(body);
};

// Edits an existing record. The server may requeue an already `synced` record
// to `pending` (and clear `syncedAt`) so the next sync run rewrites the on-disk
// file (markpost#306); a tags-only edit does so only for a record with stored
// frontmatter. The returned record's `status` is what the `records update`
// command reports.
export const updateRecord = async (
  uuid: string,
  attributes: UpdateRecordAttributes,
  json = false,
): Promise<Record | null> => {
  try {
    return await sendRecordUpdate(uuid, attributes);
  } catch (error) {
    // Mirrors fetchRecord: any server rejection is re-thrown so the command
    // reports the real cause, including the server's detail for a per-record
    // 4xx (a 404 for a uuid that doesn't exist, a 422 for an invalid
    // title, content or tag), rather than the generic "Failed to update record" a
    // null return produces.
    if (error instanceof ApiRequestError) {
      throw error;
    }

    rethrowIfTimeout(error);

    if (!json) {
      logApiFailure(`updateRecord["${uuid}"]`, error);
    }

    return null;
  }
};

// markpost's bulk delete handler (server/api/records/index.delete.ts) caps
// each DELETE /api/records request at this many uuids (`MAX_DELETE_BATCH_SIZE`
// in shared/utils/records.ts, which DELETE and PATCH currently share); a
// larger `uuids[]` array is rejected with a 422. The CLI chunks to this size
// (mirroring `MAX_MARK_SYNCED_BATCH_SIZE`/`markRecordsSynced`) so settling
// over 100 records doesn't fail the whole delete outright, leaving every one
// of them to be re-fetched and re-written as duplicate files (issue #158).
export const MAX_DELETE_BATCH_SIZE = 100;

// Identifies a chunk/run by its uuid range rather than listing every uuid —
// shared by `deleteRecordsChunk`'s failure log and `logPartialSettle` so a
// large batch (up to MAX_DELETE_BATCH_SIZE uuids per chunk, or the whole
// input for the run-level summary) never dumps a several-thousand-character
// line to stderr.
const uuidRangeLabel = (prefix: string, uuids: string[]): string =>
  `${prefix}[${uuids[0]}..${uuids[uuids.length - 1]}, ${uuids.length} uuid(s)]`;

// `meta` mirrors the old bare return; `requestShapeMessage` is set ONLY for a
// request-shape 4xx (400/422, not a per-uuid 404/401/403/429) so `deleteRecords`
// can feed it to `confirmsRequestShapeAbort` (mirrors `MarkSyncedChunkResult`).
// `accepted` is true whenever the server returned a 2xx AT ALL — even one whose
// `meta.deleted` is missing/non-numeric (a malformed or off-contract body) —
// since a 2xx already proves the request envelope was well-formed; it's
// deliberately NOT tied to `meta.deleted` being usable (that's `totalDeleted`/
// `anyChunkFailed`'s job in `deleteRecords`, a separate concern: whether this
// chunk's COUNT can be trusted, not whether the envelope was accepted).
type DeleteRecordsChunkResult = {
  meta: ApiDeleteMeta | null;
  requestShapeMessage: string | null;
  accepted: boolean;
};

// DELETEs one chunk (<= MAX_DELETE_BATCH_SIZE uuids). A systemic auth/5xx
// failure (or a timeout) is re-thrown so it dooms the whole run immediately;
// any other failure is logged and reported with `meta: null` so a later,
// independently-built chunk still gets a chance to succeed. A request-shape
// 4xx additionally carries its message via `requestShapeMessage` — see
// `deleteRecords`, which aborts once a SECOND consecutive chunk repeats it.
const deleteRecordsChunk = async (
  uuids: string[],
): Promise<DeleteRecordsChunkResult> => {
  try {
    const body = (await authedRequest("/api/records", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "records",
          attributes: {
            uuids: uuids,
          },
        },
      }),
    })) as ApiDeleteResponse;

    return {
      meta: body.meta ?? null,
      requestShapeMessage: null,
      accepted: true,
    };
  } catch (error) {
    // A systemic auth/5xx failure will recur for the whole batch, so re-throw
    // it (mirroring createRecord) to surface the real cause rather than the
    // generic delete-failure message a null return produces. The sync's
    // inline catch prints it and still leaves the records on the server.
    if (isSystemicApiFailure(error)) {
      throw error;
    }

    logApiFailure(uuidRangeLabel("deleteRecords", uuids), error);

    // `assertApiSuccess` (see `authedRequest`) also throws for a 2xx response
    // whose body carries `data.errors` — an odd contract shape, but the server
    // DID accept and parse the envelope (only a business-logic-level error
    // followed), so it counts as accepted the same as a clean 2xx. A network
    // failure or JSON-parse error (not an `ApiRequestError` at all) stays
    // unaccepted — there's no positive evidence the server ever saw it.
    return {
      meta: null,
      requestShapeMessage: isFatalRequestError(error) ? error.message : null,
      accepted: error instanceof ApiRequestError && error.statusCode < 400,
    };
  }
};

// Any chunk failure — plain or systemic/timeout — leaves `uuids`' overall
// outcome as `null` (see `deleteRecords`), but SOME chunk in the run may
// still have deleted its records server-side (an earlier one, before a
// thrown systemic failure aborted the run; or any chunk, since a plain
// failure doesn't abort and a later chunk can succeed after an earlier one
// failed). Logs that reconciled count so it isn't silently lost: the
// caller's own failure message treats `null` as "nothing was deleted", which
// would otherwise be the only record of this run and would undercount what
// actually happened. Deliberately doesn't claim WHICH chunks succeeded
// (`totalDeleted` is a sum, not tied to a position) — that's why the message
// stays position-neutral rather than saying "before a chunk failed".
const logPartialSettle = (uuids: string[], totalDeleted: number): void => {
  if (totalDeleted === 0) {
    return;
  }

  logErrorMessage(
    uuidRangeLabel("deleteRecords", uuids),
    `Partially settled: ${totalDeleted}/${uuids.length} uuids confirmed deleted; the remainder are unconfirmed and may still be on the server.`,
  );
};

// Logs a request-shape abort so it isn't silently indistinguishable from the
// generic "Failed to delete records" message the caller (see src/index.ts)
// prints for a single failed chunk — that's the only thing telling the user
// the envelope itself looked wrong, and (when the abort lands before the last
// chunk) that some uuids were never even attempted. `logPartialSettle`
// doesn't cover this: it no-ops when nothing was deleted, which is always
// true on this path (see `deleteRecords`). `unattemptedCount` is 0 when the
// SECOND matching rejection happens to be the final chunk — every chunk was
// attempted in that case, so the "never attempted" clause is omitted rather
// than falsely claiming an early stop and undercounting how many of the
// requested uuids remain unconfirmed on the server.
const logRequestShapeAbort = (
  uuids: string[],
  unattemptedCount: number,
): void => {
  const neverAttempted =
    unattemptedCount > 0
      ? ` ${unattemptedCount} of them were never attempted;`
      : "";

  logErrorMessage(
    uuidRangeLabel("deleteRecords", uuids),
    `Aborted after two consecutive request-shape rejections with the same message — the request envelope looks wrong.${neverAttempted} none of the ${uuids.length} requested uuid(s) were confirmed deleted.`,
  );
};

// `meta` mirrors the old bare return (an `ApiDeleteMeta` on a fully-confirmed
// run, `null` on any failure); `permanentlyFailed` widens that contract so the
// caller can tell a CATEGORICAL request-shape abort (a repeated 400/422 whose
// envelope is wrong and will fail identically every pass) apart from a plain or
// transient failure that's worth retrying. It's the return-path counterpart of
// the thrown-error permanence the sync's `deleteRecords(...).catch` already
// derives via `isPermanentApiFailure`, so both feed the SAME
// `deletePermanentlyFailed` daemon-stop decision (see src/index.ts) instead of
// a parallel mechanism. Only the request-shape abort sets it — a systemic
// auth/5xx failure re-throws out of `deleteRecordsChunk` and never returns here.
export type DeleteRecordsResult = {
  meta: ApiDeleteMeta | null;
  permanentlyFailed: boolean;
};

// Chunks `uuids` into `ceil(N / MAX_DELETE_BATCH_SIZE)` sequential DELETE
// requests so a bulk delete over the server's cap settles instead of failing
// outright. A timeout or systemic failure (auth/rate-limit/5xx) re-throws out
// of `deleteRecordsChunk`; caught here so any already-deleted count from
// earlier chunks can be logged (`logPartialSettle`) before the error
// propagates and aborts every remaining chunk (those uuids stay pending). A
// plain per-chunk failure does NOT abort — the chunks are independent, so a
// later one may still succeed — but since the endpoint only returns a count
// (no per-uuid diff like bulk PATCH), a failed chunk can't be reconciled into
// a trustworthy partial total: any chunk failure makes the WHOLE result
// `null` rather than reporting a partial delete as a full success, preserving
// the original contract every caller (and existing test) relies on —
// non-null means every requested uuid was confirmed deleted.
//
// A request-shape 4xx (a 400/422 — the server lowered MAX_DELETE_BATCH_SIZE,
// or the DELETE envelope drifted from PATCH's) is a categorical failure: every
// chunk's payload is built the same way, so unlike a plain per-chunk failure it
// does NOT deserve a retry per remaining chunk. Mirroring `markRecordsSynced`,
// the run stops firing further chunks once `confirmsRequestShapeAbort` confirms
// a SECOND consecutive chunk was rejected with the SAME message and no earlier
// chunk was ACCEPTED (a 2xx — even a malformed one, or one confirming 0 uuids
// deleted — already proves the envelope itself is valid, whether or not its
// count can be trusted) — see `confirmsRequestShapeAbort` for the full rule.
// That abort is reported as `permanentlyFailed: true` so the caller stops the
// autoSync daemon rather than rescheduling into the same doomed DELETEs forever
// (#204).
export const deleteRecords = async (
  uuids: string[],
): Promise<DeleteRecordsResult> => {
  if (uuids.length === 0) {
    return { meta: { deleted: 0 }, permanentlyFailed: false };
  }

  let totalDeleted = 0;
  let anyChunkFailed = false;
  let anyChunkAccepted = false;
  let lastRequestShapeMessage: string | null = null;

  for (let start = 0; start < uuids.length; start += MAX_DELETE_BATCH_SIZE) {
    const chunk = uuids.slice(start, start + MAX_DELETE_BATCH_SIZE);
    let chunkResult: DeleteRecordsChunkResult;

    try {
      chunkResult = await deleteRecordsChunk(chunk);
    } catch (error) {
      logPartialSettle(uuids, totalDeleted);
      throw error;
    }

    const { meta: chunkMeta, requestShapeMessage, accepted } = chunkResult;

    anyChunkAccepted = anyChunkAccepted || accepted;

    // A malformed 2xx (missing/non-numeric `meta.deleted`) is as untrustworthy
    // as a `null` chunk: treat it as a chunk failure rather than letting
    // `totalDeleted` accumulate `NaN`/`undefined`, which would otherwise
    // poison the WHOLE sum (`NaN` from one chunk propagates through every
    // later `+=`) into a falsy-looking-truthy result the caller can't
    // distinguish from success. This is independent of `accepted`: a malformed
    // 2xx still proves the envelope valid even though its count is unusable.
    if (chunkMeta && Number.isFinite(chunkMeta.deleted)) {
      totalDeleted += chunkMeta.deleted;
    } else {
      anyChunkFailed = true;
    }

    if (requestShapeMessage === null) {
      // Non-rejection chunk breaks consecutiveness — see `confirmsRequestShapeAbort`.
      lastRequestShapeMessage = null;
      continue;
    }

    if (
      confirmsRequestShapeAbort(
        requestShapeMessage,
        lastRequestShapeMessage,
        anyChunkAccepted,
      )
    ) {
      // `logPartialSettle` would no-op here (it only reports when
      // `totalDeleted > 0`, and every chunk so far was rejected — never
      // accepted — whenever this branch is reached, so `totalDeleted` is
      // always 0) — log the abort itself instead.
      const unattemptedCount = uuids.length - (start + chunk.length);
      logRequestShapeAbort(uuids, unattemptedCount);
      // Categorical: the envelope itself is wrong, so it recurs identically
      // every pass — report it as permanent so the caller stops the daemon.
      return { meta: null, permanentlyFailed: true };
    }

    lastRequestShapeMessage = requestShapeMessage;
  }

  if (anyChunkFailed) {
    logPartialSettle(uuids, totalDeleted);
    // A plain per-chunk failure is not categorical — a later pass may succeed —
    // so it stays retryable (not permanent).
    return { meta: null, permanentlyFailed: false };
  }

  return { meta: { deleted: totalDeleted }, permanentlyFailed: false };
};
