import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { hostname as readHostname } from "node:os";
import { join } from "node:path";

// A lock file in the config directory that keeps two `markpost sync` processes
// from writing the same pending records twice. It is a file rather than an OS
// advisory lock so it works the same on every platform and over a synced home.
//
// A process id alone cannot prove the owner is alive (ids are reused), so the
// owner also refreshes the file's mtime on a timer. A lock is stale when its
// process is gone, or when nobody has refreshed it for STALE_AFTER_MS: a
// reused pid therefore blocks sync for a few minutes at most, never forever.
export const SYNC_LOCK_FILENAME = "sync.lock";
const TAKEOVER_FILENAME = "sync.lock.takeover";

export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
export const STALE_AFTER_MS = 5 * 60 * 1000;
// Taking over a stale lock is a few file operations, so a takeover guard older
// than this was left behind by a process that died mid-takeover.
const TAKEOVER_STALE_AFTER_MS = 30 * 1000;
const MAX_ACQUIRE_ATTEMPTS = 5;

type LockRecord = {
  pid: number;
  hostname: string;
  startedAt: string;
  // Random per acquisition. Ownership is decided by this, never by the pid, so
  // a process can tell its own lock from one a successor wrote after takeover.
  token: string;
};

type LockInspection =
  | { state: "missing" }
  | { state: "held"; record: LockRecord | null }
  | { state: "stale"; record: LockRecord | null };

export type SyncLockHolder = Pick<LockRecord, "pid" | "startedAt"> | null;

export type SyncLock = {
  readonly path: string;
  // False once another process has taken the lock over (this one stopped
  // refreshing it, for example across a long machine sleep). A sync that no
  // longer holds the lock must not write. While it still holds it, this also
  // refreshes the lock, so a pass that wakes from sleep is not judged stale by
  // a second sync right after confirming.
  confirmHeld: () => boolean;
  // Safe to call any number of times, and never removes a lock another process
  // has since taken over.
  release: () => void;
};

export type SyncLockResult =
  | { acquired: true; lock: SyncLock }
  | { acquired: false; path: string; holder: SyncLockHolder };

// The process and clock facts the lock decides on, injectable so staleness is
// testable without waiting minutes or owning a second process.
export type SyncLockEnvironment = {
  now: () => number;
  pid: number;
  hostname: string;
  isProcessAlive: (pid: number) => boolean;
};

export const defaultSyncLockEnvironment: SyncLockEnvironment = {
  now: () => Date.now(),
  pid: process.pid,
  hostname: readHostname(),
  isProcessAlive: (pid) => {
    try {
      process.kill(pid, 0);

      return true;
    } catch (error) {
      // EPERM means the process exists but belongs to another user.
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

const errorCode = (error: unknown): string | undefined => {
  return (error as NodeJS.ErrnoException).code;
};

const isRecord = (value: unknown): value is LockRecord => {
  const candidate = value as Partial<LockRecord> | null;

  return (
    typeof candidate?.pid === "number" &&
    typeof candidate.hostname === "string" &&
    typeof candidate.startedAt === "string" &&
    typeof candidate.token === "string"
  );
};

const parseRecord = (text: string): LockRecord | null => {
  try {
    const parsed: unknown = JSON.parse(text);

    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// A file that is missing, or vanishes between the read and the stat.
const readIfPresent = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
};

// A lock dated far in the future (a clock set back, or another machine's clock
// running ahead) would otherwise never age out.
const isAgedOut = (ageMs: number, limitMs: number): boolean => {
  return ageMs > limitMs || ageMs < -limitMs;
};

const isRecordStale = (
  record: LockRecord,
  ageMs: number,
  environment: SyncLockEnvironment,
): boolean => {
  if (isAgedOut(ageMs, STALE_AFTER_MS)) {
    return true;
  }

  // A pid from another machine says nothing about this one's process table.
  if (record.hostname !== environment.hostname) {
    return false;
  }

  // A process takes the lock once, so its own pid in a lock it did not just
  // write is a predecessor's: a restarted container commonly reuses pid and
  // hostname, and would otherwise find itself alive and "holding" the lock.
  if (record.pid === environment.pid) {
    return true;
  }

  return !environment.isProcessAlive(record.pid);
};

const inspectLock = (
  lockPath: string,
  environment: SyncLockEnvironment,
): LockInspection => {
  const snapshot = readIfPresent(() => ({
    text: readFileSync(lockPath, "utf8"),
    modifiedMs: statSync(lockPath).mtimeMs,
  }));

  if (!snapshot) {
    return { state: "missing" };
  }

  const record = parseRecord(snapshot.text);
  const ageMs = environment.now() - snapshot.modifiedMs;

  // An unreadable body is a writer that crashed between creating and filling
  // the file, or one still about to fill it. Only its age can tell which.
  const stale = record
    ? isRecordStale(record, ageMs, environment)
    : isAgedOut(ageMs, STALE_AFTER_MS);

  return { state: stale ? "stale" : "held", record };
};

// Creates the file only if it does not exist, in one atomic step.
const createExclusive = (path: string, contents: string): boolean => {
  let descriptor: number;

  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false;
    }

    throw error;
  }

  try {
    writeSync(descriptor, contents);
  } catch (error) {
    // An empty file would read as "being written" and block every sync until
    // it ages out, so never leave one behind.
    closeSync(descriptor);
    removeIfPresent(path);
    throw error;
  }

  closeSync(descriptor);

  return true;
};

const removeIfPresent = (path: string): void => {
  readIfPresent(() => unlinkSync(path));
};

const isOwnedBy = (path: string, token: string): boolean => {
  const text = readIfPresent(() => readFileSync(path, "utf8"));

  return text !== undefined && parseRecord(text)?.token === token;
};

const removeIfOwnedBy = (path: string, token: string): void => {
  if (!isOwnedBy(path, token)) {
    return;
  }

  removeIfPresent(path);
};

const refreshIfOwnedBy = (lockPath: string, token: string): boolean => {
  if (!isOwnedBy(lockPath, token)) {
    return false;
  }

  const now = new Date();
  utimesSync(lockPath, now, now);

  return true;
};

// Replaces a stale lock. Two processes that both found it stale must not both
// take it, and a slow one must not delete the lock the winner just wrote. A
// short-lived guard file serializes the takeover: whoever holds it re-checks
// that the lock is still stale before replacing it, so the loser sees the
// winner's fresh lock and backs off.
const takeOverStaleLock = (
  lockPath: string,
  guardPath: string,
  record: LockRecord,
  environment: SyncLockEnvironment,
): boolean => {
  const contents = JSON.stringify(record);

  if (!createExclusive(guardPath, contents)) {
    discardAbandonedGuard(guardPath, environment);

    return false;
  }

  try {
    const inspection = inspectLock(lockPath, environment);

    // Another process may have judged the guard abandoned and replaced it.
    if (inspection.state === "held" || !isOwnedBy(guardPath, record.token)) {
      return false;
    }

    // A lock that vanished since the caller's look is not ours to delete: a
    // process that does not use the guard may have just created a fresh one.
    if (inspection.state === "stale") {
      removeIfPresent(lockPath);
    }

    return createExclusive(lockPath, contents);
  } finally {
    removeIfOwnedBy(guardPath, record.token);
  }
};

const discardAbandonedGuard = (
  guardPath: string,
  environment: SyncLockEnvironment,
): void => {
  const modifiedMs = readIfPresent(() => statSync(guardPath).mtimeMs);

  if (
    modifiedMs !== undefined &&
    isAgedOut(environment.now() - modifiedMs, TAKEOVER_STALE_AFTER_MS)
  ) {
    removeIfPresent(guardPath);
  }
};

const startHeartbeat = (lockPath: string, token: string): (() => void) => {
  const timer = setInterval(() => {
    try {
      if (refreshIfOwnedBy(lockPath, token)) {
        return;
      }

      console.error(
        "The sync lock was taken over by another process; this sync no longer holds it.",
      );
      clearInterval(timer);
    } catch (error) {
      console.error(`Could not refresh the sync lock: ${String(error)}`);
    }
  }, HEARTBEAT_INTERVAL_MS);

  // The sync's own timers keep the process alive; the heartbeat must not.
  timer.unref();

  return () => clearInterval(timer);
};

const buildLock = (lockPath: string, token: string): SyncLock => {
  const stopHeartbeat = startHeartbeat(lockPath, token);
  let released = false;

  const release = (): void => {
    if (released) {
      return;
    }

    released = true;
    stopHeartbeat();
    process.removeListener("exit", release);

    try {
      removeIfOwnedBy(lockPath, token);
    } catch (error) {
      // Shutdown must go on; a leftover file is taken over once it is stale.
      console.error(`Could not remove the sync lock: ${String(error)}`);
    }
  };

  // Covers a normal exit and an uncaught error, which skip the caller's cleanup.
  process.once("exit", release);

  return {
    path: lockPath,
    confirmHeld: () => refreshIfOwnedBy(lockPath, token),
    release,
  };
};

type AcquireAttempt =
  | { outcome: "acquired" }
  | { outcome: "held"; holder: SyncLockHolder }
  | { outcome: "retry" };

const attemptAcquire = (
  lockPath: string,
  guardPath: string,
  record: LockRecord,
  environment: SyncLockEnvironment,
): AcquireAttempt => {
  if (createExclusive(lockPath, JSON.stringify(record))) {
    return { outcome: "acquired" };
  }

  const inspection = inspectLock(lockPath, environment);

  if (inspection.state === "held") {
    return { outcome: "held", holder: inspection.record };
  }

  if (
    inspection.state === "stale" &&
    takeOverStaleLock(lockPath, guardPath, record, environment)
  ) {
    return { outcome: "acquired" };
  }

  return { outcome: "retry" };
};

const buildLockRecord = (environment: SyncLockEnvironment): LockRecord => ({
  pid: environment.pid,
  hostname: environment.hostname,
  startedAt: new Date(environment.now()).toISOString(),
  token: randomUUID(),
});

const attemptUntilSettled = (
  lockPath: string,
  guardPath: string,
  record: LockRecord,
  environment: SyncLockEnvironment,
): AcquireAttempt => {
  let result: AcquireAttempt = { outcome: "retry" };

  for (
    let attempt = 0;
    attempt < MAX_ACQUIRE_ATTEMPTS && result.outcome === "retry";
    attempt++
  ) {
    result = attemptAcquire(lockPath, guardPath, record, environment);
  }

  return result;
};

// Takes the sync lock in `directory`, or says who holds it. Stale locks (a
// crashed owner, or one that stopped refreshing) are taken over transparently.
export const acquireSyncLock = (
  directory: string,
  environment: SyncLockEnvironment = defaultSyncLockEnvironment,
): SyncLockResult => {
  mkdirSync(directory, { recursive: true });

  const lockPath = join(directory, SYNC_LOCK_FILENAME);
  const guardPath = join(directory, TAKEOVER_FILENAME);
  const record = buildLockRecord(environment);
  const result = attemptUntilSettled(lockPath, guardPath, record, environment);

  if (result.outcome === "acquired") {
    return { acquired: true, lock: buildLock(lockPath, record.token) };
  }

  const holder = result.outcome === "held" ? result.holder : null;

  return { acquired: false, path: lockPath, holder };
};
