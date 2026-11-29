import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";

import { quoteForLog, stripControlCharacters } from "./control-characters.js";
import { ensureDir } from "./file.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const LOCK_READY_LINE = "locked\n";
const MAX_STDOUT_BYTES = 256;
const MAX_STDERR_BYTES = 4_096;
const RELEASE_TERM_GRACE_MS = 1_000;
const RELEASE_KILL_GRACE_MS = 3_000;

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
};

const perlArgs = (lockPath: string): string[] => [
  "-MFcntl=:flock",
  "-e",
  PERL_FLOCK_SCRIPT,
  "--",
  lockPath,
];

export const ADVISORY_LOCK_HELPERS = {
  flock: {
    name: "flock",
    command: "flock",
    args: (lockPath: string) => ["-x", "--", lockPath, "cat"],
    sendReadinessProbe: true,
  },
  perl: { name: "perl", command: "perl", args: perlArgs, sendReadinessProbe: false },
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
  constructor(params: { lockPath: string; helpers: readonly string[] }) {
    super(
      `Cannot acquire advisory lock ${quoteForLog(params.lockPath)}: none of the required ` +
        `flock(2) helpers (${params.helpers.join(", ")}) were found on PATH. ` +
        "Install one (for example util-linux `flock` or `perl`) so Rulesync can coordinate safely.",
    );
    this.name = "AdvisoryLockUnavailableError";
  }
}

function resolveLockHelpers(platform: NodeJS.Platform): readonly AdvisoryLockHelperSpec[] {
  if (platform === "win32") return [];
  if (platform === "darwin") {
    // macOS omits util-linux `flock(1)` and `/usr/bin/python3` may prompt for
    // Xcode CLT; `/usr/bin/perl` ships with the OS and calls `flock(2)` via Fcntl.
    return [
      ADVISORY_LOCK_HELPERS.perl,
      {
        name: "/usr/bin/perl",
        command: "/usr/bin/perl",
        args: perlArgs,
        sendReadinessProbe: false,
      },
    ];
  }
  return [ADVISORY_LOCK_HELPERS.flock, ADVISORY_LOCK_HELPERS.perl, ADVISORY_LOCK_HELPERS.python3];
}

function tryKill(params: { child: ChildProcess; signal: NodeJS.Signals }): void {
  try {
    params.child.kill(params.signal);
  } catch {
    // Process already exited.
  }
}

async function releaseChildProcess(params: {
  child: ChildProcess;
  isClosed: () => boolean;
  onProcessExit: () => void;
  immediateSignal?: NodeJS.Signals;
}): Promise<void> {
  const { child, isClosed, onProcessExit, immediateSignal } = params;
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
    if (immediateSignal !== undefined) tryKill({ child, signal: immediateSignal });
    const termTimer = setTimeout(
      () => tryKill({ child, signal: "SIGTERM" }),
      RELEASE_TERM_GRACE_MS,
    ).unref();
    const killTimer = setTimeout(() => {
      tryKill({ child, signal: "SIGKILL" });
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
}): Promise<{ release: () => Promise<void> }> {
  const { helper, lockPath, timeoutMs } = params;
  const child = spawn(helper.command, helper.args(lockPath), {
    cwd: dirname(lockPath),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdin?.on("error", () => {});

  let closed = false;
  const onProcessExit = (): void => {
    child.stdin?.end();
    tryKill({ child, signal: "SIGTERM" });
  };
  child.once("close", () => {
    closed = true;
    process.off("exit", onProcessExit);
  });
  process.once("exit", onProcessExit);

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
      child.on("error", () => {});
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
        resolveAcquire({ release: () => releaseChildProcess({ child, isClosed, onProcessExit }) });
      }
    };
    const onStderr = (chunk: Buffer | string): void => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString().slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    };
    const onError = (error: Error): void => {
      if (!settle()) return;
      closed = true;
      process.off("exit", onProcessExit);
      rejectAcquire(error);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (!settle()) return;
      const status = signal !== null ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const detail = stripControlCharacters(stderr.trim());
      rejectAcquire(
        new Error(
          `Failed to acquire advisory lock ${quoteForLog(lockPath)} via ${helper.name} (${status})` +
            (detail === "" ? "" : `: ${detail}`),
        ),
      );
    };
    const timeoutTimer = setTimeout(() => {
      if (!settle()) return;
      void releaseChildProcess({
        child,
        isClosed,
        onProcessExit,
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
 * Hold an exclusive POSIX `flock(2)` advisory lock on `lockPath` across `action`
 * using a zero-dependency OS helper (`flock(1)` on Linux with `perl`/`python3`
 * fallbacks; `perl` on macOS). The lock file is left on disk after release so
 * racing waiters never lock different inodes at the same path.
 *
 * On Windows, `flock(2)` is unavailable, so this warns once and runs `action`
 * unlocked. On POSIX, missing helpers fail closed with
 * {@link AdvisoryLockUnavailableError}.
 */
export async function withAdvisoryLock<T>(params: {
  lockPath: string;
  action: () => Promise<T>;
  timeoutMs?: number;
  logger?: Logger;
  platform?: NodeJS.Platform;
  helpers?: readonly AdvisoryLockHelperSpec[];
}): Promise<T> {
  const { lockPath, action, timeoutMs = DEFAULT_TIMEOUT_MS, logger, helpers } = params;
  const platform = params.platform ?? process.platform;
  if (platform === "win32" && helpers === undefined) {
    warnOnceWithFallback(
      logger,
      `Advisory flock(2) locking on ${quoteForLog(lockPath)} is not supported on Windows; ` +
        "continuing without the lock. Avoid running Rulesync concurrently with processes that share this file.",
    );
    return await action();
  }

  const resolvedLockPath = resolve(lockPath);
  await ensureDir(dirname(resolvedLockPath));
  const candidates = helpers ?? resolveLockHelpers(platform);
  const deadline = Date.now() + Math.max(1, timeoutMs);

  let acquired: { release: () => Promise<void> } | undefined;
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
      throw error;
    }
  }
  if (acquired === undefined) {
    throw new AdvisoryLockUnavailableError({
      lockPath: resolvedLockPath,
      helpers: candidates.map((h) => h.name),
    });
  }
  try {
    return await action();
  } finally {
    await acquired.release();
  }
}
