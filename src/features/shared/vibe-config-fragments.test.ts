import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import {
  describeVibeConfigFragmentsSettingKeys,
  readVibeConfigFragments,
  readVibeConfigFragmentsForWarning,
} from "./vibe-config-fragments.js";

describe("vibe-config-fragments", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const writeFragment = async (fileName: string, content: string): Promise<void> => {
    await ensureDir(join(testDir, ".vibe", "config.d"));
    await writeFileContent(join(testDir, ".vibe", "config.d", fileName), content);
  };

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
  });

  afterEach(async () => {
    await cleanup();
  });

  it("reads nothing when there is no config.d directory", async () => {
    expect(await readVibeConfigFragments({ outputRoot: testDir })).toEqual([]);
  });

  it("reads the .toml fragments in file-name order, skipping hidden and other files", async () => {
    await writeFragment("b.toml", 'theme = "b"');
    await writeFragment("a.toml", 'theme = "a"');
    await writeFragment(".hidden.toml", 'theme = "hidden"');
    await writeFragment("c.toml.bak", 'theme = "backup"');
    await ensureDir(join(testDir, ".vibe", "config.d", "dir.toml"));

    expect(await readVibeConfigFragments({ outputRoot: testDir })).toEqual([
      { fileName: "a.toml", config: { theme: "a" } },
      { fileName: "b.toml", config: { theme: "b" } },
    ]);
  });

  it("warns and reads nothing for a warning-only read of an invalid fragment", async () => {
    await writeFragment("a.toml", "[tools");
    const logger = createMockLogger();

    expect(await readVibeConfigFragmentsForWarning({ outputRoot: testDir, logger })).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("a.toml"));
  });

  it("describes the fragments that set any of the keys", () => {
    expect(
      describeVibeConfigFragmentsSettingKeys({
        fragments: [
          { fileName: "a.toml", config: { tools: {}, theme: "x", disabled_tools: [] } },
          { fileName: "b.toml", config: { theme: "x" } },
        ],
        keys: ["tools", "disabled_tools"],
      }),
    ).toEqual(['"a.toml" (tools, disabled_tools)']);
  });
});
