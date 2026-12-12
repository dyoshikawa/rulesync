import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { FxSkill } from "./fx-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";
import { SkillsProcessor } from "./skills-processor.js";

describe("FxSkill", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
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

  it("should use ~/.fx/skills", () => {
    expect(FxSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(join(".fx", "skills"));
  });

  it("should be a global-only skills target", () => {
    expect(SkillsProcessor.getToolTargets({ global: true })).toContain("fx");
    expect(SkillsProcessor.getToolTargets()).not.toContain("fx");
  });

  it("should write SKILL.md under ~/.fx/skills/<name>", () => {
    const skill = FxSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["fx"]),
      global: true,
    });
    expect(skill).toBeInstanceOf(FxSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".fx", "skills"));
    expect(skill.getDirName()).toBe("release-checklist");
  });

  it("should only target fx or wildcard skills", () => {
    expect(FxSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(FxSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["fx"]))).toBe(true);
    expect(FxSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["cursor"]))).toBe(false);
  });
});
