import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CliError, getProcessUi } from "@antelopejs/core/cli";
import { isPidAlive } from "./discovery";
import { showPath } from "./output";

/**
 * Where the lock files live: one directory per uid on POSIX, since another
 * user could not create a file in a directory this one created. The uid needs
 * no passwd entry, which a container user often lacks. Windows has a
 * temporary directory per user.
 */
const LOCK_DIRECTORY = join(
  tmpdir(),
  process.getuid === undefined
    ? "ajs-dms-verify-source"
    : `ajs-dms-verify-source-${process.getuid()}`,
);

const OWNER_ONLY = 0o700;

/**
 * Tries to create the lock: once, again after removing the files dead runs
 * left, and once more when its holder let it go between the failed create
 * and the read of its pid.
 */
const LOCK_ATTEMPTS = 3;

function lockPath(target: string): string {
  const key = createHash("sha256").update(target).digest("hex").slice(0, 16);
  return join(LOCK_DIRECTORY, `${key}.pid`);
}

/** The pid in a lock file, or undefined when it is gone or holds no pid. */
function lockHolder(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `action`: true when it failed with the error `code`, false when it succeeded. Any other failure is thrown. */
function failsWith(code: string, action: () => void): boolean {
  try {
    action();
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === code)
      return true;
    throw error;
  }
}

/** A live process that keeps a lock from being taken, and the file it holds. */
interface LockHolder {
  pid: number;
  path: string;
}

/** One try at a lock: what releases it once taken, else the live process in the way, when it can be named. */
interface LockAttempt {
  release?: () => void;
  holder?: LockHolder;
}

/** The locks this process holds. */
const held = new Set<string>();

/**
 * Whether the process `pid` that a lock file names still holds it. This very
 * pid on a lock this process does not hold is a dead run's: a restarted
 * container gives its processes the same pids again.
 */
function isHeld(path: string, pid: number): boolean {
  return pid === process.pid ? held.has(path) : isPidAlive(pid);
}

/**
 * Creates `path` holding this pid, false when it exists. It is linked from a
 * file already written, so no other run ever reads it empty.
 */
function createHeld(path: string): boolean {
  const own = `${path}.${process.pid}.new`;
  rmSync(own, { force: true });
  writeFileSync(own, String(process.pid), { flag: "wx" });
  try {
    return !failsWith("EEXIST", () => linkSync(own, path));
  } finally {
    rmSync(own, { force: true });
  }
}

function runningProblem(target: string, { pid, path }: LockHolder): CliError {
  return new CliError({
    title: `A verification of ${showPath(target)} is already running`,
    reason: `Process ${pid} holds ${path}.`,
    fixes: [
      `Wait for process ${pid} to end, or stop it with kill ${pid}`,
      `Remove ${path} if process ${pid} is not a verification`,
    ],
  });
}

/**
 * Removes the file that the dead run `dead` left at `path`: a lock, or the
 * takeover file of a run that died while it removed one. Of the runs that
 * found it, only the one that creates its takeover file removes it, and only
 * while it still holds `dead`, so no run removes the file of a live one. A
 * takeover file left by a dead run is removed the same way first. Each
 * repeat follows the removal of a file a killed run left, so the files on
 * disk bound them.
 *
 * @returns The run that is taking the lock over, when another one is
 */
function removeDeadFile(path: string, dead: number): LockHolder | undefined {
  const takeover = `${path}.${dead}.takeover`;
  if (createHeld(takeover)) {
    try {
      if (lockHolder(path) === dead) rmSync(path, { force: true });
    } finally {
      rmSync(takeover, { force: true });
    }
    return undefined;
  }
  const taker = lockHolder(takeover);
  if (taker === undefined) return undefined;
  if (isPidAlive(taker)) return { pid: taker, path: takeover };
  return removeDeadFile(takeover, taker) ?? removeDeadFile(path, dead);
}

/**
 * Creates the lock directory, or takes back an existing one so that no other
 * user can write in it. The shared temporary directory lets anyone create that
 * name first.
 *
 * @throws CliError when the name is taken by a link, or by another user
 */
function ensureLockDirectory(): void {
  mkdirSync(LOCK_DIRECTORY, { recursive: true });
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const stats = lstatSync(LOCK_DIRECTORY);
  if (!stats.isDirectory() || stats.uid !== uid)
    throw new CliError({
      title: `${LOCK_DIRECTORY} is not a directory of the current user`,
      reason: "The CLI keeps its locks there.",
      fixes: ["Remove it, or set TMPDIR to a directory of your own"],
    });
  chmodSync(LOCK_DIRECTORY, OWNER_ONLY);
}

/**
 * Takes the lock at `path`. A lock whose process is gone is removed and taken
 * over.
 *
 * @throws CliError on a lock directory of someone else
 */
function takeLock(path: string): LockAttempt {
  ensureLockDirectory();
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    if (createHeld(path)) {
      held.add(path);
      return {
        release: () => {
          if (held.delete(path) && lockHolder(path) === process.pid)
            rmSync(path, { force: true });
        },
      };
    }
    const pid = lockHolder(path);
    if (pid === undefined) continue;
    if (isHeld(path, pid)) return { holder: { pid, path } };
    const holder = removeDeadFile(path, pid);
    if (holder) return { holder };
  }
  return {};
}

/**
 * Takes the lock of `target` for this process, so a second verification of
 * it stops instead of running beside the first.
 *
 * @param target Absolute real path of the layer, or of the project without `--layer`
 * @returns Releases the lock
 * @throws CliError naming the pid of the live run that holds the lock, or a
 * lock directory of someone else
 */
export function lockVerification(target: string): () => void {
  const path = lockPath(target);
  const { release, holder } = takeLock(path);
  if (release) return release;
  if (holder) throw runningProblem(target, holder);
  throw new CliError({
    title: `Could not lock the verification of ${showPath(target)}`,
    reason: `${path} was still taken after ${LOCK_ATTEMPTS} attempts.`,
    fixes: [
      `Remove ${path} and its .takeover files if no verification is running`,
    ],
  });
}

const WORKSPACE_POLL_MS = 200;

/** Longer than an install takes: past it, the lock's pid is likely another program's. */
const WORKSPACE_WAIT_MS = 15 * 60_000;

/**
 * Takes the lock of a workspace for this process, once the run that is
 * setting it up has finished: two at once would each delete what the other
 * writes.
 *
 * @param workspaceDir Absolute real path of the workspace
 * @returns Releases the lock
 * @throws CliError naming the pid that kept the lock for `WORKSPACE_WAIT_MS`,
 * or a lock directory of someone else
 */
export async function lockWorkspace(workspaceDir: string): Promise<() => void> {
  const path = lockPath(`workspace:${workspaceDir}`);
  const deadline = Date.now() + WORKSPACE_WAIT_MS;
  let isAnnounced = false;
  for (;;) {
    const { release, holder } = takeLock(path);
    if (release) return release;
    if (holder && !isAnnounced) {
      isAnnounced = true;
      getProcessUi().message(
        "info",
        `Waiting for process ${holder.pid}, which is setting up ${showPath(workspaceDir)}`,
      );
    }
    if (Date.now() > deadline)
      throw new CliError({
        title: `${showPath(workspaceDir)} is still being set up`,
        reason: `Process ${holder?.pid ?? "unknown"} holds ${holder?.path ?? path}.`,
        fixes: [
          `Remove ${holder?.path ?? path} if no ajs dms command is setting it up`,
        ],
      });
    await sleep(WORKSPACE_POLL_MS);
  }
}
