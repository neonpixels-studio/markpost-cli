import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import chalk from "chalk";

import {
  CreatedSource,
  Source,
  SourceTestResult,
} from "#src/types/sources.types.js";
// Aliased (not `confirm`) so it never shadows the many per-test
// `const { ..., confirm } = await import('@inquirer/prompts')` destructures
// throughout this file — both names refer to the same mocked singleton (see
// the `beforeEach` reset below), but a shared name would make it unclear
// whether a given call site was reading the module-scope import or its own
// local one.
import { confirm as confirmPrompt } from "@inquirer/prompts";

vi.mock("#src/libs/config.js", () => ({
  checkConfig: vi.fn().mockResolvedValue(true),
}));
vi.mock("#src/libs/sources.js", () => ({
  fetchSources: vi.fn(),
  createSource: vi.fn(),
  updateSource: vi.fn(),
  deleteSource: vi.fn(),
  rotateSourceSecret: vi.fn(),
  rotateSourceEndpoint: vi.fn(),
  testSource: vi.fn(),
  setSourcePaused: vi.fn(),
  fetchSourcePaused: vi.fn(),
  updateAllowedSenders: vi.fn(),
}));
vi.mock("@inquirer/prompts", () => ({
  input: vi.fn(),
  password: vi.fn(),
  select: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    greenBright: vi.fn((value: unknown) => value),
    yellowBright: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
    bold: vi.fn((value: unknown) => value),
  },
}));

const webhookSource: Source = {
  uuid: "abc-123",
  createdAt: "2024-01-01T00:00:00Z",
  type: "webhook",
  name: "Webhook Source",
  provider: null,
  endpointSlug: "wh_abc12345",
  routeFolder: "99-incoming/",
  fieldMapping: null,
  lastHitAt: null,
  recordCount: 3,
  paused: false,
  allowedSenders: [],
  droppedCount: 0,
  lastDroppedAt: null,
};

const emailSource: Source = {
  uuid: "def-456",
  createdAt: "2024-01-02T00:00:00Z",
  type: "email",
  name: "Email Source",
  provider: null,
  endpointSlug: "clip-ab12",
  routeFolder: "98-incoming/",
  fieldMapping: null,
  lastHitAt: "2024-02-01T00:00:00Z",
  recordCount: 1,
  paused: false,
  allowedSenders: [],
  droppedCount: 0,
  lastDroppedAt: null,
};

const mappedSource: Source = {
  ...webhookSource,
  fieldMapping: { title: "data.subject", content: "data.body" },
};

// A secret-backed provider (github/zapier/shortcuts): markpost's create
// response reveals the one-time plaintext `providerSecret` here and nowhere
// else.
const githubSource: CreatedSource = {
  uuid: "ghi-789",
  createdAt: "2024-01-03T00:00:00Z",
  type: "github",
  name: "GitHub Source",
  provider: "github",
  providerSecret: "whsec_one_time_plaintext",
  endpointSlug: "gh_789xyz",
  routeFolder: "97-incoming/",
  fieldMapping: null,
  lastHitAt: null,
  recordCount: 0,
  paused: false,
  allowedSenders: [],
  droppedCount: 0,
  lastDroppedAt: null,
};

// A manual-secret provider (stripe): markpost issues the secret, so rotation
// prompts the user to paste the new value and the response reveals nothing.
const stripeSource: Source = {
  uuid: "str-123",
  createdAt: "2024-01-04T00:00:00Z",
  type: "stripe",
  name: "Stripe Source",
  provider: "stripe",
  endpointSlug: "st_123abc",
  routeFolder: "96-incoming/",
  fieldMapping: null,
  lastHitAt: null,
  recordCount: 0,
  paused: false,
  allowedSenders: [],
  droppedCount: 0,
  lastDroppedAt: null,
};

// Collapses every argument of every console.log AND console.error call into
// one searchable string, so a leak assertion can't be dodged by the secret
// landing in a second argument, a later call, or the other stream.
const loggedText = (): string =>
  [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls]
    .flat()
    .map((value) => String(value))
    .join("\n");

describe("buildEndpointUrl", () => {
  it("builds a webhook ingest URL for non-email source types", async () => {
    const { buildEndpointUrl } = await import("#src/commands/sources.js");
    expect(buildEndpointUrl("webhook", "wh_abc12345")).toBe(
      "https://ingest.markpost.io/v1/hooks/wh_abc12345",
    );
  });

  it("builds an email-in address for email source types", async () => {
    const { buildEndpointUrl } = await import("#src/commands/sources.js");
    expect(buildEndpointUrl("email", "clip-ab12")).toBe(
      "clip-ab12@in.markpost.io",
    );
  });
});

describe("runSourcesCommand", () => {
  // `sources delete` now refuses to prompt without an interactive terminal
  // (both stdin and stdout must be TTYs), so simulate one by default; the
  // non-TTY guards have their own cases below.
  const originalStdinIsTTY = process.stdin.isTTY;
  const originalStdoutIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // `vi.clearAllMocks()` clears call history but not a previously-set
    // `mockResolvedValue` — and the `@inquirer/prompts` mock is a stable
    // singleton across `vi.resetModules()`, so a test earlier in the file
    // (e.g. one of the field-mapping opt-in tests) that leaves `confirm`
    // resolving `true` would otherwise leak into every later test that never
    // touches it, silently flipping their field-mapping opt-in from declined
    // to accepted. Reset it here so every test starts from the same
    // "declined" default the field-mapping prompts are written to assume,
    // matching an unmocked `confirm()`'s falsy resolution.
    vi.mocked(confirmPrompt).mockResolvedValue(false);
  });

  afterEach(() => {
    process.exitCode = undefined;
    process.stdin.isTTY = originalStdinIsTTY;
    process.stdout.isTTY = originalStdoutIsTTY;
  });

  it("always checks config before dispatching", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { fetchSources } = await import("#src/libs/sources.js");
    vi.mocked(fetchSources).mockResolvedValue([]);
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["list"]);

    expect(checkConfig).toHaveBeenCalledWith(false);
  });

  it("errors to stderr and exits 1 when no subcommand is given", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand([]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("No subcommand given."),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost sources"),
    );
    expect(console.log).not.toHaveBeenCalled();
    expect(checkConfig).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("errors to stderr and exits 1 for an unknown subcommand", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["bogus"]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Unknown subcommand: bogus"),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Usage: markpost sources"),
    );
    expect(console.log).not.toHaveBeenCalled();
    expect(checkConfig).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // A propagated failure (e.g. a request timeout, which the sources lib now
  // re-throws) must exit non-zero like every other command, not print red
  // text and exit 0.
  it("exits non-zero when a sources call throws", async () => {
    const { fetchSources } = await import("#src/libs/sources.js");
    vi.mocked(fetchSources).mockRejectedValue(new Error("boom"));
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["list"]);

    expect(process.exitCode).toBe(1);
  });

  // A Ctrl+C at a prompt throws @inquirer's `ExitPromptError` — a deliberate
  // user abort, not a failure. It must exit 0 (exitCode left unset) and print
  // nothing, so the swallow branch can't silently convert a real failure that
  // happens to share the name into a clean exit without a test noticing.
  it("exits zero and stays quiet when a prompt is aborted with Ctrl+C", async () => {
    const { fetchSources } = await import("#src/libs/sources.js");
    const exitPromptError = Object.assign(new Error("User force closed"), {
      name: "ExitPromptError",
    });
    vi.mocked(fetchSources).mockRejectedValue(exitPromptError);
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["list"]);

    expect(process.exitCode).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  describe("list", () => {
    it('prints "No sources found." when there are none', async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith("No sources found.");
    });

    it("prints each source, including its computed endpoint URL", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource, emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "https://ingest.markpost.io/v1/hooks/wh_abc12345",
        ),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("clip-ab12@in.markpost.io"),
      );
    });

    // The one-time secret must only ever surface from `create`; a source
    // object that somehow still carries one must not leak it on list.
    it("never prints a providerSecret carried on a listed source", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(loggedText()).not.toContain("whsec_one_time_plaintext");
    });

    it("strips control characters from untrusted source fields before printing", async () => {
      // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
      const control = String.fromCharCode(0x1b);
      const evilSource: Source = {
        ...webhookSource,
        name: `Evil${control}Source`,
        endpointSlug: `wh_${control}slug`,
        routeFolder: `99${control}incoming/`,
      };
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([evilSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith("Evil Source");
      // The endpoint URL is built from the untrusted endpointSlug, and the
      // route folder is untrusted too — assert each renders sanitized so a
      // regression on either specific line is caught, not just by the scan.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("wh_ slug"),
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("99 incoming/"),
      );
    });

    it("sanitizes a hostile non-string recordCount from a malformed response", async () => {
      // The type says number, but the server is untrusted: a string carrying an
      // escape must still be coerced and stripped, not printed or thrown on.
      const control = String.fromCharCode(0x1b);
      const evilSource = {
        ...webhookSource,
        recordCount: `3${control}[2J` as unknown as number,
      };
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([evilSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("3 [2J"),
      );
    });

    it("flags only the paused source in the human output", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, paused: true },
        emailSource,
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      const lines = vi
        .mocked(console.log)
        .mock.calls.map(([line]) => String(line));
      const noticeIndexes = lines.flatMap((line, index) =>
        line.includes("status:    paused (not ingesting)") ? [index] : [],
      );
      const webhookIndex = lines.findIndex((line) =>
        line.includes("Webhook Source"),
      );
      const emailIndex = lines.findIndex((line) =>
        line.includes("Email Source"),
      );
      expect(webhookIndex).toBeGreaterThanOrEqual(0);
      expect(emailIndex).toBeGreaterThan(webhookIndex);
      expect(noticeIndexes).toHaveLength(1);
      expect(noticeIndexes[0]).toBeGreaterThan(webhookIndex);
      expect(noticeIndexes[0]).toBeLessThan(emailIndex);
    });

    it("does not flag a source whose paused is a truthy non-boolean", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...emailSource, paused: "false" as unknown as boolean },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(loggedText()).not.toContain("paused");
    });

    it("includes paused in --json output, false when the response omits it or is not a boolean", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      const legacySource: Partial<Source> = { ...emailSource };
      delete legacySource.paused;
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, paused: true },
        emailSource,
        legacySource as Source,
        { ...emailSource, paused: "false" as unknown as boolean },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(output);
      expect(parsed.map((source: Source) => source.paused)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    });

    it("prints the sources as a parseable JSON array with computed endpoints when --json is passed", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource, emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      // --json must reach checkConfig so it fails loud instead of prompting on
      // stdout on an unconfigured machine.
      expect(checkConfig).toHaveBeenCalledWith(true);
      // Exactly one stdout write, so a future stray console.log before the
      // payload breaks the test instead of hiding in earlier calls.
      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(output);
      expect(parsed).toHaveLength(2);
      expect(parsed[0]).toMatchObject({
        uuid: "abc-123",
        name: "Webhook Source",
        endpoint: "https://ingest.markpost.io/v1/hooks/wh_abc12345",
      });
      expect(parsed[1]).toMatchObject({
        uuid: "def-456",
        endpoint: "clip-ab12@in.markpost.io",
      });
    });

    it("includes the stored fieldMapping in --json output, null when unset", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource, emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(output);
      expect(parsed[0].fieldMapping).toEqual({
        title: "data.subject",
        content: "data.body",
      });
      expect(parsed[1].fieldMapping).toBeNull();
    });

    it("prints the configured field mapping keys in the pretty output", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith("  mapping:");
      expect(console.log).toHaveBeenCalledWith("    title: data.subject");
      expect(console.log).toHaveBeenCalledWith("    content: data.body");
    });

    it("sanitizes hostile field-mapping values before printing", async () => {
      const control = String.fromCharCode(0x1b);
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        {
          ...webhookSource,
          fieldMapping: { title: `data.${control}[31msubject` },
        },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(loggedText()).not.toContain(control);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("title: data."),
      );
    });

    it("omits the mapping section from the pretty output when none is stored", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(console.log).not.toHaveBeenCalledWith("  mapping:");
    });

    it('prints an empty JSON array (not "No sources found.") for --json with no sources', async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      expect(console.log).not.toHaveBeenCalledWith("No sources found.");
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toEqual([]);
    });

    // The JSON path enumerates the Source contract fields rather than spreading
    // the object, so a one-time providerSecret riding on a malformed list
    // response can never surface — same invariant the pretty path holds.
    it("never leaks a providerSecret carried on a listed source in --json mode", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      expect(loggedText()).not.toContain("whsec_one_time_plaintext");
    });

    // --json is parsed as a flag (never the uuid slot) and rejected on the
    // subcommands that don't render JSON, so `sources delete --json` neither
    // fires a DELETE for a source named "--json" nor silently ignores the flag.
    it("rejects --json on delete rather than treating it as a uuid or ignoring it", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "--json"]);

      expect(deleteSource).not.toHaveBeenCalled();
      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--json is only supported by `sources list`, `sources test`, `sources pause`, `sources resume`, `sources set-allowed-senders`, and `sources clear-allowed-senders`.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    // A script doing `sources create --json | jq` must fail loudly, not exit 0
    // with human text — losing the one-time signing secret it meant to capture.
    it("rejects --json on create before prompting or calling the API", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { createSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create", "--json"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(createSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("rejects --json on update before prompting or calling the API", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "--json"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    // A bad flag now routes through failWithUsage, so the non-JSON path
    // prints the usage block, not bare/generic prose — mirroring
    // get.ts/export.ts/records.ts/events.ts (issue #218, #208).
    it("exits 1 with the usage block on a mistyped flag instead of silently printing human text", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--jsonn"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(process.exitCode).toBe(1);
    });

    it('renders "never hit" for an empty lastHitAt', async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, lastHitAt: "" },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list"]);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("never hit"),
      );
    });

    // `list` never prompts, so it must stay usable on a non-TTY — this is the
    // primary scripted path (`sources list --json > file`) the new create/
    // update guard must not sweep in alongside them.
    it("still lists on a non-TTY (neither stdin nor stdout is a terminal)", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      expect(fetchSources).toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe("allowed senders and dropped mail", () => {
    const filteredSource: Source = {
      ...emailSource,
      allowedSenders: ["news@example.com", "@example.org"],
      droppedCount: 4,
      lastDroppedAt: "2024-03-01T00:00:00Z",
    };

    const runList = async (sources: Source[], args: string[] = []) => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue(sources);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", ...args]);
    };

    const runSenders = async (args: string[], returned: Source | null) => {
      const { updateAllowedSenders } = await import("#src/libs/sources.js");
      vi.mocked(updateAllowedSenders).mockResolvedValue(returned);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(args);

      return updateAllowedSenders;
    };

    it("lists an email source's senders, dropped count and last drop", async () => {
      await runList([filteredSource]);

      expect(loggedText()).toContain(
        "  senders:   news@example.com, @example.org",
      );
      expect(loggedText()).toContain(
        "  dropped:   4 (last 2024-03-01T00:00:00Z)",
      );
    });

    it("lists a dropped count that has no time, and strips escapes", async () => {
      await runList([
        {
          ...emailSource,
          allowedSenders: ["a\u001b[2J@example.com"],
          droppedCount: 2,
        },
      ]);

      expect(loggedText()).toContain("  senders:   a [2J@example.com");
      expect(loggedText()).toMatch(/ {2}dropped: {3}2$/m);
    });

    it("prints neither line when there is nothing to show", async () => {
      await runList([emailSource]);

      expect(loggedText()).not.toContain("senders:");
      expect(loggedText()).not.toContain("dropped:");
    });

    it("prints neither line for a source that is not an email source", async () => {
      await runList([
        { ...filteredSource, type: "webhook", endpointSlug: "wh_abc12345" },
      ]);

      expect(loggedText()).not.toContain("senders:");
      expect(loggedText()).not.toContain("dropped:");
    });

    it("includes the three fields in --json output", async () => {
      await runList([filteredSource], ["--json"]);

      const [parsed] = JSON.parse(loggedText());
      expect(parsed).toMatchObject({
        allowedSenders: ["news@example.com", "@example.org"],
        droppedCount: 4,
        lastDroppedAt: "2024-03-01T00:00:00Z",
      });
    });

    it("defaults the three fields in --json when the response omits them", async () => {
      const legacySource: Partial<Source> = { ...emailSource };
      delete legacySource.allowedSenders;
      delete legacySource.droppedCount;
      delete legacySource.lastDroppedAt;

      await runList([legacySource as Source], ["--json"]);

      const [parsed] = JSON.parse(loggedText());
      expect(parsed).toMatchObject({
        allowedSenders: [],
        droppedCount: 0,
        lastDroppedAt: null,
      });
    });

    it("sets the list from the arguments without prompting", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;

      const updateAllowedSenders = await runSenders(
        ["set-allowed-senders", "def-456", "news@example.com", "@example.org"],
        filteredSource,
      );

      expect(updateAllowedSenders).toHaveBeenCalledWith("def-456", {
        allowedSenders: ["news@example.com", "@example.org"],
      });
      expect(loggedText()).toContain(
        'Updated allowed senders for source "Email Source".',
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("clears the list and says every sender is now accepted", async () => {
      const updateAllowedSenders = await runSenders(
        ["clear-allowed-senders", "def-456"],
        emailSource,
      );

      expect(updateAllowedSenders).toHaveBeenCalledWith("def-456", {
        allowedSenders: [],
      });
      expect(loggedText()).toContain("it now accepts every sender.");
    });

    it("prints the source in the list shape with --json", async () => {
      await runSenders(
        ["set-allowed-senders", "def-456", "@example.org", "--json"],
        filteredSource,
      );

      expect(JSON.parse(loggedText())).toMatchObject({
        uuid: "def-456",
        endpoint: "clip-ab12@in.markpost.io",
        allowedSenders: ["news@example.com", "@example.org"],
      });
    });

    it.each([
      ["no response resource", null],
      ["an unchanged, empty list", emailSource],
    ])("fails when the server returns %s", async (_label, returned) => {
      await runSenders(
        ["set-allowed-senders", "def-456", "@example.org"],
        returned,
      );

      expect(loggedText()).toContain(
        "The server did not return the updated sender list.",
      );
      expect(loggedText()).toContain("may still have been applied");
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["a timeout", { status: undefined }],
      ["a server error", { status: 500 }],
    ])("says the change may have applied after %s", async (_label, failure) => {
      const { ApiRequestError } = await import("#src/libs/api.js");
      const error =
        failure.status === undefined
          ? new Error("Request timed out")
          : new ApiRequestError("boom", failure.status);
      const { updateAllowedSenders } = await import("#src/libs/sources.js");
      vi.mocked(updateAllowedSenders).mockRejectedValue(error);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["clear-allowed-senders", "def-456"]);

      expect(loggedText()).toContain("may still have been applied");
      expect(process.exitCode).toBe(1);
    });

    it("does not suggest a change applied when BASE_URL is refused", async () => {
      const { updateAllowedSenders } = await import("#src/libs/sources.js");
      const { InvalidBaseUrlError } = await import("#src/libs/api.js");
      vi.mocked(updateAllowedSenders).mockRejectedValue(
        new InvalidBaseUrlError("http://example.com"),
      );
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["clear-allowed-senders", "def-456"]);

      expect(loggedText()).not.toContain("may still have been applied");
      expect(process.exitCode).toBe(1);
    });

    it("fails when a clear leaves senders behind", async () => {
      await runSenders(["clear-allowed-senders", "def-456"], filteredSource);

      expect(process.exitCode).toBe(1);
    });

    it.each([
      "allowedSenders can only be set on an email source.",
      "Each allowed sender must be a full email address (news@example.com) or a domain starting with @ (@example.com)",
    ])("shows the server's rejection: %s", async (detail) => {
      const { updateAllowedSenders } = await import("#src/libs/sources.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(updateAllowedSenders).mockRejectedValue(
        new ApiRequestError(`Invalid Attribute: ${detail}`, 422),
      );
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["set-allowed-senders", "abc-123", "nope"]);

      expect(loggedText()).toContain(detail);
      expect(loggedText()).toContain("HTTP 422");
      expect(loggedText()).not.toContain("may still have been applied");
      expect(process.exitCode).toBe(1);
    });

    it("reports a rejection through the --json failure contract", async () => {
      const { updateAllowedSenders } = await import("#src/libs/sources.js");
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(updateAllowedSenders).mockRejectedValue(
        new ApiRequestError("Invalid Attribute: Bad sender", 422),
      );
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand([
        "set-allowed-senders",
        "def-456",
        "nope",
        "--json",
      ]);

      expect(console.log).not.toHaveBeenCalled();
      expect(
        JSON.parse(vi.mocked(console.error).mock.calls[0][0] as string),
      ).toEqual({
        error: "fetch_failed",
        message: expect.stringContaining("Bad sender"),
      });
      expect(process.exitCode).toBe(1);
    });

    it.each([
      [["set-allowed-senders"], "at least one sender"],
      [["set-allowed-senders", "def-456"], "clear-allowed-senders <uuid>"],
      [["set-allowed-senders", "def-456", ""], "a blank sender"],
      [["set-allowed-senders", "def-456", "@a.com", "  "], "a blank sender"],
      [["clear-allowed-senders"], "requires a uuid"],
      [["clear-allowed-senders", "  "], "requires a uuid"],
      [["set-allowed-senders", "  ", "@example.org"], "requires a uuid"],
      [
        ["clear-allowed-senders", "def-456", "@example.org"],
        'Unexpected argument "@example.org".',
      ],
      [["clear-allowed-senders", "def-456", "--yes"], "--yes is only"],
    ])("rejects %j without sending anything", async (args, message) => {
      const updateAllowedSenders = await runSenders(args, emailSource);

      expect(updateAllowedSenders).not.toHaveBeenCalled();
      expect(loggedText()).toContain(message);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("create", () => {
    it("prompts for source details and creates the source", async () => {
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("");
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(createSource).toHaveBeenCalledWith({
        type: "webhook",
        name: "Webhook Source",
        routeFolder: "99-incoming/",
        provider: undefined,
      });
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Created source "Webhook Source"'),
      );
    });

    it("surfaces the one-time providerSecret once when the create response carries one", async () => {
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("github");
      vi.mocked(input)
        .mockResolvedValueOnce("GitHub Source")
        .mockResolvedValueOnce("97-incoming/")
        .mockResolvedValueOnce("github");
      vi.mocked(createSource).mockResolvedValue(githubSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      const secretMentions = loggedText()
        .split("\n")
        .filter((line) => line.includes("whsec_one_time_plaintext"));
      expect(secretMentions).toHaveLength(1);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("shown once"),
      );
    });

    it("strips control characters from a hostile providerSecret before printing", async () => {
      // The secret is untrusted API output like every other printed field, so a
      // response carrying an escape must be sanitized, not written raw over the
      // "copy it now" warning.
      const control = String.fromCharCode(0x1b);
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("github");
      vi.mocked(input)
        .mockResolvedValueOnce("GitHub Source")
        .mockResolvedValueOnce("97-incoming/")
        .mockResolvedValueOnce("github");
      vi.mocked(createSource).mockResolvedValue({
        ...githubSource,
        providerSecret: `whsec_${control}[2J`,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("whsec_ [2J"),
      );
    });

    it("prints nothing extra when the create response has providerSecret: null", async () => {
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("");
      vi.mocked(createSource).mockResolvedValue({
        ...webhookSource,
        providerSecret: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("shown once"),
      );
    });

    // The realistic non-secret-provider shape omits the key entirely, not
    // `null`; the `!providerSecret` guard must handle both.
    it("prints nothing extra when the create response omits providerSecret", async () => {
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("");
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("shown once"),
      );
    });

    it("reports an error when creation fails", async () => {
      const { input, select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("");
      vi.mocked(createSource).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to create source."),
      );
    });

    // `create` always prompts (type, name, folder, provider) with no --yes-like
    // escape hatch, so a non-TTY invocation must fail loud instead of hanging on
    // the first unanswerable prompt — same guard shape as delete's non-TTY
    // cases below.
    it("fails loudly on a non-TTY stdin create instead of hanging on the first prompt", async () => {
      process.stdin.isTTY = false;
      const { select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(select).not.toHaveBeenCalled();
      expect(createSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("always prompts for the source details"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Redirected stdout hides everything inquirer renders even with a TTY
    // stdin, so it must be rejected the same way as a non-TTY stdin.
    it("fails loudly on a redirected-stdout create instead of hanging on the first prompt", async () => {
      process.stdout.isTTY = false;
      const { select } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(select).not.toHaveBeenCalled();
      expect(createSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("always prompts for the source details"),
      );
      expect(process.exitCode).toBe(1);
    });

    // markpost's POST /api/sources accepts a fieldMapping attribute
    // (server/api/sources/index.post.ts) that `create` never prompted for or
    // sent (markpost-cli#220) — accepting the field-mapping opt-in prompt
    // must send exactly the non-blank paths entered, in the shape the API
    // contract expects (FieldMappingConfig).
    it("prompts for and sends field mapping when the opt-in is accepted", async () => {
      const { input, select, confirm } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source") // name
        .mockResolvedValueOnce("99-incoming/") // routeFolder
        .mockResolvedValueOnce("") // provider
        .mockResolvedValueOnce("data.subject") // fieldMapping.title
        .mockResolvedValueOnce("data.body") // fieldMapping.content
        .mockResolvedValueOnce("") // fieldMapping.html
        .mockResolvedValueOnce("") // fieldMapping.source
        .mockResolvedValueOnce("") // fieldMapping.tags
        .mockResolvedValueOnce(""); // fieldMapping.created
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({ default: false }),
      );
      expect(createSource).toHaveBeenCalledWith({
        type: "webhook",
        name: "Webhook Source",
        routeFolder: "99-incoming/",
        provider: undefined,
        fieldMapping: { title: "data.subject", content: "data.body" },
      });
    });

    // Declining the opt-in must omit the attribute entirely rather than send
    // an empty object — create then falls back to markpost's own server-side
    // default. (An unmocked `confirm()` resolves the same falsy way — see the
    // 'prompts for source details and creates the source' test above — but
    // this one pins the behavior explicitly rather than relying on that.)
    it("omits fieldMapping from the create call when the opt-in is declined", async () => {
      const { input, select, confirm } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(confirm).mockResolvedValue(false);
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("");
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(createSource).toHaveBeenCalledWith({
        type: "webhook",
        name: "Webhook Source",
        routeFolder: "99-incoming/",
        provider: undefined,
      });
    });

    // Accepting the opt-in but leaving every field blank must not send an
    // empty fieldMapping object — markpost's PATCH/POST handlers treat a
    // supplied fieldMapping as a full replacement (never a merge), so on
    // `create` this is harmless either way, but the same all-blank path is
    // shared with `update`, where sending `{}` would wipe a stored mapping.
    // Pinning the omitted-key behavior here too keeps the two call sites
    // consistent.
    it("omits fieldMapping from the create call when every field is left blank", async () => {
      const { input, select, confirm } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("") // fieldMapping.title
        .mockResolvedValueOnce("") // fieldMapping.content
        .mockResolvedValueOnce("") // fieldMapping.html
        .mockResolvedValueOnce("") // fieldMapping.source
        .mockResolvedValueOnce("") // fieldMapping.tags
        .mockResolvedValueOnce(""); // fieldMapping.created
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(createSource).toHaveBeenCalledWith({
        type: "webhook",
        name: "Webhook Source",
        routeFolder: "99-incoming/",
        provider: undefined,
      });
    });

    // Proves collectFieldMapping's `.trim()` actually does something: a
    // surrounding-whitespace answer is kept (trimmed), and a whitespace-only
    // answer is dropped exactly like an empty string — without this test,
    // deleting the `.trim()` call would still pass every other field-mapping
    // test in this file.
    it("trims a field-mapping answer and drops a whitespace-only one", async () => {
      const { input, select, confirm } = await import("@inquirer/prompts");
      const { createSource } = await import("#src/libs/sources.js");
      vi.mocked(select).mockResolvedValue("webhook");
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce("Webhook Source")
        .mockResolvedValueOnce("99-incoming/")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("  data.subject  ") // fieldMapping.title
        .mockResolvedValueOnce("   ") // fieldMapping.content — whitespace-only
        .mockResolvedValueOnce("") // fieldMapping.html
        .mockResolvedValueOnce("") // fieldMapping.source
        .mockResolvedValueOnce("") // fieldMapping.tags
        .mockResolvedValueOnce(""); // fieldMapping.created
      vi.mocked(createSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create"]);

      expect(createSource).toHaveBeenCalledWith({
        type: "webhook",
        name: "Webhook Source",
        routeFolder: "99-incoming/",
        provider: undefined,
        fieldMapping: { title: "data.subject" },
      });
    });
  });

  describe("update", () => {
    it("updates directly by uuid when one is provided", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, select } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue({
        ...webhookSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(select).not.toHaveBeenCalled();
      expect(input).toHaveBeenCalledWith(
        expect.objectContaining({ default: "99-incoming/" }),
      );
      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        routeFolder: "00-fixed/",
      });
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Updated source "Webhook Source"'),
      );
    });

    it("prompts to pick a source when no uuid is given", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, select } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue({
        ...webhookSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        routeFolder: "00-fixed/",
      });
    });

    it("sanitizes the source name in the interactive picker choices", async () => {
      // The select label is composed from the untrusted source name, so a name
      // carrying an escape must be stripped before it reaches the picker.
      const control = String.fromCharCode(0x1b);
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, select } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, name: `Evil${control}Source` },
      ]);
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          choices: [expect.objectContaining({ name: "Evil Source (webhook)" })],
        }),
      );
    });

    it("reports not-found when the uuid does not match any source", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "unknown-uuid"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "Source not found, or the source list could not be loaded.",
      );
    });

    it("reports an error and does not call updateSource when the route folder is cleared", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(input).mockResolvedValueOnce("   ");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "Route folder cannot be empty.",
      );
      // The empty-route-folder guard must return before the field-mapping
      // opt-in is ever asked — an empty route folder is already a hard stop.
      expect(confirm).not.toHaveBeenCalled();
    });

    it("does not call updateSource when the prefilled value is accepted unchanged", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(input).mockResolvedValueOnce(webhookSource.routeFolder);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        "Nothing to update: route folder and field mapping unchanged.",
      );
    });

    it("does nothing when there are no sources to update and no uuid is given", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith("No sources to update.");
      // Guards against re-reporting the same empty-list case as a second,
      // contradictory "not found" error.
      expect(console.error).not.toHaveBeenCalled();
    });

    it("never prints a providerSecret carried on an updated source", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue({
        ...githubSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "ghi-789"]);

      expect(loggedText()).not.toContain("whsec_one_time_plaintext");
    });

    it("reports an error when the update fails", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(console.error).toHaveBeenCalledWith("Failed to update source.");
    });

    // Without a uuid, `update` opens the interactive picker; on a non-TTY
    // stdin that picker can't render an answerable prompt, so it must fail
    // loud instead of hanging — same guard shape as delete's non-TTY cases.
    it("fails loudly on a non-TTY stdin update with no uuid instead of opening the picker", async () => {
      process.stdin.isTTY = false;
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("prompts for the route folder"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Redirected stdout hides the picker even with a TTY stdin, so a bare
    // `update` piped to a file must be rejected the same way.
    it("fails loudly on a redirected-stdout update with no uuid instead of opening the picker", async () => {
      process.stdout.isTTY = false;
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("prompts for the route folder"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Even with an explicit uuid, `update` still ends by prompting for the
    // route folder — the same unanswerable-prompt hang, just reached via the
    // direct-uuid path instead of the picker.
    it("fails loudly on a non-TTY update with an explicit uuid instead of hanging on the route-folder prompt", async () => {
      process.stdin.isTTY = false;
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(input).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("prompts for the route folder"),
      );
      expect(process.exitCode).toBe(1);
    });

    // markpost's PATCH /api/sources/[uuid] accepts a fieldMapping attribute
    // (server/api/sources/[uuid].patch.ts) that `update` never prompted for
    // or sent (markpost-cli#220) — accepting the opt-in with the route
    // folder left unchanged must still send an update, carrying only the
    // fieldMapping key.
    it("sends fieldMapping alone when only the field-mapping opt-in is accepted", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(webhookSource.routeFolder) // route folder unchanged
        .mockResolvedValueOnce("data.subject") // fieldMapping.title
        .mockResolvedValueOnce("") // fieldMapping.content
        .mockResolvedValueOnce("") // fieldMapping.html
        .mockResolvedValueOnce("") // fieldMapping.source
        .mockResolvedValueOnce("") // fieldMapping.tags
        .mockResolvedValueOnce(""); // fieldMapping.created
      vi.mocked(updateSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: { title: "data.subject" },
      });
      // The opt-in must default to declined — a regression that flips this
      // to `true` would start silently replacing every stored mapping.
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({ default: false }),
      );
    });

    // Field mapping must be reachable from the picker path too, not just the
    // explicit-uuid path exercised above.
    it("sends fieldMapping when the opt-in is accepted via the interactive picker", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, select, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(webhookSource.routeFolder)
        .mockResolvedValueOnce("data.subject")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      vi.mocked(updateSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: { title: "data.subject" },
      });
    });

    // Both an actual route-folder change and an accepted field-mapping
    // opt-in must land in the same PATCH call.
    it("sends both routeFolder and fieldMapping when both are changed", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce("00-fixed/")
        .mockResolvedValueOnce("data.subject")
        .mockResolvedValueOnce("data.body")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      vi.mocked(updateSource).mockResolvedValue({
        ...webhookSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        routeFolder: "00-fixed/",
        fieldMapping: { title: "data.subject", content: "data.body" },
      });
    });

    it("prefills each field-mapping prompt with the stored value", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(mappedSource.routeFolder)
        .mockResolvedValueOnce("data.headline") // fieldMapping.title changed
        .mockResolvedValueOnce("data.body") // fieldMapping.content kept
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      vi.mocked(updateSource).mockResolvedValue(mappedSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      const defaults = vi
        .mocked(input)
        .mock.calls.slice(1)
        .map(([config]) => (config as { default?: string }).default);
      expect(defaults).toEqual([
        "data.subject",
        "data.body",
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: { title: "data.headline", content: "data.body" },
      });
    });

    it("does not send an update when every prefilled field-mapping value is re-accepted", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(mappedSource.routeFolder)
        .mockResolvedValueOnce("data.subject")
        .mockResolvedValueOnce("data.body")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).not.toHaveBeenCalled();
    });

    it("removes a stored field-mapping key when the clear sentinel is entered", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(mappedSource.routeFolder)
        .mockResolvedValueOnce("data.subject")
        .mockResolvedValueOnce("-") // clear fieldMapping.content
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      vi.mocked(updateSource).mockResolvedValue(mappedSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: { title: "data.subject" },
      });
      expect(input).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('enter "-" to remove'),
        }),
      );
    });

    it("sends fieldMapping null when every stored key is removed with the clear sentinel", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(mappedSource.routeFolder)
        .mockResolvedValueOnce("-")
        .mockResolvedValueOnce("-")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      vi.mocked(updateSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: null,
      });
    });

    describe("unknown stored field-mapping keys", () => {
      const unknownKeysSource: Source = {
        ...webhookSource,
        fieldMapping: {
          title: "data.subject",
          content: "data.body",
          futureKey: "data.future",
          nestedFuture: { depth: ["x", 1] },
        } as Source["fieldMapping"],
      };

      const answerPrompts = async (answers: string[]) => {
        const { fetchSources, updateSource } =
          await import("#src/libs/sources.js");
        const { input, confirm } = await import("@inquirer/prompts");
        vi.mocked(fetchSources).mockResolvedValue([unknownKeysSource]);
        vi.mocked(confirm).mockResolvedValue(true);
        vi.mocked(input).mockResolvedValueOnce(unknownKeysSource.routeFolder);
        answers.forEach((answer) => {
          vi.mocked(input).mockResolvedValueOnce(answer);
        });
        vi.mocked(updateSource).mockResolvedValue(unknownKeysSource);
        const { runSourcesCommand } = await import("#src/commands/sources.js");
        await runSourcesCommand(["update", "abc-123"]);

        return updateSource;
      };

      it("carries unknown keys through unchanged when a known key is edited, and says so once", async () => {
        const updateSource = await answerPrompts([
          "data.newtitle",
          "data.body",
          "",
          "",
          "",
          "",
        ]);

        expect(updateSource).toHaveBeenCalledWith("abc-123", {
          fieldMapping: {
            title: "data.newtitle",
            content: "data.body",
            futureKey: "data.future",
            nestedFuture: { depth: ["x", 1] },
          },
        });
        const preservedMessages = vi
          .mocked(console.log)
          .mock.calls.filter(([message]) =>
            String(message).includes("Preserved fields not editable"),
          );
        expect(preservedMessages).toHaveLength(1);
        expect(preservedMessages[0][0]).toContain("futureKey, nestedFuture");
      });

      it("still clears a known key with the sentinel while keeping unknown keys", async () => {
        const updateSource = await answerPrompts([
          "data.subject",
          "-",
          "",
          "",
          "",
          "",
        ]);

        expect(updateSource).toHaveBeenCalledWith("abc-123", {
          fieldMapping: {
            title: "data.subject",
            futureKey: "data.future",
            nestedFuture: { depth: ["x", 1] },
          },
        });
      });

      it("keeps unknown keys when every known key is cleared (never sends null)", async () => {
        const updateSource = await answerPrompts(["-", "-", "", "", "", ""]);

        expect(updateSource).toHaveBeenCalledWith("abc-123", {
          fieldMapping: {
            futureKey: "data.future",
            nestedFuture: { depth: ["x", 1] },
          },
        });
      });

      it("sanitizes terminal control characters in unknown key names in the notice", async () => {
        const control = String.fromCharCode(0x1b);
        const { fetchSources } = await import("#src/libs/sources.js");
        const { input, confirm } = await import("@inquirer/prompts");
        vi.mocked(fetchSources).mockResolvedValue([
          {
            ...webhookSource,
            fieldMapping: {
              [`evil${control}[31mkey`]: "x",
            } as Source["fieldMapping"],
          },
        ]);
        vi.mocked(confirm).mockResolvedValue(true);
        vi.mocked(input)
          .mockResolvedValueOnce(webhookSource.routeFolder)
          .mockResolvedValue("");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["update", "abc-123"]);

        const notice = vi
          .mocked(console.log)
          .mock.calls.map(([message]) => String(message))
          .find((message) => message.includes("Preserved fields"));
        expect(notice).toBeDefined();
        expect(notice).not.toContain(control);
        expect(notice).toContain("evil");
        expect(notice).toContain("key");
      });

      it("sends nothing when every default is re-accepted, whatever the stored key order", async () => {
        const { fetchSources, updateSource } =
          await import("#src/libs/sources.js");
        const { input, confirm } = await import("@inquirer/prompts");
        vi.mocked(fetchSources).mockResolvedValue([
          {
            ...webhookSource,
            fieldMapping: {
              futureKey: "data.future",
              title: "data.subject",
            } as Source["fieldMapping"],
          },
        ]);
        vi.mocked(confirm).mockResolvedValue(true);
        vi.mocked(input)
          .mockResolvedValueOnce(webhookSource.routeFolder)
          .mockResolvedValueOnce("data.subject")
          .mockResolvedValue("");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["update", "abc-123"]);

        expect(updateSource).not.toHaveBeenCalled();
      });

      it("prints no notice when the stored mapping has only known keys", async () => {
        const { fetchSources } = await import("#src/libs/sources.js");
        const { input, confirm } = await import("@inquirer/prompts");
        vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
        vi.mocked(confirm).mockResolvedValue(true);
        vi.mocked(input)
          .mockResolvedValueOnce(mappedSource.routeFolder)
          .mockResolvedValue("");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["update", "abc-123"]);

        expect(console.log).not.toHaveBeenCalledWith(
          expect.stringContaining("Preserved fields"),
        );
      });

      it("sends nothing on re-accept when a preserved value is a nested object", async () => {
        const updateSource = await answerPrompts([
          "data.subject",
          "data.body",
          "",
          "",
          "",
          "",
        ]);

        expect(updateSource).not.toHaveBeenCalled();
      });
    });

    it("sanitizes a hostile stored value passed as a prompt default and keeps the blank-to-skip hint for unset keys", async () => {
      const control = String.fromCharCode(0x1b);
      const { fetchSources } = await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, fieldMapping: { title: `data.${control}[31m` } },
      ]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(webhookSource.routeFolder)
        .mockResolvedValue("");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      const configs = vi
        .mocked(input)
        .mock.calls.slice(1)
        .map(([config]) => config as { default?: string; message: string });
      expect(configs[0].default).not.toContain(control);
      expect(configs[0].message).toContain('enter "-" to remove');
      expect(configs[1].message).toContain("blank to skip");
      expect(configs[1].message).not.toContain('enter "-"');
    });

    it("does not send an update when a hostile stored value is re-accepted as its sanitized default", async () => {
      const control = String.fromCharCode(0x1b);
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      const hostileTitle = `data.${control}[31msubject`;
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, fieldMapping: { title: hostileTitle } },
      ]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input).mockImplementation(
        (async (config: { default?: string }) => config.default ?? "") as never,
      );
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).not.toHaveBeenCalled();
    });

    // Pins the decline explicitly (rather than relying on `confirm()`'s
    // unmocked-falsy default, as the earlier uuid/picker tests do) alongside
    // a real route-folder change, so the payload is proven to carry
    // routeFolder alone with no fieldMapping key.
    it("sends routeFolder alone when the field-mapping opt-in is explicitly declined", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirm).mockResolvedValue(false);
      vi.mocked(input).mockResolvedValueOnce("00-fixed/");
      vi.mocked(updateSource).mockResolvedValue({
        ...webhookSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        routeFolder: "00-fixed/",
      });
    });

    // Accepting the opt-in but leaving every field blank must not wipe the
    // source's stored mapping — markpost's PATCH treats a supplied
    // fieldMapping as a full replacement (server/api/sources/[uuid].patch.ts),
    // so sending `{}` here would clear it. A real route-folder change still
    // goes through; only fieldMapping is omitted.
    it("omits fieldMapping (does not send an empty object) when every field is left blank", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce("00-fixed/")
        .mockResolvedValueOnce("") // fieldMapping.title
        .mockResolvedValueOnce("") // fieldMapping.content
        .mockResolvedValueOnce("") // fieldMapping.html
        .mockResolvedValueOnce("") // fieldMapping.source
        .mockResolvedValueOnce("") // fieldMapping.tags
        .mockResolvedValueOnce(""); // fieldMapping.created
      vi.mocked(updateSource).mockResolvedValue({
        ...webhookSource,
        routeFolder: "00-fixed/",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        routeFolder: "00-fixed/",
      });
    });

    // The all-blank opt-in combined with an unchanged route folder must be a
    // full no-op, exactly like declining outright — no call to updateSource,
    // same as the existing 'accepted unchanged' case above.
    it("makes no update call when the route folder is unchanged and every field-mapping field is left blank", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirm).mockResolvedValue(true);
      vi.mocked(input)
        .mockResolvedValueOnce(webhookSource.routeFolder)
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("")
        .mockResolvedValueOnce("");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        "Nothing to update: route folder and field mapping unchanged.",
      );
    });
  });

  describe("update --clear-field-mapping", () => {
    it("sends fieldMapping: null with no other attribute and opens no prompt", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { input, confirm } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(updateSource).mockResolvedValue({
        ...mappedSource,
        fieldMapping: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(updateSource).toHaveBeenCalledTimes(1);
      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: null,
      });
      expect(input).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Updated source"),
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("works without an interactive terminal", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      const { input, confirm, select } = await import("@inquirer/prompts");
      vi.mocked(updateSource).mockResolvedValue({
        ...mappedSource,
        fieldMapping: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: null,
      });
      expect(input).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it("does not send a no-op PATCH when the source has no stored mapping", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, fieldMapping: null },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        "Nothing to update: field mapping is already empty.",
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("treats an empty stored mapping object as already empty", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, fieldMapping: {} },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(updateSource).not.toHaveBeenCalled();
    });

    it("sends the clear when the list response omits fieldMapping entirely", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const sourceWithoutMapping: Partial<Source> = { ...webhookSource };
      delete sourceWithoutMapping.fieldMapping;
      vi.mocked(fetchSources).mockResolvedValue([
        sourceWithoutMapping as unknown as Source,
      ]);
      vi.mocked(updateSource).mockResolvedValue(webhookSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(updateSource).toHaveBeenCalledWith("abc-123", {
        fieldMapping: null,
      });
    });

    it("reports a failed update", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([mappedSource]);
      vi.mocked(updateSource).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "abc-123", "--clear-field-mapping"]);

      expect(console.error).toHaveBeenCalledWith("Failed to update source.");
      expect(process.exitCode).toBe(1);
    });

    it("exits non-zero when the uuid matches no source", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "nope", "--clear-field-mapping"]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Source not found"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("requires a uuid instead of opening the picker", async () => {
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "--clear-field-mapping"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--clear-field-mapping requires a uuid"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("is rejected on `test` even with a uuid", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "--clear-field-mapping"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--clear-field-mapping is only supported by `sources update`",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["--yes", "--yes is only supported by"],
      ["--json", "--json is only supported by"],
      ["--payload={}", "--payload is only supported by"],
    ])("rejects combining it with %s", async (extraFlag, expectedMessage) => {
      const { updateSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand([
        "update",
        "abc-123",
        "--clear-field-mapping",
        extraFlag,
      ]);

      expect(updateSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(expectedMessage),
      );
      expect(process.exitCode).toBe(1);
    });

    it("reports the missing uuid, not the interactive guard, on a non-TTY run", async () => {
      process.stdin.isTTY = false;
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "--clear-field-mapping"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--clear-field-mapping requires a uuid"),
      );
      expect(process.exitCode).toBe(1);
    });

    it.each(["list", "create", "delete", "rotate-secret"])(
      "is rejected on `%s`",
      async (subcommand) => {
        const { fetchSources, updateSource } =
          await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([subcommand, "--clear-field-mapping"]);

        expect(fetchSources).not.toHaveBeenCalled();
        expect(updateSource).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining(
            "--clear-field-mapping is only supported by `sources update`",
          ),
        );
        expect(process.exitCode).toBe(1);
      },
    );
  });

  describe("delete", () => {
    it("deletes directly by uuid when one is provided and confirmed", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { select, confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
      expect(select).not.toHaveBeenCalled();
    });

    it("prompts to pick a source when no uuid is given, then confirms", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { select, confirm } = await import("@inquirer/prompts");
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete"]);

      expect(deleteSource).toHaveBeenCalledWith("abc-123");
    });

    // An empty-string uuid is falsy like an absent one, so it must open the
    // picker and honor the selection — not open the picker and then silently
    // discard the pick on the `!targetUuid` guard (the `??`-vs-`||` trap).
    it("falls through to the picker for an empty-string uuid and deletes the pick", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { select, confirm } = await import("@inquirer/prompts");
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", ""]);

      expect(select).toHaveBeenCalledTimes(1);
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
    });

    // The confirmation is the whole point of the feature: a "no" answer must
    // abort before any DELETE reaches the server.
    it("aborts without deleting when the confirmation is declined", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(false);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(deleteSource).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith("Deletion cancelled.");
      // A user "no" is a clean abort, not a failure — must not exit non-zero.
      expect(process.exitCode).toBeUndefined();
    });

    // The confirm message must name the source being deleted so the user knows
    // what they're destroying, and warn that it's irreversible.
    it("shows the uuid and an irreversible-warning in the confirmation prompt", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("abc-123"),
          default: false,
        }),
      );
      expect(vi.mocked(confirm).mock.calls[0][0].message).toContain(
        "cannot be undone",
      );
    });

    // The direct-uuid path looks the source up (like update does) so a valid
    // but wrong copy-pasted uuid shows its real name for the user to catch,
    // rather than echoing back the string they typed.
    it("names the looked-up source on the direct-uuid path", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(vi.mocked(confirm).mock.calls[0][0].message).toContain(
        "Webhook Source",
      );
    });

    // A lookup that can't resolve the uuid (e.g. fetchSources swallowed a
    // transport error into []) must still confirm on the bare uuid — and flag
    // the miss so it isn't mistaken for a matched source — never block delete.
    it("flags the miss in the label when the source lookup finds nothing", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      const message = vi.mocked(confirm).mock.calls[0][0].message;
      expect(message).toContain("abc-123");
      expect(message).toContain("no matching source found");
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
    });

    // The label lookup is cosmetic: a timeout (which fetchSources re-throws, not
    // swallows) must not abort a delete that issued no such read before this
    // change. It falls back to the bare uuid, says the name is unavailable (not
    // that the source is missing), and still confirms + deletes.
    it("still confirms and deletes when the label lookup times out", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      const timeoutError = Object.assign(new Error("timed out"), {
        name: "ApiTimeoutError",
      });
      vi.mocked(fetchSources).mockRejectedValue(timeoutError);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(confirm).toHaveBeenCalledTimes(1);
      const message = vi.mocked(confirm).mock.calls[0][0].message;
      expect(message).toContain("abc-123");
      // A failed load must not be reported as a confirmed non-match.
      expect(message).not.toContain("no matching source found");
      expect(message).toContain("could not load the list");
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
      expect(process.exitCode).toBeUndefined();
    });

    // A hostile source name/uuid surfaced through the picker must be stripped
    // before it reaches the confirm prompt, same as every other printed field.
    it("sanitizes the uuid in the confirmation prompt", async () => {
      const control = String.fromCharCode(0x1b);
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, uuid: `abc${control}123` },
      ]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { select, confirm } = await import("@inquirer/prompts");
      vi.mocked(select).mockResolvedValue(`abc${control}123`);
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete"]);

      expect(vi.mocked(confirm).mock.calls[0][0].message).not.toContain(
        control,
      );
      expect(vi.mocked(confirm).mock.calls[0][0].message).toContain("abc 123");
    });

    // The scripting escape hatch: --yes deletes straight away with no prompt
    // and no label lookup (the short-circuit must skip fetchSources entirely).
    it("skips the confirmation and the label lookup when --yes is passed", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123", "--yes"]);

      expect(confirm).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
    });

    // A Ctrl+C at the confirmation is a deliberate abort: it must delete
    // nothing, exit 0, and stay quiet — never fall through to the DELETE.
    it("aborts cleanly without deleting when the confirmation is Ctrl+C-ed", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { confirm } = await import("@inquirer/prompts");
      const exitPromptError = Object.assign(new Error("User force closed"), {
        name: "ExitPromptError",
      });
      vi.mocked(confirm).mockRejectedValue(exitPromptError);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(deleteSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(console.error).not.toHaveBeenCalled();
    });

    // The interactive confirmation names the picked source so the user can
    // recognize it, not just the opaque uuid they never typed.
    it("names the picked source in the confirmation prompt", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { select, confirm } = await import("@inquirer/prompts");
      vi.mocked(select).mockResolvedValue("abc-123");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete"]);

      const message = vi.mocked(confirm).mock.calls[0][0].message;
      expect(message).toContain("Webhook Source");
      expect(message).toContain("abc-123");
    });

    // --yes is meaningless outside delete; it must fail loudly like a misplaced
    // --json rather than appearing to take effect.
    it("rejects --yes on a non-delete subcommand", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--yes"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "--yes is only supported by `sources delete` and `sources rotate-endpoint`.",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    // The guard is shared, but assert create and update hit it *before*
    // dispatch (no prompts, no API calls) so a future reorder that moves it
    // below dispatch can't slip past on the exit code alone.
    it("rejects --yes on create before dispatching", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { createSource } = await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create", "--yes"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(createSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("rejects --yes on update before dispatching", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources, updateSource } =
        await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["update", "--yes"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    // --yes promises a non-interactive delete, so with no uuid it must fail
    // rather than open the picker a script can't answer.
    it("rejects --yes without a uuid instead of opening the picker", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "--yes"]);

      expect(select).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(deleteSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--yes requires a uuid"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Without a TTY the prompt can't be answered and inquirer's abort is
    // swallowed as Ctrl+C, so a bare non-interactive delete must fail loud
    // rather than silently delete nothing and exit 0.
    it("fails loudly on a non-TTY stdin delete when --yes is absent", async () => {
      process.stdin.isTTY = false;
      const { deleteSource } = await import("#src/libs/sources.js");
      const { confirm } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(confirm).not.toHaveBeenCalled();
      expect(deleteSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--yes"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Redirected stdout (`sources delete <uuid> > log`) leaves stdin a TTY but
    // hides the prompt inquirer renders to stdout — same hang, so it must fail
    // the same way.
    it("fails loudly on a redirected-stdout delete when --yes is absent", async () => {
      process.stdout.isTTY = false;
      const { deleteSource } = await import("#src/libs/sources.js");
      const { confirm } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(confirm).not.toHaveBeenCalled();
      expect(deleteSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--yes"),
      );
      expect(process.exitCode).toBe(1);
    });

    // The scripting path: --yes with a uuid deletes on a non-TTY, no prompt.
    it("deletes on a non-TTY when a uuid and --yes are given", async () => {
      process.stdin.isTTY = false;
      const { deleteSource } = await import("#src/libs/sources.js");
      vi.mocked(deleteSource).mockResolvedValue({ deleted: 1 });
      const { confirm } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123", "--yes"]);

      expect(confirm).not.toHaveBeenCalled();
      expect(deleteSource).toHaveBeenCalledWith("abc-123");
    });

    it("does nothing when there are no sources to pick from", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      const { confirm } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete"]);

      expect(deleteSource).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith("No sources to delete.");
    });

    it("reports an error when deletion fails", async () => {
      const { fetchSources, deleteSource } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(deleteSource).mockResolvedValue(null);
      const { confirm } = await import("@inquirer/prompts");
      vi.mocked(confirm).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "abc-123"]);

      expect(console.error).toHaveBeenCalledWith("Failed to delete source.");
      // A failed delete must exit non-zero so a scripted `delete --yes || …`
      // catches it instead of reading the non-delete as success.
      expect(process.exitCode).toBe(1);
    });
  });

  describe("rotate-endpoint", () => {
    const rotatedWebhook: Source = {
      ...webhookSource,
      endpointSlug: "wh_rotated99",
    };

    it("confirms, rotates by uuid, and prints the new URL", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(rotateSourceEndpoint).mockResolvedValue(rotatedWebhook);
      vi.mocked(confirmPrompt).mockResolvedValue(true);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123"]);

      expect(confirmPrompt).toHaveBeenCalledTimes(1);
      expect(rotateSourceEndpoint).toHaveBeenCalledWith("abc-123");
      expect(loggedText()).toContain('Rotated endpoint for "Webhook Source"');
      expect(loggedText()).toContain(
        "https://ingest.markpost.io/v1/hooks/wh_rotated99",
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("does not rotate when the confirmation is declined", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(confirmPrompt).mockResolvedValue(false);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123"]);

      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith("Rotation cancelled.");
      expect(process.exitCode).toBeUndefined();
    });

    it("asks with a default of no, naming the source with control characters stripped", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([
        { ...webhookSource, name: "Evil\u001b[31mSource" },
      ]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123"]);

      const [prompt] = vi.mocked(confirmPrompt).mock.calls[0];
      expect(prompt.default).toBe(false);
      expect(prompt.message).toContain("abc-123");
      expect(prompt.message).not.toContain("\u001b");
    });

    it("skips the confirmation with --yes, even on a non-TTY", async () => {
      process.stdin.isTTY = false;
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(rotateSourceEndpoint).mockResolvedValue(rotatedWebhook);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123", "--yes"]);

      expect(confirmPrompt).not.toHaveBeenCalled();
      expect(rotateSourceEndpoint).toHaveBeenCalledWith("abc-123");
    });

    it("fails loudly on a non-TTY run without --yes instead of hanging", async () => {
      process.stdin.isTTY = false;
      const { rotateSourceEndpoint } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123"]);

      expect(confirmPrompt).not.toHaveBeenCalled();
      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "`sources rotate-endpoint` needs an interactive terminal to confirm",
        ),
      );
      expect(process.exitCode).toBe(1);
    });

    it("rejects --yes without a uuid instead of opening the picker", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "--yes"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--yes requires a uuid"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses an email source without calling the API", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "def-456", "--yes"]);

      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("has no rotatable endpoint"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses an email source before prompting to confirm", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "def-456"]);

      expect(confirmPrompt).not.toHaveBeenCalled();
      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("only offers rotatable sources in the picker", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([emailSource, webhookSource]);
      vi.mocked(rotateSourceEndpoint).mockResolvedValue(rotatedWebhook);
      vi.mocked(confirmPrompt).mockResolvedValue(true);
      const { select } = await import("@inquirer/prompts");
      vi.mocked(select).mockResolvedValue("abc-123");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint"]);

      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          choices: [{ name: "Webhook Source (webhook)", value: "abc-123" }],
        }),
      );
      expect(rotateSourceEndpoint).toHaveBeenCalledWith("abc-123");
    });

    it("exits non-zero when the rotation fails (e.g. 409 conflict)", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      vi.mocked(rotateSourceEndpoint).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "abc-123", "--yes"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to rotate source endpoint"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("fails when the uuid matches no source", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint", "nope", "--yes"]);

      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Source not found"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("reports when no source has a rotatable endpoint", async () => {
      const { fetchSources, rotateSourceEndpoint } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([emailSource]);
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-endpoint"]);

      expect(select).not.toHaveBeenCalled();
      expect(rotateSourceEndpoint).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "None of your sources have a rotatable endpoint",
        ),
      );
    });
  });

  describe("rotate-secret", () => {
    it("rotates by uuid for a generated provider and reveals the new secret once", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...githubSource,
        providerSecret: "whsec_rotated_value",
      });
      const { select, password } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "ghi-789"]);

      // Generated providers send no attributes; markpost mints the secret.
      expect(rotateSourceSecret).toHaveBeenCalledWith("ghi-789", {});
      // No picker and no secret prompt for a generated provider.
      expect(select).not.toHaveBeenCalled();
      expect(password).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Rotated signing secret for "GitHub Source"'),
      );
      const secretMentions = loggedText()
        .split("\n")
        .filter((line) => line.includes("whsec_rotated_value"));
      expect(secretMentions).toHaveLength(1);
    });

    // A uuid'd rotation of a generated provider (github/zapier/shortcuts) never
    // prompts — `collectRotateInput` returns `{}` immediately for a
    // non-manual-secret provider — so it must keep working on a non-TTY,
    // unlike the picker (#172) and manual-secret-provider (#172) cases guarded
    // below. This pins that the invocation-level `!isInteractive` check
    // doesn't sweep this case in by accident; it is not an endorsement of
    // piping this (the secret still lands in whatever stdout is redirected to).
    it("still rotates by uuid on a non-TTY when the provider needs no prompt", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...githubSource,
        providerSecret: "whsec_rotated_value",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "ghi-789"]);

      expect(rotateSourceSecret).toHaveBeenCalledWith("ghi-789", {});
      expect(process.exitCode).toBeUndefined();
    });

    it("prompts (masked) for the new secret and sends it for a manual-secret provider", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { password } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([stripeSource]);
      vi.mocked(password).mockResolvedValueOnce("whsec_pasted_stripe");
      // A hostile/off-contract server that echoes the pasted secret back must
      // still never have it printed — the manual-provider early return skips the
      // reveal entirely, and the secret is peeled off before printSource.
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...stripeSource,
        providerSecret: "whsec_echoed_by_server",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "str-123"]);

      // A masked prompt keeps the pasted secret out of terminal scrollback.
      expect(password).toHaveBeenCalledWith(
        expect.objectContaining({ mask: true }),
      );
      expect(rotateSourceSecret).toHaveBeenCalledWith("str-123", {
        providerSecret: "whsec_pasted_stripe",
      });
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Rotated signing secret for "Stripe Source"'),
      );
      // Nothing to reveal for a manual provider — the user already has it — and
      // an echoed value must not surface anywhere on stdout/stderr.
      expect(console.log).not.toHaveBeenCalledWith(
        expect.stringContaining("shown once"),
      );
      expect(loggedText()).not.toContain("whsec_echoed_by_server");
    });

    // The picker can decide `collectRotateInput` never even gets to the
    // manual-secret check, but a uuid'd rotation of a manual-secret provider
    // (stripe) reaches the password prompt directly — which isn't known to be
    // needed until fetchSources resolves the target's provider, so this guard
    // lives inside collectRotateInput rather than the invocation-level checks.
    it("fails loudly on a non-TTY rotate-secret for a manual-secret provider instead of hanging on the password prompt", async () => {
      process.stdin.isTTY = false;
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { password } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([stripeSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "str-123"]);

      // fetchSources having run (unlike the picker guard's tests below, which
      // bail before it) is what proves this is the in-collectRotateInput
      // guard rather than a spillover from the invocation-level picker guard.
      expect(fetchSources).toHaveBeenCalled();
      expect(password).not.toHaveBeenCalled();
      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("to enter the new signing secret"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Same guard, redirected stdout: hides the password prompt even with a
    // TTY stdin, so it must be rejected the same way.
    it("fails loudly on a redirected-stdout rotate-secret for a manual-secret provider", async () => {
      process.stdout.isTTY = false;
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { password } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([stripeSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "str-123"]);

      expect(fetchSources).toHaveBeenCalled();
      expect(password).not.toHaveBeenCalled();
      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("to enter the new signing secret"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("does not raise the missing-secret alarm for a manual provider (its response has none)", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { password } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([stripeSource]);
      vi.mocked(password).mockResolvedValueOnce("whsec_pasted_stripe");
      // markpost never echoes a manual secret back, so the response omits it —
      // and that omission must not be treated as the "server did not return it"
      // failure that applies only to generated providers.
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...stripeSource,
        providerSecret: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "str-123"]);

      expect(console.error).not.toHaveBeenCalledWith(
        expect.stringContaining("did not return it"),
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("aborts without calling the API when a manual secret is left blank", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { password } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([stripeSource]);
      vi.mocked(password).mockResolvedValueOnce("   ");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "str-123"]);

      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "Signing secret cannot be empty.",
      );
    });

    it("refuses a source with no rotatable secret and skips the API call", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "abc-123"]);

      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("has no rotatable secret"),
      );
    });

    it("reports not-found when the uuid does not match any source", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "unknown-uuid"]);

      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "Source not found, or the source list could not be loaded.",
      );
    });

    it("offers only rotatable sources in the interactive picker", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      vi.mocked(fetchSources).mockResolvedValue([
        webhookSource,
        emailSource,
        githubSource,
      ]);
      vi.mocked(select).mockResolvedValue("ghi-789");
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...githubSource,
        providerSecret: "whsec_rotated_value",
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret"]);

      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          choices: [expect.objectContaining({ value: "ghi-789" })],
        }),
      );
      expect(rotateSourceSecret).toHaveBeenCalledWith("ghi-789", {});
    });

    it("explains rotate-secret needs a provider source when only non-rotatable sources exist", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([webhookSource, emailSource]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret"]);

      expect(rotateSourceSecret).not.toHaveBeenCalled();
      // Not the bare "No sources..." line: the user has sources, just none
      // with a rotatable secret.
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("None of your sources have a rotatable secret"),
      );
    });

    // Without a uuid, `rotate-secret` opens the same interactive picker as
    // `update`; on a non-TTY stdin that picker can't render an answerable
    // prompt, so it must fail loud instead of hanging — same guard shape as
    // update's non-TTY, no-uuid case.
    it("fails loudly on a non-TTY stdin rotate-secret with no uuid instead of opening the picker", async () => {
      process.stdin.isTTY = false;
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("pick a source when no uuid is given"),
      );
      expect(process.exitCode).toBe(1);
    });

    // Redirected stdout hides the picker even with a TTY stdin, so a bare
    // `rotate-secret` piped to a file must be rejected the same way.
    it("fails loudly on a redirected-stdout rotate-secret with no uuid instead of opening the picker", async () => {
      process.stdout.isTTY = false;
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { select } = await import("@inquirer/prompts");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret"]);

      expect(fetchSources).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("pick a source when no uuid is given"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("falls back to the plain empty message when there are no sources at all", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([]);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret"]);

      expect(console.log).toHaveBeenCalledWith(
        "No sources to rotate the secret for.",
      );
    });

    it("warns when a generated rotation succeeds but the response omits the secret", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      // Server rotated the secret (old one now dead) but returned no plaintext.
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...githubSource,
        providerSecret: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "ghi-789"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("did not return it"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("reports an error when the rotation fails", async () => {
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      vi.mocked(rotateSourceSecret).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "ghi-789"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to rotate source secret."),
      );
      // A failed rotation must exit non-zero so a wrapper never reads it as
      // success (the previous secret may already be dead).
      expect(process.exitCode).toBe(1);
    });

    it("strips control characters from a hostile rotated secret before printing", async () => {
      const control = String.fromCharCode(0x1b);
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockResolvedValue([githubSource]);
      vi.mocked(rotateSourceSecret).mockResolvedValue({
        ...githubSource,
        providerSecret: `whsec_${control}[2J`,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "ghi-789"]);

      const printedControl = vi
        .mocked(console.log)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("whsec_ [2J"),
      );
    });

    // rotate-secret reveals a one-time secret, so like `create` it must reject
    // --json before doing anything — a `| jq` pipeline would lose the secret.
    it("rejects --json on rotate-secret before prompting or calling the API", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources, rotateSourceSecret } =
        await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["rotate-secret", "--json"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(rotateSourceSecret).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  it("catches and logs unexpected errors (e.g. checkConfig failing)", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    // Once so the rejection can't leak into later tests — clearAllMocks clears
    // call history but not implementations, which would otherwise make the
    // fetch_failed test below throw at checkConfig instead of at the fetch.
    vi.mocked(checkConfig).mockRejectedValueOnce(new Error("boom"));
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["list"]);

    expect(console.error).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // checkConfig signals failure by resolving false rather than terminating the
  // process, so the command must short-circuit before dispatching to the
  // handler that would hit the network.
  it("does not reach the handler when checkConfig resolves false", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValueOnce(false);
    const { fetchSources } = await import("#src/libs/sources.js");
    const { runSourcesCommand } = await import("#src/commands/sources.js");

    await runSourcesCommand(["list"]);

    expect(fetchSources).not.toHaveBeenCalled();
    // checkConfig owns the diagnostic on the false path, so the command emits
    // nothing — distinguishing a false return from a thrown checkConfig.
    expect(console.error).not.toHaveBeenCalled();
  });

  describe.each([
    {
      subcommand: "pause",
      paused: true,
      state: "paused (not ingesting)",
    },
    { subcommand: "resume", paused: false, state: "active" },
  ])("$subcommand", ({ subcommand, paused, state }) => {
    const resultSource: Source = { ...webhookSource, paused };

    const loadMocks = async (wasPaused: boolean | null) => {
      const { fetchSourcePaused, setSourcePaused } =
        await import("#src/libs/sources.js");
      vi.mocked(fetchSourcePaused).mockResolvedValue(wasPaused);
      vi.mocked(setSourcePaused).mockResolvedValue(resultSource);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      return { fetchSourcePaused, setSourcePaused, runSourcesCommand };
    };

    it("sets paused and prints the name and new state without prompting", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
      const { setSourcePaused, runSourcesCommand } = await loadMocks(!paused);
      const prompts = await import("@inquirer/prompts");

      await runSourcesCommand([subcommand, "abc-123"]);

      expect(setSourcePaused).toHaveBeenCalledWith("abc-123", { paused });
      expect(console.log).toHaveBeenCalledWith(
        `Source "Webhook Source" is now ${state}.`,
      );
      expect(prompts.confirm).not.toHaveBeenCalled();
      expect(prompts.select).not.toHaveBeenCalled();
      expect(prompts.input).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it("succeeds and says so when already in that state", async () => {
      const { setSourcePaused, runSourcesCommand } = await loadMocks(paused);

      await runSourcesCommand([subcommand, "abc-123"]);

      expect(setSourcePaused).toHaveBeenCalledWith("abc-123", { paused });
      expect(console.log).toHaveBeenCalledWith(
        `Source "Webhook Source" is already ${state}.`,
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("reports the new state when the earlier state is unknown", async () => {
      const { runSourcesCommand } = await loadMocks(null);

      await runSourcesCommand([subcommand, "abc-123"]);

      expect(console.log).toHaveBeenCalledWith(
        `Source "Webhook Source" is now ${state}.`,
      );
      expect(process.exitCode).toBeUndefined();
    });

    it("prints the source in the list shape for --json", async () => {
      const { fetchSourcePaused, runSourcesCommand } = await loadMocks(null);

      await runSourcesCommand([subcommand, "abc-123", "--json"]);

      expect(fetchSourcePaused).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(loggedText())).toEqual({
        ...resultSource,
        endpoint: "https://ingest.markpost.io/v1/hooks/wh_abc12345",
      });
    });

    it.each([
      [400, "Invalid Parameter: The uuid parameter is missing or malformed."],
      [404, "Not Found: No source was found for the given uuid."],
      [403, "Forbidden: missing the `sources:write` scope."],
    ])("exits 1 with the server's error on a %i", async (status, detail) => {
      const { setSourcePaused, runSourcesCommand } = await loadMocks(null);
      const { ApiRequestError } = await import("#src/libs/api.js");
      vi.mocked(setSourcePaused).mockRejectedValue(
        new ApiRequestError(detail, status),
      );

      await runSourcesCommand([subcommand, "abc-123", "--json"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
      const failure = JSON.parse(loggedText());
      expect(failure.error).toBe("fetch_failed");
      expect(failure.message).toContain(`HTTP ${status}`);
      expect(failure.message).toContain(detail);
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ["no source", null],
      ["the old state", { ...webhookSource, paused: !paused }],
      [
        "no paused value",
        { ...webhookSource, paused: undefined as unknown as boolean },
      ],
    ])("exits 1 when the server returns %s", async (_label, returned) => {
      const { setSourcePaused, runSourcesCommand } = await loadMocks(null);
      vi.mocked(setSourcePaused).mockResolvedValue(returned);

      await runSourcesCommand([subcommand, "abc-123"]);

      expect(console.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("requires a uuid", async () => {
      const { setSourcePaused, runSourcesCommand } = await loadMocks(null);

      await runSourcesCommand([subcommand]);

      expect(setSourcePaused).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        `\`sources ${subcommand}\` requires a uuid: \`markpost sources ${subcommand} <uuid>\`.`,
      );
      expect(process.exitCode).toBe(1);
    });

    it("is listed in the usage text", async () => {
      const { USAGE } = await import("#src/commands/sources.js");

      expect(USAGE).toContain(`${subcommand} <uuid>`);
    });
  });

  describe("test", () => {
    const testResult: SourceTestResult = {
      provider: "github",
      payload: { title: "Test event from markpost", tags: ["test"] },
      signatureCheck: {
        status: "verified",
        message: "This source's stored secret produced a valid signature.",
      },
      fieldMapping: {
        title: "Test event from markpost",
        content: "This is a test event.",
        tags: ["test"],
        frontmatter: { source: "github" },
        filePath: "99-incoming/test-event.md",
      },
    };

    it("calls testSource with the uuid and prints a human-readable preview", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(testResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(testSource).toHaveBeenCalledWith("abc-123");
      expect(loggedText()).toContain("Signature check");
      expect(loggedText()).toContain("verified");
      expect(loggedText()).toContain("99-incoming/test-event.md");
      expect(process.exitCode).toBeUndefined();
    });

    const pausedWarning =
      "This source is paused. Real deliveries are rejected with 423.";

    it("prints the warning for a paused source without changing the exit code", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue({
        ...testResult,
        warning: pausedWarning,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        `Warning: ${pausedWarning}`,
      );
      expect(chalk.yellow).toHaveBeenCalledWith(`Warning: ${pausedWarning}`);
      expect(process.exitCode).toBeUndefined();
    });

    it.each([
      ["omits the warning", {}],
      ["sends a null warning", { warning: null }],
    ])(
      "prints nothing extra for an active source when the server %s",
      async (_label, attributes) => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue({
          ...testResult,
          ...attributes,
        });
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "abc-123"]);

        expect(console.error).not.toHaveBeenCalled();
        expect(loggedText()).not.toContain("Warning");
      },
    );

    it("strips control characters from the warning before printing", async () => {
      const control = String.fromCharCode(0x1b);
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue({
        ...testResult,
        warning: `paused${control}[2J`,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(loggedText()).toContain("Warning: paused");
      expect(loggedText()).not.toContain(`${control}[2J`);
    });

    it("keeps the warning in --json output and prints no separate notice", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      const pausedResult = { ...testResult, warning: pausedWarning };
      vi.mocked(testSource).mockResolvedValue(pausedResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "--json"]);

      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toEqual(pausedResult);
      expect(console.error).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it("prints the full result as a single parseable JSON object with --json", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(testResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "--json"]);

      // --json must reach checkConfig so it fails loud instead of prompting on
      // stdout on an unconfigured machine.
      expect(checkConfig).toHaveBeenCalledWith(true);
      expect(console.log).toHaveBeenCalledTimes(1);
      const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(output)).toEqual(testResult);
    });

    it("requires a uuid — fails with usage and never calls the API", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { testSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test"]);

      expect(testSource).not.toHaveBeenCalled();
      expect(checkConfig).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("`sources test` requires a uuid"),
      );
      expect(process.exitCode).toBe(1);
    });

    it("fails loud (exit 1) when the test call returns null", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to test source."),
      );
      expect(process.exitCode).toBe(1);
    });

    it("emits a fetch_failed JSON error on stderr when the test call returns null with --json", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(null);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("fetch_failed");
      expect(parsed.message).toContain("Failed to test source.");
      expect(process.exitCode).toBe(1);
    });

    // `test` takes a required uuid (never a picker) and is documented as
    // needing no interactive terminal — this is the primary scripted use case
    // (`markpost sources test <uuid> --json | jq`), mirroring `list`'s own
    // non-TTY guard test above.
    it("still tests on a non-TTY (neither stdin nor stdout is a terminal)", async () => {
      process.stdin.isTTY = false;
      process.stdout.isTTY = false;
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(testResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "--json"]);

      expect(testSource).toHaveBeenCalledWith("abc-123");
      expect(process.exitCode).toBeUndefined();
    });

    it("strips control characters from untrusted test-result fields before printing", async () => {
      // ESC (0x1b) built via fromCharCode so no raw control byte lives in source.
      const control = String.fromCharCode(0x1b);
      const evilResult: SourceTestResult = {
        ...testResult,
        signatureCheck: {
          status: "verified",
          message: `stored secret is valid${control}[2J`,
        },
        fieldMapping: {
          ...testResult.fieldMapping,
          title: `Evil${control}Title`,
          // `frontmatter` is `unknown` and JSON-stringified before printing.
          // JSON.stringify itself escapes a raw control byte into the literal
          // 6-character sequence `\u001b`, so it can never reach the terminal
          // as a real ESC byte even before sanitizeForTerminal runs — this
          // pins that behavior down rather than assuming it.
          frontmatter: { note: `evil${control}note` },
        },
      };
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(evilResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(loggedText()).not.toContain(control);
      expect(loggedText()).toContain("stored secret is valid [2J");
      expect(loggedText()).toContain("Evil Title");
      expect(loggedText()).toContain("evil\\u001bnote");
    });

    // See testSourceCommand's drift guard for why this fails loud rather than
    // throwing or rendering a blank preview.
    it("fails loud (exit 1), not a blank preview, when the result is missing signatureCheck/fieldMapping", async () => {
      const malformedResult = {
        provider: null,
        payload: {},
      } as unknown as SourceTestResult;
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(malformedResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await expect(
        runSourcesCommand(["test", "abc-123"]),
      ).resolves.not.toThrow();

      expect(loggedText()).not.toContain("Signature check");
      // Distinct from the `!result` case's "Failed to test source." — this
      // path is a malformed 200, not a request failure.
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("unexpected result"),
      );
      expect(process.exitCode).toBe(1);
    });

    // `tags` is one level deeper than the whole-object guard above: a field
    // present but reshaped (not an array) is a smaller, more plausible drift
    // than `fieldMapping` vanishing entirely, so it degrades to an empty tags
    // line rather than failing the whole command.
    it("renders an empty tags line rather than throwing when tags is not an array", async () => {
      const malformedResult: SourceTestResult = {
        ...testResult,
        fieldMapping: {
          ...testResult.fieldMapping,
          tags: null as unknown as string[],
        },
      };
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(malformedResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await expect(
        runSourcesCommand(["test", "abc-123"]),
      ).resolves.not.toThrow();

      expect(loggedText()).toContain("tags:");
      expect(process.exitCode).toBeUndefined();
    });

    // A `status` this codebase's union doesn't know about must never resolve a
    // JS prototype member (e.g. `Object.prototype.toString`) via property
    // lookup — the same threat `SOURCES_HANDLERS`' `Map` choice guards
    // against for subcommand names. `__proto__` is the sharpest case: as a
    // plain-object key it returns a real, non-nullish value and would bypass
    // the `?? chalk.yellowBright` fallback entirely.
    it("colors an unrecognized status yellow instead of resolving a prototype member", async () => {
      const proteanResult: SourceTestResult = {
        ...testResult,
        signatureCheck: {
          status: "__proto__" as SourceTestResult["signatureCheck"]["status"],
          message: "unrecognized status from a drifted server",
        },
      };
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue(proteanResult);
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await expect(
        runSourcesCommand(["test", "abc-123"]),
      ).resolves.not.toThrow();

      expect(loggedText()).toContain("__proto__");
      expect(process.exitCode).toBeUndefined();
    });

    // `test` reports a diagnostic; it doesn't gate on the outcome. Every
    // status — including `failed`, the one result a user is most likely to
    // script against — must still exit 0 and render its own color/text, not
    // fall through to a different entry in SIGNATURE_STATUS_COLORS.
    it.each([
      ["failed" as const, "the signature did not verify"],
      ["not_required" as const, "no provider is configured"],
      ["not_verifiable" as const, "stored only as a one-way hash"],
    ])(
      'exits 0 and renders the "%s" status like any other diagnostic outcome',
      async (status, message) => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue({
          ...testResult,
          signatureCheck: { status, message },
        });
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "abc-123"]);

        expect(loggedText()).toContain(status);
        expect(loggedText()).toContain(message);
        expect(process.exitCode).toBeUndefined();
      },
    );

    it('renders "none" for a null provider (a slug-only source)', async () => {
      const { testSource } = await import("#src/libs/sources.js");
      vi.mocked(testSource).mockResolvedValue({
        ...testResult,
        provider: null,
      });
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123"]);

      expect(loggedText()).toContain("none");
    });

    it("emits a usage-coded JSON error on stderr when --json is used with no uuid", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("requires a uuid");
      expect(testSource).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    // --payload threads a caller-supplied sample through to `testSource`'s
    // `SourceTestInput.payload` (issue #222) so a source's field mapping can
    // be previewed against something other than the server's default sample.
    describe("--payload", () => {
      it("parses --payload as JSON and forwards it to testSource", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue(testResult);
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--payload",
          '{"title":"Custom event","tags":["custom"]}',
        ]);

        expect(testSource).toHaveBeenCalledWith("abc-123", {
          payload: { title: "Custom event", tags: ["custom"] },
        });
        expect(process.exitCode).toBeUndefined();
      });

      it("omits the payload field on testSource entirely when --payload is not given", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue(testResult);
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "abc-123"]);

        // A single-argument call, not `testSource('abc-123', {})` — matches
        // `SourceTestInput`'s contract that an absent `payload` (not merely an
        // empty object) is what makes the server fall back to its own sample.
        expect(testSource).toHaveBeenCalledWith("abc-123");
      });

      // Distinct from the "not given" case above: an explicit empty object is
      // a caller-supplied sample (however empty), so it must still reach
      // `testSource` as `{ payload: {} }`, not be treated as "absent" and
      // dropped like the previous test's bare `testSource('abc-123')` call.
      it("forwards an explicit empty object rather than treating it as absent", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue(testResult);
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "abc-123", "--payload", "{}"]);

        expect(testSource).toHaveBeenCalledWith("abc-123", { payload: {} });
      });

      it("rejects malformed JSON with a usage error and never calls testSource", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--payload",
          "{not valid json",
        ]);

        expect(testSource).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--payload must be valid JSON"),
        );
        expect(process.exitCode).toBe(1);
      });

      it.each([
        ["an array", '["a","b"]'],
        ["a string", '"just a string"'],
        ["a number", "42"],
        ["null", "null"],
      ])(
        "rejects %s payload (valid JSON, not an object) with a usage error",
        async (_description, rawPayload) => {
          const { testSource } = await import("#src/libs/sources.js");
          const { runSourcesCommand } =
            await import("#src/commands/sources.js");

          await runSourcesCommand(["test", "abc-123", "--payload", rawPayload]);

          expect(testSource).not.toHaveBeenCalled();
          expect(console.error).toHaveBeenCalledWith(
            expect.stringContaining("--payload must be a JSON object"),
          );
          expect(process.exitCode).toBe(1);
        },
      );

      it("emits a usage-coded JSON error on stderr for malformed --payload with --json", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--json",
          "--payload",
          "{bad",
        ]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed.error).toBe("usage");
        expect(parsed.message).toContain("--payload must be valid JSON");
        expect(testSource).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      it("rejects --payload on a subcommand other than test", async () => {
        const { fetchSources } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["list", "--payload", '{"a":1}']);

        expect(fetchSources).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining(
            "--payload is only supported by `sources test`",
          ),
        );
        expect(process.exitCode).toBe(1);
      });

      // Pins the ordering `usageErrorFor` checks in: a missing uuid is caught
      // before a malformed --payload is ever reported, so the one uuid-less
      // invocation with a bad payload gets the "requires a uuid" message, not
      // the JSON one — and testSource is never reached either way.
      it("reports the missing-uuid error, not the malformed-payload one, when both are wrong", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "--payload", "{bad"]);

        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("requires a uuid"),
        );
        expect(console.error).not.toHaveBeenCalledWith(
          expect.stringContaining("--payload must be valid JSON"),
        );
        expect(testSource).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      // V8's JSON.parse error can quote back part of the rejected input (e.g.
      // "Unexpected token '<char>', ... is not valid JSON"), so a --payload
      // carrying a control/ANSI byte must not reach the terminal through that
      // quoted fragment — same threat sanitizeForTerminal guards against for
      // every other untrusted field in this file.
      it("strips control characters from the JSON.parse error before printing it", async () => {
        const control = String.fromCharCode(0x1b);
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--payload",
          `${control}[31mnot json`,
        ]);

        expect(testSource).not.toHaveBeenCalled();
        expect(loggedText()).not.toContain(control);
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--payload must be valid JSON"),
        );
        expect(process.exitCode).toBe(1);
      });

      // `--payload` is a `parseArgs` string option, so a value-less
      // invocation (`--payload` as the last token) throws from `parseArgs`
      // itself, before `usageErrorFor` ever runs — same as today's behavior
      // for any other malformed flag on this command (e.g. an unknown
      // option), which this pins down rather than assuming.
      it("fails loud when --payload is given with no value", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand(["test", "abc-123", "--payload"]);

        expect(testSource).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--payload"),
        );
        expect(process.exitCode).toBe(1);
      });

      it("emits a usage-coded JSON error on stderr for a non-object --payload with --json", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--json",
          "--payload",
          "[1,2,3]",
        ]);

        const parsed = JSON.parse(
          vi.mocked(console.error).mock.calls[0][0] as string,
        );
        expect(parsed.error).toBe("usage");
        expect(parsed.message).toContain("--payload must be a JSON object");
        expect(testSource).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      });

      it("prints pure JSON on stdout for a successful --payload run with --json", async () => {
        const { testSource } = await import("#src/libs/sources.js");
        vi.mocked(testSource).mockResolvedValue(testResult);
        const { runSourcesCommand } = await import("#src/commands/sources.js");

        await runSourcesCommand([
          "test",
          "abc-123",
          "--json",
          "--payload",
          '{"title":"Custom event"}',
        ]);

        expect(testSource).toHaveBeenCalledWith("abc-123", {
          payload: { title: "Custom event" },
        });
        expect(console.log).toHaveBeenCalledTimes(1);
        const output = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
        expect(JSON.parse(output)).toEqual(testResult);
        expect(process.exitCode).toBeUndefined();
      });
    });

    // The human-readable path for the same stray-positional rejection
    // covered under --json in the "--json failure contract" describe below —
    // it must print the usage block (not silently succeed) with exit 1.
    it("exits 1 with the usage block on a stray positional past the uuid", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { testSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "extra"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(testSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("extra"),
      );
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(process.exitCode).toBe(1);
    });
  });

  // The unified --json failure contract: rejecting --json on a non-list
  // subcommand and a thrown fetch failure on `list --json` both surface as one
  // parseable { error, message } shape on stderr.
  describe("--json failure contract", () => {
    it("emits a usage-coded JSON error when --json is rejected on delete", async () => {
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["delete", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed).toEqual({
        error: "usage",
        message:
          "--json is only supported by `sources list`, `sources test`, `sources pause`, `sources resume`, `sources set-allowed-senders`, and `sources clear-allowed-senders`.",
      });
      expect(process.exitCode).toBe(1);
    });

    it("emits a fetch_failed JSON error on stderr for a thrown fetch failure", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      vi.mocked(fetchSources).mockRejectedValue(new Error("boom"));
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--json"]);

      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("fetch_failed");
      expect(parsed.message).toContain("boom");
      expect(process.exitCode).toBe(1);
    });

    // A bad flag is a usage error, not a fetch failure — it must report the
    // documented `usage` code, never `fetch_failed` (issue #218, mirroring
    // #208's fix elsewhere). The whole-command `parseArgs` call used to share
    // the handler dispatch's outer catch, which miscoded it.
    it("emits a usage-coded JSON error, not fetch_failed, for an unknown flag", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "--bogus", "--json"]);

      expect(fetchSources).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("bogus");
      expect(process.exitCode).toBe(1);
    });

    // A third positional (`uuid` is the only one any subcommand takes) is
    // likewise a usage error, not silently discarded or miscoded as
    // fetch_failed.
    it("emits a usage-coded JSON error, not fetch_failed, for a stray positional", async () => {
      const { testSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", "extra", "--json"]);

      expect(testSource).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed.error).toBe("usage");
      expect(parsed.message).toContain("extra");
      expect(process.exitCode).toBe(1);
    });

    // `list` never reads its uuid slot (see SOURCES_HANDLERS) — a uuid-shaped
    // argument must fail loudly, not be silently accepted and discarded.
    it("emits a usage-coded JSON error for a uuid-shaped argument given to list", async () => {
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "extra", "--json"]);

      expect(fetchSources).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        vi.mocked(console.error).mock.calls[0][0] as string,
      );
      expect(parsed).toEqual({
        error: "usage",
        message: "`sources list` takes no arguments.",
      });
      expect(process.exitCode).toBe(1);
    });

    // The human-readable path for the same rejection — must print the usage
    // block, not silently list everything with exit 0. `--json` would hit the
    // separate `--json` rejection first, so this has to be the non-JSON case.
    it("exits 1 with the usage block for a uuid-shaped argument given to list", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { fetchSources } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["list", "extra"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(fetchSources).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "`sources list` takes no arguments.",
      );
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(process.exitCode).toBe(1);
    });

    // `create` is the other subcommand in NO_UUID_SUBCOMMANDS — covered
    // separately so deleting it from that set wouldn't leave every test
    // green (create always prompts, so createSource must never be called).
    it("exits 1 with the usage block for a uuid-shaped argument given to create", async () => {
      const { checkConfig } = await import("#src/libs/config.js");
      const { createSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["create", "extra"]);

      expect(checkConfig).not.toHaveBeenCalled();
      expect(createSource).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "`sources create` takes no arguments.",
      );
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: markpost sources"),
      );
      expect(process.exitCode).toBe(1);
    });

    // A thrown parse error's message can carry user-supplied text (an unknown
    // flag name, a stray positional) — it must be sanitized before it reaches
    // the terminal, same as every API-error path.
    it("strips control characters from a hostile stray positional before printing", async () => {
      const control = String.fromCharCode(0x1b);
      const { testSource } = await import("#src/libs/sources.js");
      const { runSourcesCommand } = await import("#src/commands/sources.js");

      await runSourcesCommand(["test", "abc-123", `evil${control}[2J`]);

      expect(testSource).not.toHaveBeenCalled();
      const printedControl = vi
        .mocked(console.error)
        .mock.calls.some(
          ([arg]) => typeof arg === "string" && arg.includes(control),
        );
      expect(printedControl).toBe(false);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("evil [2J"),
      );
      expect(process.exitCode).toBe(1);
    });
  });
});
