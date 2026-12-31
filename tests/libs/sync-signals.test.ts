import { afterEach, describe, expect, it, vi } from "vitest";
import { installSyncShutdown, NO_SHUTDOWN } from "#src/libs/sync-signals.js";

describe("installSyncShutdown", () => {
  const disposers: (() => void)[] = [];
  const originalExitCode = process.exitCode;
  const originalListeners = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(
    (signal) => ({
      signal,
      listeners: process.rawListeners(signal),
    }),
  );

  const install = () => {
    const release = vi.fn();
    const exit = vi.fn() as unknown as (code: number) => never;
    const log = vi.fn();
    const shutdown = installSyncShutdown({ release, exit, log });
    disposers.push(shutdown.dispose);

    return { shutdown, release, exit, log };
  };

  // A pass that stays open until the test lets it finish.
  const openPass = (result = true) => {
    let finish: () => void = () => {};
    const pass = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => resolve(result);
        }),
    );

    return { pass, finish: () => finish() };
  };

  afterEach(() => {
    disposers.splice(0).forEach((dispose) => dispose());
    process.exitCode = originalExitCode;
    // installSyncShutdown evicts other listeners; put the test runner's back.
    originalListeners.forEach(({ signal, listeners }) => {
      process.removeAllListeners(signal);
      listeners.forEach((listener) =>
        process.on(signal, listener as NodeJS.SignalsListener),
      );
    });
  });

  it("releases and exits at once when a signal arrives between passes", () => {
    const { release, exit } = install();

    process.emit("SIGINT", "SIGINT");

    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("keeps an earlier failure's exit code when interrupted between passes", () => {
    const { exit } = install();
    process.exitCode = 1;

    process.emit("SIGTERM", "SIGTERM");

    expect(exit).toHaveBeenCalledWith(1);
  });

  it("lets the running pass finish on the first signal, then ends the loop", async () => {
    const { shutdown, release, exit, log } = install();
    const { pass, finish } = openPass(true);

    const passResult = shutdown.runPass(pass);
    process.emit("SIGINT", "SIGINT");

    expect(shutdown.shouldStop()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Finishing"));

    finish();

    // The pass wanted to continue (autoSync on); the signal overrides that.
    await expect(passResult).resolves.toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits immediately on a second signal during the pass", () => {
    const { shutdown, release, exit } = install();
    const { pass } = openPass();

    void shutdown.runPass(pass);
    process.emit("SIGINT", "SIGINT");
    process.emit("SIGINT", "SIGINT");

    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
  });

  it("treats SIGTERM like Ctrl-C", async () => {
    const { shutdown, exit } = install();
    const { pass, finish } = openPass();
    const passResult = shutdown.runPass(pass);

    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");

    expect(shutdown.shouldStop()).toBe(true);
    expect(exit).toHaveBeenCalledWith(143);

    finish();
    await passResult;
  });

  it("winds down on a closed terminal (SIGHUP) without treating a repeat as a force exit", async () => {
    const { shutdown, exit } = install();
    const { pass, finish } = openPass();
    const passResult = shutdown.runPass(pass);

    process.emit("SIGHUP", "SIGHUP");
    process.emit("SIGHUP", "SIGHUP");

    expect(shutdown.shouldStop()).toBe(true);
    expect(exit).not.toHaveBeenCalled();

    finish();
    await passResult;
  });

  it("reports the stop request and logs the caller's messages", () => {
    const exit = vi.fn() as unknown as (code: number) => never;
    const log = vi.fn();
    const onStopRequest = vi.fn();
    const messages = { stopping: "stopping", exitingNow: "leaving" };
    const shutdown = installSyncShutdown({
      release: vi.fn(),
      exit,
      log,
      messages,
      onStopRequest,
    });
    disposers.push(shutdown.dispose);
    void shutdown.runPass(openPass().pass);

    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGINT", "SIGINT");

    expect(onStopRequest.mock.calls).toEqual([["SIGTERM"]]);
    expect(log.mock.calls).toEqual([["stopping"], ["leaving"]]);
    expect(exit).toHaveBeenCalledWith(130);
  });

  it("passes the scheduler's decision through when no signal arrived", async () => {
    const { shutdown } = install();

    await expect(shutdown.runPass(async () => true)).resolves.toBe(true);
    await expect(shutdown.runPass(async () => false)).resolves.toBe(false);
    expect(shutdown.shouldStop()).toBe(false);
  });

  it("goes back to idle after a pass that threw", async () => {
    const { shutdown, exit } = install();

    await expect(
      shutdown.runPass(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    process.emit("SIGINT", "SIGINT");

    expect(exit).toHaveBeenCalledWith(0);
  });

  it("evicts listeners that would re-send the signal and double-count it", () => {
    const resend = vi.fn();
    process.on("SIGINT", resend);
    const { shutdown, exit } = install();
    const { pass } = openPass();
    void shutdown.runPass(pass);

    process.emit("SIGINT", "SIGINT");

    expect(resend).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("removes its listeners on dispose", () => {
    const { shutdown } = install();

    expect(process.listenerCount("SIGINT")).toBe(1);

    shutdown.dispose();

    expect(process.listenerCount("SIGINT")).toBe(0);
  });
});

describe("installSyncShutdown per platform", () => {
  const realPlatform = process.platform;
  const watched = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;
  const originalListeners = watched.map((signal) => ({
    signal,
    listeners: process.rawListeners(signal),
  }));

  const installOnPlatform = async (platform: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.resetModules();
    const { installSyncShutdown: install } =
      await import("#src/libs/sync-signals.js");
    const exit = vi.fn() as unknown as (code: number) => never;

    return {
      exit,
      shutdown: install({ release: vi.fn(), exit, log: vi.fn() }),
    };
  };

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    originalListeners.forEach(({ signal, listeners }) => {
      process.removeAllListeners(signal);
      listeners.forEach((listener) =>
        process.on(signal, listener as NodeJS.SignalsListener),
      );
    });
  });

  it("on win32 handles SIGTERM as well as SIGBREAK", async () => {
    const { shutdown, exit } = await installOnPlatform("win32");

    expect(process.listenerCount("SIGTERM")).toBe(1);
    expect(process.listenerCount("SIGBREAK")).toBe(1);

    process.emit("SIGBREAK", "SIGBREAK");

    expect(exit).toHaveBeenCalledTimes(1);

    shutdown.dispose();

    expect(process.listenerCount("SIGBREAK")).toBe(0);
    expect(process.listenerCount("SIGTERM")).toBe(0);
  });

  it("off win32 does not listen for SIGBREAK", async () => {
    const { shutdown } = await installOnPlatform("linux");

    expect(process.listenerCount("SIGTERM")).toBe(1);
    expect(process.listenerCount("SIGBREAK")).toBe(0);

    shutdown.dispose();
  });
});

describe("NO_SHUTDOWN", () => {
  it("runs the pass unchanged and never asks to stop", async () => {
    await expect(NO_SHUTDOWN.runPass(async () => true)).resolves.toBe(true);
    expect(NO_SHUTDOWN.shouldStop()).toBe(false);
  });
});
