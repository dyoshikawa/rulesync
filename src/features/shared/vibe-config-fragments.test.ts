import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeVibeConfigFragment } from "../../test-utils/vibe-config-fragment.js";
import { ensureDir } from "../../utils/file.js";
import {
  describeVibeConfigFragmentsSettingKeys,
  readVibeConfigFragments,
  readVibeConfigFragmentsForWarning,
} from "./vibe-config-fragments.js";

describe("vibe-config-fragments", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const writeFragment = (fileName: string, content: string): Promise<void> =>
    writeVibeConfigFragment({ homeDir: testDir, fileName, lines: [content] });

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
  });

  afterEach(async () => {
    await cleanup();
  });

  it("sorts names by code point, as Vibe does", async () => {
    // U+FF61 sorts before U+1F600, but after its first UTF-16 unit.
    const names = ["\uff61.toml", "\u{1f600}.toml"];
    for (const name of names.toReversed()) await writeFragment(name, "");

    const fragments = await readVibeConfigFragments({ outputRoot: testDir });

    expect(fragments.map(({ fileName }) => fileName)).toEqual(names);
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
