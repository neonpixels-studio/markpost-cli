import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#src/libs/config.js", () => ({ checkConfig: vi.fn() }));
vi.mock("#src/libs/records.js", () => ({
  PENDING_STATUS: "pending",
  sendRecordUpdate: vi.fn(),
}));
vi.mock("#src/libs/interruptible-wait.js", () => ({
  waitUnlessInterrupted: vi.fn(),
}));
vi.mock("chalk", () => ({
  default: {
    redBright: vi.fn((value: unknown) => value),
    greenBright: vi.fn((value: unknown) => value),
    yellow: vi.fn((value: unknown) => value),
  },
}));

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";

const updatedRecord = (uuid: string) => ({
  uuid,
  createdAt: "2024-01-01T00:00:00Z",
  title: `Note ${uuid.slice(0, 1)}`,
  content: "body",
  status: "pending",
});

describe("records requeue", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockResolvedValue(true);
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    vi.mocked(sendRecordUpdate).mockImplementation(async (uuid) =>
      updatedRecord(uuid),
    );
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  const run = async (args: string[]) => {
    const { runRecordsCommand } = await import("#src/commands/records.js");
    await runRecordsCommand(["requeue", ...args]);
  };

  const rejectFor = async (failingUuid: string, status: number) => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { ApiRequestError } = await import("#src/libs/api.js");
    const detail =
      status === 404
        ? "Not Found: No record was found for the given uuid."
        : "Forbidden: This token does not have the required `records:write` scope.";
    vi.mocked(sendRecordUpdate).mockImplementation(async (uuid) => {
      if (uuid === failingUuid) {
        throw new ApiRequestError(detail, status);
      }

      return updatedRecord(uuid);
    });
  };

  const stderr = () => vi.mocked(console.error).mock.calls.flat().join("\n");
  const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");

  it("sets each record back to pending once and reports each", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");

    await run([UUID_A, UUID_B, UUID_A.toUpperCase()]);

    expect(vi.mocked(sendRecordUpdate).mock.calls).toEqual([
      [UUID_A, { status: "pending" }],
      [UUID_B, { status: "pending" }],
    ]);
    expect(stdout()).toContain(`Requeued "Note 1" (${UUID_A})`);
    expect(stdout()).toContain(`Requeued "Note 2" (${UUID_B})`);
    expect(process.exitCode).toBeUndefined();
  });

  it("carries on past an unknown uuid and exits non-zero", async () => {
    await rejectFor(UUID_B, 404);

    await run([UUID_A, UUID_B, UUID_C]);

    expect(stdout()).toContain(UUID_A);
    expect(stdout()).toContain(UUID_C);
    expect(stderr()).toContain(
      `Failed to requeue ${UUID_B}: Request failed (HTTP 404): Not Found: No record was found for the given uuid.`,
    );
    expect(stderr()).toContain("Requeued 2 of 3 requested record(s).");
    expect(process.exitCode).toBe(1);
  });

  it("stops on a missing scope and names it", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    await rejectFor(UUID_A, 403);

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("`records:write` scope");
    expect(stderr()).toContain(
      `Failed to requeue ${UUID_B}: not attempted because the run stopped early`,
    );
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ["a timeout", new Error("timed out")],
    ["no network", new TypeError("fetch failed")],
  ])("stops on %s and reports the cause", async (_name, failure) => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    vi.mocked(sendRecordUpdate).mockRejectedValue(failure);

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain(failure.message);
    expect(stderr()).toContain("Requeued 0 of 2");
    expect(process.exitCode).toBe(1);
  });

  it("stops on a rejected request shape", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    await rejectFor(UUID_A, 422);

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("HTTP 422");
    expect(process.exitCode).toBe(1);
  });

  it("prints each result before sending the next request", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const printedBeforeRequest: number[] = [];
    vi.mocked(sendRecordUpdate).mockImplementation(async (uuid) => {
      printedBeforeRequest.push(vi.mocked(console.log).mock.calls.length);
      return updatedRecord(uuid);
    });

    await run([UUID_A, UUID_B]);

    expect(printedBeforeRequest).toEqual([0, 1]);
  });

  it("keeps stderr clean while waiting out a rate limit under --json", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue(null);
    vi.mocked(sendRecordUpdate).mockRejectedValueOnce(await rateLimited());

    await run([UUID_A, "--json"]);

    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.parse(stdout())).toEqual({ requeued: 1, requested: 1 });
  });

  it("emits one JSON failure object when interrupted under --json", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue("SIGINT");
    vi.mocked(sendRecordUpdate).mockRejectedValue(await rateLimited());

    await run([UUID_A, UUID_B, "--json"]);

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stderr()).failed).toHaveLength(2);
    expect(process.exitCode).toBe(130);
  });

  it("stops on a server error", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    await rejectFor(UUID_A, 503);

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  const rateLimited = async () => {
    const { ApiRequestError } = await import("#src/libs/api.js");

    return new ApiRequestError("Too many requests", 429, 5000);
  };

  it("waits out a rate limit and retries the same record", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue(null);
    vi.mocked(sendRecordUpdate).mockRejectedValueOnce(await rateLimited());

    await run([UUID_A]);

    expect(waitUnlessInterrupted).toHaveBeenCalledWith(5000);
    expect(sendRecordUpdate).toHaveBeenCalledTimes(2);
    expect(stderr()).toContain("Waiting 5s before retry 1 of 3");
    expect(process.exitCode).toBeUndefined();
  });

  it("stops once the rate-limit retries are spent", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue(null);
    vi.mocked(sendRecordUpdate).mockRejectedValue(await rateLimited());

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(4);
    expect(stderr()).toContain("Rate limited (HTTP 429)");
    expect(process.exitCode).toBe(1);
  });

  it("reports what it did when a rate-limit wait is interrupted", async () => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    const { waitUnlessInterrupted } =
      await import("#src/libs/interruptible-wait.js");
    vi.mocked(waitUnlessInterrupted).mockResolvedValue("SIGINT");
    vi.mocked(sendRecordUpdate).mockRejectedValue(await rateLimited());

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("interrupted by SIGINT while rate limited");
    expect(process.exitCode).toBe(130);
  });

  it.each([
    ["no record", null, "the server returned no record"],
    [
      "a record that is not pending",
      { ...updatedRecord(UUID_A), status: "synced" },
      "the server did not set the record to pending",
    ],
  ])("fails that record alone for %s", async (_name, response, reason) => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    vi.mocked(sendRecordUpdate).mockResolvedValueOnce(response);

    await run([UUID_A, UUID_B]);

    expect(sendRecordUpdate).toHaveBeenCalledTimes(2);
    expect(stderr()).toContain(`Failed to requeue ${UUID_A}: ${reason}`);
    expect(process.exitCode).toBe(1);
  });

  it("prints the counts as JSON", async () => {
    await run([UUID_A, UUID_B, "--json"]);

    expect(console.log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout())).toEqual({ requeued: 2, requested: 2 });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("emits the JSON failure object for a partial failure", async () => {
    await rejectFor(UUID_B, 404);
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await run([UUID_A, UUID_B, "--json"]);

    const printed = [stderr(), ...write.mock.calls.map(([chunk]) => chunk)]
      .join("")
      .trim();
    expect(JSON.parse(printed)).toMatchObject({
      error: "fetch_failed",
      requeued: 1,
      requested: 2,
      failed: [
        {
          uuid: UUID_B,
          reason: expect.stringContaining("No record was found"),
        },
      ],
    });
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [[], "No uuid given"],
    [
      [UUID_A, "nope"],
      'Not a valid record uuid: "nope". Nothing was requeued.',
    ],
    [[UUID_A, "--yes"], "--yes"],
  ])("fails on usage without any request for %j", async (args, message) => {
    const { sendRecordUpdate } = await import("#src/libs/records.js");

    await run(args);

    expect(stderr()).toContain(message);
    expect(sendRecordUpdate).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("reports a config check that throws", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    vi.mocked(checkConfig).mockRejectedValue(new Error("config broke"));

    await run([UUID_A]);

    expect(stderr()).toContain("config broke");
    expect(process.exitCode).toBe(1);
  });

  it("does nothing when config is missing", async () => {
    const { checkConfig } = await import("#src/libs/config.js");
    const { sendRecordUpdate } = await import("#src/libs/records.js");
    vi.mocked(checkConfig).mockResolvedValue(false);

    await run([UUID_A]);

    expect(sendRecordUpdate).not.toHaveBeenCalled();
  });
});
