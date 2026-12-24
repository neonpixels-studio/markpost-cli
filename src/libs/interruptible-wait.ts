import { HANDLED_SIGNALS } from "#src/libs/sync-signals.js";

// A wait that Ctrl-C (or SIGTERM and friends) ends early, so the caller can
// still report what it got done. Resolves to the signal, or null when the time
// simply ran out.
export const waitUnlessInterrupted = (
  milliseconds: number,
): Promise<NodeJS.Signals | null> =>
  new Promise((resolve) => {
    // Set the other listeners aside for the wait: `when-exit` (pulled in by
    // `conf`) re-sends every signal it sees, which would kill the process
    // before the caller could report anything.
    const displaced = HANDLED_SIGNALS.map((signal) => ({
      signal,
      listeners: process.rawListeners(signal) as NodeJS.SignalsListener[],
    }));

    const finish = (signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      displaced.forEach(({ signal: handled, listeners }) => {
        process.removeListener(handled, finish);
        listeners.forEach((listener) => process.on(handled, listener));
      });
      resolve(signal);
    };

    displaced.forEach(({ signal }) => {
      process.removeAllListeners(signal);
      process.on(signal, finish);
    });
    const timer = setTimeout(() => finish(null), milliseconds);
  });
