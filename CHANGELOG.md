# @markpost/cli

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
