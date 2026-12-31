# @markpost/cli

> **Invite-only alpha.** Markpost isn't open for signups yet, so this CLI won't work without an invited account. [Join the waitlist](https://markpost.io/sign-up) to get access. Expect breaking changes between alpha releases.

CLI tool for markpost.io

## Installation

```bash
npm install -g @markpost/cli@alpha
```

Once installed, run the CLI with the `markpost` command.

## Usage

Run `markpost help` (or `markpost --help` / `-h`) to see aggregated usage for
every command. A bare `markpost` with no arguments prints that help and exits
non-zero — it does **not** sync, so an accidental invocation can't delete
server-side records.

| Command                                                                                                                                           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `markpost sync [--dry-run]`                                                                                                                       | Fetch all pending records, write each to a markdown file, and (when `autoDelete` is enabled) delete the written records from the server. `--dry-run` reports the exact write/delete plan without writing or mutating anything                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `markpost push [--dry-run] [--json] <path...>`                                                                                                    | Create records from one or more markdown files, directories, or glob patterns. `--dry-run` reports which files would be pushed, plus any missing or unreadable inputs, without creating any records. `markpost push -` reads a single note from stdin instead (`pbpaste \| markpost push -`), parsed exactly like a file (markpost frontmatter and tags included). With no filename, the title is the note's first `# ` heading, else `Note <ISO timestamp>`. `-` may be given once and not alongside other paths (use `push -- -` for a file literally named `-`); a terminal stdin or empty input is an error, and `--dry-run` previews without creating a record. A file inside the output directory is saved as already synced; anything else stays pending (see [Pushing notes](#pushing-notes)). Pass `--json` for a [machine-readable summary](#push-json-summary)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `markpost get <uuid...> [--json]`                                                                                                                 | Fetch and display one or more records (every uuid given is fetched, none are dropped); pass `--json` for machine-readable output — a single uuid prints a single object, two or more print a JSON array of the ones found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `markpost tokens <list\|create\|update\|revoke> [id] [--yes]`                                                                                     | Manage API tokens; `tokens list --json` prints machine-readable output (the masked `prefix`, never a raw secret). `tokens create --name <name> [--expires-in-days <days>]` mints a token and prints its raw secret exactly once — it cannot be retrieved again, so copy it from the output immediately; omit `--expires-in-days` for a token that never expires. Add `--scopes records:read,sources:read` to limit what the token can do (handy for cron or CI); omit it for a full-access token. Scopes are validated locally against markpost's scope list, and an unknown one fails with the valid list before any request is sent. `tokens update <id> --scopes <a,b>` replaces an existing token's scopes without rotating its secret and prints the updated token (`--json` supported). `tokens update <id> --full-access` restores full access (sends `scopes: null`); it cannot be combined with `--scopes`, and you must pass one of the two. When the id being updated is the token this CLI is currently configured with and the new scopes drop scopes the CLI's commands need (for example `records:write` for `push`), it prints a warning naming the affected commands and asks to confirm first; pass `--yes` to skip the prompt in scripts (a non-interactive run without `--yes` exits with an error), while `--json` never prompts and adds a `warning` field to the printed token. `tokens revoke <id>` revokes a token by id; a revoked token stops authenticating immediately and cannot be un-revoked. It asks to confirm first (revoking is irreversible) and needs an interactive terminal — in scripts pass `--yes` (`tokens revoke <id> --yes`) to skip the prompt, or it exits with an error rather than hang under a pipe or cron job. When the id being revoked is the token this CLI is currently configured with, the confirmation prompt shows a stronger warning, since revoking it locks the CLI out until you set a new one with `config set apiToken <token>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `markpost sources set-allowed-senders <uuid> <sender...> [--json]`                                                                                | Replace the list of senders an email source accepts mail from, without prompting. Each sender is a full address (`news@example.com`) or a whole domain (`"@example.com"`, subdomains not included; quote it in PowerShell), up to 50. Mail from anyone else, or from a sender that cannot be verified, is dropped and counted. An empty list accepts every sender. `sources list` shows an email source's list, dropped count, and last drop time. Needs `sources:write`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `markpost sources clear-allowed-senders <uuid> [--json]`                                                                                          | Empty an email source's allowed-sender list, so it accepts every sender again. Same scope and `--json` behavior as `sources set-allowed-senders`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `markpost sources <list\|create\|update\|delete\|rotate-secret\|rotate-endpoint\|test> [uuid] [--yes] [--payload <json>] [--clear-field-mapping]` | Manage sources; `sources list --json` prints machine-readable output. `sources delete` asks to confirm first (deleting a source is irreversible — it drops the ingest config and one-time signing secret) and needs an interactive terminal; in scripts pass a uuid with `--yes` (`sources delete <uuid> --yes`) to skip the prompt. `sources create` and `sources update` also need an interactive terminal — they always prompt (for source details, or the route folder) and have no `--yes` equivalent, so they exit with an error rather than hang under a pipe or cron job. Each also offers an optional field-mapping step (maps ingest payload fields to title/content/etc; declined by default) — for `update` this replaces the entire stored mapping rather than merging into it, since the current mapping isn't shown, so accept the default (or leave every field blank) to leave it untouched. Stored mapping keys this CLI version has no prompt for (for example one added upstream later) are sent back unchanged and listed in a "Preserved fields not editable in this CLI version" notice, so an update never drops them. To remove a source's whole stored field mapping non-interactively, run `sources update <uuid> --clear-field-mapping` (needs an explicit uuid, opens no prompt, works in scripts, and is rejected on every other subcommand); it sends `fieldMapping: null`, markpost's explicit clear value (no request is made when the source is already known to have no mapping), whereas leaving the interactive field-mapping step blank keeps the mapping untouched (interactively, enter `-` for every key to clear it). `rotate-secret [uuid]` mints/replaces the signing secret of a provider source (github/zapier/shortcuts reveal a fresh secret once; stripe prompts for the new value). It needs an interactive terminal when it has to prompt: with no uuid it exits with an error instead of opening the picker, and a stripe source exits with an error instead of waiting on the secret prompt. A uuid'd rotation of a github/zapier/shortcuts source needs no prompt and works under a pipe or cron job. `rotate-endpoint [uuid]` replaces a webhook-style source's ingest URL (for example after the URL leaked) and prints the new one; the old URL stops working immediately. Email sources have a mailbox address rather than a rotatable URL, so they are rejected (the picker only lists rotatable sources). It asks to confirm first and needs an interactive terminal — in scripts pass a uuid with `--yes` (`sources rotate-endpoint <uuid> --yes`) to skip the prompt, or it exits with an error. If the server answers 409 (a concurrent rotation changed the URL), re-run it; `sources list` shows the current URL. `test <uuid>` runs markpost's diagnostic for the source against a sample payload — previewing signature verification and the field-mapping result (title/content/tags/frontmatter/file path) without triggering a real provider delivery, so you can confirm a secret or field mapping before deliveries arrive. It takes a required uuid (never a picker), needs no interactive terminal, and accepts `--json` for machine-readable output. Pass `--payload '<json object>'` (e.g. `--payload '{"title":"Test"}'`) to preview against a custom sample instead of the server's default; the value must parse as a JSON object, and `--payload` is rejected on every other subcommand. It exits 0 whether or not the signature check passes — `test` reports a diagnostic, it doesn't gate on the result — so a script must inspect the returned `signatureCheck.status` (`verified`/`failed`/`not_required`/`not_verifiable`) rather than the exit code |
| `markpost sources pause <uuid> [--json]`                                                                                                          | Stop a source from ingesting, without prompting; prints its name and new state, and says when it was already paused (needs `sources:read` to tell). Needs `sources:write`. `--json` prints the source in the `sources list` shape.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `markpost sources resume <uuid> [--json]`                                                                                                         | Start a paused source ingesting again; same output, scope, and `--json` behavior as `sources pause`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `markpost records list [--source <type>] [--status <status>] [--tag <tag>]... [--search <text>] [--sort=<createdAt\|-createdAt>] [--json]`        | List records without deleting them, optionally filtered by source, status, tag, or search text; `--tag` is repeatable and ANDed (a record must carry every tag; a tag containing a comma is rejected because markpost splits `filter[tag]` on commas); `--sort=createdAt` lists oldest first, `--sort=-createdAt` newest first (the default; use the `=` form since a bare `-createdAt` looks like a flag); pass `--json` for machine-readable output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `markpost records update <uuid> [--title <text>] [--content <text> \| --content-file <path>] [--tag <tag>]... [--clear-tags] [--json]`            | Edit an existing record's title, content and/or tags in place — the CLI's only write path for a record that already exists; the prior workaround (delete-and-recreate) loses the uuid and any source linkage. At least one of `--title`/`--content`/`--content-file`/`--tag`/`--clear-tags` is required, and a value may not be blank. `--tag` is repeatable and replaces the record's whole tag list; `--clear-tags` empties it, and the two cannot be combined. markpost trims each tag, drops repeats, and rejects a list or tag over its limits (the command shows its error). A comma is not a separator here: `--tag a,b` stores one tag, which `records list --tag` cannot match. `--content-file <path>` reads the new content from a file, or from stdin with `-` (`pbpaste \| markpost records update <uuid> --content-file -`); the text goes through the same frontmatter and mirrored-heading stripping as `push` (a frontmatter title or tags are not applied; use `--title` and `--tag`), it cannot be combined with `--content`, and an empty file (or one with nothing after the frontmatter) is rejected rather than clearing the content. A missing file, a directory, or an unreadable file is a usage error before any request. If the record was already `synced`, markpost requeues a title or content edit to `pending` so the next `sync` run rewrites its on-disk file; a tags-only edit is requeued only when the record has stored frontmatter, so check the printed status. The command prints a note whenever the updated record comes back `pending` (whether freshly requeued or already pending beforehand). Pass `--json` to print the updated record instead of a formatted summary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `markpost records delete <uuid...> [--yes] [--json]`                                                                                              | Delete one or more records from the server by uuid (the explicit counterpart to `sync`'s auto-delete, for removing a stray record without the web UI). Every uuid is validated before any request is sent, and duplicates are collapsed. Asks to confirm with the record count (`--yes` skips the prompt); without `--yes` outside a terminal it refuses rather than hang. Uuids are sent in chunks of 100; if a chunk fails the command names it, reports how many records were deleted before that, and exits non-zero. Pass `--json` to print `{ "deleted", "requested" }`; a partial failure emits the standard failure object with `deleted`, `requested`, and `failedChunks` added                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `markpost records requeue <uuid...> [--json]`                                                                                                     | Set records back to `pending` so the next `sync` writes them again (see [Requeuing records](#requeuing-records))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `markpost records deletions [--apply] [--since <iso>] [--json]`                                                                                   | Find records deleted on the server and remove the vault files this CLI wrote for them (see [Pruning deleted records](#pruning-deleted-records)). A dry run unless `--apply` is passed. `--since` overrides the stored starting point; `--json` prints `{ applied, since, complete, deletedOnServer, untracked, files }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `markpost events list [--kind <ok\|dim\|warn\|err>] [--source <uuid>] [--json]`                                                                   | List the ingestion activity log (ok/dim/warn/err entries), newest first — the diagnostic counterpart to `records list`: a source that silently stops ingesting shows up here even when it produced no record. `--kind` narrows to one event kind and `--source` to one source by its uuid (see `sources list`); each may be given once and they combine. Both are sent to markpost as `filter[kind]` / `filter[sourceId]`. Pass `--json` for machine-readable output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `markpost events export [--kind <ok\|dim\|warn\|err>] [--source <uuid>] [--out <path> [--force]\|--json]`                                         | Export the whole activity log (inside markpost's retention window), newest first, via markpost's dedicated export endpoint. Needs a token with the `events:read` scope. Same flags and behavior as `export`: `--out <path>` writes JSON to a file (`0o600`, refusing to overwrite without `--force`), `--json` prints a single JSON array, and `--out`/`--force` and `--json` cannot be combined. `--kind` / `--source` work as in `events list`, but markpost's export endpoint takes no filters, so they are applied to the downloaded rows (the server-side row cap still applies before filtering, so a truncated export is still flagged). A capped export, or one with malformed rows, still writes/prints the rows it did get, but warns and exits non-zero                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `markpost export [--out <path> [--force]\|--json]`                                                                                                | Export every record in the account (all statuses) via markpost's dedicated backup endpoint — a full-account dump, distinct from `records list` (paginated/filtered) and `sync`/`push` (pending records only). `--out <path>` writes the export as JSON to a file (owner-readable only, `0o600`, since it holds every record's private content), refusing to overwrite an existing file unless `--force` is also given; `--json` prints it as a single JSON array to stdout instead of a per-record summary; `--out`/`--force` and `--json` cannot be combined. A capped export, or one where the server returned a malformed row, still writes/prints the rows it did get, but warns and exits non-zero so a script can detect an incomplete backup via its exit code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `markpost config <get\|set\|path> [key] [value] [--json]`                                                                                         | View or change the stored API token and output directory; `config get --json` prints machine-readable output (unset values are `null`, and the API token is always masked, never printed in full)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `markpost settings <get\|set> [key=value ...] [--json]`                                                                                           | View or change server-side sync settings (`autoSync`, `autoDelete`, `frontmatter`, `conflictStrategy`); `settings get --json` prints those four fields under markpost's contract attribute names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `markpost doctor`                                                                                                                                 | Check your setup without changing anything: config present, `MARKPOST_BASE_URL` valid, API reachable, token accepted (needs `records:read`) and the output directory exists and is writable. Prints a PASS/FAIL line per check and exits non-zero if any fail. The token is never printed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `markpost help`                                                                                                                                   | Show aggregated usage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `markpost --version` (or `-v` / `version`)                                                                                                        | Print the installed CLI version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The destructive fetch/write/delete sync runs only under the explicit
`markpost sync` command.

### Rate limits during `push`

markpost limits how many requests an account can make per minute. When a `push`
is refused with `429`, it says on stderr how long it will wait (the server's
`Retry-After`, at most 60 seconds, and 60 when the header is missing), then sends
the same file again, up to 3 times. Press Ctrl-C during a wait to stop at once.
If the retries run out, or you stop it, `push` lists the files that were not
pushed and exits non-zero.

### Push JSON summary

Add `--json` to `markpost push` for a machine-readable result, with or without
`--dry-run`. Stdout carries exactly one JSON object on one line; progress lines
and warnings go to stderr. Exit codes do not change, and output without
`--json` is unchanged.

```json
{
  "dryRun": false,
  "exitCode": 1,
  "error": "Aborted on \"notes/c.md\": Server error (HTTP 500): … 1 file(s) not attempted.",
  "pushed": [{ "uuid": "…", "path": "notes/a.md" }],
  "failed": [
    { "path": "notes/b.md", "error": "Failed to push \"notes/b.md\": …" },
    { "path": "notes/c.md", "error": "Server error (HTTP 500): …" }
  ],
  "missing": [{ "path": "typo/*.md" }],
  "unreadable": [{ "path": "notes/locked.md" }],
  "notAttempted": [{ "path": "notes/d.md" }]
}
```

- `dryRun`: `true` means nothing was sent. `pushed` then lists the files that
  would be pushed, without a `uuid`.
- `exitCode`: the process exit code.
- `error`: why the run ended early or had nothing to push, otherwise `null`. A
  run that only had per-file failures or unresolved inputs reports `null`.
- `pushed`: the created records, as `{ uuid, path }`. `path` is the file as
  resolved from your arguments, or `<stdin>`.
- `failed`: files that were not pushed for a reason of their own, or that the
  run ended on, as `{ path, error }`. Some never reached markpost (an unreadable
  file, a refused `MARKPOST_BASE_URL`).
- `missing`: arguments that matched no markdown file, as `{ path }`.
- `unreadable`: paths that exist but could not be read, as `{ path }`.
- `notAttempted`: files never sent because the run ended early, as `{ path }`.

To retry a partial batch, push the `notAttempted` paths again. Check each
`failed` entry first: unless its `error` shows markpost refused the request (an
HTTP 4xx) or it was never sent, look for the record in markpost before pushing
that file again, or you may create a duplicate. A timeout, a server error, a
dropped connection and a bare `Failed to push` can all follow a saved record.

A run killed by a signal (Ctrl-C while a request is in flight, for example)
prints no summary. Ctrl-C during a rate-limit wait does print one.

`push --json` uses the [JSON failure contract](#json-failure-contract) only for
usage mistakes, missing configuration and other failures before the run starts:
those print no summary, and `--json` never prompts. Later failures are reported
in the summary on stdout.

### JSON failure contract

Commands that accept `--json` (`get`, `config get`, `settings get`, `sources list`, `sources test`, `sources pause`, `sources resume`, `sources set-allowed-senders`, `sources clear-allowed-senders`, `tokens list`, `records list`, `records update`, `records delete`, `records requeue`, `records deletions`, `events list`, `events export`, `export`) emit a
single, uniform failure shape so a script can parse **any** failure the same
way. On failure the CLI sets a non-zero exit code and prints one JSON object
to **stderr**:

```json
{ "error": "<code>", "message": "<human-readable explanation>" }
```

`error` is one of a small, stable set of machine-readable codes:

| `error` code      | When it happens                                                                                                                                                                                                                                                       | stdout                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `config_required` | A required value (API token or output directory) is not configured and `--json` mode will not prompt. Also includes a `missing` field naming the config key.                                                                                                          | nothing                                     |
| `usage`           | A bad or missing argument/subcommand, or `--json` passed where it is not supported.                                                                                                                                                                                   | nothing                                     |
| `fetch_failed`    | The requested operation could not be completed (a failed or empty fetch, or an error thrown while carrying it out — e.g. an auth/5xx failure). After an auth failure (HTTP 401/403), `message` ends with a pointer to the invite-only alpha waitlist.                 | nothing                                     |
| `partial_read`    | `records list`/`events list` paginated past the first page and a later page failed non-systemically, truncating the result; or `export`/`events export`'s result was capped at the server-side row limit and/or the server returned malformed rows that were skipped. | the JSON array of pages/rows fetched so far |

`partial_read` is the one exception to "stdout stays the clean `--json | jq`
data channel on failure": the pages already fetched are still valid data, so
they're printed as usual and the truncation is reported only via this object
on stderr and the non-zero exit — a script should check for `partial_read`
specifically (not just any non-zero exit) to know whether it's safe to still
consume stdout.

Any string in `message` that is server-derived is sanitized so it cannot inject
a live terminal escape sequence. During the invite-only alpha, a missing API
token's `config_required` message also ends with the waitlist link; the codes
and the `missing` field are unchanged. Additional fields (such as `missing`) may
appear alongside `error` and `message` depending on the code; consumers should
key off `error` and ignore unknown fields.

`markpost get` with more than one uuid applies this contract per uuid: each
uuid that is fetched and found missing prints its own `fetch_failed` object to
stderr and the exit code is non-zero, while stdout still carries the JSON
array of whichever records were found — a script should check the exit code
rather than assume a valid JSON array on stdout means every requested uuid was
returned. A systemic failure (auth, 5xx) aborts the rest of the batch
entirely, so any uuid after the one that triggered it produces **no**
per-uuid object at all — don't reconcile requested uuids against the count of
stderr objects; reconcile against the exit code and the records actually
returned.

## Pushing notes

What `push` creates depends on where the file is. Symlinks and `..` are resolved
before the comparison with the output directory.

- **Inside the output directory.** The note is already in your vault, so the
  record is created as `synced`, with its path relative to the output directory
  (forward slashes on every platform). The next `sync` neither writes it again
  nor deletes it from the server. Pushing the same path again (or a file that
  `sync` wrote and whose record is still on the server) creates nothing:
  markpost answers `409 Conflict`, `push` reports the note as already pushed or
  synced and exits non-zero (if you never pushed or synced that note, another
  record holds the path: rename the file), and edits to the file are not
  uploaded. Paths are compared ignoring case. Editing the record's title or
  content on the server (the web app or `markpost records update`) queues it as
  `pending` again (a tags-only edit may not), and
  the next `sync` treats your file as an existing one under `conflictStrategy`:
  `suffix` writes a `-2` copy, `overwrite` replaces your file, and `skip` leaves
  it. If markpost cannot store the path (a `.markdown` or other non-`.md`
  extension, or characters such as `?` or `:` in a name), the record is still
  created as `synced`, without a path, `push` warns, and pushing it again
  creates another record.
- **Outside the output directory, or from stdin.** The record is created as
  `pending`, and the next `sync` writes it into the vault.

## Unverified email senders

markpost flags a record created from an inbound email whose sender failed
authentication, so it may not come from who it says it does. `markpost sync`,
`markpost get`, and `markpost records list` (and `records update`, which prints
the updated record the same way) print a warning for a flagged record.
`sync` still writes it to your vault, and deletes or marks it synced, like any
other record, so check the note before you trust it.

With `--json`, `get`, `records list`, and `records update` print no warning: read the
`senderUnverified` field on each record. `sync --json` lists the flagged records
under [`senderUnverified`](#sync-json-summary).

## Sync behavior

`markpost sync` writes your records to `MARKPOST_OUTPUT_DIRECTORY`, honoring your
markpost account settings:

- **`autoSync`** — when on (markpost's default), the sync does not exit after
  one pass: it self-schedules and re-runs every 5 minutes, staying in the
  foreground until you stop it with `Ctrl-C`. When off, `markpost sync` syncs
  once and exits. Pass `--once` to run a single pass and exit whatever the
  setting is (see below). Records already
  written during a session are not re-written on later iterations; a record
  edited on the server after it was synced is not re-fetched until you restart
  the process (the record contract carries no mutation timestamp to detect the
  edit). Each iteration fetches only records still `pending` on the server (with
  `autoDelete` off, written records are marked `synced` so later passes skip
  them), so the per-interval fetch cost tracks your outstanding backlog rather
  than growing with your full history.
  If a later iteration cannot read your settings, syncing continues with the
  last `autoSync`, `conflictStrategy` and `frontmatter` values it read. That
  iteration deletes or marks nothing on the server. If the first read fails,
  `markpost sync` runs once, with `suffix` and frontmatter on, and exits.
- **`autoDelete`** — when on (markpost's default), records written locally are
  deleted from the server after a successful write; when off, they stay on the
  server. If a delete fails, the record is retried on the next `autoSync`
  iteration rather than abandoned.
- **`frontmatter`** — when on (markpost's default), synced files include a YAML
  frontmatter block. When off, records that carry markpost metadata are written
  with just their `# Title` heading and body; records with no metadata (e.g.
  `markpost push` created) are written as bare content either way.
- **`conflictStrategy`** — how same-name files are handled (`suffix`,
  `overwrite`, or `skip`).

**Records edited after a sync.** Editing a synced record's title or content
queues it again. When `sync` had marked it synced (`autoDelete` off), it
rewrites the file it wrote for that record, under every conflict strategy, as
long as you have not changed that file since. It remembers the file in the same
ledger `records deletions` uses (`vault-ledger.json`).

- If you edited the file, your text is kept: `suffix` writes a `-2` copy, `skip`
  leaves the record pending, and `overwrite` also writes a `-2` copy.
- If you deleted or moved the file, or it was written under another output
  directory, the record is written like a new one.
- If the record's `filePath` changed on the server, `sync` writes the new path
  and leaves the old file where it is. The old file is no longer tracked.
- If the ledger cannot be read, `sync` warns and treats `overwrite` as `suffix`
  for that pass.

**One sync at a time.** `markpost sync` (and `--once`) takes a lock file,
`sync.lock`, in the same config directory as your settings (`markpost config
path` shows it). A second sync started while one is running prints "Another
sync is running", exits non-zero, and writes and changes nothing. The lock is
released when the sync exits, fails, or is stopped. If a sync crashed, or the
machine lost power, the next run takes the stale lock over by itself. A lock is
stale when its owning process is gone, or when the owner has not refreshed it
within the last 5 minutes, so a process id that now belongs to some other program
cannot block sync forever. `--dry-run` neither takes the lock nor is blocked by
it. A running sync that finds another process has taken its lock (for example
after the machine slept for longer than 5 minutes) stops before writing anything
more.

**Stopping with Ctrl-C.** `Ctrl-C` (or `SIGTERM`, or closing the terminal) while a pass is running does
not interrupt it halfway: the pass finishes settling the records it has already
written (the delete or mark-synced step, so the next run does not write them
again as `-2` files), starts no new record, and then the process exits instead of
scheduling another pass. A signal that arrives while the CLI is still fetching
stops it before anything is written. Files are written one fetched batch at a
time without pausing, so a batch that has started is written and settled in
full. Press `Ctrl-C` a second time to exit at once; records
written but not yet settled may then be written again by the next run. Between
passes, while `autoSync` is waiting for its next interval, `Ctrl-C` exits
immediately. On Windows, `Ctrl-C` works the same way, but a process stopped any
other way (Task Manager, `taskkill`) gets no chance to clean up; its lock is
taken over by the next run once it is stale.

Run `markpost sync --dry-run` to preview a sync before committing to it: it
fetches your pending records and reports the exact plan — which files would be
written (and whether each is a fresh write, an overwrite, or a skip under your
`conflictStrategy`) and which records would be deleted or marked synced on the
server — without writing any file, creating the output directory, deleting, or
marking anything. A dry run previews once and never self-schedules, even with
`autoSync` on.

Run `markpost sync --once` for scripts and cron: it runs one pass and exits even
when `autoSync` is on, and combines with `--dry-run`. The exit code is `0` when
the pass succeeded and non-zero when it failed (including a partly failed pass,
for example records written but not marked synced), exactly as a single pass
does without the flag. The 5-minute `autoSync` interval is unchanged.

```cron
*/15 * * * * markpost sync --once
```

#### Sync JSON summary

Add `--json` to `markpost sync --once` or `markpost sync --dry-run` for a
machine-readable result. Stdout carries exactly one JSON object on one line;
the spinner, warnings, and progress lines go to stderr. Exit codes do not
change, and output without `--json` is unchanged.

```json
{
  "dryRun": false,
  "pass": 1,
  "exitCode": 1,
  "problems": ["not_settled"],
  "error": null,
  "written": [{ "uuid": "…", "path": "/vault/note.md" }],
  "skipped": [{ "uuid": "…" }],
  "deferred": [{ "uuid": "…", "path": "/vault/other.md" }],
  "failed": [{ "uuid": "…", "error": "EACCES: permission denied" }],
  "deleted": [],
  "markedSynced": [],
  "unsettled": [{ "uuid": "…", "path": "/vault/note.md" }],
  "senderUnverified": [{ "uuid": "…" }]
}
```

- `dryRun`: `true` means the lists are a preview of the plan and nothing was
  written or changed. `written` is what would be written, `deleted` or
  `markedSynced` what would be settled, `failed` the records the real sync
  would refuse, and `unsettled` what would be left pending because your
  settings could not be read.
- `pass`: the pass number within this process, starting at 1.
- `exitCode`: the process exit code as of the end of this pass. With `autoSync`
  repeating, it stays non-zero after a failed pass until the records that pass
  left unsettled are confirmed settled, so read `problems` for what this pass did.
- `written`, `skipped`, `deferred`, `deleted`, `markedSynced`, `unsettled`:
  records as `{ uuid, path }`. `path` is the file written, and is absent where
  there is none (a record skipped by the `skip` strategy; in a dry run a
  skipped record carries the path it would have collided with). `deferred` records
  were written but left on the server on purpose, because the server copy
  changed while your local file has edits.
- `failed`: records that could not be written, as `{ uuid, error }` (a dry run
  adds the offending `path`).
- `unsettled`: records written to disk whose delete or mark-synced step did not
  succeed, so they are still pending on the server. When a delete reports a
  wrong count the server does not say which records survived, so every
  requested record is listed.
- `senderUnverified`: every fetched record flagged for an
  [unverified email sender](#unverified-email-senders), as `{ uuid }`. It is
  listed here whether or not it was written. It also appears in the list for
  its outcome, unless the pass ended before any record was processed (`stopped`
  or `error`). A flag alone is not a problem: it changes neither `problems` nor the
  exit code.
- `error`: the message of an unexpected error that ended the pass, otherwise
  `null`.

`problems` says what went wrong, so a wrapper does not have to read the exit
code alone. It is empty on a clean pass, and may hold several of:

| Problem         | Meaning                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `fetch_failed`  | The records could not be fetched; nothing was synced                                             |
| `partial_read`  | A later page failed to fetch; the records that did arrive were still processed                   |
| `write_failed`  | One or more files could not be written (listed in `failed`); they stay on the server             |
| `write_refused` | Dry run only: records the real sync would refuse for an unsafe path (listed in `failed`)         |
| `not_settled`   | Records were written (in a dry run: would be) but not deleted or marked synced (see `unsettled`) |
| `stopped`       | A stop request (Ctrl-C) arrived before anything was written                                      |
| `error`         | An unexpected error ended the pass (see `error`)                                                 |

With `autoSync` on, `markpost sync --json` (without `--once` or `--dry-run`)
repeats the pass every 5 minutes, and prints one such object per pass, one per
line, so read stdout line by line.

A failure before the sync starts follows the [JSON failure
contract](#json-failure-contract) on stderr and prints nothing to stdout:
`config_required` for a missing token or output directory, `usage` for
unexpected arguments, and `fetch_failed` with `"reason": "sync_lock_held"` (or
`"sync_lock_unavailable"`) when another sync holds the lock or the lock cannot
be taken.

Same-title protection (`conflictStrategy`) only lasts for one process, so
separate `--once` runs do not share it. For cron, prefer `conflictStrategy=suffix`
over `overwrite`, which can replace an earlier record's file with a later record
of the same title. If a run writes a record but fails to delete it or mark it
synced, the next `--once` run does not recognize that file: `suffix` writes a
duplicate and `skip` leaves the record pending. Act on the first non-zero exit.
Runs must not overlap (there is no lock between processes), so keep the cron
interval longer than a pass can take.

These settings live on your markpost account. View or change them from the CLI
with the `settings` command (each `set` field is a `key=value` pair; pass more
than one to change several at once):

```bash
markpost settings get                                        # print current settings
markpost settings set autoDelete=false                       # change one field
markpost settings set autoSync=false conflictStrategy=overwrite  # change several
```

`set` validates every field name and value against markpost's contract before
sending, so a typo'd key or off-contract value fails locally rather than
silently doing nothing.

## Requeuing records

`markpost records requeue <uuid...>` sets records back to `pending`, so the next
`sync` writes them again. Use it to get back a note you lost or deleted locally.
The API token needs the `records:write` scope. Duplicate uuids are collapsed,
and one that is not uuid-shaped stops the command before any request.

Each record is reported by uuid. An unknown uuid fails on its own and the rest
continue; an auth, missing-scope, server, timeout, or network failure, or a
rejected request (400/422), stops the run and reports the remaining uuids as not attempted. A rate limit (HTTP 429)
is waited out and retried up to three times per record before it stops the run
the same way. Any failure exits non-zero. `--json` prints `{ "requeued", "requested" }`; on failure it emits the
standard failure object with `requeued`, `requested`, and `failed` (a list of
`{ "uuid", "reason" }`) added.

What the next `sync` does with a file that still exists locally:

- **Written by `sync` and unchanged since:** the same file is reused (rewritten
  only if the record changed), with no duplicate.
- **Edited since `sync` wrote it:** your text is kept. `suffix` and `overwrite`
  write a `-2` copy, and `skip` leaves the record pending.
- **No record of it in the written-files ledger** (for example a note created by
  `markpost push` from inside the output directory, or synced on another
  machine): your `conflictStrategy` applies as for any same-named file.
  `suffix` writes a `-2` copy, `skip` leaves the record pending, and
  `overwrite` **replaces the file**.

If `autoDelete` is on, `sync` deletes the record from the server after writing
it.

## Pruning deleted records

`markpost records deletions` reads markpost's deletion feed (`GET /api/records/deletions`) so notes deleted on the server do not stay in your vault forever.

- **Dry run by default.** It lists what it would remove; nothing changes until you pass `--apply`.
- **Only files this CLI wrote.** When `sync` marks a record synced (autoDelete off) it remembers the vault file in a local ledger (`vault-ledger.json`, next to the config file). Only those files are ever candidates; the path in the server's tombstone is ignored. Records the CLI deleted itself (autoDelete on) also produce tombstones, but they are never in the ledger, so their files are never pruned. `records delete` also drops a record from the ledger, so deleting by hand never leads to pruning. Files you edited after the sync, symlinks, and anything outside the output directory are left alone and reported. The ledger starts empty, so only notes synced by a version with this feature are tracked.
- **Changed output directory.** Each ledger entry also stores the real path of the output directory it was written under (symlinks resolved). If you have since pointed the CLI at another directory, those files are reported as `elsewhere` with the old directory named: nothing is touched in either vault, and the entry stays in the ledger. Switch the output directory back and re-run with `--apply --since <time>` (the sync point has already moved past the deletion) to prune them. This only works while markpost still lists the deletion (30 days); after that the entry stays until you remove it by hand from `vault-ledger.json`. The command also refuses to run when the output directory does not exist, instead of creating it empty. A stored root that cannot be reached right now (an unmounted drive) counts as a mismatch, never as "already gone". The one blind spot is a drive whose empty mount-point folder stays behind when unmounted: that looks like an empty vault. Entries written before the directory was recorded have no root: if their file is found they behave as before, and if it is not found they are reported as `unlocated` and kept. `--apply --forget-unlocated` (with `--since <time>` reaching back to the deletion) drops those entries once you know the files are gone. If you moved or renamed the vault, so the old directory no longer exists, its entries stay `elsewhere` and the command prints the exact `--adopt-root` re-run to use (see the next point).
- **Moved or renamed vault.** `--adopt-root <old-path>` treats the ledger entries recorded under `<old-path>` as part of the current output directory. It is refused when `<old-path>` still exists on disk (it may be a vault in use), when it is the current output directory, or when no ledger entry was recorded under it; nothing is changed in those cases. The path is compared after expanding a leading `~`, `$HOME` or `${HOME}` and ignoring a trailing slash (and, on Windows, letter case and the separator style). Without `--apply` it only reports; with `--apply` it prunes using the same content check as any other entry, so a file you edited is kept, and saves the adopted entries under the current output directory, so the flag is needed only once. A moved vault is still limited by the 30-day retention window, so re-run with `--apply --since <time>` reaching back to the deletion.
- **Partial failures.** If a file cannot be removed, the command still prints every file's outcome (removed, already gone, kept because you edited it, kept because it is not a plain file in the vault, or could not be removed with the reason), counts only real removals in "Removed N file(s)", and exits non-zero. Under `--json` the same document is printed to stdout with a `reason` on each failed file. The file stays in the ledger and the starting point does not move, so the next run tries it again (with an explicit `--since`, re-run with the same `--since`).
- **Retention window.** markpost keeps deletions for 30 days. The command pages through the whole feed (or fails without changing anything) and starts from the time the last `--apply` finished. If there is no such time and no `--since`, or it is older than 30 days, markpost reports the feed as incomplete and the command warns that notes deleted earlier may still be in your vault. The first `--apply` after this warning still records a starting point, so the next run is complete.

## Configuration

The CLI stores your API token and output directory in a `conf` file on disk.
On first run it prompts for anything missing. Use the `config` command to
inspect or change those values afterwards without hand-editing the file:

```bash
markpost config get                      # show all stored config
markpost config get apiToken             # show one value
markpost config set apiToken             # prompt for the API token (masked input)
pbpaste | markpost config set apiToken - # read the API token from stdin
markpost config set apiToken <token>     # pass the token as an argument (lands in shell history)
markpost config set outputDirectory '~/notes'  # quote it: a leading ~, $HOME, or ${HOME} is expanded when writing
markpost config path                     # print the config file location
```

The stored API token is a secret, so `config get` never prints it in full: it
shows only the first and last four characters (e.g. `sk_a****wxyz`), and fully
masks tokens too short to redact safely. The output directory is a plain path
and shown in full.

To keep the token out of your shell history and the process list, don't pass it
as an argument. Either leave the value out on a terminal (`markpost config set
apiToken` prompts with masked input), or pipe it in with `-` (`pbpaste |
markpost config set apiToken -`; the trailing newline is trimmed and empty
input, or input with spaces, extra lines, or control characters, is an
error). With the value left out and no interactive terminal (stdin or stdout
piped), the command fails with a usage error. The token is never echoed back in full.

Passing the token as an argument puts it in your shell history. A leading
space (with `HISTCONTROL=ignorespace`, or `setopt HIST_IGNORE_SPACE` in zsh)
keeps it out, or set `MARKPOST_API_TOKEN` in the environment instead.

## Development

### Prerequisites

- Node.js
- npm

### Setup

```bash
git clone https://github.com/neonpixels-studio/markpost-cli.git
cd markpost-cli
npm install
```

### Shared tooling config

Prettier, TypeScript, ESLint, Vitest, and fallow configuration comes from the shared `@neon-pixels/prettier-config`, `@neon-pixels/tsconfig` (`node`), `@neon-pixels/eslint-config` (`node`), `@neon-pixels/vitest-preset` (`node`), and `@neon-pixels/fallow-config` packages. The local config files keep only what is specific to this repo (the `apiFetch` and `checkConfig` lint rules, the `#src` alias, ignore lists, and the build layout).

### Environment Variables

Create a `.envrc` in the repo root (it's gitignored) that exports the variables below. If you use [direnv](https://direnv.net/), run `direnv allow` to load them automatically.

| Variable                    | Description                                                                                                                                                                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MARKPOST_API_TOKEN`        | API token for markpost.io                                                                                                                                                                                                                                       |
| `MARKPOST_BASE_URL`         | Base URL of the sync API. Must be `https://`; plain `http://` is accepted only for `localhost`, `127.0.0.1`, or `[::1]` (e.g. `http://localhost:8888` for local dev). Anything else, or an unparseable value, is refused before the token is sent               |
| `MARKPOST_OUTPUT_DIRECTORY` | Path to the directory where synced files are written; a leading `~`, `$HOME`, or `${HOME}` is expanded to your home directory. A relative path is resolved against the current working directory, so prefer an absolute path or a `~` prefix for scheduled runs |
| `API_TOKEN`                 | Deprecated fallback for `MARKPOST_API_TOKEN`, used only when that is unset. Prints a warning on stderr                                                                                                                                                          |
| `BASE_URL`                  | Deprecated fallback for `MARKPOST_BASE_URL`, used only when that is unset. Prints a warning on stderr. Other tools often export this name, which is why it was renamed                                                                                          |
| `OUTPUT_DIRECTORY`          | Deprecated fallback for `MARKPOST_OUTPUT_DIRECTORY`, used only when that is unset. Prints a warning on stderr                                                                                                                                                   |

`markpost doctor` reports which variable supplied each value.

### Scripts

| Command                               | Description                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| `npm run build`                       | Compile TypeScript to `dist/`                                                 |
| `npm run watch`                       | Watch and recompile on changes                                                |
| `npm test`                            | Run tests with Vitest                                                         |
| `npm run test:ci`                     | Run tests once (CI mode)                                                      |
| `npm run test:ui`                     | Run tests with Vitest UI                                                      |
| `npm run lint`                        | Check formatting and linting                                                  |
| `npm run lint:fix`                    | Auto-fix formatting and linting issues                                        |
| `npm run sync:contract`               | Refresh the vendored markpost API contract (see below)                        |
| `npm run sync:markdown-serialization` | Refresh the vendored markpost serialization slice (see below)                 |
| `npm run sync:source-endpoints`       | Refresh the vendored markpost ingest-endpoint constants (see below)           |
| `npm run sync:source-contract`        | Refresh the vendored markpost source-type/webhook-secret contract (see below) |
| `npm run sync:settings-contract`      | Refresh the vendored markpost settings contract (see below)                   |
| `npm run sync:scopes-contract`        | Refresh the vendored markpost token scope allowlist (see below)               |

### Contract sync

The CLI talks to the markpost server's API, so its
request/response types need to match markpost's real contract exactly — a
structural mismatch here previously caused real pagination and
error-swallowing bugs. Instead of hand-mirroring markpost's types (which drift
silently), `src/types/vendor/markpost-api.types.ts` is a vendored, verbatim
copy of markpost's `server/types/api.types.ts`, and `src/types/api.types.ts`
re-exports the generic envelope types (`ApiError`, `ApiRequest`,
`ApiResourceObject`, `ApiResponse`) from it. The markpost server repo is
private, so every `sync:*` script requires access to it.

- **Refreshing it:** run `npm run sync:contract` (optionally
  `-- --from <path-to-a-local-markpost-checkout>`; without `--from` it
  clones markpost fresh, full history and blobless). This is a **human-run** step, not part of
  CI — it needs network access (or a local checkout) to fetch the current
  contract, and a test that depends on network access would be flaky and fail
  offline. Review the resulting diff, run `npm run build` and `npm test`, then
  commit it like any other change.
- **Catching drift:** `tests/types/contract-drift.test.ts` runs on every
  `npm test` / `npm run test:ci` and fails if either (a) the committed vendored
  file stops exporting the type names the CLI depends on, or (b) the CLI's own
  `src/` no longer compiles against it (it recompiles the real project with
  the TypeScript compiler API, using `tsconfig.json` directly — not a
  hand-written stand-in). No network access, no CI workflow changes needed.
- **Wiring into CI:** this is already covered by the existing `npm test` /
  `npm run test:ci` invocation in your CI workflow — no new step is required.
  If you want an explicit, separate CI signal for contract drift specifically
  (e.g. to label it distinctly in the checks UI), add:
  ```yaml
  - name: Check markpost contract drift
    run: npx vitest run tests/types/contract-drift.test.ts
  ```
  after your existing install step.
- **What this does _not_ do:** it does not detect when markpost's _real_
  upstream contract has changed and the vendored copy has fallen behind — that
  would require network access at test time (flaky, and fails offline CI).
  Re-run `npm run sync:contract` periodically or whenever a markpost API
  change is suspected.

### Markdown serialization sync

The CLI writes synced records to disk as markdown, and those files must be
**byte-identical** to what markpost itself would write — otherwise a `markpost
push` re-wraps or corrupts them. markpost's `server/utils/markdown.ts` is the
source of truth for that format (`quoteYamlScalar`, `serializeTagsLine`,
`serializeFrontmatter`, `assembleMarkdownDocument`); `src/libs/frontmatter.ts`
hand-mirrors it. That mirror used to have zero automated guard — a change to
markpost's quoting or block layout would silently corrupt synced files with no
test failing. This closes that gap the same way the contract sync does.

- **Refreshing it:** run `npm run sync:markdown-serialization` (optionally
  `-- --from <path-to-a-local-markpost-checkout>`; without `--from` it
  clones markpost fresh, full history and blobless). Like the contract sync this is a
  **human-run** step, not part of CI — it needs network access (or a local
  checkout). It extracts just the serialization slice of `markdown.ts` (the
  four functions above plus the two types they use, leaving the
  turndown-dependent server code behind) and writes it verbatim to
  `tests/libs/vendor/markpost-markdown-serialization.generated.ts`, alongside a
  manifest recording the exact source commit. The file lives under `tests/` so
  it never ships in the published `dist/`. Review the diff, run `npm test`,
  then commit.
- **Catching drift:** `tests/libs/frontmatter-drift.test.ts` runs on every
  `npm test` / `npm run test:ci`. It executes markpost's _real_ (vendored)
  serialization functions and the CLI's mirrored ones over a shared battery of
  inputs — plain values, empty and multi-tag lists, every YAML metacharacter,
  whitespace, and escape sequences — and fails if any input serializes
  differently. No network access needed. When markpost's serialization
  changes, re-run the sync: the vendored slice updates, and if the CLI mirror
  has not been updated to match, this test goes red.
- **What this does _not_ do:** it does not detect when markpost's upstream
  serialization has changed and the vendored slice has fallen behind — that
  would require network access at test time. Re-run
  `npm run sync:markdown-serialization` whenever a markpost markdown change is
  suspected.

### Scopes contract sync

`tokens create|update --scopes` validates against markpost's token scope
allowlist (`SCOPES` in `shared/utils/scopes.ts`). `npm run sync:scopes-contract`
(optionally `-- --from <path-to-a-local-markpost-checkout>`) extracts the scope
names into `src/types/vendor/markpost-scopes.generated.ts` (plus a manifest
with the source commit). Unlike the other vendored contracts it lives under
`src/`, because the CLI needs it at runtime. Human-run, not part of CI; re-run
it when markpost adds or renames a scope, review the diff, run `npm test`,
then commit.

### Source endpoint sync

`src/commands/sources.ts` hand-copies two constants from markpost's
`app/composables/useSources.ts` — `WEBHOOK_INGEST_BASE` (the webhook ingest
base URL) and `EMAIL_DOMAIN` (the email-forwarding domain). These are the
exact endpoint URLs a user configures their provider or email forwarder
against, so a silent drift here means the CLI prints a dead URL with nothing
failing to catch it. This closes that gap the same way the contract and
markdown serialization syncs do.

- **Refreshing it:** run `npm run sync:source-endpoints` (optionally
  `-- --from <path-to-a-local-markpost-checkout>`; without `--from` it
  clones markpost fresh, full history and blobless). Like the other syncs this is a **human-run**
  step, not part of CI — it needs network access (or a local checkout). It
  extracts the two constants' string values from `useSources.ts` and writes them to
  `tests/libs/vendor/markpost-source-endpoints.generated.ts`, alongside a
  manifest recording the exact source commit. The file lives under `tests/` so
  it never ships in the published `dist/`. Review the diff, run `npm test`,
  then commit.
- **Catching drift:** `tests/libs/source-endpoints-drift.test.ts` runs on
  every `npm test` / `npm run test:ci` and fails if the CLI's
  `WEBHOOK_INGEST_BASE` or `EMAIL_DOMAIN` stop matching the vendored copy
  byte-for-byte. No network access needed. When markpost's endpoints change,
  re-run the sync: the vendored constants update, and if the CLI mirror has
  not been updated to match, this test goes red.
- **What this does _not_ do:** it does not detect when markpost's upstream
  endpoints have changed and the vendored copy has fallen behind — that would
  require network access at test time. Re-run `npm run sync:source-endpoints`
  periodically or whenever a markpost ingest-endpoint change is suspected. It
  also only guards the two constants themselves, not how the CLI assembles a
  URL from them (`buildEndpointUrl` in `src/commands/sources.ts`) — if
  markpost changes the shape it builds around `WEBHOOK_INGEST_BASE` /
  `EMAIL_DOMAIN` (e.g. an added path segment) without changing the constants,
  this guard won't catch it.

### Source and settings contract sync

`src/types/sources.types.ts` (`SOURCE_TYPES`, `MANUAL_SECRET_PROVIDERS`,
`SECRET_BACKED_PROVIDERS`, `ROTATABLE_PROVIDERS`) and
`src/types/settings.types.ts` (`CONFLICT_STRATEGIES`,
`DEFAULT_CONFLICT_STRATEGY`, `DEFAULT_AUTO_DELETE`, `DEFAULT_AUTO_SYNC`,
`DEFAULT_FRONTMATTER_ENABLED`) hand-mirror markpost's real source-type,
webhook-secret, and settings contracts. Until now those two files had no
vendored copy and no drift test — just a test that hardcoded today's values,
which is exactly what let `sources.types.ts` list a source type (`rss`) that
markpost had already dropped (markpost#116, issue #78): the hardcoded
expectation drifted right alongside the mirror instead of catching it. This
closes that gap the same way `sync:contract` and
`sync:markdown-serialization` do.

- **Refreshing it:** run `npm run sync:source-contract` and
  `npm run sync:settings-contract` (each optionally takes
  `-- --from <path-to-a-local-markpost-checkout>`; without `--from` they
  clone markpost fresh — full history, blobless (`--filter=blob:none`), not
  a shallow `--depth 1` clone, since per-path commit history needs the real
  log). Like the other syncs these are **human-run** steps, not part of CI —
  they need network access (or a local checkout). A `--from` checkout that
  turns out to be shallow is rejected with a clear error rather than silently
  recording the wrong commit for every vendored file.
  - `sync:source-contract` vendors markpost's `shared/utils/sourceTypes.ts`
    and `shared/utils/webhookSecrets.ts` verbatim (both are self-contained,
    with no imports) into `tests/types/vendor/markpost-source-types.generated.ts`
    and `tests/types/vendor/markpost-webhook-secrets.generated.ts`.
  - `sync:settings-contract` extracts just `CONFLICT_STRATEGIES` from
    markpost's `server/utils/response.ts` and just the `autoSync` /
    `autoDelete` / `frontmatter` / `conflictStrategy` column defaults from the
    `userSettings` table in `server/db/schema.ts` (the rest of both files is
    irrelevant to the CLI) into
    `tests/types/vendor/markpost-settings-contract.generated.ts`.

  Both write a manifest recording the exact source commit(s) they synced
  from. Review the diff, run `npm test`, then commit.

- **Catching drift:** `tests/types/sources.types.test.ts` and
  `tests/types/settings.types.test.ts` run on every `npm test` /
  `npm run test:ci` and compare the CLI's mirrored constants against the
  vendored copies, failing the moment they diverge. No network access needed.
- **What this does _not_ do:** like the other syncs, it does not detect when
  markpost's upstream contract has changed and the vendored copy has fallen
  behind — that would require network access at test time. Re-run both sync
  scripts periodically or whenever a markpost source/webhook/settings change
  is suspected.

## Releasing

Releases are driven by [Changesets](https://github.com/changesets/changesets)
and [`.github/workflows/release.yml`](.github/workflows/release.yml), which runs
on every push to `main` and does one of two things:

- **Changesets are pending:** it opens or updates a pull request titled
  "Version Packages" that bumps `version` in `package.json` and adds the
  pending changesets to `CHANGELOG.md`. It also starts CI on that branch,
  because a pull request opened by the workflow doesn't trigger CI by itself.
- **That pull request was merged:** `package.json` holds a version with no
  `v<version>` tag yet, so the workflow runs lint, typecheck, `test:ci` and the
  packed-artifact smoke test ([`scripts/smoke-test-pack.sh`](scripts/smoke-test-pack.sh)),
  then `npm stage publish --provenance`, which attaches a signed supply-chain
  attestation to the package. It then creates the `v<version>` tag and a GitHub
  release with that version's changelog. The release is only **staged**:
  nothing reaches npm until a maintainer approves it with 2FA (step 3 below).

[`scripts/release-mode.mjs`](scripts/release-mode.mjs) makes that choice. The
git tag, not npm, marks a version as released, because a staged version isn't
on npm until it's approved.

The npm dist-tag comes from the version, never from `publishConfig`:

| `package.json` version | npm dist-tag | Installed by                |
| ---------------------- | ------------ | --------------------------- |
| `1.2.3`                | `latest`     | `npm i @markpost/cli`       |
| `0.1.0-alpha.0`        | `alpha`      | `npm i @markpost/cli@alpha` |
| `2.0.0-rc.1`           | `rc`         | `npm i @markpost/cli@rc`    |

The repository is in Changesets prerelease mode (`.changeset/pre.json`), so
every release is the next `alpha` (`0.1.0-alpha.2`, `0.1.0-alpha.3`, ...). To
leave the alpha, run `npx changeset pre exit` in a pull request; the next
Version Packages pull request then releases a plain `X.Y.Z` to `latest`.

To cut a release:

1. **Add a changeset** to any pull request that changes what users get: run
   `npm run changeset`, choose `patch` for fixes and `minor` for everything
   else (breaking changes included, while below 1.0), and write a one-line
   summary for users. Commit the file it creates in `.changeset/`. Changes to
   tests, docs or CI need none.
2. **Merge to `main`.** The Version Packages pull request opens or updates.
3. **Merge Version Packages.** The workflow stages the release, then tags it.
   Approve it: `npm stage list @markpost/cli` to find its stage id, then
   `npm stage approve <stage-id>` (prompts for 2FA). To discard it instead,
   run `npm stage reject <stage-id>`, then delete the tag and GitHub release
   (`gh release delete v<version> --cleanup-tag`).

Never bump `version`, run `changeset version`, or push `v*` tags by hand. If
the publish job fails before tagging, re-run the failed workflow; the next
push to `main` also retries it.

### One-time repository setup

In **Settings > Actions > General > Workflow permissions**, enable **Allow
GitHub Actions to create and approve pull requests**, or the Version Packages
pull request can't be opened.

### One-time npm setup (trusted publishing, no token)

The publish job authenticates with GitHub OIDC (`id-token: write`), so no
`NPM_TOKEN` secret is stored. A maintainer must configure this once:

1. Make sure `@markpost/cli` exists on npm. npm only lets you attach a trusted
   publisher to an existing package, so if it has never been published, do the
   very first publish by hand from a clean checkout of `main`, passing the
   dist-tag explicitly (`npm publish --access public --tag alpha` for an alpha
   version). Then push its `v<version>` tag so the workflow treats that
   version as released.
2. On npmjs.com open the package, then **Settings > Trusted Publisher > GitHub
   Actions** and enter: organization `neonpixels-studio`, repository
   `markpost-cli`, workflow filename `release.yml`, environment blank. Under
   **Allowed actions** leave **Allow npm publish** and **Allow npm dist-tag**
   unchecked, so the workflow can only stage releases.
3. Optionally set **Publishing access** to "Require two-factor authentication
   and disallow tokens" so only the workflow can publish.

Trusted publishing and `npm stage` need a recent npm; the npm bundled with the
Node version pinned in `.nvmrc` (11.20.0) supports both.

## Security scanning

This repo runs a deterministic security-scanner layer in two places: a local
pre-commit hook and GitHub Actions CI.

### Secret detection (gitleaks)

[gitleaks](https://github.com/gitleaks/gitleaks) scans for committed secrets.
The ruleset lives in [`.gitleaks.toml`](.gitleaks.toml): it extends the gitleaks
default rules and adds custom rules for Clerk secret keys (`sk_live_` /
`sk_test_`) and Postgres connection strings that embed credentials. Example
files, fixture directories, and test/spec files are allowlisted; the vendored
contract files under `tests/*/vendor/` stay scanned.

`.gitleaks.toml`, `.github/dependabot.yml`, `.nvmrc`, the `.husky/` hooks, and
`engines.node` in `package.json` are managed by `np-sync-templates` from
`@neon-pixels/scripts`. Edit them only inside the `# np-sync:begin` /
`# np-sync:end` sections (for example `repo-allowlists` in `.gitleaks.toml`);
everything else is overwritten on the next sync, and CI runs
`npx np-sync-templates --stack node --check` so drift fails the build.

- **Locally**, the [`.husky/pre-commit`](.husky/pre-commit) hook runs
  `gitleaks git --staged` and blocks the commit on any finding. Install
  gitleaks to enable it (`brew install gitleaks`, or see the
  [install docs](https://github.com/gitleaks/gitleaks#installing)). If gitleaks
  is not installed the hook prints a warning and continues — CI still enforces the
  scan, so nothing slips through.
- **In CI**, the `gitleaks` job in
  [`.github/workflows/security.yml`](.github/workflows/security.yml) calls the
  reusable `gitleaks.yml` workflow from `neonpixels-studio/packages`. It installs
  a pinned gitleaks release with a checksum check and scans the pull-request
  commit range on PRs and the full history on push to `main`. Any finding fails
  the build.

### Dependency scanning

The `dependency-audit` job in the same workflow calls the reusable
`dependency-audit.yml` workflow with `package-manager: npm` and
`include-dev: true`, so every dependency is audited (build and test tooling runs
in CI and on developer machines). It runs `np-audit-gate` from
`@neon-pixels/scripts`. Moderate and low advisories are counted in the step
summary; the build fails only on **high** or **critical** severity that is not
on the allowlist. [`.github/dependabot.yml`](.github/dependabot.yml) opens
weekly dependency-update PRs, grouping minor and patch bumps into a single PR.

[`audit-allowlist.json`](audit-allowlist.json) is a JSON array of accepted
advisories. Each entry has an `id` (the GHSA id), a `package`, a `reason`, and an
`expires` date (`YYYY-MM-DD`). On that date the entry fails the gate until
someone re-reviews it. Only advisories with no upstream fix belong there, and
the gate reports an entry that no longer matches anything as stale so it can be
removed. An entry covers its advisory in that package wherever it is installed,
so re-review it if the package ever becomes reachable from runtime dependencies
(`npm ls <package> --omit=dev` must stay empty).

### Pinning

The reusable workflows are referenced by one full commit SHA of
`neonpixels-studio/packages`, and every `scripts-version` input must equal the
installed `@neon-pixels/scripts` version (`tests/workflows/dependency-audit.test.ts`
fails when they drift, since Dependabot bumps only the dev dependency). The `ci`
job runs `npx np-check-action-pinning`, which requires every action reference in
`.github/workflows/` to be pinned to a full commit SHA with a version comment.
