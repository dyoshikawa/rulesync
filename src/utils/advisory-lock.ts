import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { quoteForLog, stripControlCharacters } from "./control-characters.js";
import { formatError } from "./error.js";
import { ensureDir, isSameInode } from "./file.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const LOCK_READY_LINE = "locked\n";
const MAX_STDOUT_BYTES = 256;
const MAX_STDERR_BYTES = 4_096;
const RELEASE_TERM_GRACE_MS = 1_000;
const RELEASE_KILL_GRACE_MS = 3_000;

export const ALLOW_UNLOCKED_WRITES_ENV = "RULESYNC_ALLOW_UNLOCKED_WRITES";

const PERL_FLOCK_SCRIPT =
  'open(my $fh, "+>>", $ARGV[0]) or die $!; flock($fh, LOCK_EX) or die $!; ' +
  'select(STDOUT); $| = 1; print "locked\\n"; while (<STDIN>) {}';

const PYTHON_FLOCK_SCRIPT =
  'import fcntl, sys\nwith open(sys.argv[1], "a+") as f:\n' +
  '    fcntl.flock(f, fcntl.LOCK_EX)\n    sys.stdout.write("locked\\n")\n' +
  "    sys.stdout.flush()\n    sys.stdin.read()\n";

export type AdvisoryLockHelperSpec = {
  readonly name: string;
  readonly command: string;
  readonly args: (lockPath: string) => string[];
  readonly sendReadinessProbe: boolean;
  /** Whether an environment variable is kept from the helper. */
  readonly dropsEnv?: (name: string) => boolean;
};

export type AdvisoryLockHandle = {
  /** Whether an OS advisory lock is actively held (`false` only under explicit unlocked opt-out). */
  readonly locked: boolean;
  /** Throws {@link AdvisoryLockLostError} if the lock helper exited before release began. */
  readonly assertHeld: () => void;
  /** PID of the lock-holding helper subprocess when {@link locked} is true. */
  readonly helperPid?: number;
};

const perlArgs = (lockPath: string): string[] => [
  "-MFcntl=:flock",
  "-e",
  PERL_FLOCK_SCRIPT,
  "--",
  lockPath,
];

/**
 * `PERL5OPT`, `PERL5LIB`, `PERL_USE_UNSAFE_INC` and the like make perl load
 * code or change how it runs. The counterpart of python's `-I -S`.
 */
const isPerlVariable = (name: string): boolean => /^PERL/i.test(name);

export const ADVISORY_LOCK_HELPERS = {
  flock: {
    name: "flock",
    command: "flock",
    args: (lockPath: string) => ["-x", "--", lockPath, "cat"],
    sendReadinessProbe: true,
  },
  perl: {
    name: "perl",
    command: "perl",
    args: perlArgs,
    sendReadinessProbe: false,
    dropsEnv: isPerlVariable,
  },
  python3: {
    name: "python3",
    command: "python3",
    // `-I -S` drops CWD, PYTHONPATH, user site-packages, and `.pth` hooks so an
    // untrusted repository's `fcntl.py` cannot shadow the stdlib module.
    args: (lockPath: string) => ["-I", "-S", "-c", PYTHON_FLOCK_SCRIPT, lockPath],
    sendReadinessProbe: false,
  },
} as const satisfies Record<string, AdvisoryLockHelperSpec>;

export class AdvisoryLockTimeoutError extends Error {
  constructor(params: { lockPath: string; timeoutMs: number }) {
    super(
      `Timed out after ${params.timeoutMs}ms waiting for advisory lock ${quoteForLog(params.lockPath)}. ` +
        "Another process may still hold the lock; retry after it finishes.",
    );
    this.name = "AdvisoryLockTimeoutError";
  }
}

export class AdvisoryLockUnavailableError extends Error {
  constructor(params: {
    lockPath: string;
    helpers: readonly string[];
    platform?: NodeJS.Platform;
  }) {
    const detail =
      params.platform === "win32"
        ? "POSIX flock(2) is not available on Windows and Windows advisory file-lock coordination is not yet supported. " +
          `Close any running process that shares this file and set ${ALLOW_UNLOCKED_WRITES_ENV}=1 to write without locking.`
        : `none of the required flock(2) helpers (${params.helpers.join(", ")}) were found on PATH. ` +
          "Install one (for example util-linux `flock` or `perl`) so Rulesync can coordinate safely, " +
          `or close any concurrent process and set ${ALLOW_UNLOCKED_WRITES_ENV}=1 to write without locking.`;
    super(`Cannot acquire advisory lock ${quoteForLog(params.lockPath)}: ${detail}`);
    this.name = "AdvisoryLockUnavailableError";
  }
}

export class AdvisoryLockLostError extends Error {
  constructor(params: { lockPath: string; helper: string; reason: string }) {
    super(
      `Advisory lock ${quoteForLog(params.lockPath)} held via ${params.helper} was lost ` +
        `unexpectedly (${params.reason}) before the write completed.`,
    );
    this.name = "AdvisoryLockLostError";
  }
}

/** A helper is there but could not take the lock (it cannot open the lock file, say). */
export class AdvisoryLockHelperError extends Error {
  constructor(params: { lockPath: string; helper: string; reason: string }) {
    super(
      `Failed to acquire advisory lock ${quoteForLog(params.lockPath)} via ${params.helper} ${params.reason}`,
    );
    this.name = "AdvisoryLockHelperError";
  }
}

/**
 * Whether `error` means the advisory lock could not be held for the write:
 * no helper (or Windows without the unlocked opt-out), a helper that failed, a
 * timeout, or a lock lost before the file was replaced. In each case the file
 * is left as it was.
 */
export function isAdvisoryLockError(
  error: unknown,
): error is
  | AdvisoryLockUnavailableError
  | AdvisoryLockHelperError
  | AdvisoryLockTimeoutError
  | AdvisoryLockLostError {
  return (
    error instanceof AdvisoryLockUnavailableError ||
    error instanceof AdvisoryLockHelperError ||
    error instanceof AdvisoryLockTimeoutError ||
    error instanceof AdvisoryLockLostError
  );
}

export function isUnlockedWritesAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[ALLOW_UNLOCKED_WRITES_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function resolveLockHelpers(platform: NodeJS.Platform): readonly AdvisoryLockHelperSpec[] {
  if (platform === "win32") return [];
  if (platform === "darwin") {
    // macOS omits util-linux `flock(1)` and `/usr/bin/python3` may prompt for
    // Xcode CLT; `/usr/bin/perl` ships with the OS and calls `flock(2)` via Fcntl.
    return [
      ADVISORY_LOCK_HELPERS.perl,
      { ...ADVISORY_LOCK_HELPERS.perl, name: "/usr/bin/perl", command: "/usr/bin/perl" },
    ];
  }
  return [ADVISORY_LOCK_HELPERS.flock, ADVISORY_LOCK_HELPERS.perl, ADVISORY_LOCK_HELPERS.python3];
}

function formatExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  return signal !== null ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
}

function tryKill(params: { child: ChildProcess; signal: NodeJS.Signals; detached: boolean }): void {
  const { child, signal, detached } = params;
  if (detached && child.pid !== undefined && child.pid > 0) {
    try {
      // Negative PID targets the helper's own detached process group so forked
      // grandchildren (such as `cat` under `flock`) receive the signal too.
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Group already exited or unavailable; fall through to direct kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

async function releaseChildProcess(params: {
  child: ChildProcess;
  isClosed: () => boolean;
  onProcessExit: () => void;
  detached: boolean;
  immediateSignal?: NodeJS.Signals;
}): Promise<void> {
  const { child, isClosed, onProcessExit, detached, immediateSignal } = params;
  // Always close stdin first so a forked grandchild (`cat`) sees EOF and drops
  // the inherited lock fd even if `flock` itself already exited.
  child.stdin?.end();
  if (isClosed()) {
    process.off("exit", onProcessExit);
    return;
  }
  await new Promise<void>((resolveRelease) => {
    let finished = false;
    const done = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      child.off("close", done);
      child.off("error", done);
      process.off("exit", onProcessExit);
      resolveRelease();
    };
    child.once("close", done);
    child.once("error", done);
    if (immediateSignal !== undefined) tryKill({ child, signal: immediateSignal, detached });
    const termTimer = setTimeout(
      () => tryKill({ child, signal: "SIGTERM", detached }),
      RELEASE_TERM_GRACE_MS,
    ).unref();
    const killTimer = setTimeout(() => {
      tryKill({ child, signal: "SIGKILL", detached });
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      done();
    }, RELEASE_KILL_GRACE_MS).unref();
  });
}

async function acquireWithHelper(params: {
  helper: AdvisoryLockHelperSpec;
  lockPath: string;
  timeoutMs: number;
}): Promise<{ handle: AdvisoryLockHandle; release: () => Promise<void> }> {
  const { helper, lockPath, timeoutMs } = params;
  // Detaching puts the helper in its own process group so terminal signals such
  // as Ctrl+C in `generate --watch` do not kill the lock holder while an
  // in-flight write finishes; piped stdin EOF still ends it if Rulesync dies.
  const detached = process.platform !== "win32";
  const child = spawn(helper.command, helper.args(lockPath), {
    cwd: dirname(lockPath),
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => helper.dropsEnv?.(name) !== true),
    ),
    stdio: ["pipe", "pipe", "pipe"],
    detached,
    windowsHide: true,
  });
  child.stdin?.on("error", () => {});

  let closed = false;
  let releasing = false;
  let lostError: AdvisoryLockLostError | undefined;
  const onProcessExit = (): void => {
    releasing = true;
    child.stdin?.end();
    tryKill({ child, signal: "SIGTERM", detached });
  };
  child.once("close", () => {
    closed = true;
    process.off("exit", onProcessExit);
  });
  process.once("exit", onProcessExit);

  const recordLoss = (reason: string): void => {
    if (releasing || lostError !== undefined) return;
    lostError = new AdvisoryLockLostError({ lockPath, helper: helper.name, reason });
  };

  const assertHeld = (): void => {
    if (lostError !== undefined) throw lostError;
    if (!releasing && (closed || child.exitCode !== null || child.signalCode !== null)) {
      recordLoss(formatExitStatus(child.exitCode, child.signalCode));
      if (lostError !== undefined) throw lostError;
    }
  };

  return await new Promise((resolveAcquire, rejectAcquire) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const isClosed = () => closed;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timeoutTimer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      child.stdout?.resume();
      child.stderr?.resume();
      return true;
    };
    const onStdout = (chunk: Buffer | string): void => {
      if (settled) return;
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout += chunk.toString().slice(0, MAX_STDOUT_BYTES - stdout.length);
      }
      if (stdout.includes(LOCK_READY_LINE) && settle()) {
        // Watch for unexpected helper death (OOM kill, external signal, crash)
        // after acquisition so callers can abort before committing the write.
        child.once("exit", (code, signal) => recordLoss(formatExitStatus(code, signal)));
        child.once("close", (code, signal) => recordLoss(formatExitStatus(code, signal)));
        child.on("error", (error) => recordLoss(error.message));
        resolveAcquire({
          handle: { locked: true, assertHeld, helperPid: child.pid },
          release: () => {
            releasing = true;
            return releaseChildProcess({ child, isClosed, onProcessExit, detached });
          },
        });
      }
    };
    const onStderr = (chunk: Buffer | string): void => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString().slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    };
    const onError = (error: Error): void => {
      if (!settle()) return;
      child.on("error", () => {});
      closed = true;
      process.off("exit", onProcessExit);
      rejectAcquire(error);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (!settle()) return;
      child.on("error", () => {});
      const status = formatExitStatus(code, signal);
      const detail = stripControlCharacters(stderr.trim());
      rejectAcquire(
        new AdvisoryLockHelperError({
          lockPath,
          helper: helper.name,
          reason: `(${status})${detail === "" ? "" : `: ${detail}`}`,
        }),
      );
    };
    const timeoutTimer = setTimeout(() => {
      if (!settle()) return;
      child.on("error", () => {});
      releasing = true;
      void releaseChildProcess({
        child,
        isClosed,
        onProcessExit,
        detached,
        immediateSignal: "SIGTERM",
      }).finally(() => rejectAcquire(new AdvisoryLockTimeoutError({ lockPath, timeoutMs })));
    }, timeoutMs);

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("close", onClose);
    if (helper.sendReadinessProbe) child.stdin?.write(LOCK_READY_LINE);
  });
}

/**
 * As root, create the lock file for the owner of its directory, so that `sudo
 * rulesync` does not lock that user's own tool out of it. Whoever owns the
 * directory can replace it, or anything in it, at any moment, so only a file
 * this call created is handed over, through the descriptor it was created with:
 * one that is there already keeps its owner whatever it is. What remains is an
 * empty new file in another directory, for a user who swaps the directory in
 * and out between these steps; a swap that is still in place is noticed.
 */
async function createLockFileForDirectoryOwner(lockPath: string): Promise<void> {
  try {
    const directory = await stat(dirname(lockPath), { bigint: true });
    const file = await open(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      const created = await file.stat({ bigint: true });
      const [directoryNow, atPath] = await Promise.all([
        stat(dirname(lockPath), { bigint: true }),
        lstat(lockPath, { bigint: true }),
      ]);
      if (isSameInode(directory, directoryNow) && isSameInode(created, atPath)) {
        await file.chown(Number(directory.uid), Number(directory.gid));
      }
    } finally {
      await file.close();
    }
  } catch {
    // It exists already, or the helper creates it, or says why it cannot.
  }
}

async function runUnlockedOrThrow<T>(params: {
  lockPath: string;
  helpers: readonly string[];
  platform: NodeJS.Platform;
  allowUnlocked: boolean;
  logger?: Logger;
  action: (lock: AdvisoryLockHandle) => Promise<T>;
}): Promise<T> {
  const { lockPath, helpers, platform, allowUnlocked, logger, action } = params;
  if (!allowUnlocked) {
    throw new AdvisoryLockUnavailableError({ lockPath, helpers, platform });
  }
  const reason =
    platform === "win32"
      ? "is unavailable on Windows"
      : `found none of the required flock(2) helpers (${helpers.join(", ")}) on PATH`;
  warnOnceWithFallback(
    logger,
    `Advisory locking on ${quoteForLog(lockPath)} ${reason}; continuing without the lock because ` +
      `${ALLOW_UNLOCKED_WRITES_ENV}=1 is set. Avoid running Rulesync concurrently with processes that share this file.`,
  );
  return await action({ locked: false, assertHeld: () => {} });
}

/**
 * Hold an exclusive POSIX `flock(2)` advisory lock on `lockPath` across `action`
 * using a zero-dependency OS helper (`flock(1)` on Linux with `perl`/`python3`
 * fallbacks; `perl` on macOS). The lock file is left on disk after release so
 * racing waiters never lock different inodes at the same path.
 *
 * Fails closed with {@link AdvisoryLockUnavailableError} on Windows (where
 * `flock(2)` is unavailable) and on POSIX when no helper is on `PATH`, unless
 * the operator explicitly sets {@link ALLOW_UNLOCKED_WRITES_ENV}`=1` (or passes
 * `allowUnlocked: true`), in which case it logs a one-time warning and invokes
 * `action` with `{ locked: false }`.
 */
export async function withAdvisoryLock<T>(params: {
  lockPath: string;
  action: (lock: AdvisoryLockHandle) => Promise<T>;
  timeoutMs?: number;
  logger?: Logger;
  platform?: NodeJS.Platform;
  helpers?: readonly AdvisoryLockHelperSpec[];
  allowUnlocked?: boolean;
}): Promise<T> {
  const { lockPath, action, timeoutMs = DEFAULT_TIMEOUT_MS, logger, helpers } = params;
  const platform = params.platform ?? process.platform;
  const allowUnlocked = params.allowUnlocked ?? isUnlockedWritesAllowed();
  if (platform === "win32" && helpers === undefined) {
    return await runUnlockedOrThrow({
      lockPath,
      helpers: [],
      platform,
      allowUnlocked,
      logger,
      action,
    });
  }

  const resolvedLockPath = resolve(lockPath);
  await ensureDir(dirname(resolvedLockPath));
  const candidates = helpers ?? resolveLockHelpers(platform);
  const deadline = Date.now() + Math.max(1, timeoutMs);
  if (process.getuid?.() === 0) await createLockFileForDirectoryOwner(resolvedLockPath);

  let acquired: { handle: AdvisoryLockHandle; release: () => Promise<void> } | undefined;
  for (const helper of candidates) {
    try {
      acquired = await acquireWithHelper({
        helper,
        lockPath: resolvedLockPath,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      break;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      if (isAdvisoryLockError(error)) throw error;
      // The helper could not be started (`EACCES`, `EAGAIN`).
      throw new AdvisoryLockHelperError({
        lockPath: resolvedLockPath,
        helper: helper.name,
        reason: `(${stripControlCharacters(formatError(error))})`,
      });
    }
  }
  if (acquired === undefined) {
    return await runUnlockedOrThrow({
      lockPath: resolvedLockPath,
      helpers: candidates.map((h) => h.name),
      platform,
      allowUnlocked,
      logger,
      action,
    });
  }
  try {
    // No `assertHeld()` after `action`: the writer checks it right before its
    // rename (`beforeRename`), which is the only unsafe window. A helper that
    // dies after the rename has not lost anything, so reporting the
    // completed write as failed would be wrong.
    return await action(acquired.handle);
  } finally {
    await acquired.release();
  }
}
