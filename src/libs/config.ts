import Conf from "conf";
import envPaths from "env-paths";
import path from "node:path";
import packageJson from "./../../package.json" with { type: "json" };
import { input } from "@inquirer/prompts";
import chalk from "chalk";
import {
  JSON_ERROR_CONFIG_REQUIRED,
  printJsonError,
} from "#src/libs/output.js";
import { ENV_NAMES, readEnvSetting, type EnvSetting } from "#src/libs/env.js";
import { FIRST_RUN_NOTICE, withWaitlistSentence } from "#src/libs/alpha.js";

const schema = {
  apiToken: {
    type: "string",
  },
  outputDirectory: {
    type: "string",
  },
};

// conf 16's env-paths rejects a scoped name like "@markpost/cli" as an unsafe
// filename, but conf 15 accepted it and nested the store at
// <config dir>/@markpost/cli-nodejs. Resolve that same directory ourselves so
// upgrading doesn't strand existing users' API token and settings. env-paths
// is called with a safe placeholder that is then swapped for the scoped path,
// which keeps each platform's layout (e.g. Windows' trailing `Config`).
const CONFIG_DIRECTORY_PLACEHOLDER = "markpost-config-directory";
const LEGACY_CONFIG_DIRECTORY = path.join(
  ...`${packageJson.name}-nodejs`.split("/"),
);

const resolveConfigDirectory = (): string => {
  const { config: placeholderDirectory } = envPaths(
    CONFIG_DIRECTORY_PLACEHOLDER,
    { suffix: "" },
  );

  return placeholderDirectory.replace(
    CONFIG_DIRECTORY_PLACEHOLDER,
    LEGACY_CONFIG_DIRECTORY,
  );
};

export const config = new Conf({
  cwd: resolveConfigDirectory(),
  schema,
  // The store holds the API token, so keep the file readable only by its
  // owner instead of the default world-readable 0o644.
  configFileMode: 0o600,
});

// The keys the CLI persists, in the order they're displayed. Kept as one
// source of truth so the `config` command can iterate and validate against it
// rather than hard-coding the key list a second time.
export const CONFIG_KEYS = [
  "apiToken",
  "outputDirectory",
] as const satisfies readonly (keyof typeof schema)[];

export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const isConfigKey = (value: string): value is ConfigKey => {
  return (CONFIG_KEYS as readonly string[]).includes(value);
};

// Thin seams over the `conf` store so callers (and their tests) don't reach
// into the Conf instance directly — the filesystem-backed store stays behind
// these accessors and can be mocked in isolation.
export const getConfigValue = (key: ConfigKey): string | undefined => {
  return config.get(key) as string | undefined;
};

export const setConfigValue = (key: ConfigKey, value: string): void => {
  config.set(key, value);
};

export const getConfigPath = (): string => {
  return config.path;
};

// One configurable value's identity: its store key, the env var that can set
// it non-interactively, and the label shown when prompting. Kept as data so a
// single resolver (below) handles both fields instead of duplicating the
// check-env-then-prompt flow per key.
type ConfigField = {
  key: ConfigKey;
  setting: EnvSetting;
  promptMessage: string;
};

const API_TOKEN_FIELD: ConfigField = {
  key: "apiToken",
  setting: "apiToken",
  promptMessage: "Sync API Token",
};

const OUTPUT_DIRECTORY_FIELD: ConfigField = {
  key: "outputDirectory",
  setting: "outputDirectory",
  promptMessage: "Output Directory",
};

// Every field checkConfig requires, in resolution order. Kept as data (like
// CONFIG_KEYS) so the resolver loops instead of duplicating a guard per field.
const REQUIRED_CONFIG_FIELDS: readonly ConfigField[] = [
  API_TOKEN_FIELD,
  OUTPUT_DIRECTORY_FIELD,
];

// In --json mode an interactive prompt would render to the terminal and a
// piped consumer can't answer it anyway. So fail loud: write a structured
// diagnostic to stderr (not stdout — stdout is the data channel `--json | jq`
// reads, and a valid-JSON error there would be silently parsed as data),
// leaving stdout empty, then flag a non-zero exit. Set `process.exitCode`
// rather than calling `process.exit(1)`: stderr writes are async on a pipe and
// `process.exit` tears the process down without flushing them, so on the exact
// piped path this diagnostic exists for it could be dropped. Setting the exit
// code lets the process drain stderr and exit non-zero on its own — matching
// the repo-wide `process.exitCode = 1` convention (see errors.ts, usage.ts).
const failConfigRequiredAsJson = (field: ConfigField): void => {
  process.exitCode = 1;
  const message = `${field.key} is not configured. In --json mode the CLI will not prompt; set the ${ENV_NAMES[field.setting].preferred} environment variable or run \`markpost config set ${field.key} <value>\` before retrying.`;
  printJsonError(
    JSON_ERROR_CONFIG_REQUIRED,
    field === API_TOKEN_FIELD ? withWaitlistSentence(message) : message,
    { missing: field.key },
  );
};

// Resolves one field, returning whether the caller may proceed: `true` when the
// value is present (stored, from env, or freshly prompted), `false` when it
// could not be resolved and a diagnostic was emitted with a non-zero exit code
// set. Callers must stop on `false` — without a terminating `process.exit`, the
// short-circuit now rides on this return value instead of process teardown.
const ensureConfigValue = async (
  field: ConfigField,
  json: boolean,
): Promise<boolean> => {
  if (getConfigValue(field.key)) {
    return true;
  }

  const fromEnv = readEnvSetting(field.setting)?.value;

  if (fromEnv) {
    setConfigValue(field.key, fromEnv);
    return true;
  }

  if (json) {
    failConfigRequiredAsJson(field);
    return false;
  }

  // A missing token on an interactive run is almost always a first run; during
  // the invite-only alpha the user may not have an account to get one from.
  if (field === API_TOKEN_FIELD) {
    console.log(chalk.yellow(FIRST_RUN_NOTICE));
  }

  // Trim so a pasted answer with surrounding whitespace matches the `config
  // set` path (which trims too) — a stray leading space would otherwise defeat
  // the leading `~`/`$HOME` expansion and store an unusable token. The guard
  // below then also rejects a whitespace-only answer.
  const value = (await input({ message: field.promptMessage })).trim();

  if (!value) {
    process.exitCode = 1;
    console.error(chalk.redBright(`${field.promptMessage} is required!`));
    return false;
  }

  setConfigValue(field.key, value);
  return true;
};

// Resolves every required config field in order, stopping at the first that
// can't be resolved. Returns `true` only when all fields are present; a `false`
// return means a diagnostic was emitted and a non-zero exit code set, so the
// caller must return without doing work that needs the config.
export const checkConfig = async (json = false): Promise<boolean> => {
  for (const field of REQUIRED_CONFIG_FIELDS) {
    if (!(await ensureConfigValue(field, json))) {
      return false;
    }
  }

  return true;
};
