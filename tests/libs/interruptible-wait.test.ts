import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { waitUnlessInterrupted } from "#src/libs/interruptible-wait.js";

describe("waitUnlessInterrupted", () => {
  const otherListener = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    process.on("SIGINT", otherListener);
  });

  afterEach(() => {
    process.removeListener("SIGINT", otherListener);
    vi.useRealTimers();
  });

  it("resolves to null once the time is up", async () => {
    const wait = waitUnlessInterrupted(1000);
    await vi.advanceTimersByTimeAsync(1000);

    await expect(wait).resolves.toBeNull();
    expect(process.listeners("SIGINT")).toContain(otherListener);
  });

  it("keeps other listeners from seeing the signal, then restores them", async () => {
    const wait = waitUnlessInterrupted(1000);
    process.emit("SIGINT", "SIGINT");

    await expect(wait).resolves.toBe("SIGINT");
    expect(otherListener).not.toHaveBeenCalled();
    expect(process.listeners("SIGINT")).toContain(otherListener);
    expect(vi.getTimerCount()).toBe(0);
  });
});
