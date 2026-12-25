import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileBuffer, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodePluginSkill } from "./claudecode-plugin-skill.js";
import {
  ClaudecodeSkill,
  type ClaudecodeSkillFrontmatter,
  ClaudecodeSkillFrontmatterSchema,
  checkNestedSkillsRoot,
  deriveNestedSkillPaths,
} from "./claudecode-skill.js";
import { RulesyncSkill, type RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";

describe("ClaudecodeSkill", () => {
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

  describe("constructor", () => {
    it("should create a ClaudecodeSkill with valid frontmatter and body", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill description",
      };

      const skill = new ClaudecodeSkill({
        dirName: "test-skill",
        frontmatter,
        body: "This is a test skill body",
        otherFiles: [],
      });

      expect(skill.getFrontmatter()).toEqual(frontmatter);
      expect(skill.getBody()).toBe("This is a test skill body");
      expect(skill.getOtherFiles()).toEqual([]);
    });

    it("should validate frontmatter by default", () => {
      const invalidFrontmatter = {
        name: 123, // Should be string
        description: true, // Should be string
      } as any;

      expect(() => {
        const skill = new ClaudecodeSkill({
          dirName: "invalid-skill",
          frontmatter: invalidFrontmatter,
          body: "Test body",
          otherFiles: [],
        });
        return skill;
      }).toThrow();
    });

    it("should skip validation when validate is false", () => {
      const invalidFrontmatter = {
        name: 123,
        description: true,
      } as any;

      expect(() => {
        const skill = new ClaudecodeSkill({
          dirName: "invalid-skill",
          frontmatter: invalidFrontmatter,
          body: "Test body",
          otherFiles: [],
          validate: false,
        });
        return skill;
      }).not.toThrow();
    });

    it("should handle allowed-tools configuration", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "restricted-skill",
        description: "Skill with tool restrictions",
        "allowed-tools": ["Bash", "Read", "Write"],
      };

      const skill = new ClaudecodeSkill({
        dirName: "restricted-skill",
        frontmatter,
        body: "Restricted skill body",
        otherFiles: [],
      });

      expect(skill.getFrontmatter()["allowed-tools"]).toEqual(["Bash", "Read", "Write"]);
    });

    it("should use default relativeDirPath", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill",
      };

      const skill = new ClaudecodeSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter,
        body: "Test body",
      });

      expect(skill.getRelativeDirPath()).toBe(join(".claude", "skills"));
    });

    it("should accept custom relativeDirPath", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill",
      };

      const skill = new ClaudecodeSkill({
        outputRoot: testDir,
        relativeDirPath: join("custom", "skills"),
        dirName: "test-skill",
        frontmatter,
        body: "Test body",
      });

      expect(skill.getRelativeDirPath()).toBe(join("custom", "skills"));
    });

    it("should support global mode", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "global-skill",
        description: "Global skill",
      };

      const skill = new ClaudecodeSkill({
        dirName: "global-skill",
        frontmatter,
        body: "Global skill body",
        global: true,
      });

      expect(skill.getGlobal()).toBe(true);
    });
  });

  describe("validate", () => {
    it("should validate successfully with valid frontmatter", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "valid-skill",
        description: "Valid skill description",
      };

      const skill = new ClaudecodeSkill({
        dirName: "valid-skill",
        frontmatter,
        body: "Valid body",
        validate: false,
      });

      const result = skill.validate();
      expect(result.success).toBe(true);
    });

    it("should fail validation with invalid frontmatter", () => {
      const invalidFrontmatter = {
        name: 123,
        description: true,
      } as any;

      const skill = new ClaudecodeSkill({
        dirName: "invalid-skill",
        frontmatter: invalidFrontmatter,
        body: "Test body",
        validate: false,
      });

      const result = skill.validate();
      expect(result.success).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
    });

    it("should fail validation when mainFile is undefined", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill",
      };

      const skill = new ClaudecodeSkill({
        dirName: "test-skill",
        frontmatter,
        body: "Test body",
        validate: false,
      });

      // Manually set mainFile to undefined to test this edge case
      (skill as any).mainFile = undefined;

      const result = skill.validate();
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("SKILL.md file does not exist");
    });
  });

  describe("getSettablePaths", () => {
    it("should return default paths", () => {
      const paths = ClaudecodeSkill.getSettablePaths();
      expect(paths.relativeDirPath).toBe(join(".claude", "skills"));
      expect(paths.alternativeSkillRoots).toEqual([join(".claude", "scheduled-tasks")]);
    });

    it("should return same paths for global mode", () => {
      const paths = ClaudecodeSkill.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(join(".claude", "skills"));
      expect(paths.alternativeSkillRoots).toEqual([join(".claude", "scheduled-tasks")]);
    });
  });

  describe("toRulesyncSkill", () => {
    it("should convert to RulesyncSkill without allowed-tools", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test description",
      };

      const skill = new ClaudecodeSkill({
        dirName: "test-skill",
        frontmatter,
        body: "Test body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.name).toBe("test-skill");
      expect(rulesyncFrontmatter.description).toBe("Test description");
      expect(rulesyncFrontmatter.claudecode).toBeUndefined();
      expect(rulesyncSkill.getBody()).toBe("Test body");
    });

    it("should convert to RulesyncSkill with allowed-tools", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "restricted-skill",
        description: "Restricted skill",
        "allowed-tools": ["Bash", "Read"],
      };

      const skill = new ClaudecodeSkill({
        dirName: "restricted-skill",
        frontmatter,
        body: "Restricted body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.name).toBe("restricted-skill");
      expect(rulesyncFrontmatter.description).toBe("Restricted skill");
      expect(rulesyncFrontmatter.claudecode).toEqual({
        "allowed-tools": ["Bash", "Read"],
      });
    });

    it("should convert to RulesyncSkill with disallowed-tools", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "restricted-skill",
        description: "Restricted skill",
        "disallowed-tools": ["Bash", "Edit"],
      };

      const skill = new ClaudecodeSkill({
        dirName: "restricted-skill",
        frontmatter,
        body: "Restricted body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        "disallowed-tools": ["Bash", "Edit"],
      });

      // round-trip back to a ClaudecodeSkill preserves disallowed-tools
      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(roundTripped.getFrontmatter()["disallowed-tools"]).toEqual(["Bash", "Edit"]);
    });

    it("should convert to RulesyncSkill with model", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "model-skill",
        description: "Skill with model",
        model: "opus",
      };

      const skill = new ClaudecodeSkill({
        dirName: "model-skill",
        frontmatter,
        body: "Model body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({ model: "opus" });
    });

    it("should round-trip background: false, the meaningful value of the field", () => {
      // `background` defaults to true, so a truthy-only copy would drop the one
      // value worth writing. https://code.claude.com/docs/en/skills
      const skill = new ClaudecodeSkill({
        dirName: "forked-skill",
        frontmatter: {
          name: "forked-skill",
          description: "Runs in a forked subagent",
          context: "fork",
          background: false,
        },
        body: "Body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode).toEqual({
        context: "fork",
        background: false,
      });
      expect(ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter().background).toBe(
        false,
      );
    });

    it("should round-trip the extended Claude Code skill frontmatter fields", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "extended-skill",
        description: "Skill with extended fields",
        when_to_use: "When the user asks to review a PR",
        "allowed-tools": "Read Write Bash",
        effort: "high",
        "argument-hint": "[pr-number]",
        arguments: ["pr_number"],
        context: "fork",
        agent: "code-reviewer",
        hooks: { PreToolUse: [{ matcher: "Bash" }] },
        shell: "bash",
      };

      const skill = new ClaudecodeSkill({
        dirName: "extended-skill",
        frontmatter,
        body: "Extended body",
      });

      const rulesyncFrontmatter = skill.toRulesyncSkill().getFrontmatter();
      expect(rulesyncFrontmatter.claudecode).toEqual({
        when_to_use: "When the user asks to review a PR",
        "allowed-tools": "Read Write Bash",
        effort: "high",
        "argument-hint": "[pr-number]",
        arguments: ["pr_number"],
        context: "fork",
        agent: "code-reviewer",
        hooks: { PreToolUse: [{ matcher: "Bash" }] },
        shell: "bash",
      });

      // round-trip back to a ClaudecodeSkill preserves every extended field
      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill: skill.toRulesyncSkill(),
      }).getFrontmatter();
      expect(roundTripped.when_to_use).toBe("When the user asks to review a PR");
      expect(roundTripped["allowed-tools"]).toBe("Read Write Bash");
      expect(roundTripped.effort).toBe("high");
      expect(roundTripped["argument-hint"]).toBe("[pr-number]");
      expect(roundTripped.arguments).toEqual(["pr_number"]);
      expect(roundTripped.context).toBe("fork");
      expect(roundTripped.agent).toBe("code-reviewer");
      expect(roundTripped.hooks).toEqual({ PreToolUse: [{ matcher: "Bash" }] });
      expect(roundTripped.shell).toBe("bash");
    });

    it("should round-trip the Agent Skills standard fields", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "standard-skill",
        description: "Skill with the Agent Skills standard fields",
        license: "Apache-2.0",
        compatibility: "Requires Node.js 22 or later",
        metadata: { catalog: "internal", tier: 2 },
      };

      const skill = new ClaudecodeSkill({
        dirName: "standard-skill",
        frontmatter,
        body: "Standard body",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toEqual({
        license: "Apache-2.0",
        compatibility: "Requires Node.js 22 or later",
        metadata: { catalog: "internal", tier: 2 },
      });

      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill: skill.toRulesyncSkill(),
      }).getFrontmatter();
      expect(roundTripped.license).toBe("Apache-2.0");
      expect(roundTripped.compatibility).toBe("Requires Node.js 22 or later");
      expect(roundTripped.metadata).toEqual({ catalog: "internal", tier: 2 });
    });

    it("should carry the object form of compatibility and an empty metadata map", () => {
      const skill = new ClaudecodeSkill({
        dirName: "object-compatibility",
        frontmatter: {
          name: "object-compatibility",
          description: "Skill with the object form of compatibility",
          compatibility: { products: ["claude-code"] },
          metadata: {},
        },
        body: "Body",
      });

      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill: skill.toRulesyncSkill(),
      }).getFrontmatter();
      expect(roundTripped.compatibility).toEqual({ products: ["claude-code"] });
      expect(roundTripped.metadata).toEqual({});
    });

    it("should convert to RulesyncSkill with both model and allowed-tools", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "full-skill",
        description: "Full skill",
        model: "haiku",
        "allowed-tools": ["Bash"],
      };

      const skill = new ClaudecodeSkill({
        dirName: "full-skill",
        frontmatter,
        body: "Full body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        model: "haiku",
        "allowed-tools": ["Bash"],
      });
    });

    it("should convert to RulesyncSkill with disable-model-invocation true", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "no-invoke-skill",
        description: "Skill with disabled invocation",
        "disable-model-invocation": true,
      };

      const skill = new ClaudecodeSkill({
        dirName: "no-invoke-skill",
        frontmatter,
        body: "No invoke body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        "disable-model-invocation": true,
      });
    });

    it("should convert to RulesyncSkill with disable-model-invocation false", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "invoke-skill",
        description: "Skill with explicit false",
        "disable-model-invocation": false,
      };

      const skill = new ClaudecodeSkill({
        dirName: "invoke-skill",
        frontmatter,
        body: "Invoke body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        "disable-model-invocation": false,
      });
    });

    it("should convert to RulesyncSkill with user-invocable false", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "hidden-skill",
        description: "Skill hidden from the slash menu",
        "user-invocable": false,
      };

      const skill = new ClaudecodeSkill({
        dirName: "hidden-skill",
        frontmatter,
        body: "Hidden body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        "user-invocable": false,
      });
    });

    it("should convert to RulesyncSkill with paths as string", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "paths-string-skill",
        description: "Skill with comma-separated paths",
        paths: "src/**/*.ts,test/**/*.ts",
      };

      const skill = new ClaudecodeSkill({
        dirName: "paths-string-skill",
        frontmatter,
        body: "Paths string body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        paths: "src/**/*.ts,test/**/*.ts",
      });
    });

    it("should convert to RulesyncSkill with paths as array", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "paths-array-skill",
        description: "Skill with paths list",
        paths: ["src/**/*.ts", "test/**/*.ts"],
      };

      const skill = new ClaudecodeSkill({
        dirName: "paths-array-skill",
        frontmatter,
        body: "Paths array body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

      expect(rulesyncFrontmatter.claudecode).toEqual({
        paths: ["src/**/*.ts", "test/**/*.ts"],
      });
    });

    it("should preserve an empty-string paths value through a round-trip", () => {
      const skill = new ClaudecodeSkill({
        dirName: "empty-paths-string-skill",
        frontmatter: {
          name: "empty-paths-string-skill",
          description: "Skill with an empty paths string",
          paths: "",
        },
        body: "Empty paths string body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode).toEqual({ paths: "" });

      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(roundTripped.getFrontmatter().paths).toBe("");
    });

    it("should preserve an empty-array paths value through a round-trip", () => {
      const skill = new ClaudecodeSkill({
        dirName: "empty-paths-array-skill",
        frontmatter: {
          name: "empty-paths-array-skill",
          description: "Skill with an empty paths list",
          paths: [],
        },
        body: "Empty paths array body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode).toEqual({ paths: [] });

      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(roundTripped.getFrontmatter().paths).toEqual([]);
    });

    it("should preserve other files during conversion", () => {
      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill",
      };

      const otherFiles = [
        {
          relativeFilePathToDirPath: "helper.ts",
          fileBuffer: Buffer.from("helper code"),
        },
      ];

      const skill = new ClaudecodeSkill({
        dirName: "test-skill",
        frontmatter,
        body: "Test body",
        otherFiles,
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getOtherFiles()).toEqual(otherFiles);
    });

    it("should mark scheduled-task when converting scheduled-task directory", () => {
      const skill = new ClaudecodeSkill({
        dirName: "weekly-review",
        relativeDirPath: join(".claude", "scheduled-tasks"),
        frontmatter: {
          name: "weekly-review",
          description: "Weekly review task",
        },
        body: "Run weekly review",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode).toEqual({
        "scheduled-task": true,
      });
    });

    it("should derive paths from a nested discovery root", () => {
      const skill = new ClaudecodeSkill({
        dirName: "deploy",
        relativeDirPath: join("apps", "web", ".claude", "skills"),
        frontmatter: {
          name: "deploy",
          description: "Deploy the web app",
        },
        body: "Deploy body",
      });

      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode).toEqual({
        paths: ["apps/web/**"],
      });

      const roundTripped = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(roundTripped.getFrontmatter().paths).toEqual(["apps/web/**"]);
    });

    it("should keep an author-declared paths value on a nested skill", () => {
      const skill = new ClaudecodeSkill({
        dirName: "deploy",
        relativeDirPath: join("apps", "web", ".claude", "skills"),
        frontmatter: {
          name: "deploy",
          description: "Deploy the web app",
          paths: ["apps/web/src/**"],
        },
        body: "Deploy body",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toEqual({
        paths: ["apps/web/src/**"],
      });
    });

    it("should not re-anchor a declared paths value that is narrower than the subtree", () => {
      const skill = new ClaudecodeSkill({
        dirName: "deploy",
        relativeDirPath: join("apps", "web", ".claude", "skills"),
        frontmatter: {
          name: "deploy",
          description: "Deploy the web app",
          paths: ["src/**"],
        },
        body: "Deploy body",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toEqual({
        paths: ["src/**"],
      });
    });

    it("should not derive paths for a root skill", () => {
      const skill = new ClaudecodeSkill({
        dirName: "deploy",
        frontmatter: {
          name: "deploy",
          description: "Deploy the app",
        },
        body: "Deploy body",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toBeUndefined();
    });

    it("should not derive paths for a nested scheduled-tasks root", () => {
      const skill = new ClaudecodeSkill({
        dirName: "weekly-review",
        relativeDirPath: join("apps", "web", ".claude", "scheduled-tasks"),
        frontmatter: {
          name: "weekly-review",
          description: "Weekly review task",
        },
        body: "Run weekly review",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toBeUndefined();
    });
  });

  // The nested scan follows no symbolic link and reports every
  // directory under its own name, so these paths are handed to the check directly:
  // what it guards against is where a reported path leads, however it was spelled.
  describe("checkNestedSkillsRoot", () => {
    it("should accept a nested skills directory inside the project", async () => {
      const outputRoot = join(testDir, "project");
      const dirPath = join(outputRoot, "apps", "web", ".claude", "skills");
      await ensureDir(dirPath);

      expect(await checkNestedSkillsRoot({ outputRoot, dirPath })).toEqual({
        realRelativeDirPath: "apps/web/.claude/skills",
      });
    });

    it.skipIf(process.platform === "win32")(
      "should refuse a directory name holding a backslash",
      async () => {
        const outputRoot = join(testDir, "project");
        const dirPath = join(outputRoot, "back\\slash", ".claude", "skills");
        await ensureDir(dirPath);

        expect(await checkNestedSkillsRoot({ outputRoot, dirPath })).toEqual({
          reason: expect.stringContaining("contains a backslash"),
        });
      },
    );

    it("should refuse a path nothing on disk answers to", async () => {
      const outputRoot = join(testDir, "project");
      await ensureDir(outputRoot);

      expect(
        await checkNestedSkillsRoot({
          outputRoot,
          dirPath: join(outputRoot, "missing", ".claude", "skills"),
        }),
      ).toEqual({ reason: expect.stringContaining("could not be read") });
    });

    it("should refuse a path that climbs out of the project", async () => {
      const outputRoot = join(testDir, "project");
      await ensureDir(join(outputRoot, "x"));
      await ensureDir(join(testDir, "outside", ".claude", "skills"));

      expect(
        await checkNestedSkillsRoot({
          outputRoot,
          dirPath: join(outputRoot, "x", "..", "..", "outside", ".claude", "skills"),
        }),
      ).toEqual({ reason: "it resolves outside the project." });
    });

    it.skipIf(process.platform === "win32")(
      "should refuse a path that leads out of the project through a link",
      async () => {
        const outputRoot = join(testDir, "project");
        const outsideDir = join(testDir, "outside-home");
        await ensureDir(join(outsideDir, ".claude", "skills"));
        await ensureDir(join(outputRoot, "a"));
        await symlink(outsideDir, join(outputRoot, "a", "b"));

        expect(
          await checkNestedSkillsRoot({
            outputRoot,
            dirPath: join(outputRoot, "a", "b", ".claude", "skills"),
          }),
        ).toEqual({ reason: "it resolves outside the project." });
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse a path that leads into an excluded tree through a link",
      async () => {
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "node_modules", "pkg", ".claude", "skills"));
        await ensureDir(join(outputRoot, "a"));
        await symlink(join(outputRoot, "node_modules", "pkg"), join(outputRoot, "a", "b"));

        expect(
          await checkNestedSkillsRoot({
            outputRoot,
            dirPath: join(outputRoot, "a", "b", ".claude", "skills"),
          }),
        ).toEqual({
          reason: expect.stringContaining(
            'it resolves inside "node_modules", which the nested scan excludes',
          ),
        });
      },
    );

    it("should refuse a path that folds into a root-only excluded directory", async () => {
      const outputRoot = join(testDir, "project");
      await ensureDir(join(outputRoot, "x"));
      await ensureDir(join(outputRoot, "dist", ".claude", "skills"));

      expect(
        await checkNestedSkillsRoot({
          outputRoot,
          dirPath: join(outputRoot, "x", "..", "dist", ".claude", "skills"),
        }),
      ).toEqual({
        reason: expect.stringContaining(
          'it resolves inside "dist", which the nested scan excludes',
        ),
      });
    });

    it.skipIf(process.platform === "win32")(
      "should refuse a skills link that resolves to no skills directory",
      async () => {
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "node_modules", "skills"));
        await ensureDir(join(outputRoot, "a", ".claude"));
        await symlink(
          join(outputRoot, "node_modules", "skills"),
          join(outputRoot, "a", ".claude", "skills"),
        );

        expect(
          await checkNestedSkillsRoot({
            outputRoot,
            dirPath: join(outputRoot, "a", ".claude", "skills"),
          }),
        ).toEqual({
          reason: 'it resolves to "node_modules/skills", which is not a .claude/skills directory.',
        });
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse a skills link that resolves onto the project root",
      async () => {
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "a", ".claude"));
        await symlink(outputRoot, join(outputRoot, "a", ".claude", "skills"));

        expect(
          await checkNestedSkillsRoot({
            outputRoot,
            dirPath: join(outputRoot, "a", ".claude", "skills"),
          }),
        ).toEqual({
          reason: "it resolves to the project root, which is not a .claude/skills directory.",
        });
      },
    );
  });

  describe("deriveNestedSkillPaths", () => {
    it("should derive a subtree glob from a nested root", () => {
      expect(deriveNestedSkillPaths(join("apps", "web", ".claude", "skills"))).toEqual([
        "apps/web/**",
      ]);
    });

    it("should return undefined for the project-root skills directory", () => {
      expect(deriveNestedSkillPaths(join(".claude", "skills"))).toBeUndefined();
    });

    it("should return undefined for a non-skills directory", () => {
      expect(deriveNestedSkillPaths(join("apps", "web", ".claude", "agents"))).toBeUndefined();
    });

    it("should accept Windows-style separators", () => {
      expect(deriveNestedSkillPaths("apps\\web\\.claude\\skills")).toEqual(["apps/web/**"]);
    });

    it("should escape glob metacharacters in directory names", () => {
      expect(deriveNestedSkillPaths("app/[slug]/.claude/skills")).toEqual(["app/\\[slug\\]/**"]);
      expect(deriveNestedSkillPaths("packages/a(1)/.claude/skills")).toEqual([
        "packages/a\\(1\\)/**",
      ]);
    });

    it("should return undefined when there is no subtree above the skills directory", () => {
      expect(deriveNestedSkillPaths("/.claude/skills")).toBeUndefined();
      expect(deriveNestedSkillPaths("./.claude/skills")).toBeUndefined();
    });
  });

  describe("fromRulesyncSkill", () => {
    it.each([
      { dirName: "computer-use", name: "computer-use" },
      { dirName: "my-dir", name: "computer-use" },
    ])(
      "warns that Claude Code reserves the name computer-use (dir $dirName, name $name)",
      ({ dirName, name }) => {
        const logger = createMockLogger();
        const warnSpy = vi.spyOn(logger, "warn");
        const rulesyncSkill = new RulesyncSkill({
          dirName,
          frontmatter: { name, description: "d" },
          body: "b",
        });

        const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill, logger });

        expect(claudecodeSkill.getDirName()).toBe(dirName);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Claude Code reserves this name on Macs with computer use"),
        );
      },
    );

    it("does not warn about computer-use for other names or for plugin skills", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill: new RulesyncSkill({
          dirName: "computer-user",
          frontmatter: { name: "computer-user", description: "d" },
          body: "b",
        }),
        logger,
      });
      ClaudecodePluginSkill.fromRulesyncSkill({
        rulesyncSkill: new RulesyncSkill({
          dirName: "computer-use",
          frontmatter: { name: "computer-use", description: "d" },
          body: "b",
        }),
        logger,
      });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("warns when the generated frontmatter is over Claude Code's 64 KB load limit", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncSkill = new RulesyncSkill({
        dirName: "huge",
        frontmatter: { name: "huge", description: "x".repeat(70_000) },
        body: "b",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill, logger });
      ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill, global: true, logger });

      expect(claudecodeSkill.getDirName()).toBe("huge");
      // Only the project-scope copy warns; user-scope files are not limited.
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Claude Code skill "huge": its frontmatter is'),
      );
    });

    it("should convert from RulesyncSkill without claudecode config", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "test-skill",
        description: "Test description",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "test-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Test body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      const frontmatter = claudecodeSkill.getFrontmatter();

      expect(frontmatter.name).toBe("test-skill");
      expect(frontmatter.description).toBe("Test description");
      expect(frontmatter["allowed-tools"]).toBeUndefined();
    });

    it("should convert from RulesyncSkill with claudecode config", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "restricted-skill",
        description: "Restricted skill",
        claudecode: {
          "allowed-tools": ["Bash", "Read"],
        },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "restricted-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Restricted body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      const frontmatter = claudecodeSkill.getFrontmatter();

      expect(frontmatter.name).toBe("restricted-skill");
      expect(frontmatter.description).toBe("Restricted skill");
      expect(frontmatter["allowed-tools"]).toEqual(["Bash", "Read"]);
    });

    it("should convert from RulesyncSkill with claudecode model", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "model-skill",
        description: "Skill with model",
        claudecode: { model: "sonnet" },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "model-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Model body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter().model).toBe("sonnet");
    });

    it("should convert from RulesyncSkill with both model and allowed-tools", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "full-skill",
        description: "Full skill",
        claudecode: { model: "haiku", "allowed-tools": ["Bash"] },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "full-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Full body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      const fm = claudecodeSkill.getFrontmatter();
      expect(fm.model).toBe("haiku");
      expect(fm["allowed-tools"]).toEqual(["Bash"]);
    });

    it("should convert from RulesyncSkill with disable-model-invocation", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "no-invoke-skill",
        description: "Skill with disabled invocation",
        claudecode: { "disable-model-invocation": true },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "no-invoke-skill",
        frontmatter: rulesyncFrontmatter,
        body: "No invoke body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["disable-model-invocation"]).toBe(true);
    });

    it("should convert from RulesyncSkill with disable-model-invocation false", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "invoke-skill",
        description: "Skill with explicit false",
        claudecode: { "disable-model-invocation": false },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "invoke-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Invoke body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["disable-model-invocation"]).toBe(false);
    });

    it("should pick up root-level disable-model-invocation when claudecode section omits it", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "root-default-skill",
        description: "Skill with root-level disable-model-invocation",
        "disable-model-invocation": true,
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "root-default-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["disable-model-invocation"]).toBe(true);
    });

    it("should let claudecode disable-model-invocation override the root-level value", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "override-skill",
        description: "Skill where the claudecode section overrides the root default",
        "disable-model-invocation": true,
        claudecode: { "disable-model-invocation": false },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "override-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["disable-model-invocation"]).toBe(false);
    });

    it("should omit disable-model-invocation when neither root nor claudecode set it", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "no-flag-skill",
        description: "Skill without the flag",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "no-flag-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["disable-model-invocation"]).toBeUndefined();
    });

    it("should convert from RulesyncSkill with user-invocable false", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "hidden-skill",
        description: "Skill hidden from the slash menu",
        claudecode: { "user-invocable": false },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "hidden-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Hidden body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["user-invocable"]).toBe(false);
    });

    it("should omit user-invocable when claudecode section does not set it", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "no-user-invocable-skill",
        description: "Skill without user-invocable",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "no-user-invocable-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["user-invocable"]).toBeUndefined();
    });

    it("should pick up root-level user-invocable when claudecode section omits it", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "root-user-invocable-skill",
        description: "Skill with root-level user-invocable",
        "user-invocable": false,
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "root-user-invocable-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["user-invocable"]).toBe(false);
    });

    it("should let claudecode user-invocable override the root-level value", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "user-invocable-override-skill",
        description: "Skill where the claudecode section overrides the root default",
        "user-invocable": true,
        claudecode: { "user-invocable": false },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "user-invocable-override-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter()["user-invocable"]).toBe(false);
    });

    it("should convert from RulesyncSkill with paths as string", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "paths-string-skill",
        description: "Skill with comma-separated paths",
        claudecode: { paths: "src/**/*.ts,test/**/*.ts" },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "paths-string-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Paths string body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter().paths).toBe("src/**/*.ts,test/**/*.ts");
    });

    it("should convert from RulesyncSkill with paths as array", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "paths-array-skill",
        description: "Skill with paths list",
        claudecode: { paths: ["src/**/*.ts", "test/**/*.ts"] },
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "paths-array-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Paths array body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getFrontmatter().paths).toEqual(["src/**/*.ts", "test/**/*.ts"]);
    });

    it("should set correct relativeDirPath", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "test-skill",
        description: "Test skill",
      };

      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Test body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(claudecodeSkill.getRelativeDirPath()).toBe(join(".claude", "skills"));
    });

    it("should preserve other files during conversion", () => {
      const otherFiles = [
        {
          relativeFilePathToDirPath: "helper.ts",
          fileBuffer: Buffer.from("helper code"),
        },
      ];

      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "test-skill",
        description: "Test skill",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "test-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Test body",
        otherFiles,
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      expect(claudecodeSkill.getOtherFiles()).toEqual(otherFiles);
    });

    it("should skip validation when validate is false", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "valid-skill",
        description: "Valid skill",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "valid-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Test body",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        validate: false,
      });

      // Even with validate=false, the skill should be created
      expect(claudecodeSkill).toBeInstanceOf(ClaudecodeSkill);
    });

    it("should support global mode", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "global-skill",
        description: "Global skill",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "global-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Global body",
        global: true,
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: true,
      });

      expect(claudecodeSkill.getGlobal()).toBe(true);
    });

    it("should route scheduled-task skills to scheduled-tasks directory", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "weekly-review",
        frontmatter: {
          name: "weekly-review",
          description: "Weekly review task",
          claudecode: {
            "scheduled-task": true,
          },
        },
        body: "Run weekly review",
      });

      const claudecodeSkill = ClaudecodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: true,
      });

      expect(claudecodeSkill.getRelativeDirPath()).toBe(join(".claude", "scheduled-tasks"));
    });

    it("should fall back to the root-level license/compatibility/metadata when the claudecode section omits them", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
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

      const frontmatter = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter();
      expect(frontmatter.license).toBe("MIT");
      expect(frontmatter.compatibility).toBe("Requires git");
      expect(frontmatter.metadata).toEqual({ author: "root" });
    });

    it("should let the claudecode section override the root-level license/compatibility/metadata", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        dirName: "section-wins",
        frontmatter: {
          name: "section-wins",
          description: "Section overrides the root-level fields",
          license: "MIT",
          compatibility: "Requires git",
          metadata: { author: "root" },
          claudecode: {
            license: "Apache-2.0",
            compatibility: "Requires jq",
            metadata: { author: "section" },
          },
        },
        body: "Body",
      });

      const frontmatter = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill }).getFrontmatter();
      expect(frontmatter.license).toBe("Apache-2.0");
      expect(frontmatter.compatibility).toBe("Requires jq");
      expect(frontmatter.metadata).toEqual({ author: "section" });
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it("should always return true for any RulesyncSkill", () => {
      const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
        name: "test-skill",
        description: "Test skill",
      };

      const rulesyncSkill = new RulesyncSkill({
        dirName: "test-skill",
        frontmatter: rulesyncFrontmatter,
        body: "Test body",
      });

      expect(ClaudecodeSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should target scheduled-task even when targets does not include claudecode", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "scheduled-only",
        frontmatter: {
          name: "scheduled-only",
          description: "Scheduled task",
          targets: ["cursor"],
          claudecode: {
            "scheduled-task": true,
          },
        },
        body: "Scheduled body",
      });

      expect(ClaudecodeSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });
  });

  describe("fromDir", () => {
    it("should accept a YAML-list argument-hint and join it into the bracketed string", async () => {
      // `argument-hint: [issue-number]`, written the way the Claude Code docs
      // show it, parses as a YAML list.
      const skillDir = join(testDir, ".claude", "skills", "fix-issue");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---
name: fix-issue
description: Fix a GitHub issue
argument-hint: [issue-number]
---
Fix issue $ARGUMENTS.`,
      );

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "fix-issue",
      });

      expect(skill.getFrontmatter()["argument-hint"]).toBe("[issue-number]");
      const rulesyncSkill = skill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter().claudecode?.["argument-hint"]).toBe("[issue-number]");

      // Generating back writes the string form, which re-imports unchanged.
      const regenerated = ClaudecodeSkill.fromRulesyncSkill({
        outputRoot: testDir,
        rulesyncSkill,
      });
      expect(regenerated.getFrontmatter()["argument-hint"]).toBe("[issue-number]");
      expect(regenerated.getMainFile()?.frontmatter?.["argument-hint"]).toBe("[issue-number]");
    });

    it("should drop an empty-list argument-hint", async () => {
      const skillDir = join(testDir, ".claude", "skills", "no-hint");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---
name: no-hint
description: No hint
argument-hint: []
---
Body`,
      );

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "no-hint",
      });

      expect(skill.toRulesyncSkill().getFrontmatter().claudecode).toBeUndefined();
    });

    it("should join a multi-entry YAML-list argument-hint one placeholder per entry", async () => {
      const skillDir = join(testDir, ".claude", "skills", "convert");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---
name: convert
description: Convert a file
argument-hint: [filename, format, 2]
---
Body`,
      );

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "convert",
      });

      expect(skill.getFrontmatter()["argument-hint"]).toBe("[filename] [format] [2]");
    });

    it("should load skill from directory", async () => {
      const skillDir = join(testDir, ".claude", "skills", "test-skill");
      await ensureDir(skillDir);

      const frontmatter: ClaudecodeSkillFrontmatter = {
        name: "test-skill",
        description: "Test skill description",
      };

      const content = `---
name: test-skill
description: Test skill description
---

This is the skill body.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill.getFrontmatter()).toEqual(frontmatter);
      expect(skill.getBody()).toBe("This is the skill body.");
    });

    it("should report an empty description to its caller", async () => {
      // The diagnostic lives in the shared loader, so every target that reads a
      // skill directory reports it — not only the Agent Skills targets.
      const skillDir = join(testDir, ".claude", "skills", "empty-description-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        ["---", "name: empty-description-skill", 'description: ""', "---", "", "Body."].join("\n"),
      );
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const onEmptyDescription = vi.fn();

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "empty-description-skill",
        onEmptyDescription,
      });

      expect(skill.getBody()).toBe("Body.");
      // The loader reports the fact and stays quiet: only the processor knows
      // whether the skill is imported in the end, so the warning is its to give.
      expect(onEmptyDescription).toHaveBeenCalledExactlyOnceWith(join(skillDir, SKILL_FILE_NAME));
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should load skill with allowed-tools", async () => {
      const skillDir = join(testDir, ".claude", "skills", "restricted-skill");
      await ensureDir(skillDir);

      const content = `---
name: restricted-skill
description: Skill with tool restrictions
allowed-tools:
  - Bash
  - Read
  - Write
---

This skill has tool restrictions.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "restricted-skill",
      });

      expect(skill.getFrontmatter()["allowed-tools"]).toEqual(["Bash", "Read", "Write"]);
    });

    it("should load skill with model", async () => {
      const skillDir = join(testDir, ".claude", "skills", "model-skill");
      await ensureDir(skillDir);

      const content = `---
name: model-skill
description: Skill with model
model: sonnet
---

This skill uses a specific model.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "model-skill",
      });

      expect(skill.getFrontmatter().model).toBe("sonnet");
    });

    it("should load skill with paths as a YAML list", async () => {
      const skillDir = join(testDir, ".claude", "skills", "paths-list-skill");
      await ensureDir(skillDir);

      const content = `---
name: paths-list-skill
description: Skill scoped to paths
paths:
  - src/**/*.ts
  - test/**/*.ts
---

This skill is scoped to matching files.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "paths-list-skill",
      });

      expect(skill.getFrontmatter().paths).toEqual(["src/**/*.ts", "test/**/*.ts"]);
    });

    it("should load skill with paths as a comma-separated string", async () => {
      const skillDir = join(testDir, ".claude", "skills", "paths-string-skill");
      await ensureDir(skillDir);

      const content = `---
name: paths-string-skill
description: Skill scoped to paths
paths: "src/**/*.ts,test/**/*.ts"
---

This skill is scoped to matching files.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "paths-string-skill",
      });

      expect(skill.getFrontmatter().paths).toBe("src/**/*.ts,test/**/*.ts");
    });

    it("should load skill with other files", async () => {
      const skillDir = join(testDir, ".claude", "skills", "multi-file-skill");
      await ensureDir(skillDir);

      const content = `---
name: multi-file-skill
description: Skill with multiple files
---

Main skill content.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      await writeFileBuffer(
        join(skillDir, "helper.ts"),
        Buffer.from("export function helper() {}"),
      );

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "multi-file-skill",
      });

      const otherFiles = skill.getOtherFiles();
      expect(otherFiles).toHaveLength(1);
      expect(otherFiles[0]?.relativeFilePathToDirPath).toBe("helper.ts");
      expect(otherFiles[0]?.fileBuffer.toString()).toBe("export function helper() {}");
    });

    it("should throw error when SKILL.md does not exist", async () => {
      const skillDir = join(testDir, ".claude", "skills", "missing-skill");
      await ensureDir(skillDir);

      await expect(
        ClaudecodeSkill.fromDir({
          outputRoot: testDir,
          dirName: "missing-skill",
        }),
      ).rejects.toThrow("SKILL.md not found");
    });

    it("should throw error with invalid frontmatter", async () => {
      const skillDir = join(testDir, ".claude", "skills", "invalid-skill");
      await ensureDir(skillDir);

      const content = `---
name: 123
description: true
---

Invalid frontmatter.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      await expect(
        ClaudecodeSkill.fromDir({
          outputRoot: testDir,
          dirName: "invalid-skill",
        }),
      ).rejects.toThrow("Invalid frontmatter");
    });

    it("should use custom relativeDirPath when provided", async () => {
      const customPath = join("custom", "skills");
      const skillDir = join(testDir, customPath, "custom-skill");
      await ensureDir(skillDir);

      const content = `---
name: custom-skill
description: Custom path skill
---

Custom path content.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        relativeDirPath: customPath,
        dirName: "custom-skill",
      });

      expect(skill.getRelativeDirPath()).toBe(customPath);
    });

    it("should support global mode", async () => {
      const skillDir = join(testDir, ".claude", "skills", "global-skill");
      await ensureDir(skillDir);

      const content = `---
name: global-skill
description: Global mode skill
---

Global skill content.`;

      await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);

      const skill = await ClaudecodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "global-skill",
        global: true,
      });

      expect(skill.getGlobal()).toBe(true);
    });
  });

  describe("ClaudecodeSkillFrontmatterSchema", () => {
    it("should validate valid frontmatter", () => {
      const validFrontmatter = {
        name: "test-skill",
        description: "Test description",
      };

      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, validFrontmatter);
      expect(result.success).toBe(true);
    });

    it("should validate frontmatter with allowed-tools", () => {
      const validFrontmatter = {
        name: "test-skill",
        description: "Test description",
        "allowed-tools": ["Bash", "Read"],
      };

      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, validFrontmatter);
      expect(result.success).toBe(true);
    });

    it("should reject frontmatter without name", () => {
      const invalidFrontmatter = {
        description: "Test description",
      };

      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, invalidFrontmatter);
      expect(result.success).toBe(false);
    });

    it("should reject frontmatter without description", () => {
      const invalidFrontmatter = {
        name: "test-skill",
      };

      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, invalidFrontmatter);
      expect(result.success).toBe(false);
    });

    it("should reject invalid allowed-tools type", () => {
      // `allowed-tools` accepts a string or a string array (per the Claude Code
      // skills docs), so a number is the invalid case that must still be rejected.
      const invalidFrontmatter = {
        name: "test-skill",
        description: "Test description",
        "allowed-tools": 123,
      };

      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, invalidFrontmatter);
      expect(result.success).toBe(false);
    });

    it("should accept allowed-tools as a space-separated string", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test description",
        "allowed-tools": "Read Write Bash",
      });
      expect(result.success).toBe(true);
    });

    it("should validate frontmatter with model field", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        model: "opus",
      });
      expect(result.success).toBe(true);
    });

    it("should validate frontmatter with disable-model-invocation true", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        "disable-model-invocation": true,
      });
      expect(result.success).toBe(true);
    });

    it("should validate frontmatter with disable-model-invocation false", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        "disable-model-invocation": false,
      });
      expect(result.success).toBe(true);
    });

    it("should reject non-boolean disable-model-invocation value", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        "disable-model-invocation": "yes",
      });
      expect(result.success).toBe(false);
    });

    it("should reject non-string model value", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        model: 123,
      });
      expect(result.success).toBe(false);
    });

    it("should validate frontmatter with paths as string", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        paths: "src/**/*.ts,test/**/*.ts",
      });
      expect(result.success).toBe(true);
    });

    it("should validate frontmatter with paths as array", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        paths: ["src/**/*.ts", "test/**/*.ts"],
      });
      expect(result.success).toBe(true);
    });

    it("should reject paths with invalid type", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        paths: 123,
      });
      expect(result.success).toBe(false);
    });

    it("should reject paths with array containing non-strings", () => {
      const result = v.safeParse(ClaudecodeSkillFrontmatterSchema, {
        name: "test-skill",
        description: "Test",
        paths: ["src/**/*.ts", 42],
      });
      expect(result.success).toBe(false);
    });
  });

  describe("round-trip conversion", () => {
    it("should preserve disable-model-invocation through round-trip", () => {
      const originalFrontmatter: ClaudecodeSkillFrontmatter = {
        name: "round-trip-skill",
        description: "Round trip test",
        "disable-model-invocation": true,
      };

      const original = new ClaudecodeSkill({
        dirName: "round-trip-skill",
        frontmatter: originalFrontmatter,
        body: "Round trip body",
      });

      const rulesyncSkill = original.toRulesyncSkill();
      const restored = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(restored.getFrontmatter()["disable-model-invocation"]).toBe(true);
    });

    it("should preserve disable-model-invocation false through round-trip", () => {
      const originalFrontmatter: ClaudecodeSkillFrontmatter = {
        name: "round-trip-skill",
        description: "Round trip test",
        "disable-model-invocation": false,
      };

      const original = new ClaudecodeSkill({
        dirName: "round-trip-skill",
        frontmatter: originalFrontmatter,
        body: "Round trip body",
      });

      const rulesyncSkill = original.toRulesyncSkill();
      const restored = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(restored.getFrontmatter()["disable-model-invocation"]).toBe(false);
    });

    it("should preserve paths string through round-trip", () => {
      const originalFrontmatter: ClaudecodeSkillFrontmatter = {
        name: "round-trip-skill",
        description: "Round trip test",
        paths: "src/**/*.ts,test/**/*.ts",
      };

      const original = new ClaudecodeSkill({
        dirName: "round-trip-skill",
        frontmatter: originalFrontmatter,
        body: "Round trip body",
      });

      const rulesyncSkill = original.toRulesyncSkill();
      const restored = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(restored.getFrontmatter().paths).toBe("src/**/*.ts,test/**/*.ts");
    });

    it("should preserve paths array through round-trip", () => {
      const originalFrontmatter: ClaudecodeSkillFrontmatter = {
        name: "round-trip-skill",
        description: "Round trip test",
        paths: ["src/**/*.ts", "test/**/*.ts"],
      };

      const original = new ClaudecodeSkill({
        dirName: "round-trip-skill",
        frontmatter: originalFrontmatter,
        body: "Round trip body",
      });

      const rulesyncSkill = original.toRulesyncSkill();
      const restored = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });

      expect(restored.getFrontmatter().paths).toEqual(["src/**/*.ts", "test/**/*.ts"]);
    });

    it("should preserve model through ClaudecodeSkill -> RulesyncSkill -> ClaudecodeSkill", () => {
      const originalFrontmatter: ClaudecodeSkillFrontmatter = {
        name: "round-trip-skill",
        description: "Round trip test",
        model: "sonnet",
        "allowed-tools": ["Bash", "Read"],
      };

      const original = new ClaudecodeSkill({
        dirName: "round-trip-skill",
        frontmatter: originalFrontmatter,
        body: "Round trip body",
      });

      const rulesyncSkill = original.toRulesyncSkill();
      const restored = ClaudecodeSkill.fromRulesyncSkill({ rulesyncSkill });
      const restoredFm = restored.getFrontmatter();

      expect(restoredFm.name).toBe("round-trip-skill");
      expect(restoredFm.description).toBe("Round trip test");
      expect(restoredFm.model).toBe("sonnet");
      expect(restoredFm["allowed-tools"]).toEqual(["Bash", "Read"]);
    });
  });
});
