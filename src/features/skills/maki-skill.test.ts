import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makiGlobalConfigDir } from "../../constants/maki-paths.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { MakiSkill } from "./maki-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("MakiSkill", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const makeRulesyncSkill = (targets: string[]) =>
    new RulesyncSkill({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: "release-checklist",
      frontmatter: {
        name: "release-checklist",
        description: "Run the release checklist",
        targets,
      } as never,
      body: "Check every item before tagging.",
      validate: true,
    });

  it("should use .maki/skills and the user skills directory", () => {
    expect(MakiSkill.getSettablePaths().relativeDirPath).toBe(join(".maki", "skills"));
    expect(MakiSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(makiGlobalConfigDir(), "skills"),
    );
  });

  it("should write SKILL.md under .maki/skills/<name>", () => {
    const skill = MakiSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["maki"]),
    });
    expect(skill).toBeInstanceOf(MakiSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".maki", "skills"));
    expect(skill.getDirName()).toBe("release-checklist");
    expect(skill.getFrontmatter()).toMatchObject({
      name: "release-checklist",
      description: "Run the release checklist",
    });
  });

  it("should only target maki or wildcard skills", () => {
    expect(MakiSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(MakiSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["maki"]))).toBe(true);
    expect(MakiSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["cursor"]))).toBe(false);
  });
});
