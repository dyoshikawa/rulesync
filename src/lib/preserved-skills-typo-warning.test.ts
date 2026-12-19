import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "../utils/file.js";
import { generate } from "./generate.js";

/**
 * Integration tests for the `preserveUnownedSkills` typo warning, run through
 * the real skills processors (the ones in `generate.test.ts` are mocked), so
 * what counts as a skill on disk is each tool's own layout.
 */
describe("generate with a preserveUnownedSkills list", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    await writeFileContent(
      join(testDir, ".rulesync", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\nBody\n",
    );
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const run = async (params: Partial<ConfigParams>) => {
    const logger = createMockLogger();
    await generate({
      config: new Config({
        outputRoots: [testDir],
        inputRoots: [join(testDir, ".rulesync")],
        features: ["skills"],
        verbose: false,
        delete: true,
        preserveUnownedSkills: ["lark-doc"],
        ...params,
      }),
      logger,
    });
    return vi
      .mocked(logger.warn)
      .mock.calls.map(([message]) => String(message))
      .filter((message) => message.includes("preserveUnownedSkills"));
  };

  it("warns about a listed name when a directory-per-skill tool holds only a <name>.md file", async () => {
    // A stray Markdown file next to Claude Code's skill directories is not a
    // skill, so it must not hide the typo warning.
    await writeFileContent(join(testDir, ".claude", "skills", "lark-doc.md"), "stray");

    expect(await run({ targets: ["claudecode"] })).toEqual([
      '"preserveUnownedSkills" lists "lark-doc", but no skill of that name was found in the ' +
        "skills directories swept by this run; check the name for a typo.",
    ]);
  });

  it("finds a listed name as a <name>.md file for a tool whose skills are flat files", async () => {
    await writeFileContent(join(testDir, ".takt", "facets", "knowledge", "lark-doc.md"), "flat");

    expect(await run({ targets: ["takt"] })).toEqual([]);
  });

  it("finds a listed name as a skill directory", async () => {
    await writeFileContent(join(testDir, ".claude", "skills", "lark-doc", "SKILL.md"), "mine");

    expect(await run({ targets: ["claudecode"] })).toEqual([]);
  });
});
