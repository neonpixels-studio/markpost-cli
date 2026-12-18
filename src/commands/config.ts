import { password } from "@inquirer/prompts";
import chalk from "chalk";
import {
  CONFIG_KEYS,
  ConfigKey,
  getConfigPath,
  getConfigValue,
  isConfigKey,
  setConfigValue,
} from "#src/libs/config.js";
import { failWithMessage, messageFromError } from "#src/libs/errors.js";
import { hasJsonFlag, printJson, withoutJsonFlag } from "#src/libs/output.js";
import {
  assertSingleValue,
  readStdinSecret,
  STDIN_ARGUMENT,
} from "#src/libs/stdin.js";
import type { ReadInput } from "#src/libs/stdin.js";
import { isInteractiveTerminal, isPromptAbort } from "#src/libs/terminal.js";
import { failWithSubcommandUsage, failWithUsage } from "#src/libs/usage.js";

export const USAGE = `Usage: markpost config <get|set|path> [key] [value] [--json]

  get [key] [--json]  Show all stored config, or just <key> if given;
                 --json prints machine-readable output (secrets stay masked)
  set <key> <value>  Store <value> under <key>
  set apiToken -     Read the token from stdin (e.g. \`pbpaste | markpost config set apiToken -\`)
  set apiToken       Prompt for the token with masked input (needs a terminal)
  path           Print the location of the config file

  keys: ${CONFIG_KEYS.join(", ")}`;

// apiToken is a secret, so it's never printed in full. outputDirectory is a
// plain path and shown as-is.
const API_TOKEN_KEY: ConfigKey = "apiToken";
const SENSITIVE_KEYS = new Set<ConfigKey>([API_TOKEN_KEY]);
const TOKEN_PROMPT_MESSAGE = "API token";
const EMPTY_VALUE_MESSAGE = "Both a key and a non-empty value are required.";
const EMPTY_PROMPT_MESSAGE = "API token cannot be empty.";

const NOT_SET_LABEL = "(not set)";
const GET_SUBCOMMAND = "get";
const CONFIG_READ_FAILED_MESSAGE = "Could not read config.";
const JSON_ONLY_ON_GET_MESSAGE = "--json is only supported by `config get`.";

// A fixed-width middle mask keeps the redacted token from leaking its real
// length, while the visible edges still let a user confirm which token is
// stored.
const VISIBLE_EDGE_LENGTH = 4;
const MASK_SEGMENT = "****";

// Require at least as many hidden characters as revealed ones before showing
// the edges (both edges reveal VISIBLE_EDGE_LENGTH * 2) — otherwise a short
// token would surface most of the secret.
const MIN_LENGTH_TO_REVEAL_EDGES = VISIBLE_EDGE_LENGTH * 4;

// How many arguments each subcommand accepts, counting the subcommand itself.
// More than this means an unquoted value with spaces was split, so fail rather
// than silently store (or read from) a truncated value.
const MAX_ARGS_BY_SUBCOMMAND = new Map<string, number>([
  ["get", 2],
  ["set", 3],
  ["path", 1],
]);

const maskToken = (token: string): string => {
  if (token.length < MIN_LENGTH_TO_REVEAL_EDGES) {
    return MASK_SEGMENT;
  }

  const prefix = token.slice(0, VISIBLE_EDGE_LENGTH);
  const suffix = token.slice(-VISIBLE_EDGE_LENGTH);

  return `${prefix}${MASK_SEGMENT}${suffix}`;
};

const formatValue = (key: ConfigKey, value: string | undefined): string => {
  if (!value) {
    return NOT_SET_LABEL;
  }

  if (SENSITIVE_KEYS.has(key)) {
    return maskToken(value);
  }

  return value;
};

const printKey = (key: ConfigKey): void => {
  // Guard the store read so an access-time failure surfaces a readable message
  // instead of a raw stack trace. (A file corrupt enough to break parsing
  // throws earlier, in the `conf` constructor at import time — see the
  // follow-up note in the PR.)
  try {
    console.log(`${key}: ${formatValue(key, getConfigValue(key))}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(chalk.redBright(`Could not read ${key}: ${detail}`));
    process.exitCode = 1;
  }
};

// Unset values are `null` (the JSON counterpart of the "(not set)" label), and
// sensitive values go through the same mask as the human output so a token is
// never printed in full in either mode.
const jsonValue = (
  key: ConfigKey,
  value: string | undefined,
): string | null => {
  if (!value) {
    return null;
  }

  return SENSITIVE_KEYS.has(key) ? maskToken(value) : value;
};

const printKeysAsJson = (keys: readonly ConfigKey[]): void => {
  try {
    printJson(
      Object.fromEntries(
        keys.map((key) => [key, jsonValue(key, getConfigValue(key))]),
      ),
    );
  } catch {
    // Fixed text on purpose: a corrupt-config parse error can embed an excerpt
    // of the file, which holds the raw API token.
    failWithMessage(CONFIG_READ_FAILED_MESSAGE, true);
  }
};

const resolveRequestedKeys = (
  key: string | undefined,
  json: boolean,
): readonly ConfigKey[] | null => {
  if (!key) {
    return CONFIG_KEYS;
  }

  if (!isConfigKey(key)) {
    failWithUsage(`Unknown config key: ${key}`, USAGE, json);
    return null;
  }

  return [key];
};

const getConfig = (key: string | undefined, json: boolean): void => {
  const keys = resolveRequestedKeys(key, json);

  if (!keys) {
    return;
  }

  if (json) {
    printKeysAsJson(keys);
    return;
  }

  keys.forEach(printKey);
};

const failMissingValue = (): void => {
  failWithUsage(EMPTY_VALUE_MESSAGE, USAGE);
};

const promptForToken = async (): Promise<string> => {
  // Masked so the token never lands in terminal scrollback or a capture.
  const token = await password({ message: TOKEN_PROMPT_MESSAGE, mask: true });

  return assertSingleValue(token.trim());
};

// The token's value for `set apiToken`: `-` reads stdin, an omitted value
// prompts on a terminal, anything else is used as typed. Null means a failure
// was already reported. Messages here are fixed text, never the value.
const resolveTokenValue = async (
  value: string | undefined,
  readInput: ReadInput | undefined,
): Promise<string | null> => {
  if (value === STDIN_ARGUMENT) {
    return readStdinSecret(readInput);
  }

  if (value !== undefined) {
    return assertSingleValue(value.trim());
  }

  if (!isInteractiveTerminal()) {
    failMissingValue();
    return null;
  }

  const token = await promptForToken();

  if (!token) {
    failWithMessage(EMPTY_PROMPT_MESSAGE);
    return null;
  }

  return token;
};

const resolveSetValue = async (
  key: ConfigKey,
  value: string | undefined,
  readInput: ReadInput | undefined,
): Promise<string | null> => {
  if (key === API_TOKEN_KEY) {
    return resolveTokenValue(value, readInput);
  }

  return value?.trim() ?? "";
};

// Null means the failure was already reported. A prompt abort (Ctrl+C) exits
// quietly; every other error message is fixed text or an I/O error, never the
// value.
const tryResolveSetValue = async (
  key: ConfigKey,
  value: string | undefined,
  readInput: ReadInput | undefined,
): Promise<string | null> => {
  try {
    return await resolveSetValue(key, value, readInput);
  } catch (error) {
    if (isPromptAbort(error)) {
      return null;
    }

    failWithMessage(messageFromError(error));
    return null;
  }
};

const storeConfigValue = (key: ConfigKey, value: string): void => {
  // `conf` throws on schema-validation and filesystem errors (e.g. an
  // unwritable config dir); surface a friendly message rather than a stack
  // trace.
  try {
    setConfigValue(key, value);
  } catch (error) {
    const detail = messageFromError(error);
    console.error(chalk.redBright(`Could not save ${key}: ${detail}`));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.greenBright(`Set ${key} to ${formatValue(key, value)}`));
};

const setConfig = async (
  key: string | undefined,
  value: string | undefined,
  readInput: ReadInput | undefined,
): Promise<void> => {
  if (!key) {
    failMissingValue();
    return;
  }

  if (!isConfigKey(key)) {
    failWithUsage(`Unknown config key: ${key}`, USAGE);
    return;
  }

  const resolvedValue = await tryResolveSetValue(key, value, readInput);

  if (resolvedValue === null) {
    return;
  }

  if (!resolvedValue) {
    failMissingValue();
    return;
  }

  storeConfigValue(key, resolvedValue);
};

const printPath = (): void => {
  console.log(getConfigPath());
};

export const runConfigCommand = async (
  rawArgs: string[],
  readInput?: ReadInput,
): Promise<void> => {
  const json = hasJsonFlag(rawArgs);
  const args = withoutJsonFlag(rawArgs);
  const [subcommand, key, value] = args;

  // `set` and `path` have no JSON rendering; reject the flag instead of
  // silently dropping it (or, for `set`, storing "--json" as a value).
  if (json && !MAX_ARGS_BY_SUBCOMMAND.has(subcommand ?? "")) {
    failWithSubcommandUsage(subcommand, USAGE, json);
    return;
  }

  if (json && subcommand !== GET_SUBCOMMAND) {
    failWithUsage(JSON_ONLY_ON_GET_MESSAGE, USAGE, json);
    return;
  }

  const maxArgs = MAX_ARGS_BY_SUBCOMMAND.get(subcommand ?? "");

  if (maxArgs !== undefined && args.length > maxArgs) {
    failWithUsage(
      `Too many arguments for \`config ${subcommand}\`. Quote values that contain spaces.`,
      USAGE,
      json,
    );
    return;
  }

  if (subcommand === GET_SUBCOMMAND) {
    getConfig(key, json);
    return;
  }

  if (subcommand === "set") {
    await setConfig(key, value, readInput);
    return;
  }

  if (subcommand === "path") {
    printPath();
    return;
  }

  // A bare `markpost config` or an unrecognized subcommand prints usage, the
  // same convention `markpost records`/`markpost sources` follow.
  console.log(USAGE);
};
