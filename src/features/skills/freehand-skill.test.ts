import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FreehandSkill } from "./freehand-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";
import { SkillsProcessor } from "./skills-processor.js";

describe("FreehandSkill", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalFreehandHome = process.env.FREEHAND_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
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

  it("should use ~/.freehand/skills, or skills/ under FREEHAND_HOME", () => {
    expect(FreehandSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".freehand", "skills"),
    );

    process.env.FREEHAND_HOME = join(testDir, "custom-freehand");
    expect(FreehandSkill.getSettablePaths({ global: true }).relativeDirPath).toBe("skills");
  });

  it("should be a global-only skills target", () => {
    expect(SkillsProcessor.getToolTargets({ global: true })).toContain("freehand");
    expect(SkillsProcessor.getToolTargets()).not.toContain("freehand");
  });

  it("should write SKILL.md under ~/.freehand/skills/<name>", () => {
    const skill = FreehandSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["freehand"]),
      global: true,
    });
    expect(skill).toBeInstanceOf(FreehandSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".freehand", "skills"));
    expect(skill.getDirName()).toBe("release-checklist");
  });

  it("should only target freehand or wildcard skills", () => {
    expect(FreehandSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(FreehandSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["freehand"]))).toBe(true);
    expect(FreehandSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["cursor"]))).toBe(false);
  });

  it("should import a skill from FREEHAND_HOME into the rulesync home", async () => {
    const freehandHome = join(testDir, "custom-freehand");
    process.env.FREEHAND_HOME = freehandHome;
    process.env.HOME_DIR = testDir;
    await writeFileContent(
      join(freehandHome, "skills", "release-checklist", "SKILL.md"),
      [
        "---",
        "name: release-checklist",
        "description: Run the release checklist",
        "---",
        "Check every item.",
      ].join("\n"),
    );

    const skill = await FreehandSkill.fromDir({
      outputRoot: freehandHome,
      dirName: "release-checklist",
      global: true,
    });
    const rulesyncSkill = skill.toRulesyncSkill();

    expect(rulesyncSkill.getOutputRoot()).toBe(testDir);
    expect(rulesyncSkill.getFrontmatter().name).toBe("release-checklist");
  });

  it("should write and read back the root disable-model-invocation flag", async () => {
    const rulesyncSkill = new RulesyncSkill({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: "deploy",
      frontmatter: {
        name: "deploy",
        description: "Deploy by hand",
        targets: ["*"],
        "disable-model-invocation": true,
      },
      body: "Deploy.",
      validate: true,
    });

    const skill = FreehandSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill,
      global: true,
    });
    expect(skill.getFrontmatter()["disable-model-invocation"]).toBe(true);

    await writeFileContent(
      join(testDir, ".freehand", "skills", "deploy", "SKILL.md"),
      [
        "---",
        "name: deploy",
        "description: Deploy by hand",
        "disable-model-invocation: true",
        "---",
        "Deploy.",
      ].join("\n"),
    );
    const imported = (
      await FreehandSkill.fromDir({ outputRoot: testDir, dirName: "deploy", global: true })
    ).toRulesyncSkill();
    expect(imported.getFrontmatter()["disable-model-invocation"]).toBe(true);
    expect(imported.getFrontmatter().agentsskills).toBeUndefined();
  });

  it("should leave the flag out when the rulesync skill does not set it", () => {
    const skill = FreehandSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["*"]),
      global: true,
    });
    expect(skill.getFrontmatter()).not.toHaveProperty("disable-model-invocation");
  });
});
