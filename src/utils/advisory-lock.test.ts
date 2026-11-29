import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  ADVISORY_LOCK_HELPERS,
  type AdvisoryLockHelperSpec,
  AdvisoryLockTimeoutError,
  AdvisoryLockUnavailableError,
  withAdvisoryLock,
} from "./advisory-lock.js";
import { writeFileContent } from "./file.js";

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

describe("withAdvisoryLock", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => ({ testDir, cleanup } = await setupTestDirectory()));
  afterEach(async () => await cleanup());
  const lockPath = () => join(testDir, ".config", "muse", ".settings.json.lock");

  it("warns and runs unlocked on win32", async () => {
    const logger = createMockLogger();
    expect(
      await withAdvisoryLock({
        lockPath: lockPath(),
        platform: "win32",
        logger,
        action: async () => "ok",
      }),
    ).toBe("ok");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not supported on Windows"));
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
          action: async () => {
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

    it("coordinates mutual exclusion across darwin perl and isolated python3 helpers", async () => {
      const target = lockPath();
      await withAdvisoryLock({
        lockPath: target,
        platform: "darwin",
        action: async () => await expect(contend(target)).rejects.toThrow(AdvisoryLockTimeoutError),
      });
      // Decoy `fcntl.py` beside the lock confirms `python3 -I -S` ignores CWD modules.
      await writeFileContent(
        join(testDir, ".config", "muse", "fcntl.py"),
        'raise RuntimeError("shadowed")\n',
      );
      await withAdvisoryLock({
        lockPath: target,
        helpers: [ADVISORY_LOCK_HELPERS.python3],
        action: async () => await expect(contend(target)).rejects.toThrow(AdvisoryLockTimeoutError),
      });
    });

    it("falls back on ENOENT, fails closed when all helpers are missing, and propagates non-ENOENT errors", async () => {
      const target = lockPath();
      let ran = false;
      const run = (helpers: readonly AdvisoryLockHelperSpec[]) =>
        withAdvisoryLock({ lockPath: target, helpers, action: async () => ((ran = true), "ok") });
      expect(await run([MISSING_HELPER, ADVISORY_LOCK_HELPERS.perl])).toBe("ok");
      ran = false;
      await expect(run([MISSING_HELPER])).rejects.toThrow(AdvisoryLockUnavailableError);
      await expect(run([FAILING_HELPER])).rejects.toThrow(/exit code 2.*boom/);
      expect(ran).toBe(false);
    });
  });
});
