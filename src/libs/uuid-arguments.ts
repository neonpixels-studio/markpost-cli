import { sanitizeForTerminal } from "#src/libs/terminal.js";

// markpost validates every record uuid against this shape
// (server/utils/uuid.ts), and rejects a WHOLE bulk DELETE with a 422 if any one
// fails, so the CLI checks first and sends nothing.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_INVALID_UUIDS_SHOWN = 5;

// Argv is untrusted (xargs over a file, say): sanitize before echoing it, and
// cap the list so a large bad input doesn't flood stderr.
const describeInvalidUuids = (invalid: string[]): string => {
  const shown = invalid
    .slice(0, MAX_INVALID_UUIDS_SHOWN)
    .map((uuid) => `"${sanitizeForTerminal(uuid)}"`)
    .join(", ");
  const hidden = invalid.length - MAX_INVALID_UUIDS_SHOWN;
  const more = hidden > 0 ? ` and ${hidden} more` : "";

  return `Not a valid record uuid: ${shown}${more}.`;
};

// Lowercases before deduping so the same record typed in two cases counts
// once; markpost generates lowercase uuids.
const dedupeUuids = (uuids: string[]): string[] => [
  ...new Set(uuids.map((uuid) => uuid.toLowerCase())),
];

// Validates and dedupes the `<uuid...>` arguments of a `records` subcommand.
// `nothingDone` closes the invalid-uuid error, e.g. "Nothing was deleted."
export const parseUuidArguments = (
  rawUuids: string[],
  { usageLine, nothingDone }: { usageLine: string; nothingDone: string },
): string[] => {
  if (rawUuids.length === 0) {
    throw new Error(`No uuid given. Usage: ${usageLine}`);
  }

  const invalid = rawUuids.filter((uuid) => !UUID_PATTERN.test(uuid));

  if (invalid.length > 0) {
    throw new Error(`${describeInvalidUuids(invalid)} ${nothingDone}`);
  }

  return dedupeUuids(rawUuids);
};
