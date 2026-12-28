# @markpost/cli

## 0.1.0-alpha.4

### Minor Changes

- 9f393b0: `push --json` prints one JSON summary with the uuid of each pushed file and the paths that failed, were missing or unreadable, or were not attempted.
- cd7adb3: `records update` can replace a record's tags with a repeatable `--tag`, or empty them with `--clear-tags`.
- 9ba7747: `sync`, `get`, `records list`, and `records update` warn about records from an unverified email sender, and the `sync --json` summary lists them under `senderUnverified`.

### Patch Changes

- 7e2b690: Keep auto-sync running when a later pass cannot read your settings; that pass still deletes nothing and marks nothing as synced. Records saved in a subfolder now reuse their file on a retry instead of creating duplicates.
- 4c03edb: Editing an already synced record now updates the file sync wrote for it instead of adding a `-2` copy. A file you have edited is never overwritten for such a record, even with the `overwrite` conflict strategy.

## 0.1.0-alpha.3

### Minor Changes

- 6928165: Show an email source's allowed senders and dropped-mail count in `markpost sources list` (and `--json`), and add `markpost sources set-allowed-senders` and `clear-allowed-senders`.
- f3aa50f: Add `markpost sources pause <uuid>` and `markpost sources resume <uuid>`.

### Patch Changes

- a692db5: `markpost push` of a note inside the output directory now creates it as already synced, so the next sync no longer writes a second copy; pushing the same path again reports that it was already pushed or synced.
- 11c8161: A bulk `markpost push` that hits the API rate limit now waits and resumes with the same file instead of stopping. If it still cannot continue, or you press Ctrl-C while it waits, it lists the files that were not pushed.
- f330d6c: Show the paused-source warning in `markpost sources test` output.

## 0.1.0-alpha.2

### Minor Changes

- 19cc371: Let `markpost config set apiToken` read the token from stdin or a hidden prompt instead of a command-line argument.
- 19cc371: Require Node 22.18.0 or newer on the 22.x line (previously 22.17.0), and publish under the MIT license.
- 19cc371: Read `MARKPOST_`-prefixed environment variables ahead of the generic names.
- 19cc371: Let `records deletions` adopt ledger entries from a vault directory that has moved.
- 19cc371: Add `markpost records deletions` to prune vault files whose records were deleted on the server, with per-file results when `--apply` cannot remove a file.
- 19cc371: Add `--content-file` and stdin support to `markpost records update`.
- 19cc371: Add `markpost sources rotate-endpoint`.
- 19cc371: Add `--json` to `markpost sync --once` and `--dry-run`, printing a machine-readable summary of each pass on stdout.
- 19cc371: Block overlapping `markpost sync` runs with a lock, and let Ctrl-C finish the current pass before exiting.
- 19cc371: Add `markpost sync --once` to run a single sync pass whether or not autoSync is on.

### Patch Changes

- 19cc371: Stop `markpost sync --dry-run` from rescheduling itself when autoSync is on.
- 19cc371: Replace a legacy absolute or empty server `filePath` instead of refusing the record.
- 19cc371: Keep `markpost push` running when the program reading its output closes early.
- 19cc371: Retry idempotent requests on 429 and 5xx responses, honoring `Retry-After`, including gateway 502/503/504 responses with non-JSON bodies.
