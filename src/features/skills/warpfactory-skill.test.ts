import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RulesyncSkill } from "./rulesync-skill.js";
import { SkillsProcessor } from "./skills-processor.js";
import { WarpfactorySkill } from "./warpfactory-skill.js";

describe("WarpfactorySkill", () => {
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

  it("should use factory/skills and be a project-only target", () => {
    expect(WarpfactorySkill.getSettablePaths().relativeDirPath).toBe(join("factory", "skills"));
    expect(SkillsProcessor.getToolTargets()).toContain("warpfactory");
    expect(SkillsProcessor.getToolTargets({ global: true })).not.toContain("warpfactory");
  });

  it("should write SKILL.md under factory/skills/<name>", () => {
    const skill = WarpfactorySkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["warpfactory"]),
    });

    expect(skill).toBeInstanceOf(WarpfactorySkill);
    expect(skill.getRelativeDirPath()).toBe(join("factory", "skills"));
    expect(skill.getDirName()).toBe("release-checklist");
    expect(skill.getMainFile()?.frontmatter).toEqual({
      name: "release-checklist",
      description: "Run the release checklist",
    });
  });

  it("should only target warpfactory or wildcard skills", () => {
    expect(WarpfactorySkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(WarpfactorySkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["warpfactory"]))).toBe(
      true,
    );
    expect(WarpfactorySkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["warp"]))).toBe(false);
  });

  it("should leave the factory's own skills out of the --delete sweep", async () => {
    await writeFileContent(
      join(testDir, "factory", "skills", "code-review", "SKILL.md"),
      "---\nname: code-review\ndescription: Review code.\n---\nReview it.\n",
    );

    const processor = new SkillsProcessor({
      outputRoot: testDir,
      toolTarget: "warpfactory",
      logger: createMockLogger(),
    });

    expect(await processor.loadToolDirsToDelete()).toEqual([]);
    expect(await processor.loadToolDirs()).toHaveLength(1);
  });
});
