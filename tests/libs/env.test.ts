import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEnvSetting, resetEnvWarnings } from "#src/libs/env.js";

const SECRET_TOKEN = "sk_supersecret1234567890";

describe("readEnvSetting", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetEnvWarnings();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("MARKPOST_BASE_URL", undefined);
    vi.stubEnv("BASE_URL", undefined);
    vi.stubEnv("MARKPOST_API_TOKEN", undefined);
    vi.stubEnv("API_TOKEN", undefined);
    vi.stubEnv("MARKPOST_OUTPUT_DIRECTORY", undefined);
    vi.stubEnv("OUTPUT_DIRECTORY", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns undefined and stays quiet when nothing is set", () => {
    expect(readEnvSetting("baseUrl")).toBeUndefined();
    expect(readEnvSetting("apiToken")).toBeUndefined();
    expect(readEnvSetting("outputDirectory")).toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("prefers the MARKPOST_ name over the bare name without warning", () => {
    vi.stubEnv("MARKPOST_BASE_URL", "https://markpost.test");
    vi.stubEnv("BASE_URL", "https://other.example");

    expect(readEnvSetting("baseUrl")).toEqual({
      value: "https://markpost.test",
      variable: "MARKPOST_BASE_URL",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("treats an empty MARKPOST_ value as unset and falls back", () => {
    vi.stubEnv("MARKPOST_OUTPUT_DIRECTORY", "");
    vi.stubEnv("OUTPUT_DIRECTORY", "/notes");

    expect(readEnvSetting("outputDirectory")?.variable).toBe(
      "OUTPUT_DIRECTORY",
    );
  });

  it("reports a blank value so an empty URL is not silently defaulted", () => {
    vi.stubEnv("MARKPOST_BASE_URL", "");
    expect(readEnvSetting("baseUrl")).toEqual({
      value: "",
      variable: "MARKPOST_BASE_URL",
    });

    vi.stubEnv("MARKPOST_BASE_URL", undefined);
    vi.stubEnv("BASE_URL", "");
    expect(readEnvSetting("baseUrl")).toEqual({
      value: "",
      variable: "BASE_URL",
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to the bare name and warns once naming the replacement", () => {
    vi.stubEnv("OUTPUT_DIRECTORY", "/notes");

    expect(readEnvSetting("outputDirectory")).toEqual({
      value: "/notes",
      variable: "OUTPUT_DIRECTORY",
    });
    readEnvSetting("outputDirectory");

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "MARKPOST_OUTPUT_DIRECTORY",
    );
  });

  it("never puts the token in the warning", () => {
    vi.stubEnv("API_TOKEN", SECRET_TOKEN);

    readEnvSetting("apiToken");

    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET_TOKEN);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("MARKPOST_API_TOKEN");
  });
});
