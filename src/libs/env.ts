import { warnMessage } from "#src/libs/errors.js";

export type EnvSetting = "baseUrl" | "apiToken" | "outputDirectory";

type EnvNames = { preferred: string; deprecated: string };

export const ENV_NAMES: Record<EnvSetting, EnvNames> = {
  baseUrl: { preferred: "MARKPOST_BASE_URL", deprecated: "BASE_URL" },
  apiToken: { preferred: "MARKPOST_API_TOKEN", deprecated: "API_TOKEN" },
  outputDirectory: {
    preferred: "MARKPOST_OUTPUT_DIRECTORY",
    deprecated: "OUTPUT_DIRECTORY",
  },
};

export type EnvReading = { value: string; variable: string };

const warnedVariables = new Set<string>();

// Test seam: the warning fires once per variable per process.
export const resetEnvWarnings = (): void => {
  warnedVariables.clear();
};

const warnDeprecated = ({ preferred, deprecated }: EnvNames): void => {
  if (warnedVariables.has(deprecated)) {
    return;
  }

  warnedVariables.add(deprecated);
  warnMessage(`${deprecated} is deprecated, use ${preferred} instead.`);
};

// The one place the CLI reads these settings from the environment. The
// MARKPOST_ name wins; the bare name is a deprecated fallback because other
// tooling often exports BASE_URL for unrelated hosts. Returns the variable
// that supplied the value, never anything derived from the value itself.
export const readEnvSetting = (setting: EnvSetting): EnvReading | undefined => {
  const names = ENV_NAMES[setting];
  const preferred = process.env[names.preferred];
  const deprecated = process.env[names.deprecated];

  if (preferred) {
    return { value: preferred, variable: names.preferred };
  }

  if (deprecated) {
    warnDeprecated(names);
    return { value: deprecated, variable: names.deprecated };
  }

  // Only blank values remain. Still report one so an explicitly empty
  // BASE_URL fails loud instead of silently using the default.
  if (preferred !== undefined) {
    return { value: preferred, variable: names.preferred };
  }

  if (deprecated !== undefined) {
    return { value: deprecated, variable: names.deprecated };
  }

  return undefined;
};
