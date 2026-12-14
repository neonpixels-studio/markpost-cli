import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSyncLock,
  defaultSyncLockEnvironment,
  HEARTBEAT_INTERVAL_MS,
  STALE_AFTER_MS,
  SYNC_LOCK_FILENAME,
  SyncLock,
  SyncLockEnvironment,
  SyncLockResult,
} from "#src/libs/sync-lock.js";

const DEAD_PID = 999_999;
const THIS_HOST = "this-host";
const GUARD_FILENAME = "sync.lock.takeover";

// Every pid except DEAD_PID is "alive", so a test chooses which lock is stale.
const environmentFor = (
  pid: number,
  overrides: Partial<SyncLockEnvironment> = {},
): SyncLockEnvironment => ({
  now: () => Date.now(),
  pid,
  hostname: THIS_HOST,
  isProcessAlive: (candidate) => candidate !== DEAD_PID,
  ...overrides,
});

const lockRecord = (
  pid: number,
  token = "foreign-token",
  hostname = THIS_HOST,
) =>
  JSON.stringify({
    pid,
    hostname,
    startedAt: "2026-12-13T09:00:00.000Z",
    token,
  });

const ageFile = (path: string, ageMs: number): void => {
  const date = new Date(Date.now() - ageMs);
  utimesSync(path, date, date);
};

describe("sync lock", () => {
  let directory: string;
  let lockPath: string;
  const held: SyncLock[] = [];

  const acquire = (
    environment: SyncLockEnvironment = environmentFor(1111),
  ): SyncLockResult => {
    const result = acquireSyncLock(directory, environment);

    if (result.acquired) {
      held.push(result.lock);
    }

    return result;
  };

  const acquireOrThrow = (environment: SyncLockEnvironment): SyncLock => {
    const result = acquire(environment);

    if (!result.acquired) {
      throw new Error("expected the acquisition to succeed");
    }

    return result.lock;
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "markpost-sync-lock-"));
    lockPath = join(directory, SYNC_LOCK_FILENAME);
  });

  afterEach(() => {
    held.splice(0).forEach((lock) => lock.release());
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates the lock file and reports who holds it to a second process", () => {
    const first = acquire(environmentFor(1111));
    const second = acquire(environmentFor(2222));

    expect(first.acquired).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(second).toMatchObject({
      acquired: false,
      path: lockPath,
      holder: { pid: 1111 },
    });
  });

  it("creates the config directory when it does not exist yet", () => {
    const nested = join(directory, "missing", "config");
    const result = acquireSyncLock(nested, environmentFor(1111));

    expect(result.acquired).toBe(true);
    expect(existsSync(join(nested, SYNC_LOCK_FILENAME))).toBe(true);

    if (result.acquired) {
      result.lock.release();
    }
  });

  it("releases the lock so the next process can take it, and release is idempotent", () => {
    const first = acquireOrThrow(environmentFor(1111));

    first.release();
    first.release();

    expect(existsSync(lockPath)).toBe(false);
    expect(acquire(environmentFor(2222)).acquired).toBe(true);
  });

  it("removes its exit listener on release so repeated runs do not pile them up", () => {
    const before = process.listenerCount("exit");
    const result = acquire();

    expect(process.listenerCount("exit")).toBe(before + 1);

    if (result.acquired) {
      result.lock.release();
    }

    expect(process.listenerCount("exit")).toBe(before);
  });

  it("never deletes a lock another process now owns", () => {
    const lock = acquireOrThrow(environmentFor(1111));

    writeFileSync(lockPath, lockRecord(2222, "successor-token"));
    lock.release();

    expect(readFileSync(lockPath, "utf8")).toContain("successor-token");
  });

  it("reports whether it still holds the lock and refreshes it while it does", () => {
    const lock = acquireOrThrow(environmentFor(1111));
    ageFile(lockPath, STALE_AFTER_MS + 60_000);

    expect(lock.confirmHeld()).toBe(true);
    // Confirmed means refreshed: a second sync must not see a stale lock now.
    expect(acquire(environmentFor(2222)).acquired).toBe(false);

    writeFileSync(lockPath, lockRecord(2222, "successor-token"));

    expect(lock.confirmHeld()).toBe(false);

    rmSync(lockPath);

    expect(lock.confirmHeld()).toBe(false);
  });

  describe("stale locks", () => {
    it("takes over a leftover lock that carries this very process id, as after a container restart", () => {
      writeFileSync(lockPath, lockRecord(1111));

      expect(acquire(environmentFor(1111)).acquired).toBe(true);
    });

    it("takes over a lock whose process no longer exists", () => {
      writeFileSync(lockPath, lockRecord(DEAD_PID));

      const result = acquire(environmentFor(3333));

      expect(result.acquired).toBe(true);
      expect(readFileSync(lockPath, "utf8")).toContain('"pid":3333');
    });

    it("takes over a lock whose pid was reused by another program but stopped refreshing", () => {
      writeFileSync(lockPath, lockRecord(4444));
      ageFile(lockPath, STALE_AFTER_MS + 1000);

      expect(acquire(environmentFor(3333)).acquired).toBe(true);
    });

    it("keeps honoring a live process that refreshed the lock recently", () => {
      writeFileSync(lockPath, lockRecord(4444));
      ageFile(lockPath, STALE_AFTER_MS - 60_000);

      expect(acquire(environmentFor(3333)).acquired).toBe(false);
    });

    it("does not judge a lock from another machine by this machine's process table", () => {
      writeFileSync(lockPath, lockRecord(DEAD_PID, "remote", "other-host"));

      expect(acquire(environmentFor(3333)).acquired).toBe(false);
    });

    it("takes over a lock dated far in the future, as after a clock set back", () => {
      writeFileSync(lockPath, lockRecord(4444));
      const future = new Date(Date.now() + STALE_AFTER_MS + 60_000);
      utimesSync(lockPath, future, future);

      expect(acquire(environmentFor(3333)).acquired).toBe(true);
    });

    it("waits for a lock file that is still being written, and replaces one abandoned empty", () => {
      writeFileSync(lockPath, "");

      expect(acquire(environmentFor(3333)).acquired).toBe(false);

      ageFile(lockPath, STALE_AFTER_MS + 1000);

      expect(acquire(environmentFor(3333)).acquired).toBe(true);
    });

    it("lets only one of two processes that both found the lock stale take it", () => {
      writeFileSync(lockPath, lockRecord(DEAD_PID));
      const winnerEnvironment = environmentFor(1111);
      let winnerResult: SyncLockResult | undefined;

      // The slow process judges the lock stale, then the fast one completes its
      // whole takeover before the slow one acts on that judgement.
      const slowEnvironment = environmentFor(2222, {
        isProcessAlive: (pid) => {
          const alive = pid !== DEAD_PID;

          if (!alive && !winnerResult) {
            winnerResult = acquire(winnerEnvironment);
          }

          return alive;
        },
      });

      const slowResult = acquire(slowEnvironment);

      expect(winnerResult?.acquired).toBe(true);
      expect(slowResult).toMatchObject({
        acquired: false,
        holder: { pid: 1111 },
      });
      expect(readFileSync(lockPath, "utf8")).toContain('"pid":1111');
    });

    it("does not take over while another process is mid-takeover", () => {
      writeFileSync(lockPath, lockRecord(DEAD_PID));
      writeFileSync(join(directory, GUARD_FILENAME), "taking over");

      expect(acquire(environmentFor(3333)).acquired).toBe(false);
      expect(readFileSync(lockPath, "utf8")).toContain(`"pid":${DEAD_PID}`);
    });

    it("clears a takeover guard left by a process that died mid-takeover", () => {
      writeFileSync(lockPath, lockRecord(DEAD_PID));
      const guardPath = join(directory, GUARD_FILENAME);
      writeFileSync(guardPath, "taking over");
      ageFile(guardPath, 5 * 60 * 1000);

      expect(acquire(environmentFor(3333)).acquired).toBe(true);
      expect(existsSync(guardPath)).toBe(false);
    });
  });

  it("keeps shutting down when the lock file cannot be removed", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const lock = acquireOrThrow(environmentFor(1111));
    // A directory in place of the lock file makes the removal fail with an
    // error other than "missing", as EPERM/EBUSY would on Windows.
    rmSync(lockPath);
    mkdirSync(lockPath);

    expect(() => lock.release()).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Could not remove the sync lock"),
    );
  });

  describe("heartbeat", () => {
    it("refreshes the lock file on an interval", () => {
      vi.useFakeTimers();
      const result = acquire();
      const past = new Date(Date.now() - 120_000);
      utimesSync(lockPath, past, past);

      vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);

      expect(statSync(lockPath).mtimeMs).toBeGreaterThan(
        past.getTime() + 60_000,
      );
      expect(result.acquired).toBe(true);
    });

    it("warns once and stops refreshing after the lock was taken over", () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      acquire();
      writeFileSync(lockPath, lockRecord(2222, "successor-token"));

      vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 3);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("taken over"),
      );
    });
  });

  it("uses the real process table: this process is alive, an impossible pid is not", () => {
    expect(defaultSyncLockEnvironment.isProcessAlive(process.pid)).toBe(true);
    expect(defaultSyncLockEnvironment.isProcessAlive(2 ** 22 + 12345)).toBe(
      false,
    );
  });
});
