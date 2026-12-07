import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { CursorSkill } from "./cursor-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("CursorSkill", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return .cursor/skills as relativeDirPath", () => {
      const paths = CursorSkill.getSettablePaths();
      expect(paths.relativeDirPath).toBe(join(".cursor", "skills"));
    });

    it("should return .cursor/skills as relativeDirPath for global mode", () => {
      const paths = CursorSkill.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(join(".cursor", "skills"));
    });
  });

  describe("constructor", () => {
    it("should create instance with valid content", () => {
      const skill = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
        },
        body: "This is the body of the cursor skill.",
        validate: true,
      });

      expect(skill).toBeInstanceOf(CursorSkill);
      expect(skill.getBody()).toBe("This is the body of the cursor skill.");
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });
  });

  describe("fromDir", () => {
    it("should create instance from valid skill directory", async () => {
      const skillDir = join(testDir, ".cursor", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: Test Skill
description: Test skill description
---

This is the body of the cursor skill.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await CursorSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill).toBeInstanceOf(CursorSkill);
      expect(skill.getBody()).toBe("This is the body of the cursor skill.");
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });

    it("should throw error when SKILL.md not found", async () => {
      const skillDir = join(testDir, ".cursor", "skills", "empty-skill");
      await ensureDir(skillDir);

      await expect(
        CursorSkill.fromDir({
          outputRoot: testDir,
          dirName: "empty-skill",
        }),
      ).rejects.toThrow(/SKILL\.md not found/);
    });
  });

  describe("fromRulesyncSkill", () => {
    it("should create instance from RulesyncSkill", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
        },
        body: "Test body content",
        validate: true,
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({
        rulesyncSkill,
        validate: true,
      });

      expect(cursorSkill).toBeInstanceOf(CursorSkill);
      expect(cursorSkill.getBody()).toBe("Test body content");
      expect(cursorSkill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });

    it("should fall back to the root-level license/compatibility/metadata when the cursor section omits them", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "root-fields",
        frontmatter: {
          name: "root-fields",
          description: "Root-level standard fields",
          license: "MIT",
          compatibility: "Requires git",
          metadata: { author: "root" },
        },
        body: "Body",
      });

      const frontmatter = CursorSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter();
      // Cursor models `metadata` alone, so the other root-level fields never
      // reach its frontmatter.
      expect(frontmatter).toEqual({
        name: "root-fields",
        description: "Root-level standard fields",
        metadata: { author: "root" },
      });
    });

    it("should let the cursor section override the root-level license/compatibility/metadata", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "section-wins",
        frontmatter: {
          name: "section-wins",
          description: "Section overrides the root-level fields",
          license: "MIT",
          compatibility: "Requires git",
          metadata: { author: "root" },
          cursor: {
            metadata: { author: "section" },
          },
        },
        body: "Body",
      });

      const frontmatter = CursorSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter();
      expect(frontmatter).toEqual({
        name: "section-wins",
        description: "Section overrides the root-level fields",
        metadata: { author: "section" },
      });
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it("should return true when targets includes '*'", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "all-targets-skill",
        frontmatter: {
          name: "All Targets Skill",
          description: "Skill for all targets",
          targets: ["*"],
        },
        body: "Test body",
        validate: true,
      });

      expect(CursorSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return true when targets includes 'cursor'", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "cursor-skill",
        frontmatter: {
          name: "Cursor Skill",
          description: "Skill for cursor",
          targets: ["copilot", "cursor"],
        },
        body: "Test body",
        validate: true,
      });

      expect(CursorSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return false when targets does not include 'cursor'", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "claudecode-only-skill",
        frontmatter: {
          name: "ClaudeCode Only Skill",
          description: "Skill for claudecode only",
          targets: ["claudecode"],
        },
        body: "Test body",
        validate: true,
      });

      expect(CursorSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(false);
    });
  });

  describe("toRulesyncSkill", () => {
    it("should convert to RulesyncSkill", () => {
      const skill = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill).toBeInstanceOf(RulesyncSkill);
      expect(rulesyncSkill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test description",
        targets: ["*"],
      });
      expect(rulesyncSkill.getBody()).toBe("Test body");
    });

    it("should carry paths/disable-model-invocation/metadata through the cursor section and round-trip", () => {
      const skill = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "scoped-skill",
        frontmatter: {
          name: "Scoped Skill",
          description: "Scoped",
          paths: ["src/**/*.ts"],
          "disable-model-invocation": true,
          metadata: { author: "rulesync" },
        },
        body: "Body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().cursor).toEqual({
        paths: ["src/**/*.ts"],
        "disable-model-invocation": true,
        metadata: { author: "rulesync" },
      });

      const roundTripped = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      const fm = roundTripped.getFrontmatter();
      expect(fm.paths).toEqual(["src/**/*.ts"]);
      expect(fm["disable-model-invocation"]).toBe(true);
      expect(fm.metadata).toEqual({ author: "rulesync" });
    });

    it("should round-trip the Custom Modes badge fields icon and color through the cursor section", () => {
      const skill = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "badge-skill",
        frontmatter: {
          name: "badge-skill",
          description: "Badged",
          icon: "rocket",
          color: "purple",
        },
        body: "Body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().cursor).toEqual({ icon: "rocket", color: "purple" });

      const roundTripped = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(roundTripped.getFrontmatter().icon).toBe("rocket");
      expect(roundTripped.getFrontmatter().color).toBe("purple");
      // Cursor falls back to its default badge for unknown values, so they are not rejected.
      expect(
        CursorSkill.fromRulesyncSkill({
          rulesyncSkill: new RulesyncSkill({
            dirName: "odd-badge",
            frontmatter: {
              name: "odd-badge",
              description: "d",
              targets: ["cursor"],
              cursor: { icon: "not-a-real-icon" },
            },
            body: "Body",
          }),
        }).getFrontmatter().icon,
      ).toBe("not-a-real-icon");
    });

    it("should normalize the legacy globs field into paths on import and never emit it", () => {
      const legacy = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "legacy-skill",
        frontmatter: {
          name: "legacy-skill",
          description: "Legacy",
          globs: ["src/**/*.ts"],
        },
        body: "Body",
        validate: true,
      });
      expect(legacy.toRulesyncSkill().getFrontmatter().cursor).toEqual({
        paths: ["src/**/*.ts"],
      });
      const regenerated = CursorSkill.fromRulesyncSkill({
        rulesyncSkill: legacy.toRulesyncSkill(),
      });
      expect(regenerated.getFrontmatter().paths).toEqual(["src/**/*.ts"]);
      expect(regenerated.getFrontmatter()).not.toHaveProperty("globs");

      // `paths` wins when both are present, matching Cursor's own precedence.
      const both = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "both-skill",
        frontmatter: {
          name: "both-skill",
          description: "Both",
          paths: "docs/**",
          globs: ["src/**/*.ts"],
        },
        body: "Body",
        validate: true,
      });
      expect(both.toRulesyncSkill().getFrontmatter().cursor).toEqual({ paths: "docs/**" });
    });

    it("should pick up root-level disable-model-invocation when cursor section omits it", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "root-default",
        frontmatter: {
          name: "Root Default",
          description: "Root-level flag",
          "disable-model-invocation": true,
        },
        body: "Body",
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(cursorSkill.getFrontmatter()["disable-model-invocation"]).toBe(true);
    });

    it("should let cursor disable-model-invocation override the root-level value", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "override",
        frontmatter: {
          name: "Override",
          description: "Cursor opts out of root default",
          "disable-model-invocation": true,
          cursor: { "disable-model-invocation": false },
        },
        body: "Body",
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(cursorSkill.getFrontmatter()["disable-model-invocation"]).toBe(false);
    });

    it("should pick up root-level user-invocable when cursor section omits it (issue #2399)", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "root-user-invocable",
        frontmatter: {
          name: "Root User Invocable",
          description: "Root-level flag",
          "user-invocable": false,
        },
        body: "Body",
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(cursorSkill.getFrontmatter()["user-invocable"]).toBe(false);
    });

    it("should let cursor user-invocable override the root-level value", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "override-user-invocable",
        frontmatter: {
          name: "Override",
          description: "Cursor opts out of root default",
          "user-invocable": false,
          cursor: { "user-invocable": true },
        },
        body: "Body",
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(cursorSkill.getFrontmatter()["user-invocable"]).toBe(true);
    });

    it("should round-trip user-invocable into the cursor section on import", () => {
      const skill = new CursorSkill({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "skills"),
        dirName: "model-only",
        frontmatter: {
          name: "Model Only",
          description: "Hidden from slash commands",
          "user-invocable": false,
        },
        body: "Body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      // It lands in the `cursor:` section rather than at the root, matching
      // grokbuild-skill.ts — the root key is a shared default across targets.
      expect(rulesyncSkill.getFrontmatter().cursor).toEqual({ "user-invocable": false });
      expect(rulesyncSkill.getFrontmatter()["user-invocable"]).toBeUndefined();
      expect(
        CursorSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter()["user-invocable"],
      ).toBe(false);
    });

    it("should omit user-invocable when neither root nor cursor set it", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "no-user-invocable",
        frontmatter: { name: "No Flag", description: "No flag" },
        body: "Body",
      });

      expect(
        CursorSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter()["user-invocable"],
      ).toBeUndefined();
    });

    it("should omit disable-model-invocation when neither root nor cursor set it", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "no-flag",
        frontmatter: { name: "No Flag", description: "No flag" },
        body: "Body",
      });

      const cursorSkill = CursorSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(cursorSkill.getFrontmatter()["disable-model-invocation"]).toBeUndefined();
    });
  });

  describe("forDeletion", () => {
    it("should create minimal instance for deletion", () => {
      const skill = CursorSkill.forDeletion({
        dirName: "cleanup",
        relativeDirPath: join(".cursor", "skills"),
      });

      expect(skill.getDirName()).toBe("cleanup");
      expect(skill.getRelativeDirPath()).toBe(join(".cursor", "skills"));
      expect(skill.getGlobal()).toBe(false);
    });

    it("should use process.cwd() as default outputRoot", () => {
      const skill = CursorSkill.forDeletion({
        dirName: "cleanup",
        relativeDirPath: join(".cursor", "skills"),
      });

      expect(skill).toBeInstanceOf(CursorSkill);
      expect(skill.getOutputRoot()).toBe(testDir);
    });

    it("should create instance with empty frontmatter for deletion", () => {
      const skill = CursorSkill.forDeletion({
        dirName: "to-delete",
        relativeDirPath: join(".cursor", "skills"),
      });

      expect(skill.getFrontmatter()).toEqual({
        name: "",
        description: "",
      });
      expect(skill.getBody()).toBe("");
    });
  });
});
