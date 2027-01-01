import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  ADVISORY_LOCK_HELPERS,
  ALLOW_UNLOCKED_WRITES_ENV,
  type AdvisoryLockHandle,
  type AdvisoryLockHelperSpec,
  AdvisoryLockLostError,
  AdvisoryLockTimeoutError,
  AdvisoryLockUnavailableError,
  isAdvisoryLockError,
  isUnlockedWritesAllowed,
  withAdvisoryLock,
} from "./advisory-lock.js";
import { writeFileContent } from "./file.js";

const lockOwnerTest = vi.hoisted(() => ({
  current: undefined as
    | {
        dirPath: string;
        lockPath: string;
        dirInodes: [bigint, bigint];
        fileInodes: [bigint, bigint];
        dirStatCall: number;
        chownCalls: Array<[number, number]>;
      }
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const withInode = (stats: any, ino: bigint, bigint?: boolean) =>
    Object.create(stats, {
      dev: { value: bigint ? 1n : 1 },
      ino: { value: bigint ? ino : Number(ino) },
      uid: { value: bigint ? 1000n : 1000 },
      gid: { value: bigint ? 1000n : 1000 },
    });
  return {
    ...actual,
    stat: async (path: Parameters<typeof actual.stat>[0], options?: { bigint?: boolean }) => {
      const stats = await actual.stat(path, options as any);
      const state = lockOwnerTest.current;
      if (!state || String(path) !== state.dirPath) return stats;
      const ino = state.dirInodes[Math.min(state.dirStatCall++, 1)]!;
      return withInode(stats, ino, options?.bigint);
    },
    lstat: async (path: Parameters<typeof actual.lstat>[0], options?: { bigint?: boolean }) => {
      const stats = await actual.lstat(path, options as any);
      const state = lockOwnerTest.current;
      if (!state || String(path) !== state.lockPath) return stats;
      return withInode(stats, state.fileInodes[1], options?.bigint);
    },
    open: async (
      path: Parameters<typeof actual.open>[0],
      flags?: Parameters<typeof actual.open>[1],
      mode?: Parameters<typeof actual.open>[2],
    ) => {
      const fh = await actual.open(path, flags, mode);
      const state = lockOwnerTest.current;
      if (!state || String(path) !== state.lockPath) return fh;
      state.dirStatCall = 1;
      return {
        stat: async (options?: { bigint?: boolean }) =>
          withInode(await fh.stat(options as any), state.fileInodes[0], options?.bigint),
        chown: async (uid: number, gid: number) => {
          state.chownCalls.push([uid, gid]);
        },
        close: () => fh.close(),
      } as unknown as typeof fh;
    },
  };
});

const MISSING_HELPER: AdvisoryLockHelperSpec = {
  name: "rulesync-nonexistent-lock-helper",
  command: "rulesync-nonexistent-lock-helper",
  args: (lockPath) => [lockPath],
  sendReadinessProbe: false,
};
const FAILING_HELPER: AdvisoryLockHelperSpec = {
  name: "false-helper",
  command: process.execPath,
  args: () => ["-e", "process.stderr.write('boom\\n'); process.exit(2);"],
  sendReadinessProbe: false,
};

function commandAvailable(command: string, args: string[]): boolean {
  if (process.platform === "win32") return false;
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

const hasFlock = commandAvailable("flock", ["--version"]);
const hasPerl =
  commandAvailable("perl", ["-MFcntl=:flock", "-e", "exit 0"]) ||
  commandAvailable("/usr/bin/perl", ["-MFcntl=:flock", "-e", "exit 0"]);
const hasPython3 = commandAvailable("python3", ["-I", "-S", "-c", "import fcntl"]);
const availableFallbackHelper = hasPerl
  ? ADVISORY_LOCK_HELPERS.perl
  : hasPython3
    ? ADVISORY_LOCK_HELPERS.python3
    : hasFlock
      ? ADVISORY_LOCK_HELPERS.flock
      : undefined;

/**
 * Wait until Node has seen the killed helper exit, which is what makes
 * `assertHeld` throw; polling keeps a loaded runner from failing on a fixed
 * delay that turned out too short.
 */
async function waitUntilLockLost(lock: AdvisoryLockHandle): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      lock.assertHeld();
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error("The helper exit was never observed.");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("withAdvisoryLock", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => ({ testDir, cleanup } = await setupTestDirectory()));
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanup();
  });
  const lockPath = () => join(testDir, ".config", "muse", ".settings.json.lock");

  it("fails closed on win32 by default and runs unlocked with warning when explicitly opted out", async () => {
    let ran = false;
    await expect(
      withAdvisoryLock({
        lockPath: lockPath(),
        platform: "win32",
        allowUnlocked: false,
        action: async () => ((ran = true), "ok"),
      }),
    ).rejects.toThrow(AdvisoryLockUnavailableError);
    await expect(
      withAdvisoryLock({
        lockPath: lockPath(),
        platform: "win32",
        allowUnlocked: false,
        action: async () => ((ran = true), "ok"),
      }),
    ).rejects.toThrow(new RegExp(`${ALLOW_UNLOCKED_WRITES_ENV}=1`));
    expect(ran).toBe(false);

    vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, "0");
    expect(isUnlockedWritesAllowed()).toBe(false);
    await expect(
      withAdvisoryLock({
        lockPath: lockPath(),
        platform: "win32",
        action: async () => "ok",
      }),
    ).rejects.toThrow(AdvisoryLockUnavailableError);

    vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, "1");
    expect(isUnlockedWritesAllowed()).toBe(true);
    const logger = createMockLogger();
    let observedLocked: boolean | undefined;
    expect(
      await withAdvisoryLock({
        lockPath: lockPath(),
        platform: "win32",
        logger,
        action: async (lock) => {
          observedLocked = lock.locked;
          return "ok";
        },
      }),
    ).toBe("ok");
    expect(observedLocked).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${ALLOW_UNLOCKED_WRITES_ENV}=1`),
    );
  });

  describe.skipIf(process.platform === "win32")("POSIX flock(2) locking", () => {
    const contend = (target: string, onRun?: () => void) =>
      withAdvisoryLock({
        lockPath: target,
        timeoutMs: 150,
        action: async () => (onRun?.(), "contender"),
      });

    it("holds an exclusive lock across action and releases it on completion or failure", async () => {
      const target = lockPath();
      let waiterRan = false;
      expect(
        await withAdvisoryLock({
          lockPath: target,
          action: async (lock) => {
            expect(lock.locked).toBe(true);
            expect(lock.helperPid).toBeGreaterThan(0);
            await expect(contend(target, () => (waiterRan = true))).rejects.toThrow(
              AdvisoryLockTimeoutError,
            );
            return "outer";
          },
        }),
      ).toBe("outer");
      expect(waiterRan).toBe(false);
      await expect(
        withAdvisoryLock({ lockPath: target, action: () => Promise.reject(new Error("boom")) }),
      ).rejects.toThrow("boom");
      expect(await withAdvisoryLock({ lockPath: target, action: async () => "reacquired" })).toBe(
        "reacquired",
      );
    });

    it.skipIf(!hasPerl)("keeps perl's environment variables from the perl helper", async () => {
      vi.stubEnv("PERL5OPT", "-MRulesyncNoSuchModule");
      vi.stubEnv("PERL5LIB", testDir);
      try {
        const locked = await withAdvisoryLock({
          lockPath: join(testDir, ".env.lock"),
          helpers: [ADVISORY_LOCK_HELPERS.perl],
          action: async (lock) => lock.locked,
        });
        expect(locked).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("waits for a held lock and runs action once released", async () => {
      const target = lockPath();
      const events: string[] = [];
      let waiter: Promise<string> | undefined;
      try {
        await withAdvisoryLock({
          lockPath: target,
          action: async () => {
            events.push("holder:acquired");
            waiter = withAdvisoryLock({
              lockPath: target,
              timeoutMs: 5_000,
              action: async () => (events.push("waiter:acquired"), "done"),
            });
            waiter.catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
            events.push("holder:releasing");
          },
        });
        expect(await waiter).toBe("done");
        expect(events).toEqual(["holder:acquired", "holder:releasing", "waiter:acquired"]);
      } finally {
        await waiter?.catch(() => {});
      }
    });

    it("spawns the helper detached and throws AdvisoryLockLostError if the helper exits mid-lock", async () => {
      const target = lockPath();
      await expect(
        withAdvisoryLock({
          lockPath: target,
          action: async (lock) => {
            const pid = lock.helperPid;
            expect(pid).toBeGreaterThan(0);
            // Killing `-pid` with signal 0 succeeds only when the helper leads
            // its own detached process group (keeping it out of terminal SIGINT).
            expect(() => process.kill(-pid!, 0)).not.toThrow();
            process.kill(-pid!, "SIGKILL");
            await waitUntilLockLost(lock);
            // What a writer's `beforeRename` check does before replacing a file.
            lock.assertHeld();
            return "should-not-succeed";
          },
        }),
      ).rejects.toThrow(AdvisoryLockLostError);
    });

    it("does not fail an action that completed before the helper exited", async () => {
      const target = lockPath();
      const result = await withAdvisoryLock({
        lockPath: target,
        action: async (lock) => {
          process.kill(-lock.helperPid!, "SIGKILL");
          await waitUntilLockLost(lock);
          return "done";
        },
      });
      expect(result).toBe("done");
    });

    it.skipIf(!hasPerl)("coordinates mutual exclusion with darwin perl helper", async () => {
      const target = lockPath();
      await withAdvisoryLock({
        lockPath: target,
        platform: "darwin",
        action: async () => await expect(contend(target)).rejects.toThrow(AdvisoryLockTimeoutError),
      });
    });

    it.skipIf(!hasPython3)(
      "coordinates mutual exclusion with isolated python3 helper",
      async () => {
        const target = lockPath();
        // Decoy `fcntl.py` beside the lock confirms `python3 -I -S` ignores CWD modules.
        await writeFileContent(
          join(testDir, ".config", "muse", "fcntl.py"),
          'raise RuntimeError("shadowed")\n',
        );
        await withAdvisoryLock({
          lockPath: target,
          helpers: [ADVISORY_LOCK_HELPERS.python3],
          action: async () =>
            await expect(contend(target)).rejects.toThrow(AdvisoryLockTimeoutError),
        });
      },
    );

    it("falls back on ENOENT, fails closed or honours opt-out when helpers are missing, and reports a helper that fails", async () => {
      const target = lockPath();
      let ran = false;
      const run = (helpers: readonly AdvisoryLockHelperSpec[], allowUnlocked = false) =>
        withAdvisoryLock({
          lockPath: target,
          helpers,
          allowUnlocked,
          action: async (lock) => ((ran = true), lock.locked),
        });
      if (availableFallbackHelper !== undefined) {
        expect(await run([MISSING_HELPER, availableFallbackHelper])).toBe(true);
      }
      ran = false;
      await expect(run([MISSING_HELPER])).rejects.toThrow(AdvisoryLockUnavailableError);
      const failure = await run([FAILING_HELPER]).catch((error: unknown) => error);
      expect(isAdvisoryLockError(failure)).toBe(true);
      expect((failure as Error).message).toMatch(/exit code 2.*boom/);
      // A helper that cannot be started at all (a directory: EACCES).
      expect(
        isAdvisoryLockError(
          await run([{ ...MISSING_HELPER, command: testDir }]).catch((error: unknown) => error),
        ),
      ).toBe(true);
      expect(ran).toBe(false);

      const logger = createMockLogger();
      expect(
        await withAdvisoryLock({
          lockPath: target,
          helpers: [MISSING_HELPER],
          allowUnlocked: true,
          logger,
          action: async (lock) => lock.locked,
        }),
      ).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`${ALLOW_UNLOCKED_WRITES_ENV}=1`),
      );
    });

    it("does not chown a lock file when directory or lock inode swaps to an adjacent 64-bit value", async () => {
      const base = 2n ** 60n;
      const runAsRoot = async (
        target: string,
        dirInodes: [bigint, bigint],
        fileInodes: [bigint, bigint],
      ) => {
        const chownCalls: Array<[number, number]> = [];
        lockOwnerTest.current = {
          dirPath: dirname(target),
          lockPath: target,
          dirInodes,
          fileInodes,
          dirStatCall: 0,
          chownCalls,
        };
        const getuidSpy = vi.spyOn(process, "getuid").mockReturnValue(0);
        try {
          await withAdvisoryLock({
            lockPath: target,
            helpers: [MISSING_HELPER],
            allowUnlocked: true,
            action: async () => "ok",
          });
        } finally {
          getuidSpy.mockRestore();
          lockOwnerTest.current = undefined;
        }
        return chownCalls;
      };

      expect(
        await runAsRoot(join(testDir, "dir-swap.lock"), [base, base + 1n], [base, base]),
      ).toEqual([]);
      expect(
        await runAsRoot(join(testDir, "file-swap.lock"), [base, base], [base, base + 1n]),
      ).toEqual([]);
      expect(
        await runAsRoot(join(testDir, "same.lock"), [base, base], [base + 1n, base + 1n]),
      ).toEqual([[1000, 1000]]);
    });
  });
});
