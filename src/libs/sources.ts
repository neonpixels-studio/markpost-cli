import {
  authedRequest,
  logApiFailure,
  unwrapResourceAttributes,
  unwrapResourceCollection,
} from "#src/libs/api.js";
import {
  ApiDeleteMeta,
  ApiDeleteResponse,
  ApiResponse,
} from "#src/types/api.types.js";
import {
  CreatedSource,
  CreatedSourceResource,
  CreateSourceInput,
  RotateSourceSecretInput,
  SetSourcePausedInput,
  Source,
  SourceListApiResponse,
  SourceResource,
  SourceTestInput,
  SourceTestResource,
  SourceTestResult,
  UpdateAllowedSendersInput,
  UpdateSourceInput,
} from "#src/types/sources.types.js";

const JSON_API_CONTENT_TYPE = "application/vnd.api+json";

// Sends one JSON:API `sources` write and unwraps the resource attributes,
// letting any failure throw.
const sendSourceWrite = async <TResource extends { attributes: unknown }>(
  path: string,
  method: "POST" | "PATCH",
  attributes: object,
): Promise<TResource["attributes"] | null> => {
  const body = (await authedRequest(path, {
    method,
    headers: {
      "Content-Type": JSON_API_CONTENT_TYPE,
    },
    body: JSON.stringify({
      data: {
        type: "sources",
        attributes,
      },
    }),
  })) as ApiResponse<TResource | null>;

  return unwrapResourceAttributes(body);
};

// The shared write seam for source POST/PATCH endpoints: they all send the same
// JSON:API `{ data: { type: 'sources', attributes } }` envelope and unwrap the
// resource attributes off the response, falling back to null (and logging) on
// failure. `context` labels the caller in the log line; `TResource` is the
// JSON:API resource the endpoint returns — `SourceResource`, `CreatedSourceResource`
// for the two endpoints that reveal a one-time secret, or `SourceTestResource`
// for `/test` (whose handler ignores `data.type`, tolerating the hardcoded
// `'sources'` envelope even though it responds with a `sourceTestEvents`
// resource) — keeping those envelope types live so they still guard against
// markpost's `sourceSerializer` drifting (see src/types/sources.types.ts).
const writeSourceRequest = async <
  TInput extends object,
  TResource extends { attributes: unknown },
>(
  context: string,
  path: string,
  method: "POST" | "PATCH",
  attributes: TInput,
): Promise<TResource["attributes"] | null> => {
  try {
    return await sendSourceWrite<TResource>(path, method, attributes);
  } catch (error) {
    logApiFailure(context, error);

    return null;
  }
};

export const fetchSources = async (): Promise<Source[]> => {
  try {
    const body = (await authedRequest("/api/sources")) as SourceListApiResponse;

    return unwrapResourceCollection("fetchSources", body, "source");
  } catch (error) {
    logApiFailure("fetchSources", error);

    return [];
  }
};

export const createSource = async (
  input: CreateSourceInput,
): Promise<CreatedSource | null> =>
  writeSourceRequest<CreateSourceInput, CreatedSourceResource>(
    `createSource["${input.name}"]`,
    "/api/sources",
    "POST",
    input,
  );

export const updateSource = async (
  uuid: string,
  input: UpdateSourceInput,
): Promise<Source | null> =>
  writeSourceRequest<UpdateSourceInput, SourceResource>(
    `updateSource["${uuid}"]`,
    `/api/sources/${encodeURIComponent(uuid)}`,
    "PATCH",
    input,
  );

// Unlike `updateSource`, a rejection is thrown rather than logged and turned
// into null, so `sources pause`/`resume` can report it as a single error (one
// JSON object under `--json`).
export const setSourcePaused = async (
  uuid: string,
  input: SetSourcePausedInput,
): Promise<Source | null> =>
  sendSourceWrite<SourceResource>(
    `/api/sources/${encodeURIComponent(uuid)}`,
    "PATCH",
    input,
  );

// Best-effort and silent: it only words the `pause`/`resume` result, so a token
// without `sources:read` must still be able to make the change. Every failure,
// a timeout included, is null (unknown), and it gives up quickly so the write
// isn't held back. Reads the list without `unwrapResourceCollection`, which
// would log an unrelated malformed source.
export const fetchSourcePaused = async (
  uuid: string,
): Promise<boolean | null> => {
  try {
    const body = (await authedRequest(
      "/api/sources",
      {},
      { optionalRead: true },
    )) as SourceListApiResponse;
    const resource = body.data?.find(
      (candidate) => candidate?.attributes?.uuid === uuid.toLowerCase(),
    );

    return resource ? resource.attributes.paused === true : null;
  } catch {
    return null;
  }
};

// Rotation reveals the freshly-generated signing secret exactly once, so its
// response carries `providerSecret` like `createSource` does — hence the
// `CreatedSource` shape rather than the base `Source`. `input` is empty for a
// generated provider and carries the pasted value for a manual-secret provider
// (stripe).
export const rotateSourceSecret = async (
  uuid: string,
  input: RotateSourceSecretInput = {},
): Promise<CreatedSource | null> =>
  writeSourceRequest<RotateSourceSecretInput, CreatedSourceResource>(
    `rotateSourceSecret["${uuid}"]`,
    `/api/sources/${encodeURIComponent(uuid)}/rotate-secret`,
    "POST",
    input,
  );

// Replaces the source's ingest endpoint slug, which kills the old URL
// immediately. The endpoint takes no attributes (the handler reads none) and
// answers 422 for a non-rotatable type or 409 on a concurrent rotation; both
// surface through `logApiFailure` and resolve to null like every source write.
// The response is the plain source (no one-time secret), so `SourceResource`.
export const rotateSourceEndpoint = async (
  uuid: string,
): Promise<Source | null> =>
  writeSourceRequest<Record<string, never>, SourceResource>(
    `rotateSourceEndpoint["${uuid}"]`,
    `/api/sources/${encodeURIComponent(uuid)}/rotate-endpoint`,
    "POST",
    {},
  );

// Diagnostic-only: previews signature verification and field mapping for a
// source against a sample payload without triggering a real provider delivery.
// Reuses the shared write seam — the endpoint takes the same JSON:API envelope
// (its handler reads only `data.attributes.payload`, ignoring `data.type`) —
// but the response is a `sourceTestEvents` resource, not a `sources` one, so
// `TResource` is `SourceTestResource`. Returns the preview attributes, or null
// (logged) on failure, exactly like the other source writes.
export const testSource = async (
  uuid: string,
  input: SourceTestInput = {},
): Promise<SourceTestResult | null> =>
  writeSourceRequest<SourceTestInput, SourceTestResource>(
    `testSource["${uuid}"]`,
    `/api/sources/${encodeURIComponent(uuid)}/test`,
    "POST",
    input,
  );

export const deleteSource = async (
  uuid: string,
): Promise<ApiDeleteMeta | null> => {
  try {
    const body = (await authedRequest(
      `/api/sources/${encodeURIComponent(uuid)}`,
      {
        method: "DELETE",
      },
    )) as ApiDeleteResponse;

    return body.meta ?? null;
  } catch (error) {
    logApiFailure(`deleteSource["${uuid}"]`, error);

    return null;
  }
};

// Unlike the writes above, failures throw, so the command can show the server's
// own reason (a rejected entry, or a source that isn't an email source).
export const updateAllowedSenders = async (
  uuid: string,
  input: UpdateAllowedSendersInput,
): Promise<Source | null> =>
  sendSourceWrite<SourceResource>(
    `/api/sources/${encodeURIComponent(uuid)}`,
    "PATCH",
    input,
  );
