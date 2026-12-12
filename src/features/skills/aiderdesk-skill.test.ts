import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { AiderdeskSkill } from "./aiderdesk-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("AiderdeskSkill", () => {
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

  it("should use .aider-desk/skills in both scopes", () => {
    const expected = join(".aider-desk", "skills");
    expect(AiderdeskSkill.getSettablePaths().relativeDirPath).toBe(expected);
    expect(AiderdeskSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(expected);
  });

  it("should write SKILL.md under .aider-desk/skills/<name>", () => {
    const skill = AiderdeskSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["aiderdesk"]),
    });

    expect(skill).toBeInstanceOf(AiderdeskSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".aider-desk", "skills"));
    expect(skill.getDirName()).toBe("release-checklist");
    expect(skill.getFrontmatter()).toMatchObject({
      name: "release-checklist",
      description: "Run the release checklist",
    });
    expect(skill.getMainFile()?.body).toContain("Check every item before tagging.");
  });

  it("should only target aiderdesk or wildcard skills", () => {
    expect(AiderdeskSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(AiderdeskSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["aiderdesk"]))).toBe(true);
    expect(AiderdeskSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["cursor"]))).toBe(false);
  });
});
