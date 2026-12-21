import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { AgentsmdSkill } from "./agentsmd-skill.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("AgentsmdSkill", () => {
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
    it("should return .agents/skills as relativeDirPath", () => {
      const paths = AgentsmdSkill.getSettablePaths();
      expect(paths.relativeDirPath).toBe(join(".agents", "skills"));
    });

    it("should throw error when global is true", () => {
      expect(() => AgentsmdSkill.getSettablePaths({ global: true })).toThrow(
        "AgentsmdSkill does not support global mode.",
      );
    });
  });

  describe("constructor", () => {
    it("should create instance with valid content", () => {
      const skill = new AgentsmdSkill({
        outputRoot: testDir,
        relativeDirPath: join(".agents", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
        },
        body: "This is the body of the agentsmd skill.",
        validate: true,
      });

      expect(skill).toBeInstanceOf(AgentsmdSkill);
      expect(skill.getBody()).toBe("This is the body of the agentsmd skill.");
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });
  });

  describe("fromDir", () => {
    it("should create instance from valid skill directory", async () => {
      const skillDir = join(testDir, ".agents", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: Test Skill
description: Test skill description
---

This is the body of the agentsmd skill.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await AgentsmdSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill).toBeInstanceOf(AgentsmdSkill);
      expect(skill.getBody()).toBe("This is the body of the agentsmd skill.");
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });

    it("should report an empty description to its caller, as the native target does", async () => {
      // Same file on disk, so importing it through this target has to report
      // what importing it as an Agent Skill reports.
      const skillDir = join(testDir, ".agents", "skills", "empty-description-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        ["---", "name: empty-description-skill", 'description: ""', "---", "", "Body."].join("\n"),
      );
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const onEmptyDescription = vi.fn();

      try {
        const skill = await AgentsmdSkill.fromDir({
          outputRoot: testDir,
          dirName: "empty-description-skill",
          onEmptyDescription,
        });

        expect(skill.getBody()).toBe("Body.");
        // The loader reports the fact and stays quiet: only the processor knows
        // whether the skill is imported in the end, so the warning is its to give.
        expect(onEmptyDescription).toHaveBeenCalledExactlyOnceWith(join(skillDir, SKILL_FILE_NAME));
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should recover a SKILL.md whose description contains an unquoted colon", async () => {
      const skillDir = join(testDir, ".agents", "skills", "colon-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        [
          "---",
          "name: colon-skill",
          "description: Use this skill when: the user asks about PDFs",
          "---",
          "",
          "Body.",
        ].join("\n"),
      );

      const skill = await AgentsmdSkill.fromDir({ outputRoot: testDir, dirName: "colon-skill" });

      expect(skill.getFrontmatter().description).toBe(
        "Use this skill when: the user asks about PDFs",
      );
    });

    it("should reject invalid frontmatter before warning about an empty description", async () => {
      const skillDir = join(testDir, ".agents", "skills", "invalid-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        ["---", "name: 123", 'description: ""', "---", "", "Body."].join("\n"),
      );
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      try {
        await expect(
          AgentsmdSkill.fromDir({ outputRoot: testDir, dirName: "invalid-skill" }),
        ).rejects.toThrow(/Invalid frontmatter/);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should throw error when SKILL.md not found", async () => {
      const skillDir = join(testDir, ".agents", "skills", "empty-skill");
      await ensureDir(skillDir);

      await expect(
        AgentsmdSkill.fromDir({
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

      const agentsmdSkill = AgentsmdSkill.fromRulesyncSkill({
        rulesyncSkill,
        validate: true,
      });

      expect(agentsmdSkill).toBeInstanceOf(AgentsmdSkill);
      expect(agentsmdSkill.getBody()).toBe("Test body content");
      expect(agentsmdSkill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
      });
    });

    it("should report the same spec violations the native writer would", () => {
      const logger = createMockLogger();
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "My_Bad--Name",
        frontmatter: { name: "My_Bad--Name", description: "Test skill description" },
        body: "Test body content",
        validate: true,
      });

      AgentsmdSkill.fromRulesyncSkill({ rulesyncSkill, logger });

      expect(
        logger.warn.mock.calls.some(([message]) =>
          String(message).includes("lowercase letters, digits and single hyphens"),
        ),
      ).toBe(true);
    });

    it("should emit the same frontmatter as the native writer that owns .agents/skills/", () => {
      // Both targets resolve to `.agents/skills/<name>/SKILL.md`, so whichever
      // runs last must not change the file or drop the Agent Skills fields.
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
          agentsskills: {
            license: "Apache-2.0",
            compatibility: "Requires Python 3.14+ and uv",
            metadata: { version: 1 },
            "allowed-tools": ["Read", "Bash(git:*)"],
          },
        },
        body: "Test body content",
        validate: true,
      });

      const agentsmdSkill = AgentsmdSkill.fromRulesyncSkill({ rulesyncSkill });
      const agentsSkillsSkill = AgentsSkillsSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(agentsmdSkill.getFrontmatter()).toEqual(agentsSkillsSkill.getFrontmatter());
      expect(agentsmdSkill.getFrontmatter()).toEqual({
        name: "test-skill",
        description: "Test skill description",
        license: "Apache-2.0",
        compatibility: "Requires Python 3.14+ and uv",
        metadata: { version: "1" },
        "allowed-tools": "Read Bash(git:*)",
      });
    });

    it("should emit the opted-in agentsskills disable-model-invocation exactly as the native writer does", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
          agentsskills: { "disable-model-invocation": true },
        },
        body: "Test body content",
        validate: true,
      });

      const agentsmdSkill = AgentsmdSkill.fromRulesyncSkill({ rulesyncSkill });
      const agentsSkillsSkill = AgentsSkillsSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(agentsmdSkill.getFrontmatter()).toEqual(agentsSkillsSkill.getFrontmatter());
      expect(agentsmdSkill.getFrontmatter()).toEqual({
        name: "test-skill",
        description: "Test skill description",
        "disable-model-invocation": true,
      });
    });

    it("should emit root-level license/compatibility/metadata exactly as the native writer does", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "root-fields",
        frontmatter: {
          name: "root-fields",
          description: "Root-level standard fields",
          license: "MIT",
          compatibility: { runtime: "node" },
          metadata: { version: 1 },
        },
        body: "Body",
        validate: true,
      });

      const agentsmdSkill = AgentsmdSkill.fromRulesyncSkill({ rulesyncSkill });
      const agentsSkillsSkill = AgentsSkillsSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(agentsmdSkill.getFrontmatter()).toEqual(agentsSkillsSkill.getFrontmatter());
      expect(agentsmdSkill.getFrontmatter()).toEqual({
        name: "root-fields",
        description: "Root-level standard fields",
        license: "MIT",
        compatibility: "runtime: node",
        metadata: { version: "1" },
      });
    });

    it("should let the agentsskills section override the root-level license/compatibility/metadata", () => {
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
          agentsskills: {
            license: "Apache-2.0",
            compatibility: "Requires jq",
            metadata: { author: "section" },
          },
        },
        body: "Body",
        validate: true,
      });

      expect(AgentsmdSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter()).toEqual({
        name: "section-wins",
        description: "Section overrides the root-level fields",
        license: "Apache-2.0",
        compatibility: "Requires jq",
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

      expect(AgentsmdSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return true when targets includes 'agentsmd'", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "agentsmd-skill",
        frontmatter: {
          name: "Agentsmd Skill",
          description: "Skill for agentsmd",
          targets: ["copilot", "agentsmd"],
        },
        body: "Test body",
        validate: true,
      });

      expect(AgentsmdSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return false when targets does not include 'agentsmd'", () => {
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

      expect(AgentsmdSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(false);
    });
  });

  describe("toRulesyncSkill", () => {
    it("should throw error because AgentsmdSkill is simulated", () => {
      const skill = new AgentsmdSkill({
        outputRoot: testDir,
        relativeDirPath: join(".agents", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
        },
        body: "Test body",
        validate: true,
      });

      expect(() => skill.toRulesyncSkill()).toThrow(
        "Not implemented because it is a SIMULATED skill.",
      );
    });
  });
});
