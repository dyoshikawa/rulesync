import { randomBytes } from "node:crypto";
import { join } from "node:path";

// Not an import: some test files mock `node:fs`.
const { mkdirSync, rmSync } = process.getBuiltinModule("node:fs");

// Store the original cwd at module load time, before any mocks are applied
const originalCwd = process.cwd();

// In memory where `test-root-global-setup.ts` found room for it.
const testsDir = process.env.RULESYNC_TEST_ROOT || join(originalCwd, "tmp", "tests");

/**
 * Helper for test setup and cleanup
 * Returns an object with testDir path and cleanup function
 *
 * Both use the synchronous calls of Node.js. Most tests make a directory, and the
 * recursive `rm()` of `node:fs/promises` alone takes over a millisecond, about as
 * long as such a test.
 */
export async function setupTestDirectory({ home }: { home: boolean } = { home: false }): Promise<{
  testDir: string;
  cleanup: () => Promise<void>;
}> {
  const testDir = home
    ? join(testsDir, "home", randomString(16))
    : join(testsDir, "projects", randomString(16));
  mkdirSync(testDir, { recursive: true });

  const cleanup = async () => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Left behind, as by a test that made a directory unreadable.
    }
  };
  return { testDir, cleanup };
}

function randomString(length: number) {
  return randomBytes(length).toString("base64url").slice(0, length);
}
