import { readEnvSetting } from "#src/libs/env.js";
import { getConfigValue } from "#src/libs/config.js";
import {
  ApiError,
  ApiErrorEnvelope,
  ApiResponse,
} from "#src/types/api.types.js";
import { logErrorMessage, messageFromError } from "#src/libs/errors.js";
import { recordAuthFailure } from "#src/libs/alpha.js";

const DEFAULT_BASE_URL = "https://markpost.io";
const HTTPS_PROTOCOL = "https:";
const HTTP_PROTOCOL = "http:";
// `URL.hostname` keeps the brackets on an IPv6 literal.
const LOOPBACK_HOSTNAMES: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "[::1]",
];

// Thrown when BASE_URL would send the bearer token somewhere unsafe (cleartext
// to a non-loopback host) or can't be parsed at all.
export class InvalidBaseUrlError extends Error {
  constructor(reason: string) {
    super(
      `Refusing to use BASE_URL: ${reason} The API token was not sent. Use an https:// URL, or http:// only for localhost, 127.0.0.1, or [::1].`,
    );
    this.name = "InvalidBaseUrlError";
  }
}

const parseBaseUrl = (baseUrl: string): URL => {
  try {
    return new URL(baseUrl);
  } catch {
    throw new InvalidBaseUrlError("it is not a valid URL.");
  }
};

export const assertSafeBaseUrl = (baseUrl: string): void => {
  const { protocol, hostname } = parseBaseUrl(baseUrl);

  if (protocol === HTTPS_PROTOCOL) {
    return;
  }

  if (protocol === HTTP_PROTOCOL && LOOPBACK_HOSTNAMES.includes(hostname)) {
    return;
  }

  if (protocol !== HTTP_PROTOCOL) {
    throw new InvalidBaseUrlError(`unsupported protocol "${protocol}".`);
  }

  throw new InvalidBaseUrlError(
    `"${protocol}//${hostname}" would send the token unencrypted.`,
  );
};

export const getConfiguredBaseUrl = (): string =>
  readEnvSetting("baseUrl")?.value ?? DEFAULT_BASE_URL;

export const getBaseUrl = () => {
  const baseUrl = getConfiguredBaseUrl();

  assertSafeBaseUrl(baseUrl);

  return baseUrl;
};

export const getApiToken = (): string | undefined => {
  return readEnvSetting("apiToken")?.value ?? getConfigValue("apiToken");
};

// How long any API request may stall before it's aborted. Without this a
// hung connection blocks the sync — and any unattended cron run — forever;
// `AbortSignal.timeout` makes a stalled request fail loud instead.
export const API_REQUEST_TIMEOUT_MS = 30_000;
export const OPTIONAL_READ_TIMEOUT_MS = 3_000;

// A timeout must be distinguishable from an ordinary API failure so it
// surfaces as its own clear message (fail loud) rather than being logged as
// a generic error or collapsing into a silent empty result.
export class ApiTimeoutError extends Error {
  constructor(url: string, timeoutMs: number = API_REQUEST_TIMEOUT_MS) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`);
    this.name = "ApiTimeoutError";
  }
}

// A cause chain should never be circular, but a self-referential `cause`
// would spin `isTimeoutAbort` forever — an unacceptable failure mode for the
// helper whose whole purpose is preventing hangs. Bound the walk instead.
const MAX_CAUSE_DEPTH = 8;

// `apiFetch` owns the only signal on these requests (it takes
// `Omit<…, 'signal'>`), so *any* abort is the timeout firing. `AbortSignal
// .timeout` aborts with a `TimeoutError` DOMException, but undici doesn't
// always surface that bare — a mid-body abort can come back as a `TypeError`
// ("terminated") with the real reason on `.cause`, and some paths report a
// plain `AbortError`. Match either abort name, walking the (bounded) cause
// chain, and let every unrelated rejection pass through untouched.
const ABORT_ERROR_NAMES = new Set(["TimeoutError", "AbortError"]);

const isTimeoutAbort = (error: unknown): boolean => {
  let current: unknown = error;

  for (
    let depth = 0;
    current instanceof Error && depth < MAX_CAUSE_DEPTH;
    depth++
  ) {
    if (ABORT_ERROR_NAMES.has(current.name)) {
      return true;
    }

    current = current.cause;
  }

  return false;
};

export type ApiFetchResult = { response: Response; body: unknown };

// A gateway/CDN in front of the API (502/503/504) answers with an HTML page,
// which makes `response.json()` throw a SyntaxError. For a non-OK response
// that must not escape: return `undefined` so `assertApiSuccess` classifies
// it by status and the retry loop still sees it. An OK response with an
// unparseable body is genuinely off-contract, so it keeps throwing.
const readBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch (error) {
    if (!response.ok && error instanceof SyntaxError) {
      return undefined;
    }

    throw error;
  }
};

// Single seam wrapping `fetch` (and the JSON read) with a request timeout so
// a stalled connection fails loud as `ApiTimeoutError` instead of hanging
// forever. Owns only the timeout + transport concern: callers still attach
// their own headers/body and run `assertApiSuccess` on the result. The
// signal is owned here (`Omit<..., 'signal'>`) so a caller can't silently
// override the timeout.
export const apiFetch = async (
  url: string,
  init: Omit<RequestInit, "signal"> = {},
  timeoutMs: number = API_REQUEST_TIMEOUT_MS,
): Promise<ApiFetchResult> => {
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readBody(response);

    return { response, body };
  } catch (error) {
    if (isTimeoutAbort(error)) {
      throw new ApiTimeoutError(url, timeoutMs);
    }

    throw error;
  }
};

// Guard for the resilient per-call catches that otherwise downgrade any
// failure to an empty result: a timeout must escape them so the sync fails
// loud (non-zero exit) rather than reporting "nothing to fetch". Call this
// first in those catches — it re-throws a timeout and returns for every
// other error, letting the caller fall through to its conservative fallback.
// An unsafe BASE_URL escapes the same way: it is a config error that would
// otherwise be logged once per call while the run still exits 0.
export const rethrowIfTimeout = (error: unknown): void => {
  if (
    error instanceof ApiTimeoutError ||
    error instanceof InvalidBaseUrlError
  ) {
    throw error;
  }
};

// The one way to report a failed API call from a resilient catch: re-throw a
// timeout (fail loud) and log every other error. Bundling both halves means
// a new call site can't log-and-swallow a timeout by forgetting the rethrow,
// and removes the `error instanceof Error ? ...` extraction repeated at
// every catch. Callers still return their own conservative fallback after.
export const logApiFailure = (context: string, error: unknown): void => {
  rethrowIfTimeout(error);

  logErrorMessage(context, messageFromError(error));
};

// Auth/authorization failures that doom the whole batch, not one request:
// 401 is a missing/expired/revoked token (markpost's `requireUser` throws a
// bare 401 with no `data.errors` body — so this must key off the HTTP status,
// not the parsed error list); 403 is sign-ups disabled (`ensureUserRegistered`)
// or the plan record-limit exceeded (`assertWithinRecordLimit` in markpost's
// `server/utils/planLimits.ts`) — both persist for every subsequent request.
const AUTH_STATUS_CODES = [401, 403];
// A rate-limit response will keep rejecting the whole burst, so a bulk caller
// should back off rather than keep firing requests that make it worse.
const RATE_LIMIT_STATUS_CODES = [429];
// Request-shape failures: a malformed payload (400) or an off-contract
// validation rejection (422, e.g. markpost tightening the PATCH attributes it
// accepts). When every record in a batch is built the same way, such a failure
// recurs identically for all of them, so a bulk caller can abort rather than
// retry each doomed request. A per-record 4xx (a 404 for a record deleted
// mid-run, a 422 on one record's own value) and a transient 429 are deliberately
// excluded — the caller confirms the whole batch agreed before treating it as
// request-shape.
const FATAL_REQUEST_STATUS_CODES = [400, 422];
// Any 5xx is a server-side fault, not something the caller's payload can fix.
const SERVER_ERROR_MIN_STATUS = 500;

// A failed API request carrying the HTTP status the server responded with, so
// callers can tell a per-request problem (a 4xx the payload caused) apart from
// a systemic one (auth or server fault) that will recur on every subsequent
// request in a batch. `assertApiSuccess` throws this on any non-success.
export class ApiRequestError extends Error {
  readonly statusCode: number;
  // The response's `Retry-After`, or null when it was missing or unreadable.
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    statusCode: number,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }

  get isAuthFailure(): boolean {
    return AUTH_STATUS_CODES.includes(this.statusCode);
  }

  get isRateLimited(): boolean {
    return RATE_LIMIT_STATUS_CODES.includes(this.statusCode);
  }

  get isServerError(): boolean {
    return this.statusCode >= SERVER_ERROR_MIN_STATUS;
  }

  // A request-shape 4xx (400/422) that recurs identically for every record built
  // the same way — the request the caller constructed is wrong, so firing the
  // rest of a batch just repeats the same failure. Excludes per-record 4xx (a
  // 404 for a record deleted mid-run) and the transient 429, which don't doom
  // the batch.
  get isFatalRequest(): boolean {
    return FATAL_REQUEST_STATUS_CODES.includes(this.statusCode);
  }

  // Systemic = will recur for every other request too, so a bulk caller should
  // stop rather than fire N requests it already knows are doomed.
  get isSystemic(): boolean {
    return this.isAuthFailure || this.isRateLimited || this.isServerError;
  }

  // Permanent = won't clear on a blind retry: a dead/missing token (401) or a
  // forbidden account state — sign-ups disabled or a plan limit (403) — needs a
  // human to fix config or the account first. A rate-limit (429) or 5xx is
  // systemic-but-transient, so it stays out: an autoSync daemon should keep
  // retrying those on its next pass ("retry shortly"), not shut down for good.
  get isPermanent(): boolean {
    return this.isAuthFailure;
  }
}

// Narrowing guard: true only for a systemic `ApiRequestError`. A network
// error, a per-file 4xx, or any other thrown value stays out so the caller
// keeps its existing per-item handling for those.
export const isSystemicApiFailure = (
  error: unknown,
): error is ApiRequestError =>
  error instanceof ApiRequestError && error.isSystemic;

// Narrowing guard: true only for a non-systemic `ApiRequestError` - the server
// rejected just this one request (a 404 for a missing record, a 422 for its own
// value). A bulk caller reports it for that item and keeps going, whereas a
// systemic failure aborts the batch.
export const isPerRecordRejection = (
  error: unknown,
): error is ApiRequestError =>
  error instanceof ApiRequestError && !error.isSystemic;

// Narrowing guard: true only for a PERMANENT failure (a dead token / forbidden
// account) that won't clear on a blind retry. Keeps the permanence rule inside
// the API seam so callers deciding whether to stop an autoSync daemon (the
// sync's mark-synced and delete paths) don't re-derive it. `isPermanent` already
// implies systemic, so no separate systemic check is needed.
export const isPermanentApiFailure = (
  error: unknown,
): error is ApiRequestError =>
  error instanceof ApiRequestError && error.isPermanent;

// Narrowing guard: true only for a request-shape `ApiRequestError` (a 400/422
// rejection — NOT a per-record 404, an auth 401/403, or a transient 429). Lets a
// bulk caller TAG the outcome so it can decide, after seeing a SECOND chunk agree
// with nothing synced, whether the request shape itself is wrong (see
// `markRecordsSynced`). It does not itself mean "abort now" — a lone 400/422 can
// still be an isolated rejection.
export const isFatalRequestError = (error: unknown): error is ApiRequestError =>
  error instanceof ApiRequestError && error.isFatalRequest;

// Labels the failure by kind so the classification stays inside the API layer
// instead of leaking status-code logic into command code. Falls back to a
// generic label if handed a non-systemic error, so a mislabel can't happen.
const failureKind = (error: ApiRequestError): string => {
  if (error.isAuthFailure) {
    return "Authentication failed";
  }

  if (error.isRateLimited) {
    return "Rate limited";
  }

  if (error.isServerError) {
    return "Server error";
  }

  return "Request failed";
};

// Human-readable summary of a systemic failure for the abort message.
export const describeSystemicFailure = (error: ApiRequestError): string => {
  return `${failureKind(error)} (HTTP ${error.statusCode}): ${error.message}`;
};

// The clearest user-facing message for any error surfaced from an API call: a
// systemic `ApiRequestError` (auth/rate-limit/5xx) gets its classified,
// actionable description (`describeSystemicFailure`); anything else falls back
// to its raw message. Keeps command-layer catches from re-deriving the
// systemic-vs-generic split at every call site. Callers sanitize the result
// before printing — a server-derived message can carry a terminal escape.
export const describeApiError = (error: unknown): string => {
  if (isSystemicApiFailure(error)) {
    return describeSystemicFailure(error);
  }

  return messageFromError(error);
};

// Unlike `describeApiError` (which only classifies a systemic failure and
// leaves a per-record 4xx as its bare message), this labels ANY rejected
// request with its status, for callers that report a per-record 4xx: the HTTP
// status plus the server's own error detail, so a 404 and a 422 read
// differently. Other thrown values (a network error) fall back to their raw
// message. Callers sanitize the result before printing; the detail is
// server-derived.
export const describeRequestRejection = (error: unknown): string => {
  if (error instanceof ApiRequestError) {
    // `failureKind` falls back to "Request failed" for a non-systemic status.
    return describeSystemicFailure(error);
  }

  return messageFromError(error);
};

export const formatErrorMessages = (errors: ApiError[]) => {
  if (errors.length === 1) {
    return `${errors?.[0]?.title}: ${errors?.[0]?.detail}`;
  }

  if (errors.length > 1) {
    return errors
      .map((error) => `- ${error.title}: ${error.detail}`)
      .join("\n");
  }

  return "Unknown error occurred";
};

// markpost's systemic failures often carry no `data.errors` body (e.g.
// `requireUser` throws a bare 401), which would otherwise surface as the
// useless "Unknown error occurred". These give the user something to act on
// when the body is empty; a populated `data.errors` still wins over them.
const STATUS_FALLBACK_MESSAGES: Record<number, string> = {
  401: "Invalid or missing API token — run `markpost config` to set a valid one",
  403: "Access forbidden — your account may be at its plan limit or sign-ups are disabled",
  429: "Rate limited — too many requests in a short window; retry shortly",
};

const resolveErrorMessage = (
  errors: ApiError[],
  status: number,
  body: unknown,
): string => {
  if (errors.length > 0) {
    return formatErrorMessages(errors);
  }

  const statusFallback = STATUS_FALLBACK_MESSAGES[status];

  if (statusFallback) {
    return statusFallback;
  }

  // `apiFetch` only yields an `undefined` body for a non-OK, non-JSON response.
  if (body === undefined) {
    return `The server returned a non-JSON error response (HTTP ${status})`;
  }

  return formatErrorMessages(errors);
};

// An off-contract body can send `errors` as something other than an array
// (an object, a string, `null`) — spreading that directly would throw
// `TypeError: ... is not iterable` out of `assertApiSuccess` and surface a
// JS internals message instead of the server's actual error detail (or, for
// a string, spread into per-character entries and format as garbage).
// Falling back to `[]` for anything non-array keeps the "no errors present"
// path honest without crashing on a malformed field.
const toErrorArray = (value: unknown): ApiError[] =>
  Array.isArray(value) ? value : [];

// Every error response the API sends back is a non-2xx status carrying
// `data.errors`, regardless of whether the success shape is a single
// resource or a list; markpost's declared contract also allows a top-level
// `errors` field as an alternative shape (see `ApiErrorEnvelope`). Accept
// `unknown` so this works for both response shapes without callers needing
// to reshape their body first.
export const assertApiSuccess = (
  response: Response,
  body: unknown,
  { optionalRead = false }: { optionalRead?: boolean } = {},
): void => {
  const envelope = body as ApiErrorEnvelope | undefined;
  // Combine both shapes rather than falling back from one to the other:
  // `??` would let a present-but-empty `data.errors: []` mask a populated
  // top-level `errors`, silently passing a body that carries both.
  const errors = [
    ...toErrorArray(envelope?.data?.errors),
    ...toErrorArray(envelope?.errors),
  ];
  const hasErrors = errors.length > 0;

  if (response.ok && !hasErrors) {
    return;
  }

  if (!optionalRead && AUTH_STATUS_CODES.includes(response.status)) {
    recordAuthFailure();
  }

  throw new ApiRequestError(
    resolveErrorMessage(errors, response.status, body),
    response.status,
    parseRetryAfterMs(response.headers?.get(RETRY_AFTER_HEADER)),
  );
};

// Bounded retry for idempotent GETs that hit a transient 429/5xx. Paginated
// sync, `records list` and `export` run unattended under autoSync, so one blip
// shouldn't fail the whole run. Non-GET requests are never retried (a repeated
// POST/PATCH/DELETE could apply twice, and bulk callers such as mark-synced
// and push own their back-off), and a 4xx other than 429 is a real answer, not a blip.
export const MAX_GET_ATTEMPTS = 3;
// Hard ceiling on any single wait, so a hostile or buggy `Retry-After` can't
// stall an unattended sync for minutes.
export const MAX_RETRY_WAIT_MS = 10_000;
export const BASE_RETRY_BACKOFF_MS = 500;
const RETRY_AFTER_HEADER = "Retry-After";
const IMF_FIXDATE_PATTERN =
  /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const MS_PER_SECOND = 1000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVICE_UNAVAILABLE = 503;
// `Retry-After` is only honored on these; other 5xx use plain backoff.
const RETRY_AFTER_STATUS_CODES = [
  HTTP_TOO_MANY_REQUESTS,
  HTTP_SERVICE_UNAVAILABLE,
];

export type AuthedRequestOptions = {
  // Injectable so tests retry without real delays.
  sleep?: (milliseconds: number) => Promise<void>;
  // For a read the command can do without: one attempt, a short timeout, and
  // no "Authentication failed" notice for its 401/403.
  optionalRead?: boolean;
};

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const isGetRequest = (init: { method?: string }): boolean =>
  (init.method ?? "GET").toUpperCase() === "GET";

const isRetryableStatus = (status: number): boolean =>
  status === HTTP_TOO_MANY_REQUESTS || status >= SERVER_ERROR_MIN_STATUS;

// Parses both `Retry-After` forms (delta-seconds or an HTTP-date) into a wait
// in milliseconds; returns `null` for a missing or garbage value.
export const parseRetryAfterMs = (
  value: string | null | undefined,
  now: number = Date.now(),
): number | null => {
  const trimmed = value?.trim();

  if (!trimmed) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * MS_PER_SECOND;
  }

  // `Date.parse` is lenient ("-5", "foo 1" both parse), so only the
  // IMF-fixdate form servers actually send is accepted.
  const dateMs = IMF_FIXDATE_PATTERN.test(trimmed) ? Date.parse(trimmed) : NaN;

  if (Number.isNaN(dateMs)) {
    return null;
  }

  return Math.max(0, dateMs - now);
};

const retryDelayMs = (response: Response, attempt: number): number => {
  const backoff = BASE_RETRY_BACKOFF_MS * 2 ** (attempt - 1);
  const headerWait = RETRY_AFTER_STATUS_CODES.includes(response.status)
    ? parseRetryAfterMs(response.headers?.get(RETRY_AFTER_HEADER))
    : null;

  return Math.min(headerWait ?? backoff, MAX_RETRY_WAIT_MS);
};

// markpost counts authenticated requests in a fixed 60 second window, so no
// wait for a 429 needs to be longer, and it is the safe guess without a header.
export const RATE_LIMIT_WINDOW_MS = 60_000;
// Stops a `Retry-After: 0` from spending every retry at once.
export const MIN_RATE_LIMIT_WAIT_MS = 1000;
export const MAX_RATE_LIMIT_RETRIES_PER_FILE = 3;

// How long a bulk write waits out a 429. It is separate from the GET retry
// above, whose shorter cap would give up before the window resets.
export const rateLimitWaitMs = ({ retryAfterMs }: ApiRequestError): number => {
  const requested = retryAfterMs ?? RATE_LIMIT_WINDOW_MS;

  return Math.min(
    Math.max(requested, MIN_RATE_LIMIT_WAIT_MS),
    RATE_LIMIT_WINDOW_MS,
  );
};

// The result of an authed request when a caller needs more than the parsed
// body — today, only `fetchRecordExport` (src/libs/export.ts), which reads the
// truncation signal off a response header rather than the JSON body.
export type AuthedRequestResult = { body: unknown; headers: Headers };

// Adds the base URL and bearer token to one `apiFetch` call.
const sendAuthedRequest = (
  path: string,
  init: Omit<RequestInit, "headers" | "signal"> & {
    headers?: Record<string, string>;
  },
  timeoutMs?: number,
): Promise<ApiFetchResult> =>
  apiFetch(
    `${getBaseUrl()}${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${getApiToken()}`,
        ...init.headers,
      },
    },
    timeoutMs,
  );

// Single seam for talking to the markpost API: prefixes the base URL,
// attaches the bearer token, throws with the server's real error detail on
// failure (via `assertApiSuccess`, so a 2xx response that still carries
// `errors` is caught here too, not just a non-2xx status), otherwise returns
// the parsed body AND the response headers for the caller to read in
// whatever shape (list, single, meta) it expects. `headers` (the parameter)
// is narrowed to a plain object so caller headers reliably merge on top of
// the auth header — a `Headers` instance or tuple array (both legal on
// `RequestInit`) would spread to nothing/garbage and silently drop them. The
// transport goes through `apiFetch`, so every request made via this seam
// inherits the request timeout (a stall fails loud as `ApiTimeoutError`
// instead of hanging the sync forever); `signal` is owned by `apiFetch`, so
// callers can't override the timeout.
// Idempotent GETs are retried on 429/5xx (see `MAX_GET_ATTEMPTS`); every other
// method is sent exactly once. Network errors and timeouts are not retried.
export const authedRequestWithHeaders = async (
  path: string,
  init: Omit<RequestInit, "headers" | "signal"> & {
    headers?: Record<string, string>;
  } = {},
  options: AuthedRequestOptions = {},
): Promise<AuthedRequestResult> => {
  const sleep = options.sleep ?? defaultSleep;
  const retries = isGetRequest(init) && !options.optionalRead;
  const maxAttempts = retries ? MAX_GET_ATTEMPTS : 1;
  const timeoutMs = options.optionalRead ? OPTIONAL_READ_TIMEOUT_MS : undefined;
  let attempt = 1;
  let result = await sendAuthedRequest(path, init, timeoutMs);

  while (attempt < maxAttempts && isRetryableStatus(result.response.status)) {
    await sleep(retryDelayMs(result.response, attempt));
    attempt++;
    result = await sendAuthedRequest(path, init, timeoutMs);
  }

  assertApiSuccess(result.response, result.body, options);

  return { body: result.body, headers: result.response.headers };
};

// The common case: every existing caller only ever wanted the parsed body, so
// this stays the default seam and `authedRequestWithHeaders` is the
// opt-in for the one caller that also needs a response header.
export const authedRequest = async (
  path: string,
  init: Omit<RequestInit, "headers" | "signal"> & {
    headers?: Record<string, string>;
  } = {},
  options: AuthedRequestOptions = {},
): Promise<unknown> => {
  const { body } = await authedRequestWithHeaders(path, init, options);

  return body;
};

// Reads the `attributes` off a single-resource success response. Callers
// should run this only after `assertApiSuccess` has already ruled out the
// errors branch. The `?? null` covers every way this can come back empty —
// `data` missing entirely, `data` explicitly `null`, or (an off-contract
// response) a resource object with no `attributes` — collapsing all of them
// to the same `null` the return type promises, rather than leaking
// `undefined` in the last case.
export const unwrapResourceAttributes = <
  TResource extends { attributes: unknown },
>(
  body: ApiResponse<TResource | null>,
): TResource["attributes"] | null => body.data?.attributes ?? null;

// Reads the `attributes` off every resource in a list-success response,
// dropping (and loudly logging) any resource that's off-contract — no
// `attributes` at all, or `attributes` explicitly `null`. `!= null` catches
// both in one check. `context` identifies the caller in the log line (e.g.
// `fetchPaginatedRecords`, `fetchSources`) so a skip is traceable back to
// the request that produced it.
export const unwrapResourceCollection = <
  TResource extends { attributes: unknown },
>(
  context: string,
  body: ApiResponse<TResource[]>,
  label: string,
): TResource["attributes"][] => {
  const resources = body.data ?? [];
  const usableResources = resources.filter(
    (resource) => resource?.attributes != null,
  );

  if (usableResources.length !== resources.length) {
    logErrorMessage(
      context,
      `Skipped ${resources.length - usableResources.length} ${label}(s) with no attributes`,
    );
  }

  return usableResources.map(({ attributes }) => attributes);
};
