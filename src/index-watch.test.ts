import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULES_FEATURE_SUBDIR,
  RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH,
} from "./constants/rulesync-paths.js";
import { watch, type WatchHandle, type WatchOptions } from "./index.js";
import { setupTestDirectory } from "./test-utils/test-directories.js";

describe("watch", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it("rejects a missing primary input root before watching", async () => {
    await expect(watch({ run: async () => {}, onError: vi.fn() })).rejects.toThrow("rulesync init");
  });

  it(
    "watches the configured sources and local config after a failed run",
    { timeout: 25000 },
    async () => {
      const configPath = join("config", "custom.jsonc");
      const rulesDir = join(testDir, "sources", RULES_FEATURE_SUBDIR);
      const rule = join(rulesDir, "a.md");
      const ignored = join(testDir, "sources", "README.md");
      const local = join(testDir, "config", RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH);
      await mkdir(join(testDir, "config"));
      await mkdir(rulesDir, { recursive: true });
      await writeFile(join(testDir, configPath), JSON.stringify({ inputRoots: ["sources"] }));

      const failure = new Error("failed run");
      const completed: string[] = [];
      const run = vi.fn<WatchOptions["run"]>(async ({ triggers }) => {
        if (triggers.includes(rule) && !triggers.includes(local)) throw failure;
        completed.push(...triggers);
      });
      const onError = vi.fn<WatchOptions["onError"]>();
      const handle: WatchHandle = await watch({ configPath, run, onError, debounceMs: 25 });
      try {
        await writeFile(ignored, "ignored");
        await writeFile(rule, "first edit");
        await vi.waitFor(
          () =>
            expect(onError).toHaveBeenCalledWith({
              error: failure,
              triggers: expect.arrayContaining([rule]),
            }),
          { timeout: 10000 },
        );
        await writeFile(local, "{}");
        await vi.waitFor(() => expect(completed).toContain(local), { timeout: 10000 });
        expect(run.mock.calls.flatMap(([batch]) => batch.triggers)).not.toContain(ignored);
      } finally {
        await handle.close();
      }
    },
  );

  it("waits for an active callback when closed", { timeout: 15000 }, async () => {
    const rulesDir = join(testDir, "sources", RULES_FEATURE_SUBDIR);
    await mkdir(rulesDir, { recursive: true });
    const gate = Promise.withResolvers<void>();
    const run = vi.fn(async () => gate.promise);
    const handle = await watch({ inputRoots: ["sources"], run, onError: vi.fn(), debounceMs: 1 });
    try {
      await writeFile(join(rulesDir, "a.md"), "edit");
      await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 10000 });
      const closed = vi.fn();
      const closing = handle.close().then(closed);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).not.toHaveBeenCalled();
      gate.resolve();
      await closing;
      expect(closed).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await handle.close();
    }
  });
});
