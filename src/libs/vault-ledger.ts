import Conf from "conf";
import { dirname } from "node:path";
import { getConfigPath } from "#src/libs/config.js";

// What the CLI knows about a note it left in the vault: where it landed
// (vault-relative, forward slashes) and a hash of the exact bytes written, so a
// later prune can tell an untouched file from one the user edited. `root` is
// the resolved vault directory it was written under; entries from before it was
// recorded have none. An older CLI ignores the extra field and writes it back
// untouched, because it spreads whole entries when it saves.
export type LedgerEntry = {
  path: string;
  contentHash: string;
  root?: string;
};

type LedgerStore = {
  entries: { [uuid: string]: LedgerEntry };
  // ISO timestamp of the last fully applied deletion-feed pass; the next pass
  // asks the server for tombstones since then.
  lastDeletionSync?: string;
};

// Lives next to the main config file but in its own store, so the apiToken
// store's schema and `config` command stay untouched.
const LEDGER_FILE_MODE = 0o600;
let ledgerStore: Conf<LedgerStore> | undefined;

// Opened lazily so merely importing this module (index.ts does) never touches
// the config directory.
const openLedger = (): Conf<LedgerStore> => {
  ledgerStore ??= new Conf<LedgerStore>({
    cwd: dirname(getConfigPath()),
    configName: "vault-ledger",
    configFileMode: LEDGER_FILE_MODE,
    defaults: { entries: {} },
  });

  return ledgerStore;
};

// Thin seams over the store (like config.ts) so callers mock them in isolation.
export const getLedgerEntries = (): LedgerStore["entries"] => {
  return openLedger().get("entries");
};

export const recordLedgerEntries = (newEntries: {
  [uuid: string]: LedgerEntry;
}): void => {
  openLedger().set("entries", { ...getLedgerEntries(), ...newEntries });
};

export const removeLedgerEntries = (uuids: string[]): void => {
  const remaining = { ...getLedgerEntries() };

  if (!uuids.some((uuid) => Object.hasOwn(remaining, uuid))) {
    return;
  }

  uuids.forEach((uuid) => {
    delete remaining[uuid];
  });
  openLedger().set("entries", remaining);
};

// Drops whatever earlier records tracked at this path, ignoring case. Used when a
// new record takes the file over, so an older record's deletion cannot prune it.
// Entries from any vault root go: keeping a file is the safe direction.
export const forgetLedgerEntriesAtPath = (path: string): void => {
  const takenOver = path.toLowerCase();
  const uuids = Object.entries(getLedgerEntries())
    .filter(([, entry]) => entry.path.toLowerCase() === takenOver)
    .map(([uuid]) => uuid);

  removeLedgerEntries(uuids);
};

export const getLastDeletionSync = (): string | undefined => {
  return openLedger().get("lastDeletionSync");
};

export const setLastDeletionSync = (isoTimestamp: string): void => {
  openLedger().set("lastDeletionSync", isoTimestamp);
};
