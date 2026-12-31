// Ctrl-C and SIGTERM handling for a running sync. A pass that has already
// written files must reach the server step that settles them, or the next run
// sees those records as pending and writes `-2` duplicates. So a first signal
// during a pass only asks the pass to wind down; between passes there is
// nothing to settle and the process leaves at once. `push` runs its requests as
// one such pass, so a first signal lets the request in progress finish.

// Conventional shell exit codes for death by signal (128 + signal number).
export const SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
  SIGBREAK: 149,
};

// SIGHUP is a closed terminal or dropped SSH session (Node reports a Windows
// console close as SIGHUP too); without it the process dies between writing and
// settling. Node never raises SIGTERM on Windows (process.kill(pid, "SIGTERM")
// there is a hard kill), but a listener for it is accepted and harmless, so it
// is registered everywhere. Ctrl+Break arrives as SIGBREAK, Windows only. A
// process killed any other way gets no handler at all; the lock's
// stale-takeover covers that case.
const COMMON_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
export const HANDLED_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32"
    ? [...COMMON_SIGNALS, "SIGBREAK"]
    : COMMON_SIGNALS;

// A spinner that was mid-frame leaves the cursor hidden; a pass cut short by a
// second signal never reaches the spinner's own cleanup.
const SHOW_CURSOR = "\u001B[?25h";

const showCursor = (): void => {
  if (process.stderr.isTTY) {
    process.stderr.write(SHOW_CURSOR);
  }
};

export type SyncShutdown = {
  // True once a signal asked the sync to stop. Passes check it before starting
  // new work.
  shouldStop: () => boolean;
  // True while the last pass asked to be repeated (autoSync). The scheduler
  // then re-enters after its timer, long after the call that started the sync
  // has returned, so the lock and handlers must outlive that call.
  expectsAnotherPass: () => boolean;
  // Runs one pass. While it runs a first signal is deferred until it ends; its
  // continue-or-stop result is forced to "stop" once a signal arrived.
  runPass: (pass: () => Promise<boolean>) => Promise<boolean>;
  dispose: () => void;
};

// For runs that hold no lock and must not intercept signals (`--dry-run`).
export const NO_SHUTDOWN: SyncShutdown = {
  shouldStop: () => false,
  expectsAnotherPass: () => false,
  runPass: (pass) => pass(),
  dispose: () => {},
};

// What each signal that does not end the process at once says on stderr.
export type ShutdownMessages = { stopping: string; exitingNow: string };

const SYNC_MESSAGES: ShutdownMessages = {
  stopping:
    "Finishing the current pass, then stopping. Press Ctrl-C again to exit now.",
  exitingNow: "Exiting now. Records already written may be written again.",
};

export type SyncShutdownOptions = {
  // Frees whatever the sync holds (its lock) right before the process exits.
  release: () => void;
  exit?: (code: number) => never;
  log?: (message: string) => void;
  messages?: ShutdownMessages;
  // Told the signal that asked the running pass to stop.
  onStopRequest?: (signal: NodeJS.Signals) => void;
};

export const installSyncShutdown = ({
  release,
  exit = (code) => process.exit(code),
  log = (message) => console.error(message),
  messages = SYNC_MESSAGES,
  onStopRequest = () => {},
}: SyncShutdownOptions): SyncShutdown => {
  let passRunning = false;
  let stopRequested = false;
  let anotherPassExpected = false;

  const leaveNow = (code: number): never => {
    release();
    showCursor();

    return exit(code);
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    const signalExitCode = SIGNAL_EXIT_CODES[signal] ?? 1;

    if (!passRunning) {
      // Between passes: nothing is half-written, so keep any earlier failure's
      // exit code instead of reporting the interruption as one.
      return leaveNow(process.exitCode ? Number(process.exitCode) : 0);
    }

    // A terminal close can deliver SIGHUP more than once; that is not the user
    // asking to abandon the pass.
    if (stopRequested && signal !== "SIGHUP") {
      log(messages.exitingNow);
      return leaveNow(signalExitCode);
    }

    stopRequested = true;
    onStopRequest(signal);
    log(messages.stopping);
  };

  // Take sole ownership of these signals. `when-exit` (pulled in by `conf`,
  // which stores the config and ledger) hooks every signal with a handler that
  // re-sends the signal to the process, so a single Ctrl-C would arrive twice
  // and read as the "press again to exit now" second one. Its other job, tidying
  // a half-written temp file at exit, still runs from its `exit` hook.
  HANDLED_SIGNALS.forEach((signal) => {
    process.removeAllListeners(signal);
    process.on(signal, handleSignal);
  });

  const runPass = async (pass: () => Promise<boolean>): Promise<boolean> => {
    passRunning = true;
    anotherPassExpected = false;

    try {
      const continues = await pass();
      anotherPassExpected = continues && !stopRequested;

      return anotherPassExpected;
    } finally {
      passRunning = false;
    }
  };

  const dispose = (): void => {
    HANDLED_SIGNALS.forEach((signal) =>
      process.removeListener(signal, handleSignal),
    );
  };

  return {
    shouldStop: () => stopRequested,
    expectsAnotherPass: () => anotherPassExpected,
    runPass,
    dispose,
  };
};
