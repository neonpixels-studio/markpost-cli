import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSyncSummary,
  printSyncSummary,
  markFetching,
  markStarted,
  recordDryRunPlan,
  recordThrownError,
  recordUnsettledAfterError,
  routeConsoleLogToStderr,
  toSyncReport,
} from "#src/libs/sync-summary.js";

describe("sync summary", () => {
  const originalConsoleLog = console.log;

  afterEach(() => {
    console.log = originalConsoleLog;
    vi.restoreAllMocks();
  });

  it("starts empty and not started", () => {
    const summary = createSyncSummary({ dryRun: true, pass: 3, json: false });

    expect(summary.started).toBe(false);
    expect(toSyncReport(summary, 0)).toEqual({
      dryRun: true,
      pass: 3,
      exitCode: 0,
      problems: [],
      error: null,
      written: [],
      skipped: [],
      deferred: [],
      failed: [],
      deleted: [],
      markedSynced: [],
      unsettled: [],
      senderUnverified: [],
    });
  });

  it("does not double-list a record that is already unsettled after an error", () => {
    const summary = createSyncSummary({ dryRun: false, pass: 1, json: true });
    summary.written = [
      { uuid: "a", path: "/a.md" },
      { uuid: "b", path: "/b.md" },
      { uuid: "c", path: "/c.md" },
    ];
    summary.deleted = [{ uuid: "a", path: "/a.md" }];
    summary.deferred = [{ uuid: "c", path: "/c.md" }];

    recordUnsettledAfterError(summary);
    recordUnsettledAfterError(summary);

    expect(summary.unsettled).toEqual([{ uuid: "b", path: "/b.md" }]);
  });

  it("records the error message and a non-Error throw", () => {
    const summary = createSyncSummary({ dryRun: false, pass: 1, json: true });

    recordThrownError(summary, "plain string");

    expect(summary.error).toBe("plain string");
    expect([...summary.problems]).toEqual(["error"]);
  });

  it("adds fetch_failed only for a throw during the fetch", () => {
    const summary = createSyncSummary({ dryRun: false, pass: 1, json: true });
    markFetching(summary);

    recordThrownError(summary, new Error("401"));

    expect([...summary.problems]).toEqual(["fetch_failed", "error"]);
  });

  it("writes one compact line to stdout, escaping DEL and C1 controls", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const summary = createSyncSummary({ dryRun: false, pass: 1, json: true });
    markStarted(summary);
    summary.written = [{ uuid: "a\u007f", path: "/a\u0085.md" }];

    printSyncSummary(summary, 0);

    const output = String(write.mock.calls[0][0]);
    expect(output.endsWith("\n")).toBe(true);
    expect(output.trimEnd()).not.toContain("\n");
    expect(output).toContain("\\u007f");
    expect(output).toContain("\\u0085");
  });

  it("prints nothing when json is off or the pass never started", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const quiet = createSyncSummary({ dryRun: false, pass: 1, json: false });
    markStarted(quiet);
    const notStarted = createSyncSummary({
      dryRun: false,
      pass: 1,
      json: true,
    });

    printSyncSummary(quiet, 0);
    printSyncSummary(notStarted, 0);

    expect(write).not.toHaveBeenCalled();
  });

  it("reroutes console.log, info, and debug to console.error", () => {
    const originalInfo = console.info;
    const originalDebug = console.debug;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    routeConsoleLogToStderr();
    console.log("hello", 1);
    console.info("info");
    console.debug("debug");
    console.info = originalInfo;
    console.debug = originalDebug;

    expect(error.mock.calls).toEqual([["hello", 1], ["info"], ["debug"]]);
  });

  it("gives a dry-run refusal without a reason a message, not the path", () => {
    const summary = createSyncSummary({ dryRun: true, pass: 1, json: true });

    recordDryRunPlan(summary, {
      writes: [],
      skips: [],
      refusals: [{ record: { uuid: "a" }, path: "../x.md" }],
      autoDelete: true,
      settingsOk: true,
    });

    expect(summary.failed).toEqual([
      { uuid: "a", path: "../x.md", error: "Refused: unsafe output path" },
    ]);
  });
});
