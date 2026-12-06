import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { Result, TaggedError, type Result as BetterResult } from "better-result";
import type { ServerConfig } from "./config.js";
import {
  assertAllowedPath,
  isPathInsideRoot,
  resolveCanonicalAllowedPath,
} from "./roots.js";
import type {
  WorkspaceRecoveryKind,
  WorkspaceSession,
  WorkspaceStore,
  WorkspaceStoreError,
} from "./workspace-store.js";

const execFileAsync = promisify(execFile);

export class GitWorktreeError extends Error {
  constructor(
    readonly code:
      | "GIT_NOT_AVAILABLE"
      | "GIT_REPOSITORY_NOT_FOUND"
      | "GIT_REPOSITORY_HAS_NO_COMMITS"
      | "GIT_INVALID_BASE_REF"
      | "GIT_WORKTREE_CREATE_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "GitWorktreeError";
  }
}

export interface ManagedWorktree {
  sourceRoot: string;
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
}

export type ManagedWorktreeErrorCode =
  | "WORKTREE_INVALID_STATE"
  | "WORKTREE_PATH_INVALID"
  | "WORKTREE_GIT_FAILED"
  | "WORKTREE_SNAPSHOT_FAILED"
  | "WORKTREE_RESTORE_FAILED";

export class ManagedWorktreeError extends TaggedError("ManagedWorktreeError")<{
  code: ManagedWorktreeErrorCode;
  workspaceId: string;
  operation: string;
  cause?: unknown;
  message: string;
}>() {}

export type ManagedWorktreeFeatureError = ManagedWorktreeError | WorkspaceStoreError;

export const DEFAULT_MANAGED_WORKTREE_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

export interface ManagedWorktreeCleanupResult {
  removed: Array<{
    workspaceId: string;
    recoveryRef?: string;
    recoverySha?: string;
  }>;
  missing: string[];
  /** Idle past the disposable cutoff only, but holding changes or unpushed commits: kept until the full retention. */
  retained: string[];
  skipped: Array<{
    workspaceId: string;
    reason: "untracked_files";
  }>;
  failed: Array<{
    workspaceId: string;
    error: ManagedWorktreeFeatureError;
  }>;
}

export async function createManagedWorktree(input: {
  sourcePath: string;
  baseRef?: string;
  config: ServerConfig;
}): Promise<ManagedWorktree> {
  const sourcePath = assertAllowedPath(input.sourcePath, input.config.allowedRoots);

  try {
    const sourceStats = await stat(sourcePath);
    if (!sourceStats.isDirectory()) {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_NOT_FOUND",
        `Cannot open workspace in worktree mode because the source path is not a directory: ${input.sourcePath}`,
      );
    }
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error;
    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because the source path does not exist: ${input.sourcePath}`,
    );
  }

  const sourceRoot = await resolveGitRoot(sourcePath, input.config.allowedRoots);
  const baseRef = input.baseRef ?? "HEAD";
  const baseSha = await resolveBaseCommit(sourceRoot, baseRef);
  const dirtySource = (await git(["status", "--porcelain=v1"], sourceRoot)).trim().length > 0;
  const worktreePath = managedWorktreePath({
    worktreeRoot: input.config.worktreeRoot,
    repoRoot: sourceRoot,
  });

  await mkdir(input.config.worktreeRoot, { recursive: true });
  assertAllowedPath(worktreePath, [input.config.worktreeRoot]);

  try {
    await git(["worktree", "add", "--detach", worktreePath, baseSha], sourceRoot);
  } catch (error) {
    await rm(worktreePath, { recursive: true, force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new GitWorktreeError(
      "GIT_WORKTREE_CREATE_FAILED",
      `Git failed to create the managed worktree. ${message}`,
    );
  }

  return {
    sourceRoot,
    path: worktreePath,
    baseRef,
    baseSha,
    dirtySource,
    detached: true,
    managed: true,
  };
}

export async function cleanupManagedWorktrees(input: {
  store: WorkspaceStore;
  worktreeRoot: string;
  allowedRoots: string[];
  staleBefore: Date;
  /**
   * A later cutoff for worktrees whose removal loses nothing: no changes and HEAD at its base or on a
   * remote-tracking ref. Worktrees idle past only this cutoff are otherwise kept until staleBefore.
   */
  disposableStaleBefore?: Date;
}): Promise<BetterResult<ManagedWorktreeCleanupResult, WorkspaceStoreError>> {
  const result: ManagedWorktreeCleanupResult = {
    removed: [],
    missing: [],
    retained: [],
    skipped: [],
    failed: [],
  };

  const cutoff = input.disposableStaleBefore && input.disposableStaleBefore > input.staleBefore
    ? input.disposableStaleBefore
    : input.staleBefore;
  const staleSessions = input.store.listStaleManagedWorktrees(cutoff);
  if (staleSessions.isErr()) return staleSessions;

  const fullCutoff = input.staleBefore.toISOString();
  for (const session of staleSessions.value) {
    const cleaned = await cleanupManagedWorktree({
      ...input,
      session,
      onlyIfDisposable: session.lastUsedAt >= fullCutoff,
    });
    if (cleaned.isErr()) {
      result.failed.push({
        workspaceId: session.id,
        error: cleaned.error,
      });
      continue;
    }

    switch (cleaned.value.kind) {
      case "removed":
        result.removed.push(cleaned.value.entry);
        break;
      case "missing":
        result.missing.push(session.id);
        break;
      case "retained":
        result.retained.push(session.id);
        break;
      case "skipped":
        result.skipped.push({ workspaceId: session.id, reason: "untracked_files" });
        break;
    }
  }

  return Result.ok(result);
}

export async function restoreManagedWorktree(input: {
  session: WorkspaceSession;
  worktreeRoot: string;
  allowedRoots: string[];
}): Promise<BetterResult<void, ManagedWorktreeError>> {
  const { session } = input;
  if (session.mode !== "worktree" || !session.managed || !session.sourceRoot) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "restore",
      `Workspace ${session.id} is not a recoverable managed worktree.`,
    ));
  }
  const sourceRootPath = session.sourceRoot;

  const recoveryRef = managedWorktreeRecoveryRef(session.id);
  const restoreRef = session.recoveryKind === "stash"
    ? `${recoveryRef}^1`
    : session.recoveryKind === "head"
      ? recoveryRef
      : session.baseSha;
  if (!restoreRef) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "restore",
      `Cannot restore workspace ${session.id} because its base commit is unknown.`,
    ));
  }

  return captureManagedWorktreeResult(session.id, "restore", async () => {
    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);
    if (await isDirectory(worktreePath)) {
      throw new Error(`Cannot restore workspace ${session.id} because its worktree path already exists.`);
    }

    const sourceRoot = await assertCleanupSourceRootAllowed(sourceRootPath, input.allowedRoots);
    await mkdir(input.worktreeRoot, { recursive: true });
    await resolveCanonicalAllowedPath(worktreePath, input.worktreeRoot, [input.worktreeRoot]);

    let created = false;
    try {
      await git(["worktree", "add", "--detach", worktreePath, restoreRef], sourceRoot);
      created = true;
      if (session.recoveryKind === "stash") {
        await git(["stash", "apply", "--index", recoveryRef], worktreePath);
      }
    } catch (cause) {
      if (created) {
        try {
          await git(["worktree", "remove", "--force", worktreePath], sourceRoot);
        } catch (cleanupCause) {
          throw new AggregateError(
            [cause, cleanupCause],
            `Failed to restore workspace ${session.id} and remove its partial worktree.`,
          );
        }
      }
      throw cause;
    }
  }, "WORKTREE_RESTORE_FAILED");
}

export async function discardRestoredManagedWorktree(input: {
  session: WorkspaceSession;
  worktreeRoot: string;
  allowedRoots: string[];
}): Promise<BetterResult<void, ManagedWorktreeError>> {
  const { session } = input;
  if (!session.sourceRoot) {
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_INVALID_STATE",
      "discard_restored",
      `Stored managed worktree is missing sourceRoot: ${session.id}`,
    ));
  }
  const sourceRootPath = session.sourceRoot;

  return captureManagedWorktreeResult(session.id, "discard", async () => {
    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);
    if (!(await isDirectory(worktreePath))) return;

    const sourceRoot = await assertCleanupSourceRootAllowed(sourceRootPath, input.allowedRoots);
    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    await git(["worktree", "remove", "--force", worktreePath], sourceRoot);
  }, "WORKTREE_PATH_INVALID");
}

type CleanupOutcome =
  | {
      kind: "removed";
      entry: ManagedWorktreeCleanupResult["removed"][number];
    }
  | { kind: "missing" }
  | { kind: "retained" }
  | { kind: "skipped" };

// A paused bisect, rebase, merge, cherry-pick, revert or multi-commit sequence keeps per-worktree state
// that a clean status does not show.
const IN_PROGRESS_MARKERS = [
  "BISECT_LOG", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer",
  "NOTES_MERGE_PARTIAL", "NOTES_MERGE_WORKTREE",
];

async function gitOperationInProgress(worktreePath: string): Promise<boolean> {
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"], worktreePath)).trim();
  for (const marker of IN_PROGRESS_MARKERS) {
    if (await pathExists(join(gitDir, marker))) return true;
  }
  return false;
}

// assume-unchanged (lowercase tag) and skip-worktree (S) entries can hide edits from git status.
// A listing too large for the git output buffer counts as hidden, so the worktree waits for full retention.
async function hasHiddenIndexEntries(worktreePath: string): Promise<boolean> {
  try {
    const entries = await git(["ls-files", "-v"], worktreePath);
    return entries.split("\n").some((line) => /^([a-z]|S) /.test(line));
  } catch {
    return true;
  }
}

// A commit made here and then left behind survives only in this worktree's HEAD reflog, which removal deletes.
// This worktree's private refs (refs/worktree/*) go with it, so they do not count as keeping a commit.
// A reflog too long for the output buffer or command line counts as orphaned.
async function reflogHasOrphans(worktreePath: string): Promise<boolean> {
  try {
    const shas = (await git(["reflog", "show", "--format=%H", "HEAD"], worktreePath)).split("\n").filter(Boolean);
    if (shas.length === 0) return false;
    const orphans = await git(
      ["rev-list", "--count", ...new Set(shas), "--not", "--exclude=refs/worktree/*", "--all"],
      worktreePath,
    );
    return Number(orphans.trim()) > 0;
  } catch {
    return true;
  }
}

// Managed worktrees start detached and restore detached; a branch checkout means someone is using it.
async function onLocalBranch(worktreePath: string): Promise<boolean> {
  // Prints nothing on a detached HEAD; a Git failure propagates instead of reading as detached.
  return (await git(["branch", "--show-current"], worktreePath)).trim().length > 0;
}

// True when sha stays reachable after the worktree is removed; prefix narrows the refs searched.
async function reachableFromRefs(sha: string, repo: string, prefix: string): Promise<boolean> {
  const refs = await git(
    ["for-each-ref", "--contains", sha, "--count=1", "--format=%(refname)", prefix],
    repo,
  );
  return refs.trim().length > 0;
}

async function cleanupManagedWorktree(input: {
  session: WorkspaceSession;
  store: WorkspaceStore;
  worktreeRoot: string;
  allowedRoots: string[];
  onlyIfDisposable?: boolean;
}): Promise<BetterResult<CleanupOutcome, ManagedWorktreeFeatureError>> {
  const { session } = input;

  const prepared = await captureManagedWorktreeResult(session.id, "prune", async () => {
    const worktreePath = assertAllowedPath(session.root, [input.worktreeRoot]);
    if (!(await isDirectory(worktreePath))) {
      return { kind: "missing" } as const;
    }
    if (!session.sourceRoot) {
      throw new Error(`Stored managed worktree is missing sourceRoot: ${session.id}`);
    }

    const sourceRoot = await assertCleanupSourceRootAllowed(session.sourceRoot, input.allowedRoots);
    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    const status = await git(
      // --ignore-submodules=none: a submodule configured ignore=dirty would otherwise hide edits made inside it.
      ["status", "--porcelain=v1", "--untracked-files=normal", "--ignored=no", "--ignore-submodules=none"],
      worktreePath,
    );
    if (status.split("\n").some((line) => line.startsWith("?? "))) {
      return { kind: "skipped" } as const;
    }

    const hasTrackedChanges = status.trim().length > 0;
    const headSha = (await git(["rev-parse", "HEAD"], worktreePath)).trim();
    if (input.onlyIfDisposable && (
      hasTrackedChanges
      // A HEAD at base needs any ref to keep it restorable; other commits must already be pushed.
      || !(await reachableFromRefs(headSha, sourceRoot, headSha === session.baseSha ? "refs" : "refs/remotes"))
      || await gitOperationInProgress(worktreePath)
      || await hasHiddenIndexEntries(worktreePath)
      || await onLocalBranch(worktreePath)
      || await reflogHasOrphans(worktreePath)
    )) {
      return { kind: "retained" } as const;
    }
    let recoverySha: string | undefined;
    let recoveryKind: WorkspaceRecoveryKind | undefined;
    if (hasTrackedChanges) {
      recoverySha = (await git(
        ["stash", "create", `DevSpace recovery ${session.id}`],
        worktreePath,
      )).trim();
      if (!recoverySha) {
        throw new Error(`Git could not snapshot tracked changes for ${session.id}.`);
      }
      recoveryKind = "stash";
    } else if (!session.baseSha || headSha !== session.baseSha) {
      recoverySha = headSha;
      recoveryKind = "head";
    }

    // The batch query ran before this worktree was inspected; a tool call since then makes it no longer idle.
    const current = input.store.getSession(session.id);
    if (!current || current.status !== "active" || current.lastUsedAt !== session.lastUsedAt) {
      return { kind: "retained" } as const;
    }

    const recoveryRef = recoverySha ? managedWorktreeRecoveryRef(session.id) : undefined;
    if (recoveryRef && recoverySha) {
      await git(["update-ref", recoveryRef, recoverySha], sourceRoot);
    }

    // Revalidate immediately before the only destructive filesystem operation.
    await assertManagedWorktreePath(worktreePath, input.worktreeRoot);
    if (input.onlyIfDisposable) {
      // Without --force Git refuses a tree that turned dirty after the checks above, or one holding submodules.
      try {
        await git(["worktree", "remove", worktreePath], sourceRoot);
      } catch {
        return { kind: "retained" } as const;
      }
    } else {
      await git(["worktree", "remove", "--force", worktreePath], sourceRoot);
    }
    return {
      kind: "removed",
      entry: { workspaceId: session.id, recoveryRef, recoverySha },
      recoveryKind,
    } as const;
  });
  if (prepared.isErr()) return prepared;

  if (prepared.value.kind === "missing") {
    const deleted = input.store.deleteSession(session.id);
    return deleted.isErr() ? deleted : Result.ok(prepared.value);
  }
  if (prepared.value.kind === "skipped" || prepared.value.kind === "retained") {
    return Result.ok(prepared.value);
  }

  const markedPruned = input.store.markSessionPruned(session.id, prepared.value.recoveryKind);
  if (markedPruned.isOk()) {
    return Result.ok({ kind: "removed", entry: prepared.value.entry });
  }

  const restored = await restoreManagedWorktree({
    session: { ...session, recoveryKind: prepared.value.recoveryKind },
    worktreeRoot: input.worktreeRoot,
    allowedRoots: input.allowedRoots,
  });
  if (restored.isErr()) {
    const markedAfterRestoreFailure = input.store.markSessionPruned(
      session.id,
      prepared.value.recoveryKind,
    );
    return Result.err(worktreeError(
      session.id,
      "WORKTREE_RESTORE_FAILED",
      "prune_compensation",
      `Failed to persist pruning for ${session.id} and could not restore its removed worktree.`,
      {
        persistence: markedPruned.error,
        restore: restored.error,
        fallbackPersistence: markedAfterRestoreFailure.isErr()
          ? markedAfterRestoreFailure.error
          : undefined,
      },
    ));
  }
  return Result.err(markedPruned.error);
}

function worktreeError(
  workspaceId: string,
  code: ManagedWorktreeErrorCode,
  operation: string,
  message: string,
  cause?: unknown,
): ManagedWorktreeError {
  return new ManagedWorktreeError({ workspaceId, code, operation, message, cause });
}

async function captureManagedWorktreeResult<T>(
  workspaceId: string,
  operation: string,
  run: () => Promise<T>,
  code: ManagedWorktreeErrorCode = "WORKTREE_GIT_FAILED",
): Promise<BetterResult<T, ManagedWorktreeError>> {
  try {
    return Result.ok(await run());
  } catch (cause) {
    if (isProgrammerDefect(cause)) throw cause;
    return Result.err(worktreeError(
      workspaceId,
      code,
      operation,
      cause instanceof Error ? cause.message : String(cause),
      cause,
    ));
  }
}

function isProgrammerDefect(error: unknown): boolean {
  return error instanceof TypeError
    || error instanceof ReferenceError
    || error instanceof SyntaxError
    || error instanceof RangeError
    || (error instanceof Error && error.name === "AssertionError");
}

export function managedWorktreeRecoveryRef(workspaceId: string): string {
  return `refs/devspace/recovery/${workspaceId}`;
}

async function assertManagedWorktreePath(worktreePath: string, worktreeRoot: string): Promise<void> {
  const entry = await lstat(worktreePath);
  if (entry.isSymbolicLink()) {
    throw new Error(`Managed worktree path was replaced by a symbolic link: ${worktreePath}`);
  }
  if (!entry.isDirectory()) {
    throw new Error(`Managed worktree path is not a directory: ${worktreePath}`);
  }

  const [canonicalPath, canonicalRoot] = await Promise.all([
    realpath(worktreePath),
    realpath(worktreeRoot),
  ]);
  if (!isPathInsideRoot(canonicalPath, canonicalRoot)) {
    throw new Error(`Managed worktree resolves outside the configured worktree root: ${worktreePath}`);
  }
}

async function assertCleanupSourceRootAllowed(sourceRoot: string, allowedRoots: string[]): Promise<string> {
  const logicalRoot = assertAllowedPath(sourceRoot, allowedRoots);
  const canonicalSourceRoot = await realpath(logicalRoot);
  for (const allowedRoot of allowedRoots) {
    const canonicalAllowedRoot = await realpath(allowedRoot).catch(() => undefined);
    if (canonicalAllowedRoot && isPathInsideRoot(canonicalSourceRoot, canonicalAllowedRoot)) {
      return canonicalSourceRoot;
    }
  }

  throw new Error(`Stored managed worktree source resolves outside allowed roots: ${sourceRoot}`);
}

async function resolveGitRoot(path: string, allowedRoots: string[]): Promise<string> {
  try {
    const output = await git(["rev-parse", "--show-toplevel"], path);
    return await assertGitRootAllowed(output.trim(), allowedRoots);
  } catch (error) {
    if (isGitUnavailable(error)) {
      throw new GitWorktreeError(
        "GIT_NOT_AVAILABLE",
        "Cannot open workspace in worktree mode because Git is not available on this machine.",
      );
    }

    throw new GitWorktreeError(
      "GIT_REPOSITORY_NOT_FOUND",
      `Cannot open workspace in worktree mode because this path is not inside a Git repository: ${path}. Use mode=\"checkout\" to work directly in this directory, or initialize Git and create an initial commit first.`,
    );
  }
}

async function assertGitRootAllowed(gitRoot: string, allowedRoots: string[]): Promise<string> {
  try {
    return assertAllowedPath(gitRoot, allowedRoots);
  } catch {
    const canonicalGitRoot = await realpath(gitRoot);
    for (const allowedRoot of allowedRoots) {
      const canonicalAllowedRoot = await realpath(allowedRoot).catch(() => undefined);
      if (!canonicalAllowedRoot || !isPathInsideRoot(canonicalGitRoot, canonicalAllowedRoot)) {
        continue;
      }

      const logicalGitRoot = resolve(allowedRoot, relative(canonicalAllowedRoot, canonicalGitRoot));
      return assertAllowedPath(logicalGitRoot, allowedRoots);
    }

    return assertAllowedPath(canonicalGitRoot, allowedRoots);
  }
}

async function resolveBaseCommit(sourceRoot: string, baseRef: string): Promise<string> {
  try {
    return (await git(["rev-parse", "--verify", `${baseRef}^{commit}`], sourceRoot)).trim();
  } catch (error) {
    if (baseRef === "HEAD") {
      throw new GitWorktreeError(
        "GIT_REPOSITORY_HAS_NO_COMMITS",
        "Cannot open workspace in worktree mode because the repository has no commits yet. Create an initial commit first, or use mode=\"checkout\".",
      );
    }

    throw new GitWorktreeError(
      "GIT_INVALID_BASE_REF",
      `Cannot open workspace in worktree mode because baseRef ${JSON.stringify(baseRef)} does not resolve to a commit.`,
    );
  }
}

function managedWorktreePath(input: { worktreeRoot: string; repoRoot: string }): string {
  const repoName = sanitizePathSegment(basename(input.repoRoot)) || "repo";
  const worktreeId = randomBytes(4).toString("hex");
  return join(input.worktreeRoot, `${repoName}-${worktreeId}`);
}

function sanitizePathSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function git(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (isGitUnavailable(error)) throw error;

    const stderr = typeof error === "object" && error && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "").trim()
      : "";
    const stdout = typeof error === "object" && error && "stdout" in error
      ? String((error as { stdout?: unknown }).stdout ?? "").trim()
      : "";
    const details = stderr || stdout || (error instanceof Error ? error.message : String(error));
    throw new Error(details);
  }
}

function isGitUnavailable(error: unknown): boolean {
  return Boolean(
    typeof error === "object" &&
      error &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT",
  );
}
