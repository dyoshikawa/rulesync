import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "./constants/rulesync-paths.js";
import { watch } from "./index.js";
import { setupTestDirectory } from "./test-utils/test-directories.js";

it("passes a saved rule's path to the watch callback", { timeout: 15000 }, async () => {
  const { testDir, cleanup } = await setupTestDirectory();
  onTestFinished(cleanup);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(testDir);
  onTestFinished(() => cwd.mockRestore());

  const rules = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
  await mkdir(rules, { recursive: true });
  const rule = join(rules, "example.md");
  const saved = Promise.withResolvers<string[]>();
  const handle = await watch({
    run: async ({ triggers }) => saved.resolve(triggers),
    onError: ({ error }) => saved.reject(error),
  });
  onTestFinished(handle.close);

  await writeFile(rule, "# Example");
  await expect(saved.promise).resolves.toContain(rule);
});
