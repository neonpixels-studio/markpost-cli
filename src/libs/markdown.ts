import {
  writeFileSync,
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
} from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import slugify from "@sindresorhus/slugify";
import { readEnvSetting } from "#src/libs/env.js";
import { config } from "#src/libs/config.js";
import { warnMessage } from "#src/libs/errors.js";
import { expandHomeDirectory } from "#src/libs/paths.js";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import { buildRecordDocument, parseNoteText } from "#src/libs/frontmatter.js";
import {
  assertSafeServerFilePath,
  FilePathViolationError,
  filePathViolation,
  isLegacyLocalFilePath,
  resolveWithinVault,
  toSlashRelativePath,
} from "#src/libs/filePathSafety.js";
import type { LedgerEntry } from "#src/libs/vault-ledger.js";
import { isSameVaultRoot } from "#src/libs/vault-root.js";
import { Record } from "#src/types/records.types.js";
import {
  ConflictStrategy,
  DEFAULT_CONFLICT_STRATEGY,
} from "#src/types/settings.types.js";

const MARKDOWN_EXTENSION = ".md";
// Shown in a refused dry-run entry when the server sent no file path.
const NO_SERVER_FILE_PATH = "(none)";
const FIRST_COLLISION_SUFFIX = 2;
// Give up rather than loop forever if a directory somehow has this many
// same-slug files already; something else is wrong at that point. Exported
// so tests can assert against it instead of duplicating the literal.
export const MAX_COLLISION_SUFFIX = 1000;
// Last-resort filename stem when both the title and its fallback (the
// record's uuid) slugify to nothing at all.
const UNTITLED_SLUG = "untitled";
// node:fs exclusive-write flag: fail instead of silently overwriting when
// the target path already exists.
const EXCLUSIVE_WRITE_FLAG = "wx";
const FILE_ALREADY_EXISTS_ERROR_CODE = "EEXIST";
// Any collision-resistant digest works here — the hash is only compared against
// another hash of the CLI's own output, never used as a security boundary.
const CONTENT_HASH_ALGORITHM = "sha256";

// Identity of the exact file writeMarkdown put on disk, so a later pass can tell
// "still my file" from "a different regular file dropped at this path between
// passes". `deviceId` + `inode` is the OS's own identity for a file (what
// hardlink detection and `find -samefile` compare): a replacement (delete +
// recreate, move-over, or an editor's atomic temp-then-rename save) usually lands
// a new inode at the same path, and `deviceId` disambiguates inode numbers that
// are only unique within a single filesystem (a vault on an external/network
// mount). Stored as `bigint` (via lstat's `bigint: true`) so a 64-bit inode or
// device id — Btrfs, Windows file indexes, some network filesystems — can't lose
// its low bits rounding through a JS double and false-match a different file.
// Deliberately NOT mtime or birthtime: mtime changes on every in-place vault edit
// (which must NOT count as a different file — that edit is a first-class case,
// kept via the content-hash check), and birthtime is unreliable cross-platform
// (libuv aliases it to ctime on Linux without statx, which also moves on edits).
// inode is stable across in-place edits on every platform (issue #124).
export type FileIdentity = {
  deviceId: bigint;
  inode: bigint;
};

// The per-uuid bookkeeping writeMarkdown carries across autoSync passes: the
// file a record landed on, a hash of the exact document written there, and the
// identity (device + inode) of that on-disk file. Path, hash, and identity are
// written, forgotten, and evicted as a unit, so they live in one record rather
// than parallel maps that could drift out of sync. The hash is the baseline for
// the reuse-refresh check (see reuseWrittenFile): on a later pass it tells "the
// server content changed" (the freshly rendered document no longer hashes to
// this) apart from "the user edited the file in the vault" (the on-disk bytes no
// longer hash to this). The identity is the reuse-eligibility check: it rejects
// settling a record against an unrelated file that replaced its own file at the
// same path (see resolveReusableWrittenState). `identity` is optional: a rare
// post-write stat failure leaves it unverified, and the reuse check degrades to
// the plain existing-regular-file test rather than dropping tracking (which would
// spawn a suffixed duplicate next pass).
export type WrittenRecordState = {
  path: string;
  // The resolved output directory the file was written under.
  outputDirectory: string;
  contentHash: string;
  identity?: FileIdentity;
  // Set for a record the ledger says this vault already holds: a user's edit to
  // its file is then kept under every conflict strategy, `overwrite` included.
  keepsLocalEdits?: boolean;
};

// The file an earlier run left in this vault for a record, per the ledger.
// `isUntouched` says whether it still holds the exact bytes the CLI wrote.
type HeldFile = {
  path: string;
  contentHash: string;
  identity: FileIdentity;
  isUntouched: boolean;
};

// Hash of the exact bytes writeMarkdown put on disk, used only to compare one
// piece of the CLI's own output against another (baseline vs. re-render, or
// baseline vs. on-disk). Not a security check.
export const hashContent = (content: string): string => {
  return createHash(CONTENT_HASH_ALGORITHM).update(content).digest("hex");
};

// The configured output directory can carry a leading `~`/`$HOME` that no shell
// expanded (a quoted `config set` value, or the interactive prompt), which
// existsSync/mkdirSync/resolve would otherwise treat as a literal folder in the
// cwd. Expand it here — the one read seam both ensureOutputDirectory and
// requireOutputDirectory go through — so every writer sees the real path.
export const getOutputDirectory = () => {
  const configured =
    readEnvSetting("outputDirectory")?.value ??
    (config.get("outputDirectory") as string);

  if (!configured) {
    return configured;
  }

  return expandHomeDirectory(configured, homedir);
};

// Slugify the title so it is always a single, safe path segment. Falls back
// to the record's uuid when the title has no sluggable characters at all
// (e.g. symbols-only, or non-Latin text the slugifier can't transliterate),
// so distinct empty-slug records stay traceable to their source record
// instead of all collapsing into the same bucket. The fallback is slugified
// too: it is API-controlled data, not a value we can trust to already be a
// safe path segment.
const slugifyTitle = (title: string, fallbackSlug: string): string => {
  return slugify(title) || slugify(fallbackSlug) || UNTITLED_SLUG;
};

// Resolve `fileName` against `outputDirectory` and verify the result is
// still inside it (lexically and through symlinks, see resolveWithinVault).
// Slugifying the title already strips path separators and `..` segments, but
// this is a second, independent guard against writing outside outputDirectory
// rather than trusting slugification alone.
const resolveWithinOutputDirectory = (
  outputDirectory: string,
  fileName: string,
): string => {
  return resolveWithinVault(outputDirectory, fileName);
};

// The base relative path a record lands on when no collision pushes it to a
// suffix — the target `overwrite`/`skip` always aim at, and the identity used
// for path ownership (see writeMarkdown). `relativePath` is a vault-relative
// path that already includes its folder and `.md` extension (either the
// server's `record.filePath` or the `<slug>.md` fallback), so this is just the
// containment guard applied to it.
const resolveBasePath = (
  outputDirectory: string,
  relativePath: string,
): string => {
  return resolveWithinOutputDirectory(outputDirectory, relativePath);
};

// A legacy absolute path that lies inside the output directory (the old CLI
// reported where it wrote the file) keeps its folder, so the record lands back
// where it was instead of duplicating at the vault root. The recovered value
// still has to pass the normal safety rules; anything else yields null.
const relativePathInsideVault = (
  legacyPath: string,
  outputDirectory: string,
): string | null => {
  if (!isAbsolute(legacyPath)) {
    return null;
  }

  const recovered = toSlashRelativePath(resolve(outputDirectory), legacyPath);

  return filePathViolation(recovered) === null ? recovered : null;
};

// Decide the vault-relative path a record's document is written to. Honor the
// server's `record.filePath` when present, throwing a FilePathViolationError if
// it is not a safe relative markdown path (see filePathSafety.ts) so the record
// is reported as failed and left on the server rather than written somewhere
// unintended. A missing path, or a stale legacy one (empty or absolute, see
// isLegacyLocalFilePath), keeps its folder when it points inside this output
// directory and otherwise falls back to `<slug>.md` at the output root.
const resolveWriteRelativePath = (
  filePath: string | null | undefined,
  slug: string,
  outputDirectory: string,
): string => {
  if (filePath === null || filePath === undefined) {
    return `${slug}${MARKDOWN_EXTENSION}`;
  }

  if (isLegacyLocalFilePath(filePath)) {
    return (
      relativePathInsideVault(filePath, outputDirectory) ??
      `${slug}${MARKDOWN_EXTENSION}`
    );
  }

  assertSafeServerFilePath(filePath);

  return filePath;
};

// A legacy path is replaced, not refused: say so, since the new relative path
// reported on mark-synced overwrites the stale value stored on the server.
const warnIfLegacyFilePath = (record: Record, writtenPath: string): void => {
  if (
    typeof record.filePath !== "string" ||
    !isLegacyLocalFilePath(record.filePath)
  ) {
    return;
  }

  warnMessage(
    sanitizeForTerminal(
      `${record.title} (${record.uuid}) has a legacy server file path ${JSON.stringify(record.filePath)}; wrote ${toVaultRelativePath(writtenPath)} instead and will update the stored path.`,
    ),
  );
};

// Insert a collision suffix before the final segment's extension, keeping the
// folder intact: `99-incoming/hello.md` + 2 -> `99-incoming/hello-2.md`.
const collisionCandidate = (relativePath: string, suffix: number): string => {
  const extension = extname(relativePath);
  const stem = relativePath.slice(0, relativePath.length - extension.length);

  return `${stem}-${suffix}${extension}`;
};

// Create the parent directory of a target path when it isn't the output root
// itself (which ensureOutputDirectory already created). Lets a record whose
// `record.filePath` names a subfolder (e.g. `99-incoming/...`) land there,
// creating `99-incoming/` on demand. `recursive` so a nested folder is made in
// one call and an already-present directory is a no-op.
const ensureParentDirectory = (
  outputDirectory: string,
  targetPath: string,
): void => {
  const parentDirectory = dirname(targetPath);

  if (resolve(parentDirectory) === resolve(outputDirectory)) {
    return;
  }

  mkdirSync(parentDirectory, { recursive: true });
};

// Case-folded key for the in-memory collision maps (seenSlugs / preview
// plannedPaths). markpost compares paths case-insensitively (macOS/Windows
// filesystems), so the CLI's own ownership/collision checks fold case to stay
// consistent — two paths differing only in case are the same target.
const pathKey = (path: string): string => path.toLowerCase();

// The path the CLI wrote, expressed relative to the output directory with `/`
// separators (even on Windows), for sending back to markpost on mark-synced.
// Sending this instead of the absolute local path keeps the user's home
// directory out of the stored value AND lets it round-trip: markpost stores it
// and hands it back as `record.filePath` when the record is re-queued, so the
// next sync writes to the same place (see src/libs/records.ts
// buildBulkRecordPayload). `absolutePath` is a path writeMarkdown returned, so
// it already resolves under the output directory.
export const toVaultRelativePath = (absolutePath: string): string => {
  const outputDirectory = resolve(getOutputDirectory());

  return toSlashRelativePath(outputDirectory, absolutePath);
};

const isFileAlreadyExistsError = (error: unknown): boolean => {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === FILE_ALREADY_EXISTS_ERROR_CODE
  );
};

// Two records can slugify to the same title. Rather than silently
// overwriting one, try `<slug>`, `<slug>-2`, `<slug>-3`, ... until a write
// actually succeeds, so every record keeps its own file. The write uses the
// exclusive-create flag so the "is this path free?" check and the write
// itself are one atomic filesystem operation instead of two separate steps
// with a race between them.
const writeToFirstAvailablePath = (
  outputDirectory: string,
  relativePath: string,
  content: string,
): string => {
  let candidateRelativePath = relativePath;
  let suffix = FIRST_COLLISION_SUFFIX;

  while (suffix <= MAX_COLLISION_SUFFIX) {
    const candidatePath = resolveWithinOutputDirectory(
      outputDirectory,
      candidateRelativePath,
    );

    try {
      writeFileSync(candidatePath, content, { flag: EXCLUSIVE_WRITE_FLAG });
      return candidatePath;
    } catch (error) {
      if (!isFileAlreadyExistsError(error)) {
        throw error;
      }
    }

    candidateRelativePath = collisionCandidate(relativePath, suffix);
    suffix += 1;
  }

  throw Error(
    `Too many filename collisions for "${relativePath}" in ${outputDirectory}`,
  );
};

// Replace whatever is at `targetPath` with a fresh regular file.
// Remove any existing entry first, then exclusively create the file. `rmSync`
// acts on the link itself, so a symlink is unlinked (its target outside the
// vault is left untouched) and a hardlink loses only this name (the shared
// inode is never truncated) — that's what stops the write from following a
// planted link out of the vault, since `resolveWithinOutputDirectory` only
// guards the string path. Recreating with the exclusive flag means that if
// something races a new entry into the gap, the write fails (EEXIST) rather
// than following it.
const writeReplacingExisting = (targetPath: string, content: string): void => {
  rmSync(targetPath, { force: true });
  writeFileSync(targetPath, content, { flag: EXCLUSIVE_WRITE_FLAG });
};

// `overwrite` strategy: replace whatever is at `<slug>.md` with this record. No
// collision loop — the user has opted into the newest record winning a slug
// clash. See writeReplacingExisting for the unlink-then-exclusive-create
// rationale that keeps the write from following a planted symlink.
const writeOverwriting = (
  outputDirectory: string,
  relativePath: string,
  content: string,
): string => {
  const candidatePath = resolveBasePath(outputDirectory, relativePath);

  writeReplacingExisting(candidatePath, content);

  return candidatePath;
};

// `skip` strategy: write `<slug>.md` only if nothing is there yet. Uses the
// exclusive-create flag so the existence check and the write are one atomic
// operation, then returns `null` on an EEXIST collision to signal the record
// was intentionally left unwritten (the caller must not delete a record it
// never persisted). Any other error still propagates.
const writeIfAbsent = (
  outputDirectory: string,
  relativePath: string,
  content: string,
): string | null => {
  const candidatePath = resolveBasePath(outputDirectory, relativePath);

  try {
    writeFileSync(candidatePath, content, { flag: EXCLUSIVE_WRITE_FLAG });
    return candidatePath;
  } catch (error) {
    if (isFileAlreadyExistsError(error)) {
      return null;
    }

    throw error;
  }
};

// One writer per conflict strategy, dispatched by the user's markpost
// preference. A Map keeps dispatch in one place (mirroring the command
// dispatch in index.ts) instead of a switch that has to be kept exhaustive
// by hand. `null` in the return union is the `skip`-collision signal.
const STRATEGY_WRITERS = new Map<
  ConflictStrategy,
  (
    outputDirectory: string,
    relativePath: string,
    content: string,
  ) => string | null
>([
  ["suffix", writeToFirstAvailablePath],
  ["overwrite", writeOverwriting],
  ["skip", writeIfAbsent],
]);

// `overwrite` truncates `<slug>.md`, which is intended against a file from a
// *previous* run and against the *same* record re-fetched in a later autoSync
// pass (it must overwrite its own file, not spawn a duplicate). But two
// *different* records with the same slug must not clobber each other — the
// caller deletes every written record server-side, so the clobbered one is lost
// everywhere. `seenSlugs` maps each written base path to the uuid that wrote it
// (keyed by resolved path, not the bare slug, so a mid-run outputDirectory
// change can't misattribute ownership across directories); the downgrade to
// `suffix` fires only when a *different* uuid owns that base path. An
// empty/missing uuid is treated as "different" so it can never match and
// clobber. `suffix`/`skip` already route on-disk collisions safely via the
// exclusive flag, so only `overwrite` consults ownership.
const resolveStrategyForSlug = (
  conflictStrategy: ConflictStrategy,
  basePath: string,
  recordUuid: string,
  seenSlugs: Map<string, string>,
): ConflictStrategy => {
  const baseKey = pathKey(basePath);
  const claimedByOtherRecord =
    seenSlugs.has(baseKey) &&
    (!recordUuid || seenSlugs.get(baseKey) !== recordUuid);

  if (conflictStrategy === "overwrite" && claimedByOtherRecord) {
    return "suffix";
  }

  return conflictStrategy;
};

// Keep writtenState to one uuid per path: when a record lands on a path a
// different record previously tracked (that record's file was moved out of the
// vault and this record recreated the path), drop the stale entry. Without this,
// a settled-but-not-forgotten stale entry could shadow the live owner and either
// block its reuse (dropping a duplicate) or route a reuse onto another record's
// file. Deleting the current key during Map.forEach is safe.
const evictStalePathOwners = (
  writtenState: Map<string, WrittenRecordState>,
  writtenPath: string,
  recordUuid: string,
): void => {
  writtenState.forEach((entry, entryUuid) => {
    if (entry.path === writtenPath && entryUuid !== recordUuid) {
      writtenState.delete(entryUuid);
    }
  });
};

// The same symlink containment a fresh write gets, so a subfolder swapped for a
// link out of the vault is never rewritten through; the fresh write that follows
// reports the refusal.
const isStillInsideVault = (vault: string, filePath: string): boolean => {
  try {
    resolveWithinVault(vault, relative(resolve(vault), filePath));
    return true;
  } catch (error) {
    if (error instanceof FilePathViolationError) {
      return false;
    }

    throw error;
  }
};

// A record whose server-side settle (mark-synced or delete) failed on a prior
// pass is re-fetched as still-pending next pass. `writtenState` maps each such
// uuid to the file already written for it this process, so the record reuses its
// own file instead of the suffix strategy dropping a fresh `<slug>-2.md`,
// `<slug>-3.md` duplicate every pass — the written-vs-settled split: the local
// file is already written, only the server-side step still needs retrying.
// Returns the reusable state (path + content hash + identity), or null (the
// caller then falls through to a fresh write) when any guard fails: the uuid is
// untrackable (empty) or was never written; the tracked path is no longer a
// regular file (moved/deleted, or replaced by a directory or symlink — reuse
// writes nothing for suffix/skip, so settling the record against a non-file
// would strand it with no local content, and lstat rejects a symlink rather than
// following it out of the vault); the file was written under a different output
// directory (a mid-run outputDirectory change must not send the record back to
// the old vault — same reason seenSlugs is keyed by resolved path), or a parent
// folder now leads outside the vault; or the file at the path is no longer the
// one we wrote (a *different* regular file was
// dropped there between passes — its device/inode no longer matches, so
// settling/deleting the record would lose it with no local copy: the data-loss
// edge under autoDelete this closes, issue #124). evictStalePathOwners keeps
// writtenState to one uuid per path, so a surviving entry is unambiguously this
// record's file. Keyed by uuid, so a record whose title changed server-side
// between passes keeps its original filename (its existing file is reused rather
// than orphaned under a new slug). The directory guard is a pure string compare,
// so it runs before the filesystem checks to skip a stat on a path already known
// out of scope. A stat error other than "missing" (EACCES, ENOTDIR) is treated as
// "not reusable" rather than thrown, so a best-effort lookup can never fail an
// otherwise-writable record.
const resolveReusableWrittenState = (
  outputDirectory: string,
  recordUuid: string,
  writtenState: Map<string, WrittenRecordState>,
): WrittenRecordState | null => {
  if (!recordUuid) {
    return null;
  }

  const existingState = writtenState.get(recordUuid);

  if (!existingState) {
    return null;
  }

  if (existingState.outputDirectory !== resolve(outputDirectory)) {
    return null;
  }

  if (!isStillInsideVault(outputDirectory, existingState.path)) {
    return null;
  }

  const currentIdentity = readRegularFileIdentity(existingState.path);

  if (!currentIdentity) {
    return null;
  }

  // Write-time identity was unverified (a post-write stat failed), so the
  // existing-regular-file check above was the whole eligibility test this pass.
  // Adopt the now-readable identity so the guard is re-armed from next pass on —
  // never worse than leaving it unverified, and it re-closes the issue #124
  // window that would otherwise stay open for this record's whole lifetime (the
  // no-rewrite suffix/skip reuse path never re-records it on its own).
  if (!existingState.identity) {
    existingState.identity = currentIdentity;
    return existingState;
  }

  // A known write-time identity must still match the file on disk; a different
  // file dropped at the path (new device/inode) is refused.
  if (!fileIdentityMatches(existingState.identity, currentIdentity)) {
    return null;
  }

  return existingState;
};

// The regular-file identity (device + inode) at `filePath`, or null when the path
// is missing, is not a regular file, or can't be stat'd. lstat (not stat) so a
// symlink reports as non-regular rather than resolving to its target; a null
// return covers all three "not reusable" cases (`throwIfNoEntry` handles a
// missing entry, `isFile()` the directory/symlink case). Any other stat error
// (EACCES, ENOTDIR) is caught and treated as "not reusable" so this best-effort
// lookup can never fail an otherwise-writable record.
const readRegularFileIdentity = (filePath: string): FileIdentity | null => {
  try {
    // `bigint: true` returns the device/inode as BigInt, preserving 64-bit ids
    // that would otherwise lose precision through a JS double and false-match.
    const stats = lstatSync(filePath, { throwIfNoEntry: false, bigint: true });

    if (!stats?.isFile()) {
      return null;
    }

    return { deviceId: stats.dev, inode: stats.ino };
  } catch {
    return null;
  }
};

// The tracked path still holds the file we wrote when both device and inode match.
// A mismatch means the file was replaced between passes (a different regular file
// dropped at the same path); reuse is refused so the record is written fresh
// rather than silently settled/deleted against an unrelated file (issue #124). An
// in-place vault edit keeps the same device and inode (only mtime moves), so it
// still matches — that edit is preserved by the content-hash check, not treated
// as a different file. This narrows the data-loss window rather than closing it
// absolutely: a filesystem that recycles a just-freed inode number for the
// replacement file (ext4, APFS) can still produce a false match, but that
// requires the exact freed inode to be reissued at the same path between two
// passes of one process — an extreme corner next to the common replace-with-new-
// inode case this rejects.
const fileIdentityMatches = (
  tracked: FileIdentity,
  current: FileIdentity,
): boolean => {
  return (
    tracked.deviceId === current.deviceId && tracked.inode === current.inode
  );
};

// Best-effort read of a file's bytes; null when it can't be read (missing,
// EACCES, a directory). Used only by the reuse-refresh check, where an
// unreadable file means "can't confirm it's our untouched output", so the caller
// leaves it alone rather than clobbering something it can't inspect.
const readFileIfReadable = (filePath: string): string | null => {
  try {
    const content = readFileSync(filePath, "utf-8");
    // `utf-8` always yields a string in production, but guard so a non-string
    // (a test stub, an odd override) is treated as unreadable rather than
    // reaching hashContent and throwing on a non-string input.
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
};

// True when the file on disk is byte-identical to what we last wrote there (its
// hash matches the stored baseline). An unreadable file returns false so a reuse
// never rewrites over content it can't confirm is its own.
const localFileMatchesBaseline = (
  filePath: string,
  baselineHash: string,
): boolean => {
  const onDiskContent = readFileIfReadable(filePath);

  if (onDiskContent === null) {
    return false;
  }

  return hashContent(onDiskContent) === baselineHash;
};

// Under suffix/skip, a reused file is normally kept as-is so a vault edit made
// between passes survives (that "don't clobber" intent is the whole point of
// these strategies). The one exception (issue #102): the server content changed
// since we wrote the file — the freshly rendered document no longer matches the
// baseline we stored — AND the local file is still exactly what we wrote
// (untouched). Keeping the pass-one file in that case would silently strand the
// new server version, so we refresh. A genuine local edit still wins: if the
// on-disk bytes no longer match the baseline, the user changed it and we leave
// it. Takes the resolved state (path + baseline hash from the same map entry),
// so this can only ever add a rewrite the old code would have skipped, never
// suppress one it made.
const serverChangedWhileLocalUntouched = (
  reusableState: WrittenRecordState,
  renderedContent: string,
): boolean => {
  if (hashContent(renderedContent) === reusableState.contentHash) {
    return false;
  }

  return localFileMatchesBaseline(
    reusableState.path,
    reusableState.contentHash,
  );
};

// The dropped-server-change case (issue #110): under suffix/skip a reused file is
// kept as-is whenever the local file was edited, so the vault edit wins. But if
// the server content ALSO changed since the baseline was written, keeping the
// local edit silently discards the new server revision. Detect exactly that pair
// — the server changed (the freshly rendered document no longer matches the
// baseline) AND the local file was edited (the on-disk bytes no longer match the
// baseline) — so the caller can warn and defer the server-side delete rather than
// lose the revision. `overwrite` only gets here for a held record
// (keepsLocalEdits), since it rewrites every other one, and neither a server-unchanged nor a locally-untouched reuse is a drop.
const serverChangeDroppedForLocalEdit = (
  reusableState: WrittenRecordState,
  renderedContent: string,
): boolean => {
  const serverChanged =
    hashContent(renderedContent) !== reusableState.contentHash;

  if (!serverChanged) {
    return false;
  }

  return !localFileMatchesBaseline(
    reusableState.path,
    reusableState.contentHash,
  );
};

// Whether a reused file should be rewritten with the freshly fetched content.
// `overwrite` always refreshes — the user opted into the newest record winning
// the slug — except for a record the ledger holds (keepsLocalEdits). suffix/skip refresh only in the narrow server-changed-and-untouched
// case above; otherwise they preserve the existing file.
const shouldRewriteReusedFile = (
  reusableState: WrittenRecordState,
  renderedContent: string,
  conflictStrategy: ConflictStrategy,
): boolean => {
  if (conflictStrategy === "overwrite" && !reusableState.keepsLocalEdits) {
    return true;
  }

  return serverChangedWhileLocalUntouched(reusableState, renderedContent);
};

// Record the file, content hash, and on-disk identity this uuid now occupies, so
// a later reuse pass can find the file, tell a server-side change apart from a
// vault edit, and confirm the file is still the one we wrote (not a replacement
// dropped at the path). The identity is read back on a best-effort basis right
// after the write; stat-after-write is two syscalls on a path, not one operation
// on a handle, so it shares the same narrow replacement race as the reuse check
// (a replacement winning that window is recorded as ours) — the same corner
// fileIdentityMatches already concedes for inode recycling. If the read fails (a
// rare transient stat error), the entry is still recorded but without an
// identity — the reuse check then degrades to the existing-regular-file test next
// pass (and re-arms the identity then) rather than dropping tracking, which would
// spawn a suffixed duplicate.
const rememberWrittenState = (
  writtenState: Map<string, WrittenRecordState>,
  recordUuid: string,
  writtenPath: string,
  content: string,
  outputDirectory: string,
  keepsLocalEdits: boolean | undefined,
): void => {
  writtenState.set(recordUuid, {
    path: writtenPath,
    outputDirectory: resolve(outputDirectory),
    contentHash: hashContent(content),
    identity: readRegularFileIdentity(writtenPath) ?? undefined,
    keepsLocalEdits,
  });
};

// Settle a re-fetched, still-unsettled record onto the file it already occupies.
// Rewrites only when shouldRewriteReusedFile says so; a rewrite refreshes the
// stored hash too, so the next pass compares against what is actually on disk
// now. Reuse only runs for a non-empty, tracked uuid, so recordUuid is safe to
// store. Returns the reused path either way — the record must settle server-side
// rather than loop pending. Note a refresh is the one place suffix/skip reach
// writeReplacingExisting (an unlink-then-exclusive-create), so a failed recreate
// leaves the file briefly gone; that's the same window overwrite already accepts,
// and the record recovers next pass (reuse finds no file and writes fresh).
// Reuse is keyed by uuid, so a server-side title change refreshes the content
// (new heading/frontmatter) into the pass-one filename rather than renaming the
// file to the new slug — consistent with the existing "keep the original
// filename" reuse design (see resolveReusableWrittenState).
const reuseWrittenFile = (
  reusableState: WrittenRecordState,
  content: string,
  conflictStrategy: ConflictStrategy,
  recordUuid: string,
  writtenState: Map<string, WrittenRecordState>,
  droppedServerChanges: Set<string>,
): string => {
  if (shouldRewriteReusedFile(reusableState, content, conflictStrategy)) {
    writeReplacingExisting(reusableState.path, content);
    rememberWrittenState(
      writtenState,
      recordUuid,
      reusableState.path,
      content,
      reusableState.outputDirectory,
      reusableState.keepsLocalEdits,
    );

    return reusableState.path;
  }

  // File kept as-is. Under suffix/skip that may mean a changed server revision
  // was dropped in favor of a local vault edit — collect the uuid so the caller
  // can warn the user and hold the record back from the server-side delete
  // instead of losing the revision silently (issue #110).
  if (serverChangeDroppedForLocalEdit(reusableState, content)) {
    droppedServerChanges.add(recordUuid);
  }

  return reusableState.path;
};

// Null when a ledger path leads outside the vault, lexically or through a
// symlinked folder.
const resolveHeldPath = (
  outputDirectory: string,
  ledgerPath: string,
): string | null => {
  try {
    return resolveWithinVault(outputDirectory, ledgerPath);
  } catch (error) {
    if (error instanceof FilePathViolationError) {
      return null;
    }

    throw error;
  }
};

// An entry without a root predates root tracking, so (as `records deletions`
// does) the file found at its path decides.
const isEntryForVault = (
  entry: LedgerEntry,
  outputDirectory: string,
): boolean => {
  return (
    entry.root === undefined || isSameVaultRoot(entry.root, outputDirectory)
  );
};

// Null when there is nothing of this record's to reuse or protect: no entry, an
// entry for another vault, or no regular file left at its path.
const findHeldFile = (
  outputDirectory: string,
  entry: LedgerEntry | undefined,
): HeldFile | null => {
  if (!entry || !isEntryForVault(entry, outputDirectory)) {
    return null;
  }

  const path = resolveHeldPath(outputDirectory, entry.path);

  if (!path) {
    return null;
  }

  const identity = readRegularFileIdentity(path);

  if (!identity) {
    return null;
  }

  return {
    path,
    contentHash: entry.contentHash,
    identity,
    isUntouched: localFileMatchesBaseline(path, entry.contentHash),
  };
};

// True when the server still means the held file: it names the same path, or
// none the CLI can use. A different path is a move, written as a new note.
const isHeldFileTarget = (
  serverFilePath: string | null | undefined,
  basePath: string,
  heldFile: HeldFile,
): boolean => {
  if (serverFilePath === null || serverFilePath === undefined) {
    return true;
  }

  if (isLegacyLocalFilePath(serverFilePath)) {
    return true;
  }

  return pathKey(basePath) === pathKey(heldFile.path);
};

// The untouched held file this record should be rewritten into, or null.
const rewritableHeldFile = (
  serverFilePath: string | null | undefined,
  basePath: string,
  heldFile: HeldFile | null,
): HeldFile | null => {
  if (!heldFile?.isUntouched) {
    return null;
  }

  return isHeldFileTarget(serverFilePath, basePath, heldFile) ? heldFile : null;
};

// `overwrite` must not replace the user's edit. Compared by file identity, so a
// different spelling of the same file is caught too.
const wouldOverwriteEdit = (
  conflictStrategy: ConflictStrategy,
  basePath: string,
  heldFile: HeldFile | null,
): boolean => {
  if (conflictStrategy !== "overwrite" || !heldFile || heldFile.isUntouched) {
    return false;
  }

  const targetIdentity = readRegularFileIdentity(basePath);

  return (
    targetIdentity !== null &&
    fileIdentityMatches(heldFile.identity, targetIdentity)
  );
};

// Carries a held file into this process's written state, so it is reused and
// re-recorded exactly like a file written by an earlier pass.
const trackHeldFile = (
  writtenState: Map<string, WrittenRecordState>,
  recordUuid: string,
  heldFile: HeldFile,
  outputDirectory: string,
): WrittenRecordState => {
  const state: WrittenRecordState = {
    path: heldFile.path,
    outputDirectory: resolve(outputDirectory),
    contentHash: heldFile.contentHash,
    identity: heldFile.identity,
    keepsLocalEdits: true,
  };
  evictStalePathOwners(writtenState, heldFile.path, recordUuid);
  writtenState.set(recordUuid, state);

  return state;
};

// The record was edited on the server after an earlier run wrote it here:
// rewrite that same file rather than applying the conflict strategy to it.
const rewriteHeldFile = (
  heldFile: HeldFile,
  record: Record,
  content: string,
  outputDirectory: string,
  conflictStrategy: ConflictStrategy,
  seenSlugs: Map<string, string>,
  writtenState: Map<string, WrittenRecordState>,
  droppedServerChanges: Set<string>,
): string => {
  seenSlugs.set(pathKey(heldFile.path), record.uuid);
  const writtenPath = reuseWrittenFile(
    trackHeldFile(writtenState, record.uuid, heldFile, outputDirectory),
    content,
    conflictStrategy,
    record.uuid,
    writtenState,
    droppedServerChanges,
  );
  warnIfLegacyFilePath(record, writtenPath);

  return writtenPath;
};

const resolveWriteStrategy = (
  conflictStrategy: ConflictStrategy,
  basePath: string,
  recordUuid: string,
  seenSlugs: Map<string, string>,
  heldFile: HeldFile | null,
): ConflictStrategy => {
  if (wouldOverwriteEdit(conflictStrategy, basePath, heldFile)) {
    return "suffix";
  }

  return resolveStrategyForSlug(
    conflictStrategy,
    basePath,
    recordUuid,
    seenSlugs,
  );
};

// Batch-wide precondition for writing: the output directory must be configured
// and must exist. Both failures (unset config, an un-creatable/read-only path)
// doom every record in a sync, not just one file. A caller looping over records
// calls this once up front and lets it throw, so a systemic failure that's
// already present at the start of a sync surfaces once — not miscounted as N
// identical per-record failures. writeMarkdown still calls it per record so it
// stays self-contained and correct when used on its own; after the up-front
// call created the directory, the per-record existsSync is true and mkdirSync
// does not run again. Returns the resolved directory.
export const ensureOutputDirectory = (): string => {
  const outputDirectory = getOutputDirectory();

  if (!outputDirectory) {
    throw Error("Output directory is not set!");
  }

  if (!existsSync(outputDirectory)) {
    mkdirSync(outputDirectory, { recursive: true });
  }

  return outputDirectory;
};

// Returns the resolved path written to, or `null` when the `skip` strategy
// left an existing file untouched. Defaults to `suffix` (markpost's own
// default) when no strategy is supplied. `seenSlugs` maps each written base
// path to the uuid that owns it; the caller threads it across a batch AND
// across autoSync passes so `overwrite` can't lose two different same-slug
// records while still letting a record re-overwrite its own file (see
// resolveStrategyForSlug). `writtenState` maps each uuid to the file written
// for it this process and a hash of that file's content; the caller threads it
// across passes so a record whose server settle failed reuses its file instead
// of accumulating suffixed duplicates, and so a suffix/skip reuse can re-fetch a
// server-side content change without clobbering a vault edit (see
// resolveReusableWrittenState and reuseWrittenFile). `includeFrontmatter` is the
// user's `frontmatter` setting; when off the file is written without a
// frontmatter block (see buildRecordDocument). `droppedServerChanges` collects
// the uuid of any reused record whose changed server revision was dropped in
// favor of a local vault edit, so the caller can warn and defer the delete
// (see serverChangeDroppedForLocalEdit, issue #110). `ledgerEntry` is what the
// ledger holds for this uuid from an earlier run: an untouched file is rewritten
// in place and an edited one is never overwritten (see findHeldFile).
export const writeMarkdown = (
  record: Record,
  conflictStrategy: ConflictStrategy = DEFAULT_CONFLICT_STRATEGY,
  seenSlugs: Map<string, string> = new Map(),
  includeFrontmatter = true,
  writtenState: Map<string, WrittenRecordState> = new Map(),
  droppedServerChanges: Set<string> = new Set(),
  ledgerEntry?: LedgerEntry,
): string | null => {
  const outputDirectory = ensureOutputDirectory();

  const slug = slugifyTitle(record.title, record.uuid);
  const content = buildRecordDocument(record, includeFrontmatter);

  // A re-fetched, still-unsettled record reuses its own file rather than letting
  // any strategy drop a suffixed duplicate (see resolveReusableWrittenState).
  // Runs before strategy resolution so it applies to suffix, overwrite, and skip
  // alike. reuseWrittenFile keeps the file as-is under suffix/skip (so a vault
  // edit between passes survives) except when the server content changed while
  // the local file stayed untouched — the case where keeping pass-one content
  // would strand the new version (issue #102); overwrite always refreshes, unless
  // the record is held by the ledger (keepsLocalEdits).
  const reusableState = resolveReusableWrittenState(
    outputDirectory,
    record.uuid,
    writtenState,
  );

  if (reusableState) {
    return reuseWrittenFile(
      reusableState,
      content,
      conflictStrategy,
      record.uuid,
      writtenState,
      droppedServerChanges,
    );
  }

  // Write where the server asked (`<outputDirectory>/<record.filePath>`),
  // creating the subfolder on demand; fall back to `<slug>.md` at the output
  // root when the server sent no path or a legacy one. An invalid path throws.
  const relativePath = resolveWriteRelativePath(
    record.filePath,
    slug,
    outputDirectory,
  );
  const basePath = resolveBasePath(outputDirectory, relativePath);
  const heldFile = findHeldFile(outputDirectory, ledgerEntry);

  const rewritable = rewritableHeldFile(record.filePath, basePath, heldFile);

  if (rewritable) {
    return rewriteHeldFile(
      rewritable,
      record,
      content,
      outputDirectory,
      conflictStrategy,
      seenSlugs,
      writtenState,
      droppedServerChanges,
    );
  }

  ensureParentDirectory(outputDirectory, basePath);

  const effectiveStrategy = resolveWriteStrategy(
    conflictStrategy,
    basePath,
    record.uuid,
    seenSlugs,
    heldFile,
  );
  const writer =
    STRATEGY_WRITERS.get(effectiveStrategy) ?? writeToFirstAvailablePath;

  const writtenPath = writer(outputDirectory, relativePath, content);

  if (writtenPath !== null) {
    warnIfLegacyFilePath(record, writtenPath);
  }

  // Ownership means "this uuid wrote the base path", so record it only when the
  // write actually landed there — never for a `skip` no-op (null) or a `suffix`
  // write that spilled to `<name>-2.md`. The key is the resolved base path
  // (case-folded, see pathKey), not the bare slug, so two records sharing a slug
  // in different folders own different paths. Ownership transfers to whoever last
  // wrote the base path: a suffix-downgraded record starts at the base path too
  // and claims it when that path is free (e.g. the prior owner's file was moved
  // out of the vault), which is correct — the record on disk owns the path.
  if (writtenPath === basePath) {
    seenSlugs.set(pathKey(basePath), record.uuid);
  }

  // Remember the file (and the content written there) for this uuid so a later
  // pass that re-fetches it (its server settle failed) reuses the file and can
  // tell a server-side content change apart from a vault edit. Skip a `skip`
  // no-op (null) and an empty uuid, which can't be tracked; the orchestrator
  // drops the entry once the record settles server-side.
  if (writtenPath !== null && record.uuid) {
    evictStalePathOwners(writtenState, writtenPath, record.uuid);
    rememberWrittenState(
      writtenState,
      record.uuid,
      writtenPath,
      content,
      outputDirectory,
      heldFile !== null,
    );
  }

  return writtenPath;
};

// The ways a record shows up in a dry-run write preview: it would be written to
// a fresh path, it would `overwrite` an existing file, the `skip` strategy would
// leave an existing file untouched, or its server file path is unsafe and the
// real sync would refuse it (`path` then holds the server's raw value). Mirrors
// the outcomes the real writers produce so the preview matches what an actual
// sync would do.
export type WritePreviewAction = "write" | "overwrite" | "skip" | "refuse";

export type WritePreview = {
  record: Record;
  path: string;
  action: WritePreviewAction;
  // Why a `refuse` record would be refused (the same message the real sync
  // reports for it).
  reason?: string;
};

// Read-only counterpart to ensureOutputDirectory: resolves the configured output
// directory without creating it. ensureOutputDirectory mkdir's the path as a side
// effect, which a dry run must never do, so the preview validates-but-doesn't-
// create here — still failing loud (same message) when the directory is unset.
const requireOutputDirectory = (): string => {
  const outputDirectory = getOutputDirectory();

  if (!outputDirectory) {
    throw Error("Output directory is not set!");
  }

  return outputDirectory;
};

// For readers of the vault (`records deletions`): an output directory that is
// gone (an unmounted drive, a renamed folder) must fail loudly, not be
// recreated empty, or every tracked file would read as already deleted.
export const requireExistingOutputDirectory = (): string => {
  const outputDirectory = requireOutputDirectory();

  if (!statSync(outputDirectory, { throwIfNoEntry: false })?.isDirectory()) {
    throw Error(
      `Output directory ${outputDirectory} is not an existing directory. Reconnect or restore it, or point the output directory at the vault your notes are in.`,
    );
  }

  return outputDirectory;
};

// Non-mutating preview of the path the `suffix` strategy would land on: walk
// `<slug>.md`, `<slug>-2.md`, ... and return the first that is neither already on
// disk nor already claimed by an earlier record in this same batch. Uses
// existsSync (a read) instead of writeToFirstAvailablePath's atomic exclusive-
// create (a write), so it can plan without touching the filesystem.
const previewSuffixPath = (
  outputDirectory: string,
  relativePath: string,
  plannedPaths: Set<string>,
): string => {
  let candidateRelativePath = relativePath;
  let suffix = FIRST_COLLISION_SUFFIX;

  while (suffix <= MAX_COLLISION_SUFFIX) {
    const candidatePath = resolveWithinOutputDirectory(
      outputDirectory,
      candidateRelativePath,
    );

    if (
      !plannedPaths.has(pathKey(candidatePath)) &&
      !existsSync(candidatePath)
    ) {
      return candidatePath;
    }

    candidateRelativePath = collisionCandidate(relativePath, suffix);
    suffix += 1;
  }

  throw Error(
    `Too many filename collisions for "${relativePath}" in ${outputDirectory}`,
  );
};

// Plan one record's write without performing it. `plannedPaths` accumulates the
// base paths already claimed by earlier records in the batch so two same-slug
// records preview distinct targets (and an `overwrite` whose base was already
// claimed by a *different* record downgrades to `suffix`, mirroring
// resolveStrategyForSlug). A `skip` against an existing/claimed base reports
// `skip`; every other case reports the path it would land on.
const previewRecordWrite = (
  record: Record,
  conflictStrategy: ConflictStrategy,
  outputDirectory: string,
  plannedPaths: Set<string>,
  ledgerEntry: LedgerEntry | undefined,
): WritePreview => {
  try {
    return planRecordWrite(
      record,
      conflictStrategy,
      outputDirectory,
      plannedPaths,
      ledgerEntry,
    );
  } catch (error) {
    if (!(error instanceof FilePathViolationError)) {
      throw error;
    }

    return {
      record,
      path: record.filePath ?? NO_SERVER_FILE_PATH,
      action: "refuse",
      reason: error.message,
    };
  }
};

const planRecordWrite = (
  record: Record,
  conflictStrategy: ConflictStrategy,
  outputDirectory: string,
  plannedPaths: Set<string>,
  ledgerEntry: LedgerEntry | undefined,
): WritePreview => {
  const slug = slugifyTitle(record.title, record.uuid);
  const relativePath = resolveWriteRelativePath(
    record.filePath,
    slug,
    outputDirectory,
  );
  const basePath = resolveBasePath(outputDirectory, relativePath);
  const baseKey = pathKey(basePath);
  const heldFile = findHeldFile(outputDirectory, ledgerEntry);

  // An earlier record in the batch that claimed the file will have replaced it.
  const rewritable = rewritableHeldFile(record.filePath, basePath, heldFile);

  if (rewritable && !plannedPaths.has(pathKey(rewritable.path))) {
    plannedPaths.add(pathKey(rewritable.path));
    return { record, path: rewritable.path, action: "overwrite" };
  }

  const baseTaken = plannedPaths.has(baseKey) || existsSync(basePath);

  if (conflictStrategy === "skip" && baseTaken) {
    return { record, path: basePath, action: "skip" };
  }

  if (conflictStrategy === "skip") {
    plannedPaths.add(baseKey);
    return { record, path: basePath, action: "write" };
  }

  if (
    conflictStrategy === "overwrite" &&
    !plannedPaths.has(baseKey) &&
    !wouldOverwriteEdit(conflictStrategy, basePath, heldFile)
  ) {
    plannedPaths.add(baseKey);
    return {
      record,
      path: basePath,
      action: existsSync(basePath) ? "overwrite" : "write",
    };
  }

  const writtenPath = previewSuffixPath(
    outputDirectory,
    relativePath,
    plannedPaths,
  );
  plannedPaths.add(pathKey(writtenPath));
  return { record, path: writtenPath, action: "write" };
};

// Build the full write plan for a dry run: for each record, the path it would
// land on and whether that is a fresh write, an overwrite, or a skip — computed
// entirely from reads (existsSync) so nothing is written. Defaults to `suffix`
// (markpost's own default) when no strategy is supplied, matching writeMarkdown.
export const buildWritePreview = (
  records: Record[],
  conflictStrategy: ConflictStrategy = DEFAULT_CONFLICT_STRATEGY,
  ledgerEntries: ReadonlyMap<string, LedgerEntry> = new Map(),
): WritePreview[] => {
  const outputDirectory = requireOutputDirectory();
  const plannedPaths = new Set<string>();

  return records.map((record) =>
    previewRecordWrite(
      record,
      conflictStrategy,
      outputDirectory,
      plannedPaths,
      ledgerEntries.get(record.uuid),
    ),
  );
};

// Used by the push command to create a new record from a local file: the
// title comes from the filename (no extension). Note this is the filename
// as written on disk, which may be a slug rather than the original title
// if the file was previously pulled down by writeMarkdown.
//
// A file previously pulled by writeMarkdown carries the frontmatter block and
// `# ` heading writeMarkdown added. Strip them here so pushing the file back
// sends only the body — otherwise markpost would treat the frontmatter+heading
// as content and wrap it in a second frontmatter block on ingestion. The same
// block's `tags:` line is extracted separately
// (extractFrontmatterTagsWithDiagnostics) so a pulled-edited-repushed file
// forwards its tags to createRecord instead of them being discarded along
// with the rest of the stripped block (issue #170). `tagsLineUnparseable`
// carries forward whether that same line was present but unreadable, so push
// can warn the user tags were dropped instead of reporting success with none
// (issue #195).
export const readMarkdown = (
  filePath: string,
): {
  title: string;
  content: string;
  tags: string[];
  // Optional (rather than always-boolean) so existing callers/mocks that only
  // care about title/content/tags aren't forced to thread a field they never
  // use; push.ts treats an absent value the same as false.
  tagsLineUnparseable?: boolean;
} => {
  if (!existsSync(filePath)) {
    throw Error(`File not found: ${filePath}`);
  }

  const { content, tags, tagsLineUnparseable } = parseNoteText(
    readFileSync(filePath, "utf-8"),
  );

  return {
    title: basename(filePath, extname(filePath)),
    content,
    tags,
    tagsLineUnparseable,
  };
};
