import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetConfigValue,
  mockSetConfigValue,
  mockGetConfigPath,
  mockPassword,
} = vi.hoisted(() => ({
  mockGetConfigValue: vi.fn(),
  mockSetConfigValue: vi.fn(),
  mockGetConfigPath: vi.fn(),
  mockPassword: vi.fn(),
}));

vi.mock("@inquirer/prompts", () => ({ password: mockPassword }));

// `conf` instantiates a filesystem-backed store at import time; stub it so
// loading the real config module in tests never touches disk.
vi.mock("conf", () => ({
  default: vi.fn().mockImplementation(function () {
    return { get: vi.fn(), set: vi.fn(), path: "" };
  }),
}));

// Keep the real CONFIG_KEYS / isConfigKey / formatting so a new key added to
// the source is exercised here automatically; mock only the I/O seams.
vi.mock("#src/libs/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/libs/config.js")>()),
  getConfigValue: mockGetConfigValue,
  setConfigValue: mockSetConfigValue,
  getConfigPath: mockGetConfigPath,
}));

vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    greenBright: vi.fn((value: unknown) => value),
    bold: vi.fn((value: unknown) => value),
  },
}));

const LONG_TOKEN = "sk_abcdef1234567890wxyz";
const SHORT_TOKEN = "sk_short";
const STORED_DIRECTORY = "/home/user/notes";
const CONFIG_FILE_PATH = "/home/user/.config/@markpost/cli/config.json";

const importCommand = async () => {
  const { runConfigCommand } = await import("#src/commands/config.js");
  return runConfigCommand;
};

const importKeys = async () => {
  const { CONFIG_KEYS } = await import("#src/libs/config.js");
  return CONFIG_KEYS;
};

describe("runConfigCommand", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  const storeAllValues = () => {
    mockGetConfigValue.mockImplementation((key: string) =>
      key === "apiToken" ? LONG_TOKEN : STORED_DIRECTORY,
    );
  };

  describe("get", () => {
    it("prints every stored key when no key is given", async () => {
      storeAllValues();
      const keys = await importKeys();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get"]);

      expect(console.log).toHaveBeenCalledTimes(keys.length);
      keys.forEach((key) => {
        expect(console.log).toHaveBeenCalledWith(
          expect.stringContaining(`${key}:`),
        );
      });
    });

    it("masks the token to its edges and never prints it in full", async () => {
      storeAllValues();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.log).toHaveBeenCalledWith("apiToken: sk_a****wxyz");
      const printedInFull = vi
        .mocked(console.log)
        .mock.calls.some(([line]) => String(line).includes(LONG_TOKEN));
      expect(printedInFull).toBe(false);
    });

    it("fully masks a token too short to reveal edges safely", async () => {
      mockGetConfigValue.mockReturnValue(SHORT_TOKEN);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.log).toHaveBeenCalledWith("apiToken: ****");
    });

    it("masks a token exactly one under the reveal threshold", async () => {
      const fifteenCharToken = "abcdefghijklmno";
      mockGetConfigValue.mockReturnValue(fifteenCharToken);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.log).toHaveBeenCalledWith("apiToken: ****");
    });

    it("reveals edges for a token exactly at the reveal threshold", async () => {
      const sixteenCharToken = "abcdefghijklmnop";
      mockGetConfigValue.mockReturnValue(sixteenCharToken);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.log).toHaveBeenCalledWith("apiToken: abcd****mnop");
    });

    it("surfaces a store read failure as a friendly error", async () => {
      mockGetConfigValue.mockImplementation(() => {
        throw new Error("EACCES: permission denied");
      });
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Could not read apiToken"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("prints the output directory in full (not sensitive)", async () => {
      storeAllValues();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "outputDirectory"]);

      expect(console.log).toHaveBeenCalledWith(
        `outputDirectory: ${STORED_DIRECTORY}`,
      );
    });

    it('shows "(not set)" for an unset value', async () => {
      mockGetConfigValue.mockReturnValue(undefined);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken"]);

      expect(console.log).toHaveBeenCalledWith("apiToken: (not set)");
    });

    it("errors on an unknown key and does not read it", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "bogus"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Unknown config key: bogus"),
      );
      expect(mockGetConfigValue).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  describe("set", () => {
    it("stores the value under the given key", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "outputDirectory", STORED_DIRECTORY]);

      expect(mockSetConfigValue).toHaveBeenCalledWith(
        "outputDirectory",
        STORED_DIRECTORY,
      );
    });

    it("confirms a token change without echoing the token in full", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", LONG_TOKEN]);

      expect(mockSetConfigValue).toHaveBeenCalledWith("apiToken", LONG_TOKEN);
      expect(console.log).toHaveBeenCalledWith("Set apiToken to sk_a****wxyz");
      const echoedInFull = vi
        .mocked(console.log)
        .mock.calls.some(([line]) => String(line).includes(LONG_TOKEN));
      expect(echoedInFull).toBe(false);
    });

    it("errors and stores nothing when the value is missing", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("errors and stores nothing when the value is an empty string", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", ""]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("errors and stores nothing when the value is only whitespace", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", "   "]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("stores the trimmed value", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand([
        "set",
        "outputDirectory",
        "  /home/user/notes  ",
      ]);

      expect(mockSetConfigValue).toHaveBeenCalledWith(
        "outputDirectory",
        "/home/user/notes",
      );
    });

    it("errors and stores nothing for an unknown key", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "bogus", "value"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Unknown config key: bogus"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("surfaces a store write failure as a friendly error", async () => {
      mockSetConfigValue.mockImplementation(() => {
        throw new Error("EACCES: permission denied");
      });
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", LONG_TOKEN]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Could not save apiToken"),
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe("set apiToken from stdin or a prompt", () => {
    const originalStdinIsTTY = process.stdin.isTTY;
    const originalStdoutIsTTY = process.stdout.isTTY;

    const setTerminal = (isTTY: boolean): void => {
      process.stdin.isTTY = isTTY;
      process.stdout.isTTY = isTTY;
    };

    const printedText = (): string =>
      [
        ...vi.mocked(console.log).mock.calls,
        ...vi.mocked(console.error).mock.calls,
      ]
        .flat()
        .join("\n");

    afterEach(() => {
      process.stdin.isTTY = originalStdinIsTTY;
      process.stdout.isTTY = originalStdoutIsTTY;
    });

    it("reads the token from stdin and trims the trailing newline", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(
        ["set", "apiToken", "-"],
        async () => `${LONG_TOKEN}\n`,
      );

      expect(mockSetConfigValue).toHaveBeenCalledWith("apiToken", LONG_TOKEN);
      expect(mockPassword).not.toHaveBeenCalled();
      expect(printedText()).not.toContain(LONG_TOKEN);
      expect(process.exitCode).toBeUndefined();
    });

    it("trims a CRLF line ending", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(
        ["set", "apiToken", "-"],
        async () => `${LONG_TOKEN}\r\n`,
      );

      expect(mockSetConfigValue).toHaveBeenCalledWith("apiToken", LONG_TOKEN);
    });

    it.each(["", "  \n"])(
      "fails on empty stdin (%j) and stores nothing",
      async (stdin) => {
        const runConfigCommand = await importCommand();

        await runConfigCommand(["set", "apiToken", "-"], async () => stdin);

        expect(mockSetConfigValue).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith("Stdin was empty.");
        expect(process.exitCode).toBe(1);
      },
    );

    it("reports a terminal stdin with config wording, not push wording", async () => {
      setTerminal(true);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", "-"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(printedText()).toContain("markpost config set apiToken -");
      expect(printedText()).not.toContain("push");
      expect(process.exitCode).toBe(1);
    });

    it("reports an stdin read failure and stores nothing", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", "-"], async () => {
        throw new Error("EIO: read failed");
      });

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith("EIO: read failed");
      expect(process.exitCode).toBe(1);
    });

    it("prompts with masked input when the value is omitted on a terminal", async () => {
      setTerminal(true);
      mockPassword.mockResolvedValue(`  ${LONG_TOKEN}  `);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockPassword).toHaveBeenCalledWith(
        expect.objectContaining({ mask: true }),
      );
      expect(mockSetConfigValue).toHaveBeenCalledWith("apiToken", LONG_TOKEN);
      expect(printedText()).not.toContain(LONG_TOKEN);
    });

    it("fails on an empty prompt answer and stores nothing", async () => {
      setTerminal(true);
      mockPassword.mockResolvedValue("   ");
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith("API token cannot be empty.");
      expect(process.exitCode).toBe(1);
    });

    it("exits quietly when the prompt is aborted", async () => {
      setTerminal(true);
      const abort = new Error("aborted");
      abort.name = "ExitPromptError";
      mockPassword.mockRejectedValue(abort);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it("rejects a prompted token with inner whitespace without echoing it", async () => {
      setTerminal(true);
      mockPassword.mockResolvedValue("abc def");
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(printedText()).toContain("single token");
      expect(printedText()).not.toContain("abc def");
      expect(process.exitCode).toBe(1);
    });

    it("rejects an argument token with inner whitespace without echoing it", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", "abc def"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(printedText()).toContain("single token");
      expect(printedText()).not.toContain("abc def");
      expect(process.exitCode).toBe(1);
    });

    it("keeps the usage error when stdout is a terminal but stdin is piped", async () => {
      setTerminal(true);
      process.stdin.isTTY = false;
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockPassword).not.toHaveBeenCalled();
      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("keeps the usage error when only stdout is piped", async () => {
      setTerminal(true);
      process.stdout.isTTY = false;
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockPassword).not.toHaveBeenCalled();
      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("keeps the usage error when the value is omitted and stdin is not a terminal", async () => {
      setTerminal(false);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken"]);

      expect(mockPassword).not.toHaveBeenCalled();
      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("non-empty value are required"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("leaves other keys unchanged: no stdin read, no prompt", async () => {
      setTerminal(true);
      const readInput = vi.fn();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "outputDirectory", "-"], readInput);
      await runConfigCommand(["set", "outputDirectory"], readInput);

      expect(readInput).not.toHaveBeenCalled();
      expect(mockPassword).not.toHaveBeenCalled();
      expect(mockSetConfigValue).toHaveBeenCalledTimes(1);
      expect(mockSetConfigValue).toHaveBeenCalledWith("outputDirectory", "-");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("path", () => {
    it("prints the config file location", async () => {
      mockGetConfigPath.mockReturnValue(CONFIG_FILE_PATH);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["path"]);

      expect(console.log).toHaveBeenCalledWith(CONFIG_FILE_PATH);
    });
  });

  it("prints usage on stdout and exits 0 when no subcommand is given", async () => {
    const runConfigCommand = await importCommand();

    await runConfigCommand([]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost config"),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects too many arguments to set instead of truncating a value", async () => {
    const runConfigCommand = await importCommand();

    await runConfigCommand(["set", "outputDirectory", "/My", "Notes"]);

    expect(mockSetConfigValue).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Too many arguments"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("rejects extra arguments to get instead of ignoring them", async () => {
    const runConfigCommand = await importCommand();

    await runConfigCommand(["get", "apiToken", "outputDirectory"]);

    expect(mockGetConfigValue).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Too many arguments"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("prints usage on stdout for an unrecognized subcommand", async () => {
    const runConfigCommand = await importCommand();

    await runConfigCommand(["bogus"]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost config"),
    );
    expect(mockSetConfigValue).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  describe("get --json", () => {
    const printedJson = () => {
      const [[output]] = vi.mocked(console.log).mock.calls;
      return JSON.parse(String(output));
    };
    const errorJson = () => {
      const [[output]] = vi.mocked(console.error).mock.calls;
      return JSON.parse(String(output));
    };

    it("prints every key as one parseable JSON object", async () => {
      storeAllValues();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "--json"]);

      expect(console.log).toHaveBeenCalledTimes(1);
      expect(printedJson()).toEqual({
        apiToken: "sk_a****wxyz",
        outputDirectory: STORED_DIRECTORY,
      });
    });

    it("never prints the token in full, only the human-output mask", async () => {
      storeAllValues();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "--json"]);

      const everything = [
        ...vi.mocked(console.log).mock.calls,
        ...vi.mocked(console.error).mock.calls,
      ]
        .flat()
        .map(String)
        .join("\n");
      expect(everything).not.toContain(LONG_TOKEN);
    });

    it("fully masks a short token", async () => {
      mockGetConfigValue.mockReturnValue(SHORT_TOKEN);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "apiToken", "--json"]);

      expect(printedJson()).toEqual({ apiToken: "****" });
    });

    it("prints only the requested key, wherever --json sits", async () => {
      storeAllValues();
      const runConfigCommand = await importCommand();

      await runConfigCommand(["--json", "get", "outputDirectory"]);

      expect(printedJson()).toEqual({ outputDirectory: STORED_DIRECTORY });
    });

    it("uses null for unset values", async () => {
      mockGetConfigValue.mockReturnValue(undefined);
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "--json"]);

      expect(printedJson()).toEqual({ apiToken: null, outputDirectory: null });
    });

    it("reports an unknown key as a JSON usage error on stderr with nothing on stdout", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "bogus", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      const [[errorOutput]] = vi.mocked(console.error).mock.calls;
      expect(JSON.parse(String(errorOutput)).error).toBe("usage");
      expect(process.exitCode).toBe(1);
    });

    it("reports a store read failure as a JSON error without leaking the token", async () => {
      mockGetConfigValue.mockImplementation(() => {
        throw new Error("disk gone");
      });
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      const [[errorOutput]] = vi.mocked(console.error).mock.calls;
      expect(JSON.parse(String(errorOutput)).error).toBe("fetch_failed");
      expect(process.exitCode).toBe(1);
    });

    it('rejects --json on set without storing "--json" as a value', async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["set", "apiToken", "--json"]);

      expect(mockSetConfigValue).not.toHaveBeenCalled();
      expect(console.log).not.toHaveBeenCalled();
      expect(errorJson().error).toBe("usage");
      expect(process.exitCode).toBe(1);
    });

    it("rejects --json on path", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["path", "--json"]);

      expect(mockGetConfigPath).not.toHaveBeenCalled();
      expect(console.log).not.toHaveBeenCalled();
      expect(errorJson().error).toBe("usage");
      expect(process.exitCode).toBe(1);
    });

    it("reports an unknown or missing subcommand as a JSON usage error", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["bogus", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(errorJson().error).toBe("usage");
      expect(errorJson().message).toContain("Unknown subcommand");
      expect(process.exitCode).toBe(1);
    });

    it("reports a missing subcommand as a JSON usage error", async () => {
      const runConfigCommand = await importCommand();

      await runConfigCommand(["--json"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(errorJson().error).toBe("usage");
      expect(process.exitCode).toBe(1);
    });

    it("does not echo a corrupt-config parse error that embeds the token", async () => {
      mockGetConfigValue.mockImplementation(() => {
        throw new SyntaxError(`"${LONG_TOKEN}" is not valid JSON`);
      });
      const runConfigCommand = await importCommand();

      await runConfigCommand(["get", "--json"]);

      const stderr = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(stderr).not.toContain(LONG_TOKEN);
      expect(errorJson().error).toBe("fetch_failed");
    });
  });
});
