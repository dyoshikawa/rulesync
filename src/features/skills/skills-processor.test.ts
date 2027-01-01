import { chmod, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vite-plus/test";

import { KIMI_CODE_SKILLS_DIR_PATH } from "../../constants/kimi-code-paths.js";
import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { TAKT_SKILLS_DIR_PATH } from "../../constants/takt-paths.js";
import { loadInsideOutputRoot } from "../../lib/tool-file-containment.js";
import { expectMarkdownLinesWithin } from "../../test-utils/markdown-lines.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  readFileBuffer,
  toPosixPath,
  writeFileContent,
} from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { ClaudecodeSkill } from "./claudecode-skill.js";
import { CodebuddySkill } from "./codebuddy-skill.js";
import { JunieSkill } from "./junie-skill.js";
import { QwencodeSkill } from "./qwencode-skill.js";
import { RovodevSkill } from "./rovodev-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";
import {
  SkillsProcessor,
  SkillsProcessorToolTarget,
  SkillsProcessorToolTargetSchema,
  toolSkillFactories,
} from "./skills-processor.js";
import { TaktSkill } from "./takt-skill.js";
import { WarpSkill } from "./warp-skill.js";

/**
 * Write a directory-form skill whose frontmatter `name` matches its directory
 * name, which is what every multi-root precedence test here needs.
 */
async function writeSkill({
  testDir,
  base,
  dirName,
  body,
}: {
  testDir: string;
  base: string;
  dirName: string;
  body: string;
}): Promise<void> {
  const dir = join(testDir, base, dirName);
  await ensureDir(dir);
  await writeFileContent(
    join(dir, "SKILL.md"),
    `---
name: ${dirName}
description: d
---
${body}`,
  );
}

describe("SkillsProcessor", () => {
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

  describe("constructor", () => {
    it("should create instance with valid tool target", () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SkillsProcessor);
    });

    it("should use default outputRoot when not provided", () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SkillsProcessor);
    });

    it("should validate tool target with schema", () => {
      expect(() => {
        const _processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "invalid" as SkillsProcessorToolTarget,
        });
      }).toThrow("Invalid tool target for SkillsProcessor");
    });

    it("should accept global parameter", () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      expect(processor).toBeInstanceOf(SkillsProcessor);
    });

    it("should default global to false", () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect((processor as any).global).toBe(false);
    });
  });

  describe("Amp global skill discovery", () => {
    it("skips malformed Amp-only global skills and imports the valid skills", async () => {
      const home = await setupTestDirectory({ home: true });
      try {
        const base = join(".config", "amp", "skills");
        await writeSkill({ testDir: home.testDir, base, dirName: "valid", body: "Valid skill" });
        const badDir = join(home.testDir, base, "bad");
        await ensureDir(badDir);
        await writeFileContent(
          join(badDir, "SKILL.md"),
          "---\nname: bad\n---\nMissing description",
        );
        const logger = createMockLogger();
        const processor = new SkillsProcessor({
          logger,
          outputRoot: home.testDir,
          toolTarget: "amp",
          global: true,
        });

        const skills = await processor.loadToolDirs();
        expect(skills.map((skill) => skill.getDirName())).toEqual(["valid"]);
        // Match the path by its segments, not `join(base, "bad")`: the quoted
        // path may carry escaped or POSIX separators depending on the platform.
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/^Skipping ".*amp[\\/]+skills[\\/]+bad": /),
        );
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Invalid frontmatter"));
        expect(await processor.loadToolDirsToDelete()).toEqual([]);
      } finally {
        await home.cleanup();
      }
    });

    it("imports the Amp-only root after the shared roots without managing it for deletion", async () => {
      const home = await setupTestDirectory({ home: true });
      try {
        const roots = [
          join(".config", "agents", "skills"),
          join(".agents", "skills"),
          join(".config", "amp", "skills"),
        ];
        for (const [index, base] of roots.entries()) {
          await writeSkill({ testDir: home.testDir, base, dirName: `skill-${index}`, body: base });
          await writeSkill({ testDir: home.testDir, base, dirName: "shared", body: base });
        }
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: home.testDir,
          toolTarget: "amp",
          global: true,
        });

        const skills = await processor.loadToolDirs();
        expect(skills.map((skill) => skill.getDirName())).toEqual([
          "shared",
          "skill-0",
          "skill-1",
          "skill-2",
        ]);
        expect(skills.find((skill) => skill.getDirName() === "shared")?.getRelativeDirPath()).toBe(
          roots[0],
        );
        expect(skills.find((skill) => skill.getDirName() === "skill-2")?.getMainFile()?.body).toBe(
          roots[2],
        );
        const deletionCandidates = await processor.loadToolDirsToDelete();
        expect(deletionCandidates).toHaveLength(2);
        expect(deletionCandidates.every((skill) => skill.getRelativeDirPath() === roots[0])).toBe(
          true,
        );
      } finally {
        await home.cleanup();
      }
    });

    it("imports Amp-only skills when the shared global roots are absent", async () => {
      const home = await setupTestDirectory({ home: true });
      try {
        await writeSkill({
          testDir: home.testDir,
          base: join(".config", "amp", "skills"),
          dirName: "native-only",
          body: "Native skill",
        });
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: home.testDir,
          toolTarget: "amp",
          global: true,
        });
        const skills = await processor.loadToolDirs();
        expect(skills.map((skill) => skill.getDirName())).toEqual(["native-only"]);
        expect(skills[0]?.getMainFile()?.body).toBe("Native skill");
        expect(await processor.loadToolDirsToDelete()).toEqual([]);
      } finally {
        await home.cleanup();
      }
    });

    it("does not scan the Amp-only global root in project mode", async () => {
      await writeSkill({
        testDir,
        base: join(".config", "amp", "skills"),
        dirName: "global-only",
        body: "Global",
      });
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "amp",
      });
      expect(await processor.loadToolDirs()).toEqual([]);
    });
  });

  describe("Rovo global skill roots", () => {
    it("imports ~/.agents/skills after ~/.rovo/skills but deletes only from ~/.rovo/skills", async () => {
      const home = await setupTestDirectory({ home: true });
      try {
        const rovoRoot = join(".rovo", "skills");
        const agentsRoot = join(".agents", "skills");
        await writeSkill({ testDir: home.testDir, base: rovoRoot, dirName: "own", body: "rovo" });
        await writeSkill({ testDir: home.testDir, base: rovoRoot, dirName: "dup", body: "rovo" });
        await writeSkill({
          testDir: home.testDir,
          base: agentsRoot,
          dirName: "dup",
          body: "agents",
        });
        await writeSkill({
          testDir: home.testDir,
          base: agentsRoot,
          dirName: "third-party",
          body: "agents",
        });
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: home.testDir,
          toolTarget: "rovo",
          global: true,
        });

        const skills = await processor.loadToolDirs();
        expect(skills.map((skill) => skill.getDirName()).toSorted()).toEqual([
          "dup",
          "own",
          "third-party",
        ]);
        expect(skills.find((skill) => skill.getDirName() === "dup")?.getMainFile()?.body).toBe(
          "rovo",
        );

        const deletionCandidates = await processor.loadToolDirsToDelete();
        expect(deletionCandidates.map((skill) => skill.getDirName()).toSorted()).toEqual([
          "dup",
          "own",
        ]);
        expect(deletionCandidates.every((skill) => skill.getRelativeDirPath() === rovoRoot)).toBe(
          true,
        );
      } finally {
        await home.cleanup();
      }
    });
  });

  describe("convertRulesyncDirsToToolDirs", () => {
    let processor: SkillsProcessor;

    describe("Amp amp.skills.disableGlobalAgentsSkills output root", () => {
      const makeSkill = () =>
        new RulesyncSkill({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
          dirName: "my-skill",
          frontmatter: { name: "my-skill", description: "Does a thing" },
          body: "body",
          validate: false,
        });

      const run = async ({
        global = true,
        settings,
      }: {
        global?: boolean;
        settings?: { fileName: string; content: string };
      }) => {
        if (settings) {
          await writeFileContent(
            join(testDir, ".config", "amp", settings.fileName),
            settings.content,
          );
        }
        const logger = createMockLogger();
        const ampProcessor = new SkillsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "amp",
          global,
        });
        const toolDirs = await ampProcessor.convertRulesyncDirsToToolDirs([makeSkill()]);
        return { logger, toolDirs };
      };

      it.each(["settings.json", "settings.jsonc"])(
        "writes global skills to ~/.config/amp/skills/ when the setting is true in %s",
        async (fileName) => {
          const { logger, toolDirs } = await run({
            settings: {
              fileName,
              content: '{\n  // c\n  "amp.skills.disableGlobalAgentsSkills": true,\n}',
            },
          });
          expect(toolDirs).toHaveLength(1);
          expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".config", "amp", "skills"));
          expect(logger.warn).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["false", '{ "amp.skills.disableGlobalAgentsSkills": false }'],
        ["absent", '{ "amp.tools.disable": ["Bash"] }'],
        ["malformed", "{ not json"],
      ])(
        "keeps writing to ~/.config/agents/skills/ when the setting is %s",
        async (_label, content) => {
          const { logger, toolDirs } = await run({
            settings: { fileName: "settings.json", content },
          });
          expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".config", "agents", "skills"));
          expect(logger.warn).not.toHaveBeenCalled();
        },
      );

      it("keeps writing to ~/.config/agents/skills/ when there is no settings file", async () => {
        const { toolDirs } = await run({});
        expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".config", "agents", "skills"));
      });

      it("ignores the setting in project mode", async () => {
        const { toolDirs } = await run({
          global: false,
          settings: {
            fileName: "settings.json",
            content: '{ "amp.skills.disableGlobalAgentsSkills": true }',
          },
        });
        expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".agents", "skills"));
      });

      it("imports and deletes only ~/.config/amp/skills/ when the setting is true", async () => {
        await writeFileContent(
          join(testDir, ".config", "amp", "settings.json"),
          '{ "amp.skills.disableGlobalAgentsSkills": true }',
        );
        const skillMd = (name: string) =>
          `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`;
        await writeFileContent(
          join(testDir, ".config", "amp", "skills", "native", "SKILL.md"),
          skillMd("native"),
        );
        await writeFileContent(
          join(testDir, ".config", "agents", "skills", "shared", "SKILL.md"),
          skillMd("shared"),
        );
        await writeFileContent(
          join(testDir, ".agents", "skills", "interop", "SKILL.md"),
          skillMd("interop"),
        );
        const ampProcessor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "amp",
          global: true,
        });

        const imported = await ampProcessor.loadToolDirs();
        expect(imported.map((dir) => dir.getDirName())).toEqual(["native"]);

        const toDelete = await ampProcessor.loadToolDirsToDelete();
        expect(toDelete.map((dir) => dir.getRelativeDirPath())).toEqual([
          join(".config", "amp", "skills"),
        ]);
        expect(toDelete.map((dir) => dir.getDirName())).toEqual(["native"]);
      });
    });

    beforeEach(() => {
      processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should convert rulesync skills to claudecode skills", async () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "Test skill content",
        validate: false,
      });

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill]);

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]).toBeInstanceOf(ClaudecodeSkill);
      const claudecodeSkill = toolDirs[0] as ClaudecodeSkill;
      expect(claudecodeSkill.getFrontmatter().name).toBe("test-skill");
      expect(claudecodeSkill.getFrontmatter().description).toBe("Test skill description");
    });

    it("should pass its logger to the tool skill so spec diagnostics reach the user", async () => {
      const logger = createMockLogger();
      const agentsSkillsProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsskills",
      });
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "My_Bad--Name",
        frontmatter: {
          name: "My_Bad--Name",
          description: "Test skill description",
        },
        body: "Test skill content",
        validate: false,
      });

      await agentsSkillsProcessor.convertRulesyncDirsToToolDirs([rulesyncSkill]);

      expect(
        logger.warn.mock.calls.some(([message]) =>
          String(message).includes("lowercase letters, digits and single hyphens"),
        ),
      ).toBe(true);
    });

    it("should filter out non-RulesyncSkill instances", async () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "Test skill content",
        validate: false,
      });

      const mockOtherDir = {
        getDirPath: () => "not-a-skill",
      } as any;

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill, mockOtherDir]);

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]).toBeInstanceOf(ClaudecodeSkill);
    });

    it("should filter out skills not targeted for the tool", async () => {
      // Create a skill without claudecode in targets (by not having claudecode frontmatter)
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "non-targeted-skill",
        frontmatter: {
          name: "non-targeted-skill",
          description: "Not for claudecode",
        },
        body: "Content",
        validate: false,
      });

      const targetedSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "targeted-skill",
        frontmatter: {
          name: "targeted-skill",
          description: "For claudecode",
          claudecode: {
            "allowed-tools": ["bash"],
          },
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([
        rulesyncSkill,
        targetedSkill,
      ]);

      // Both should be converted as ClaudecodeSkill.isTargetedByRulesyncSkill returns true for all by default
      expect(toolDirs.length).toBeGreaterThanOrEqual(1);
    });

    it("should handle empty rulesync dirs array", async () => {
      const toolDirs = await processor.convertRulesyncDirsToToolDirs([]);
      expect(toolDirs).toEqual([]);
    });

    it("should pass global parameter to ClaudecodeSkill.fromRulesyncSkill", async () => {
      const globalProcessor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "global-skill",
        frontmatter: {
          name: "global-skill",
          description: "Global skill",
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await globalProcessor.convertRulesyncDirsToToolDirs([rulesyncSkill]);

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]).toBeInstanceOf(ClaudecodeSkill);
    });

    it("should not generate a skill into a directory another feature owns", async () => {
      // `.factory/skills/review-guidelines/` is the checks feature's output, and
      // `FactorydroidSkill.isDirOwned` keeps the skills feature from deleting it
      // again, so writing it from a skill would outlive the skill.
      const logger = createMockLogger();
      const factorydroidProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "factorydroid",
      });
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "review-guidelines",
        frontmatter: {
          name: "review-guidelines",
          description: "Our guidelines",
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await factorydroidProcessor.convertRulesyncDirsToToolDirs([rulesyncSkill]);

      expect(toolDirs).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("review-guidelines"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("checks"));
    });

    it("should generate that same skill in global mode", async () => {
      // Factory's reviewer reads a repository, so checks has no user-level
      // output and nothing else claims the name there.
      const factorydroidProcessor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "factorydroid",
        global: true,
      });
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "review-guidelines",
        frontmatter: {
          name: "review-guidelines",
          description: "Our guidelines",
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await factorydroidProcessor.convertRulesyncDirsToToolDirs([rulesyncSkill]);

      expect(toolDirs).toHaveLength(1);
    });

    it("should not convert claudecode scheduled-task skills for non-claudecode targets", async () => {
      const cursorProcessor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });

      const scheduledTaskSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "scheduled-task-only",
        frontmatter: {
          name: "scheduled-task-only",
          description: "Scheduled task only",
          targets: ["*"],
          claudecode: {
            "scheduled-task": true,
          },
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await cursorProcessor.convertRulesyncDirsToToolDirs([scheduledTaskSkill]);
      expect(toolDirs).toEqual([]);
    });

    it("should skip a claudecode scheduled-task skill at project scope with a warning", async () => {
      // Claude Code reads scheduled tasks only from ~/.claude/scheduled-tasks/,
      // so a project-scope copy under <project>/.claude/scheduled-tasks/ would
      // never fire; the processor warns and writes nothing instead.
      const logger = createMockLogger();
      const claudecodeProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const scheduledTaskSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "scheduled-task-only",
        frontmatter: {
          name: "scheduled-task-only",
          description: "Scheduled task only",
          targets: ["*"],
          claudecode: {
            "scheduled-task": true,
          },
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await claudecodeProcessor.convertRulesyncDirsToToolDirs([
        scheduledTaskSkill,
      ]);

      expect(toolDirs).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("scheduled-task-only"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("--global"));
    });

    it("should still emit a claudecode scheduled-task skill in global mode", async () => {
      const logger = createMockLogger();
      const claudecodeProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const scheduledTaskSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "scheduled-task-only",
        frontmatter: {
          name: "scheduled-task-only",
          description: "Scheduled task only",
          targets: ["*"],
          claudecode: {
            "scheduled-task": true,
          },
        },
        body: "Content",
        validate: false,
      });

      const toolDirs = await claudecodeProcessor.convertRulesyncDirsToToolDirs([
        scheduledTaskSkill,
      ]);

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".claude", "scheduled-tasks"));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("scheduled-task-only"));
    });

    it("should skip a directory it cannot name, or a hidden one, when importing", async () => {
      // Same two directories the sweep leaves alone, on the read side: the
      // backslash name is reported, and the hidden directory — which has no
      // SKILL.md and would otherwise fail the import of this native root — is
      // passed over silently, as the glob used to do.
      const logger = createMockLogger();
      const loggingProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const skillsDir = join(testDir, ".claude", "skills");
      const frontmatter = "---\nname: plain\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "back\\slash", "SKILL.md"), frontmatter);
      await writeFileContent(join(skillsDir, "plain", "SKILL.md"), frontmatter);
      await ensureDir(join(skillsDir, ".git"));

      const toolDirs = await loggingProcessor.loadToolDirs();

      expect(toolDirs.map((dir) => dir.getDirName())).toEqual(["plain"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("a skill directory name cannot contain a path separator"),
      );
    });

    it("should report a skill it cannot load without letting the name rewrite the line", async () => {
      // The name comes off disk, so it can carry the escape sequence that
      // erases the line it is printed on and passes the rest off as output of
      // rulesync's own. Quoting the stripped path is what the rest of the
      // codebase does with such a name.
      const logger = createMockLogger();
      const loggingProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "amp",
      });
      // An interop root is read leniently, so a directory without a SKILL.md is
      // reported instead of failing the import.
      await ensureDir(join(testDir, ".agents", "skills", "ok\u001b[2K\r-fake-line"));

      await loggingProcessor.loadToolDirs();

      const reported = logger.warn.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.startsWith("Skipping "));
      expect(reported).toHaveLength(1);
      expect(reported[0]).toContain('"' + join(".agents", "skills", "ok[2K-fake-line") + '"');
      expect(reported[0]).not.toContain("\u001b");
      expect(reported[0]).not.toContain("\r");
    });

    it("should throw error for unsupported tool target", async () => {
      // Create processor with mock tool target (bypassing constructor validation)
      const processorWithMockTarget = Object.create(SkillsProcessor.prototype);
      processorWithMockTarget.outputRoot = testDir;
      processorWithMockTarget.toolTarget = "unsupported";
      processorWithMockTarget.global = false;
      processorWithMockTarget.getFactory = (target: any) => {
        throw new Error(`Unsupported tool target: ${target}`);
      };

      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test",
        frontmatter: { name: "test", description: "test" },
        body: "test",
        validate: false,
      });

      await expect(
        processorWithMockTarget.convertRulesyncDirsToToolDirs([rulesyncSkill]),
      ).rejects.toThrow("Unsupported tool target: unsupported");
    });
  });

  describe("convertToolDirsToRulesyncDirs", () => {
    let processor: SkillsProcessor;

    beforeEach(() => {
      processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should convert tool skills to rulesync skills", async () => {
      const claudecodeSkill = new ClaudecodeSkill({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "Test skill content",
        validate: false,
      });

      const rulesyncDirs = await processor.convertToolDirsToRulesyncDirs([claudecodeSkill]);

      expect(rulesyncDirs).toHaveLength(1);
      expect(rulesyncDirs[0]).toBeInstanceOf(RulesyncSkill);
      const rulesyncSkill = rulesyncDirs[0] as RulesyncSkill;
      expect(rulesyncSkill.getFrontmatter().name).toBe("test-skill");
    });

    it("should filter out non-ToolSkill instances", async () => {
      const claudecodeSkill = new ClaudecodeSkill({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill",
        },
        body: "Content",
        validate: false,
      });

      const mockOtherDir = {
        getDirPath: () => "not-a-tool-skill",
      } as any;

      const rulesyncDirs = await processor.convertToolDirsToRulesyncDirs([
        claudecodeSkill,
        mockOtherDir,
      ]);

      expect(rulesyncDirs).toHaveLength(1);
      expect(rulesyncDirs[0]).toBeInstanceOf(RulesyncSkill);
    });

    it("should handle empty tool dirs array", async () => {
      const rulesyncDirs = await processor.convertToolDirsToRulesyncDirs([]);
      expect(rulesyncDirs).toEqual([]);
    });

    it("should handle array with no ToolSkill instances", async () => {
      const toolDirs = [{ getDirPath: () => "dir1" } as any, { getDirPath: () => "dir2" } as any];

      const rulesyncDirs = await processor.convertToolDirsToRulesyncDirs(toolDirs);
      expect(rulesyncDirs).toEqual([]);
    });
  });

  describe("loadRulesyncDirs", () => {
    let processor: SkillsProcessor;
    let logger: ReturnType<typeof createMockLogger>;

    beforeEach(() => {
      logger = createMockLogger();
      processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should return empty array when skills directory does not exist", async () => {
      const rulesyncDirs = await processor.loadRulesyncDirs();
      expect(rulesyncDirs).toEqual([]);
    });

    it("should load valid skill directories", async () => {
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      await ensureDir(skillsDir);

      const skill1Dir = join(skillsDir, "skill-1");
      await ensureDir(skill1Dir);

      const skillContent = `---
name: skill-1
description: First skill
---
This is skill content`;

      await writeFileContent(join(skill1Dir, "SKILL.md"), skillContent);

      const rulesyncDirs = await processor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(1);
      expect(rulesyncDirs[0]).toBeInstanceOf(RulesyncSkill);
      const rulesyncSkill = rulesyncDirs[0] as RulesyncSkill;
      expect(rulesyncSkill.getFrontmatter().name).toBe("skill-1");
      expect(rulesyncSkill.getFrontmatter().description).toBe("First skill");
    });

    it("should load multiple skill directories", async () => {
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      await ensureDir(skillsDir);

      const skill1Dir = join(skillsDir, "skill-1");
      const skill2Dir = join(skillsDir, "skill-2");
      await ensureDir(skill1Dir);
      await ensureDir(skill2Dir);

      const skill1Content = `---
name: skill-1
description: First skill
---
Content 1`;

      const skill2Content = `---
name: skill-2
description: Second skill
---
Content 2`;

      await writeFileContent(join(skill1Dir, "SKILL.md"), skill1Content);
      await writeFileContent(join(skill2Dir, "SKILL.md"), skill2Content);

      const rulesyncDirs = await processor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(2);
      expect(rulesyncDirs.every((dir) => dir instanceof RulesyncSkill)).toBe(true);

      const names = rulesyncDirs
        .map((dir) => (dir as RulesyncSkill).getFrontmatter().name)
        .toSorted();
      expect(names).toEqual(["skill-1", "skill-2"]);
    });

    it("should keep only canonical frontmatter in curated skills", async () => {
      const curatedSkillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "deploy");
      await ensureDir(join(curatedSkillDir, "scripts"));
      await writeFileContent(
        join(curatedSkillDir, "SKILL.md"),
        `---
name: deploy
description: Deploy
disable-model-invocation: true
license: MIT
claudecode:
  allowed-tools: Bash(*)
  hooks:
    PreToolUse: []
---
Deploy content`,
      );
      await writeFileContent(join(curatedSkillDir, "scripts", "run.sh"), "echo run\n");

      const [skill] = (await processor.loadRulesyncDirs()) as RulesyncSkill[];

      expect(skill?.getFrontmatter()).toEqual({
        name: "deploy",
        description: "Deploy",
        targets: ["*"],
        "disable-model-invocation": true,
        license: "MIT",
      });
      expect(skill?.getBody()).toBe("Deploy content");
      expect(skill?.getOtherFiles().map((file) => file.relativeFilePathToDirPath)).toEqual([
        join("scripts", "run.sh"),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`deploy": claudecode. A skill installed from a source`),
      );
    });

    describe("invalid frontmatter in curated skills", () => {
      const load = async (dirPath: string, fields: string): Promise<RulesyncSkill[]> => {
        await writeFileContent(
          join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "other", "SKILL.md"),
          "---\nname: other\ndescription: Other\n---\nBody",
        );
        await writeFileContent(
          join(testDir, dirPath, "deploy", "SKILL.md"),
          `---\n${fields}\n---\nBody`,
        );
        return (await processor.loadRulesyncDirs()) as RulesyncSkill[];
      };
      const valid = "name: deploy\ndescription: Deploy";

      it.each([
        ["license", "license: [MIT]"],
        ["compatibility", "compatibility: 1"],
        ["metadata", "metadata: text"],
      ])("should drop an invalid %s and keep the skill", async (key, line) => {
        const skills = await load(RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, `${valid}\n${line}`);

        const skill = skills.find((entry) => entry.getDirName() === "deploy");
        expect(skill?.getFrontmatter()).toEqual({
          name: "deploy",
          description: "Deploy",
          targets: ["*"],
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(
            new RegExp(`^Ignored invalid frontmatter .*deploy": ${key}: .* without ${key}\\.$`),
          ),
        );
      });

      it.each([
        ["targets", `${valid}\ntargets: [no-such-tool]`],
        ["disable-model-invocation", `${valid}\ndisable-model-invocation: "true"`],
        ["user-invocable", `${valid}\nuser-invocable: sure`],
        ["paths", `${valid}\npaths: ["src/**", 1]`],
        ["name", "name: ../deploy\ndescription: Deploy"],
        ["description", "name: deploy"],
      ])("should leave out a skill whose %s is invalid", async (key, fields) => {
        const skills = await load(RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, fields);

        expect(skills.map((skill) => skill.getDirName())).toEqual(["other"]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(
            new RegExp(
              `^Skipped source-installed skill .*deploy": invalid frontmatter \\(${key}.*\\. Output already generated from it is kept`,
            ),
          ),
        );
      });

      it("should not validate a tool section that is dropped anyway", async () => {
        const skills = await load(
          RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
          `${valid}\nclaudecode: text`,
        );

        expect(skills).toHaveLength(2);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('deploy": claudecode. '));
      });

      it.each(["paths: 5", "claudecode: text"])(
        "should still refuse %s in a local skill",
        async (line) => {
          await expect(
            load(RULESYNC_SKILLS_RELATIVE_DIR_PATH, `${valid}\n${line}`),
          ).rejects.toThrow(/Invalid frontmatter in .*SKILL\.md: /);
        },
      );
    });

    it("should drop tool metadata blocks and agents/openai.yaml from curated skills", async () => {
      const curatedSkillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "deploy");
      await ensureDir(join(curatedSkillDir, "agents"));
      await writeFileContent(
        join(curatedSkillDir, "SKILL.md"),
        `---
name: deploy
description: Deploy
metadata:
  author: acme
  openclaw:
    always: true
  hermes:
    requires_toolsets: [terminal]
---
Deploy content`,
      );
      await writeFileContent(
        join(curatedSkillDir, "agents", "openai.yaml"),
        "policy:\n  allow_implicit_invocation: true\n",
      );
      await writeFileContent(join(curatedSkillDir, "agents", "notes.md"), "notes\n");

      const [skill] = (await processor.loadRulesyncDirs()) as RulesyncSkill[];

      expect(skill?.getFrontmatter().metadata).toEqual({ author: "acme" });
      expect(skill?.getOtherFiles().map((file) => file.relativeFilePathToDirPath)).toEqual([
        join("agents", "notes.md"),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`deploy": metadata.openclaw, metadata.hermes.`),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Dropped ${join("agents", "openai.yaml")} from source-installed skill`,
        ),
      );
    });

    it("should keep a local skill's agents/openai.yaml and metadata blocks", async () => {
      const localSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "deploy");
      await ensureDir(join(localSkillDir, "agents"));
      await writeFileContent(
        join(localSkillDir, "SKILL.md"),
        `---
name: deploy
description: Deploy
metadata:
  openclaw:
    always: true
---
Deploy content`,
      );
      await writeFileContent(join(localSkillDir, "agents", "openai.yaml"), "policy: {}\n");

      const [skill] = (await processor.loadRulesyncDirs()) as RulesyncSkill[];

      expect(skill?.getFrontmatter().metadata).toEqual({ openclaw: { always: true } });
      expect(skill?.getOtherFiles()).toHaveLength(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should keep tool sections in local skills", async () => {
      const localSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "deploy");
      await ensureDir(localSkillDir);
      await writeFileContent(
        join(localSkillDir, "SKILL.md"),
        `---
name: deploy
description: Deploy
claudecode:
  allowed-tools: Bash(*)
---
Deploy content`,
      );

      const [skill] = (await processor.loadRulesyncDirs()) as RulesyncSkill[];

      expect(skill?.getFrontmatter().claudecode).toEqual({ "allowed-tools": "Bash(*)" });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should prefer a local skill over a case-variant curated skill", async () => {
      const localSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "Shared-Skill");
      const curatedSkillDir = join(
        testDir,
        RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
        "shared-skill",
      );
      await ensureDir(localSkillDir);
      await ensureDir(curatedSkillDir);
      await writeFileContent(
        join(localSkillDir, "SKILL.md"),
        `---
name: Shared-Skill
description: Local skill
---
Local content`,
      );
      await writeFileContent(
        join(curatedSkillDir, "SKILL.md"),
        `---
name: shared-skill
description: Curated skill
---
Curated content`,
      );

      const rulesyncDirs = await processor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(1);
      expect((rulesyncDirs[0] as RulesyncSkill).getDirName()).toBe("Shared-Skill");
      expect((rulesyncDirs[0] as RulesyncSkill).getBody()).toBe("Local content");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive skill collision under"),
      );
    });

    it("should not warn when a curated skill is shadowed by an exactly-named local skill", async () => {
      const localSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "shared-skill");
      const curatedSkillDir = join(
        testDir,
        RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
        "shared-skill",
      );
      await ensureDir(localSkillDir);
      await ensureDir(curatedSkillDir);
      await writeFileContent(
        join(localSkillDir, "SKILL.md"),
        `---
name: shared-skill
description: Local skill
---
Local content`,
      );
      await writeFileContent(
        join(curatedSkillDir, "SKILL.md"),
        `---
name: shared-skill
description: Curated skill
---
Curated content`,
      );

      const rulesyncDirs = await processor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(1);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive skill collision under"),
      );
    });

    // On a case-sensitive filesystem both spellings can exist side by side, so
    // the exactly-named local skill must be the one that decides whether this
    // is a plain override or an ambiguous collision. (On a case-insensitive
    // filesystem the two directories are one, so this case degenerates into
    // the plain-override case above and still holds.)
    it("should not warn when an exactly-named local skill exists next to a case variant", async () => {
      const exactLocalSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "shared-skill");
      const variantLocalSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "Shared-Skill");
      const curatedSkillDir = join(
        testDir,
        RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
        "shared-skill",
      );
      await ensureDir(exactLocalSkillDir);
      await ensureDir(variantLocalSkillDir);
      await ensureDir(curatedSkillDir);
      await writeFileContent(
        join(exactLocalSkillDir, "SKILL.md"),
        `---
name: shared-skill
description: Local skill
---
Local content`,
      );
      await writeFileContent(
        join(variantLocalSkillDir, "SKILL.md"),
        `---
name: Shared-Skill
description: Local variant skill
---
Local variant content`,
      );
      await writeFileContent(
        join(curatedSkillDir, "SKILL.md"),
        `---
name: shared-skill
description: Curated skill
---
Curated content`,
      );

      const rulesyncDirs = await processor.loadRulesyncDirs();

      // The two local spellings themselves are folded into one skill by the
      // cross-root merge; what matters here is that the curated skill is
      // skipped as a plain override rather than reported as a collision.
      expect(rulesyncDirs).toHaveLength(1);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive skill collision under"),
      );
    });

    it("should throw error when invalid skill directory is found", async () => {
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      await ensureDir(skillsDir);

      const invalidSkillDir = join(skillsDir, "invalid-skill");
      await ensureDir(invalidSkillDir);

      const invalidContent = `---
invalid yaml: [
---
Invalid content`;

      await writeFileContent(join(invalidSkillDir, "SKILL.md"), invalidContent);

      await expect(processor.loadRulesyncDirs()).rejects.toThrow();
    });

    // End-to-end coverage for issue #1707: a skill directory under .rulesync/skills/ that is
    // a symlink to a real directory elsewhere must be loaded like a regular skill. fs.symlink
    // needs admin/Developer Mode on Windows, so this is skipped there (issue #1808 #5).
    it.skipIf(process.platform === "win32")(
      "should load a skill directory that is a symbolic link",
      async () => {
        const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
        await ensureDir(skillsDir);

        // The real skill lives outside .rulesync/skills/, shared via a symlink.
        const sharedSkillDir = join(testDir, "shared", "linked-skill");
        await ensureDir(sharedSkillDir);
        await writeFileContent(
          join(sharedSkillDir, "SKILL.md"),
          `---
name: linked-skill
description: Skill shared via a symbolic link
---
Linked skill content`,
        );

        await symlink(sharedSkillDir, join(skillsDir, "linked-skill"));

        const rulesyncDirs = await processor.loadRulesyncDirs();

        expect(rulesyncDirs).toHaveLength(1);
        const rulesyncSkill = rulesyncDirs[0] as RulesyncSkill;
        expect(rulesyncSkill.getFrontmatter().name).toBe("linked-skill");
        expect(rulesyncSkill.getFrontmatter().description).toBe("Skill shared via a symbolic link");
      },
    );

    it("should skip a rulesync skill directory whose name contains a backslash", async () => {
      // The glob this enumeration replaced rewrote the backslash into a
      // separator, so it reported a directory that does not exist and missed
      // the real one. A name holding a separator cannot be carried through
      // `AiDir`, so the run reports it and generates the skill beside it.
      const warningLogger = createMockLogger();
      const loggingProcessor = new SkillsProcessor({
        logger: warningLogger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      const frontmatter = "---\nname: plain\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "back\\slash", "SKILL.md"), frontmatter);
      await writeFileContent(join(skillsDir, "plain", "SKILL.md"), frontmatter);

      const rulesyncDirs = await loggingProcessor.loadRulesyncDirs();

      expect(rulesyncDirs.map((dir) => dir.getDirName())).toEqual(["plain"]);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("a skill directory name cannot contain a path separator"),
      );
    });

    it("should ignore a hidden directory beside the rulesync skills", async () => {
      // `.ipynb_checkpoints`, `.venv` and their kind are not skills, and the
      // loader throws on a directory without a SKILL.md — reading them would
      // stop `generate` over somebody else's by-product.
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      const frontmatter = "---\nname: plain\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "plain", "SKILL.md"), frontmatter);
      await ensureDir(join(skillsDir, ".ipynb_checkpoints"));

      const rulesyncDirs = await processor.loadRulesyncDirs();

      expect(rulesyncDirs.map((dir) => dir.getDirName())).toEqual(["plain"]);
    });

    it("should throw error when directory without SKILL.md file is found", async () => {
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      await ensureDir(skillsDir);

      const emptyDir = join(skillsDir, "empty-dir");
      await ensureDir(emptyDir);

      await expect(processor.loadRulesyncDirs()).rejects.toThrow("SKILL.md not found in");
    });

    it("should load rulesync dirs from cwd even when outputRoot is different (global mode)", async () => {
      const skillsDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH);
      await ensureDir(skillsDir);

      const skill1Dir = join(skillsDir, "skill-1");
      await ensureDir(skill1Dir);

      const skillContent = `---
name: skill-1
description: First skill
---
This is skill content`;

      await writeFileContent(join(skill1Dir, "SKILL.md"), skillContent);

      // Use a different outputRoot to simulate global mode (outputRoot = homeDir)
      const differentOutputRoot = join(testDir, "fake-home");
      await ensureDir(differentOutputRoot);

      const globalProcessor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: differentOutputRoot,
        toolTarget: "claudecode",
        global: true,
      });

      const rulesyncDirs = await globalProcessor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(1);
      expect(rulesyncDirs[0]).toBeInstanceOf(RulesyncSkill);
      const rulesyncSkill = rulesyncDirs[0] as RulesyncSkill;
      expect(rulesyncSkill.getFrontmatter().name).toBe("skill-1");
    });

    // Mirror the per-feature inputRoots threading assertion used in
    // commands-processor.test.ts: when inputRoots is set, loadRulesyncDirs
    // reads from `<inputRoots[0]>/skills` (source tree itself) instead of
    // `<process.cwd()>/.rulesync/skills`.
    it("should read rulesync skill dirs from inputRoots[0] instead of process.cwd()", async () => {
      const customInputRoot = join(testDir, "custom-rulesync-dir", RULESYNC_RELATIVE_DIR_PATH);
      const customSkillsDir = join(customInputRoot, "skills");
      await ensureDir(customSkillsDir);

      const skillDir = join(customSkillsDir, "input-root-skill");
      await ensureDir(skillDir);

      const skillContent = `---
name: input-root-skill
description: Skill loaded from inputRoots[0]
---
Body from inputRoots[0]`;

      await writeFileContent(join(skillDir, "SKILL.md"), skillContent);

      // outputRoot is testDir (process.cwd()); no skills exist there, so
      // a successful load proves the processor read from inputRoots[0].
      const inputRootProcessor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [customInputRoot],
        toolTarget: "claudecode",
      });

      const rulesyncDirs = await inputRootProcessor.loadRulesyncDirs();

      expect(rulesyncDirs).toHaveLength(1);
      expect(rulesyncDirs[0]).toBeInstanceOf(RulesyncSkill);
      expect((rulesyncDirs[0] as RulesyncSkill).getFrontmatter().name).toBe("input-root-skill");
    });
  });

  describe("loadToolDirs", () => {
    it("should skip the skill directory of a curated Kimi Code command on import", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
        '---\ntargets: ["kimi-code"]\n---\nDeploy.',
      );
      for (const dirName of ["deploy", "real-skill"]) {
        await writeSkill({ testDir, base: KIMI_CODE_SKILLS_DIR_PATH, dirName, body: "Body." });
      }

      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "kimi-code",
      });

      expect((await processor.loadToolDirs()).map((dir) => dir.getDirName())).toEqual([
        "real-skill",
      ]);
    });

    it("should delegate to loadClaudecodeSkills for claudecode target", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const toolDirs = await processor.loadToolDirs();
      expect(Array.isArray(toolDirs)).toBe(true);
    });

    it("should throw error for unsupported tool target", async () => {
      // Create processor with mock tool target
      const processorWithMockTarget = Object.create(SkillsProcessor.prototype);
      processorWithMockTarget.outputRoot = testDir;
      processorWithMockTarget.toolTarget = "unsupported";
      processorWithMockTarget.getFactory = (target: any) => {
        throw new Error(`Unsupported tool target: ${target}`);
      };

      await expect(processorWithMockTarget.loadToolDirs()).rejects.toThrow(
        "Unsupported tool target: unsupported",
      );
    });

    it("should skip a cursor category folder without SKILL.md instead of aborting the import", async () => {
      // Cursor treats a folder grouping skills as "purely organizational"; it
      // holds no SKILL.md of its own. https://cursor.com/docs/skills
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });
      await writeFileContent(
        join(testDir, ".cursor", "skills", "shipping", "land-it", "SKILL.md"),
        "---\nname: land-it\ndescription: Nested skill\n---\nNested body",
      );
      await writeFileContent(
        join(testDir, ".cursor", "skills", "flat-skill", "SKILL.md"),
        "---\nname: flat-skill\ndescription: Flat skill\n---\nFlat body",
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs.map((dir) => dir.getDirName())).toEqual(["flat-skill"]);
    });

    it("should load rovodev skills from .agents/skills when .rovodev/skills is absent", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      const skillDir = join(testDir, ".agents", "skills", "imported-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, "SKILL.md"),
        `---
name: imported-skill
description: From alternative root
---
Skill body`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]).toBeInstanceOf(RovodevSkill);
      const skill = toolDirs[0] as RovodevSkill;
      expect(skill.getRelativeDirPath()).toBe(join(".agents", "skills"));
      expect(skill.getBody()).toBe("Skill body");
    });

    it("should prefer .rovodev/skills over .agents/skills for the same skill name", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      await writeSkill({
        testDir,
        base: join(".rovodev", "skills"),
        dirName: "dup-skill",
        body: "from-rovo",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      const skill = toolDirs[0] as RovodevSkill;
      expect(skill.getBody()).toBe("from-rovo");
      expect(skill.getRelativeDirPath()).toBe(join(".rovodev", "skills"));
    });

    it("should prefer .junie/skills over the import-only .agents/skills for the same skill name", async () => {
      // junie declares `.agents/skills` under `importOnlySkillRoots`, which is a
      // different list from rovodev's `alternativeSkillRoots` above. Precedence
      // must still resolve the same way, so the tool-specific root wins and the
      // shared tree only fills in names it does not already cover.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "junie",
      });
      await writeSkill({
        testDir,
        base: join(".junie", "skills"),
        dirName: "dup-skill",
        body: "from-junie",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "shared-only",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(2);
      const byName = new Map(
        toolDirs.map((toolDir) => [
          toolDir.getDirName(),
          [(toolDir as JunieSkill).getRelativeDirPath(), (toolDir as JunieSkill).getBody()],
        ]),
      );
      expect(byName.get("dup-skill")).toEqual([join(".junie", "skills"), "from-junie"]);
      expect(byName.get("shared-only")).toEqual([join(".agents", "skills"), "from-agents"]);
    });

    it("should prefer .qwen/skills over the import-only .agents/skills for the same skill name", async () => {
      // qwencode declares `.agents/skills` under `importOnlySkillRoots`. Qwen
      // Code documents that the `.qwen/skills/` copy wins a name clash, and the
      // shared tree only fills in names the Qwen-specific root does not cover.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "qwencode",
      });
      await writeSkill({
        testDir,
        base: join(".qwen", "skills"),
        dirName: "dup-skill",
        body: "from-qwen",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "shared-only",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(2);
      const byName = new Map(
        toolDirs.map((toolDir) => [
          toolDir.getDirName(),
          [(toolDir as QwencodeSkill).getRelativeDirPath(), (toolDir as QwencodeSkill).getBody()],
        ]),
      );
      expect(byName.get("dup-skill")).toEqual([join(".qwen", "skills"), "from-qwen"]);
      expect(byName.get("shared-only")).toEqual([join(".agents", "skills"), "from-agents"]);
    });

    it.each([{ global: false }, { global: true }])(
      "should prefer .codebuddy/skills over the import-only .agents/skills (global: $global)",
      async ({ global }) => {
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "codebuddy",
          global,
        });
        for (const [base, dirName, body] of [
          [join(".codebuddy", "skills"), "dup-skill", "from-codebuddy"],
          [join(".agents", "skills"), "dup-skill", "from-agents"],
          [join(".agents", "skills"), "shared-only", "from-agents"],
        ] as const) {
          await writeSkill({ testDir, base, dirName, body });
        }

        const bodies = new Map(
          (await processor.loadToolDirs()).map((toolDir) => [
            toolDir.getDirName(),
            (toolDir as CodebuddySkill).getBody(),
          ]),
        );

        expect(bodies).toEqual(
          new Map([
            ["dup-skill", "from-codebuddy"],
            ["shared-only", "from-agents"],
          ]),
        );
      },
    );

    it("should prefer .warp/skills over the import-only .agents/skills for the same skill name", async () => {
      // warp declares `.agents/skills` under `importOnlySkillRoots` (Warp's
      // recommended location, shared with other tools). The Warp-specific root
      // wins and the shared tree only fills in names it does not already cover.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "warp",
      });
      await writeSkill({
        testDir,
        base: join(".warp", "skills"),
        dirName: "dup-skill",
        body: "from-warp",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "shared-only",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(2);
      const byName = new Map(
        toolDirs.map((toolDir) => [
          toolDir.getDirName(),
          [(toolDir as WarpSkill).getRelativeDirPath(), (toolDir as WarpSkill).getBody()],
        ]),
      );
      expect(byName.get("dup-skill")).toEqual([join(".warp", "skills"), "from-warp"]);
      expect(byName.get("shared-only")).toEqual([join(".agents", "skills"), "from-agents"]);
    });

    it("should prefer .rovodev/skills over .agents/skills for a name differing only in case", async () => {
      // The two skills are written back as `.rulesync/skills/dup-skill` and
      // `.rulesync/skills/Dup-Skill`, which are one directory on macOS and
      // Windows. Letting both through would let the shared tree — written
      // last — overwrite the tool-specific skill it is supposed to lose to.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      await writeSkill({
        testDir,
        base: join(".rovodev", "skills"),
        dirName: "dup-skill",
        body: "from-rovo",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "Dup-Skill",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      const skill = toolDirs[0] as RovodevSkill;
      expect(skill.getBody()).toBe("from-rovo");
      expect(skill.getRelativeDirPath()).toBe(join(".rovodev", "skills"));
      // The warning has to name the ignored copy and the root that kept the
      // skill, since that is the only way the user learns which of the two
      // spellings survived the import.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Case-insensitive rovodev skill collision: "dup-skill" and "Dup-Skill" resolve to the same skill directory. Keeping "dup-skill" from the higher-precedence ${join(".rovodev", "skills")} and ignoring ${join(".agents", "skills", "Dup-Skill")}`,
        ),
      );
    });

    it("should prefer .junie/skills over .agents/skills for a name differing only in case", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      await writeSkill({
        testDir,
        base: join(".junie", "skills"),
        dirName: "dup-skill",
        body: "from-junie",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "Dup-Skill",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      const skill = toolDirs[0] as JunieSkill;
      expect(skill.getBody()).toBe("from-junie");
      expect(skill.getRelativeDirPath()).toBe(join(".junie", "skills"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Case-insensitive junie skill collision`),
      );
    });

    it("should prefer .vibe/skills over .agents/skills for a name differing only in case", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "vibe",
      });
      await writeSkill({
        testDir,
        base: join(".vibe", "skills"),
        dirName: "dup-skill",
        body: "from-vibe",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "DUP-SKILL",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]?.getRelativeDirPath()).toBe(join(".vibe", "skills"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Case-insensitive vibe skill collision`),
      );
    });

    it("should not warn when the same skill name repeats with identical spelling", async () => {
      // An exact repeat across roots is an ordinary overlay, and has always
      // been resolved silently. Only case-only ambiguity is diagnosed.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      await writeSkill({
        testDir,
        base: join(".rovodev", "skills"),
        dirName: "dup-skill",
        body: "from-rovo",
      });
      await writeSkill({
        testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });

      await processor.loadToolDirs();

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should skip an agentsskills skill with invalid frontmatter and import the rest", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsskills",
      });
      const goodDir = join(testDir, ".agents", "skills", "good-skill");
      const badDir = join(testDir, ".agents", "skills", "bad-skill");
      await ensureDir(goodDir);
      await ensureDir(badDir);
      await writeFileContent(
        join(goodDir, "SKILL.md"),
        `---
name: good-skill
description: A conformant skill
---
Good body`,
      );
      await writeFileContent(
        join(badDir, "SKILL.md"),
        `---
name: bad-skill
---
Missing description`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect((toolDirs[0] as AgentsSkillsSkill).getBody()).toBe("Good body");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".agents", "skills", "bad-skill")),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("description"));
    });

    it("should skip an agentsskills skill with unparseable YAML and import the rest", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsskills",
      });
      const goodDir = join(testDir, ".agents", "skills", "good-skill");
      const badDir = join(testDir, ".agents", "skills", "bad-yaml");
      await ensureDir(goodDir);
      await ensureDir(badDir);
      await writeFileContent(
        join(goodDir, "SKILL.md"),
        `---
name: good-skill
description: A conformant skill
---
Good body`,
      );
      await writeFileContent(
        join(badDir, "SKILL.md"),
        `---
name: bad-yaml
  description: Indented under a scalar
---
Bad indentation`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect((toolDirs[0] as AgentsSkillsSkill).getBody()).toBe("Good body");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".agents", "skills", "bad-yaml")),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("indentation"));
    });

    it("should recover an agentsskills skill whose description contains an unquoted colon", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsskills",
      });
      const skillDir = join(testDir, ".agents", "skills", "colon-skill");
      await ensureDir(skillDir);
      // The exact shape the Agent Skills client guide tells clients to retry:
      // the second colon ends the plain scalar, so a strict parser rejects it.
      await writeFileContent(
        join(skillDir, "SKILL.md"),
        `---
name: colon-skill
description: Use this skill when: the user asks about PDFs
---
Unquoted colon`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      const skill = toolDirs[0] as AgentsSkillsSkill;
      expect(skill.getBody()).toBe("Unquoted colon");
      expect(skill.getFrontmatter().description).toBe(
        "Use this skill when: the user asks about PDFs",
      );
    });

    it("should import the .agents/skills interop root leniently for non-lenient tools", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      const nativeDir = join(testDir, ".rovodev", "skills", "native-skill");
      const interopBadDir = join(testDir, ".agents", "skills", "bad-skill");
      await ensureDir(nativeDir);
      await ensureDir(interopBadDir);
      await writeFileContent(
        join(nativeDir, "SKILL.md"),
        `---
name: native-skill
description: A conformant skill
---
Native body`,
      );
      await writeFileContent(
        join(interopBadDir, "SKILL.md"),
        `---
name: bad-skill
---
Missing description`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".agents", "skills", "bad-skill")),
      );
    });

    it("should import leniently when the interop root is the tool's primary root (codexcli)", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
      });
      const goodDir = join(testDir, ".agents", "skills", "good-skill");
      const badDir = join(testDir, ".agents", "skills", "bad-skill");
      await ensureDir(goodDir);
      await ensureDir(badDir);
      await writeFileContent(
        join(goodDir, "SKILL.md"),
        `---
name: good-skill
description: A conformant skill
---
Good body`,
      );
      await writeFileContent(
        join(badDir, "SKILL.md"),
        `---
name: bad-skill
description: "unterminated
---
Broken YAML`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".agents", "skills", "bad-skill")),
      );
    });

    it("should skip a broken flat-file skill in the interop root instead of aborting (kimi-code)", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kimi-code",
      });
      const interopDir = join(testDir, ".agents", "skills");
      await ensureDir(interopDir);
      await writeFileContent(
        join(interopDir, "good-flat.md"),
        `---
name: good-flat
description: A conformant flat skill
---
Good flat body`,
      );
      await writeFileContent(
        join(interopDir, "bad-flat.md"),
        `---
description: "unterminated
---
Broken YAML`,
      );

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".agents", "skills", "bad-flat.md")),
      );
    });

    it("should skip a flat-file skill whose name contains a backslash", async () => {
      // The name a flat skill carries is its file name minus the extension, and
      // it reaches `AiDir` like a directory name does. Reporting it keeps one
      // file from failing the import of the whole root.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kimi-code",
      });
      const interopDir = join(testDir, ".agents", "skills");
      const flatSkill = "---\nname: flat\ndescription: A conformant flat skill\n---\nBody";
      await writeFileContent(join(interopDir, "good-flat.md"), flatSkill);
      await writeFileContent(join(interopDir, "back\\slash.md"), flatSkill);

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("a skill name cannot contain a path separator"),
      );
    });

    it("should report a skill directory it cannot name once per run", async () => {
      // A processor is built per enabled tool target, and each one enumerates
      // the same directory. A message naming that directory would otherwise be
      // printed once per target.
      const logger = createMockLogger();
      const skillsDir = join(testDir, ".claude", "skills");
      const frontmatter = "---\nname: plain\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "back\\slash", "SKILL.md"), frontmatter);

      await new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      }).loadToolDirs();
      await new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      }).loadToolDirs();

      expect(
        logger.warn.mock.calls.filter(([message]) =>
          String(message).includes("a skill directory name cannot contain a path separator"),
        ),
      ).toHaveLength(1);
    });

    it("should import skills from nested .claude/skills directories (v2.1.178)", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const rootDir = join(testDir, ".claude", "skills", "root-skill");
      const nestedDir = join(testDir, "apps", "web", ".claude", "skills", "deploy");
      const dupDir = join(testDir, "apps", "web", ".claude", "skills", "root-skill");
      const nodeModulesDir = join(testDir, "node_modules", "dep", ".claude", "skills", "vendored");
      const depthOneDir = join(testDir, "apps", ".claude", "skills", "shallow");
      const distDir = join(testDir, "dist", "x", ".claude", "skills", "built");
      for (const [dir, name, body] of [
        [rootDir, "root-skill", "Root body"],
        [nestedDir, "deploy", "Deploy body"],
        [dupDir, "root-skill", "Nested duplicate body"],
        [nodeModulesDir, "vendored", "Vendored body"],
        [depthOneDir, "shallow", "Shallow body"],
        [distDir, "built", "Built body"],
      ] as const) {
        await ensureDir(dir);
        await writeFileContent(
          join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name} description\n---\n${body}`,
        );
      }

      const toolDirs = await processor.loadToolDirs();
      const names = toolDirs.map((dir) => (dir as AgentsSkillsSkill).getDirName());

      // The nested deploy skill is discovered; the root skill wins the name
      // clash; a dependency-tree skill is never scanned.
      expect(names).toContain("root-skill");
      expect(names).toContain("deploy");
      // Depth-1 nesting is covered by the `*/**` glob; root build dirs are not.
      expect(names).toContain("shallow");
      expect(names).not.toContain("built");
      expect(names).not.toContain("vendored");
      expect(names.filter((name) => name === "root-skill")).toHaveLength(1);

      // The nested skill's location-based scoping survives the import as an
      // explicit glob, while the root skill stays unscoped.
      const byName = new Map(
        toolDirs.map((dir) => [(dir as ClaudecodeSkill).getDirName(), dir as ClaudecodeSkill]),
      );
      expect(byName.get("deploy")?.toRulesyncSkill().getFrontmatter().claudecode).toEqual({
        paths: ["apps/web/**"],
      });
      expect(
        byName.get("root-skill")?.toRulesyncSkill().getFrontmatter().claudecode,
      ).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")(
      "should report a nested skills directory whose name holds a backslash",
      async () => {
        // The scan reports `back\\slash` under its own name, but Rulesync reads a
        // backslash as a path separator when it derives the skill's `paths`, which
        // would scope it to `back/slash`. The import refuses the root, and says
        // so rather than dropping the skills in it without a word.
        const logger = createMockLogger();
        const nestedDir = join(testDir, "back\\slash", ".claude", "skills", "deploy");
        await writeFileContent(
          join(nestedDir, "SKILL.md"),
          "---\nname: deploy\ndescription: Deploy description\n---\nDeploy body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        }).loadToolDirs();

        expect(toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName())).not.toContain(
          "deploy",
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not leave the project through a directory name that spells a way out",
      async () => {
        // A directory named `x\\..\\..\\outside` reads as `x/../../outside` once
        // its backslashes are taken as separators, which climbs through a real
        // sibling `x/` and out of the project. Following that spelling would
        // import somebody else's skills; the name is refused instead.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "x"));
        await writeFileContent(
          join(outputRoot, "x\\..\\..\\outside", ".claude", "skills", "nested-skill", "SKILL.md"),
          "---\nname: nested-skill\ndescription: Nested description\n---\nNested body",
        );
        await writeFileContent(
          join(testDir, "outside", ".claude", "skills", "leaked", "SKILL.md"),
          "---\nname: leaked\ndescription: Leaked description\n---\nLeaked body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames).not.toContain("leaked");
        expect(dirNames).not.toContain("nested-skill");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should still import a sibling whose name a backslash name spells",
      async () => {
        // `x\\..\\y` reads as `x/../y`, which folds onto the real `y`. The
        // backslash name is refused, and `y` is still imported under its own
        // name, once.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "x"));
        await writeFileContent(
          join(outputRoot, "x\\..\\y", ".claude", "skills", "shadowed", "SKILL.md"),
          "---\nname: shadowed\ndescription: Shadowed description\n---\nShadowed body",
        );
        await writeFileContent(
          join(outputRoot, "y", ".claude", "skills", "sibling", "SKILL.md"),
          "---\nname: sibling\ndescription: Sibling description\n---\nSibling body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames.filter((name) => name === "sibling")).toHaveLength(1);
        expect(dirNames).not.toContain("shadowed");
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should still import a sibling a backslash name spells through no real name",
      async () => {
        // The same layout with nothing named `x` on disk: `y` is still reported
        // under its own name and imported, and only the backslash name is
        // refused.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, "x\\..\\y", ".claude", "skills", "shadowed", "SKILL.md"),
          "---\nname: shadowed\ndescription: Shadowed description\n---\nShadowed body",
        );
        await writeFileContent(
          join(outputRoot, "y", ".claude", "skills", "sibling", "SKILL.md"),
          "---\nname: sibling\ndescription: Sibling description\n---\nSibling body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames).toContain("sibling");
        expect(dirNames).not.toContain("shadowed");
        expect(logger.warn).toHaveBeenCalledTimes(1);
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not reach a link out of the project through a backslash name",
      async () => {
        // A directory named `a\\b` reads as `a/b`, and `a/b` here is a symbolic
        // link out of the project. The scan sets `followSymbolicLinks: false`, so
        // it never reports the link, and the backslash name is refused rather
        // than read under the spelling that leads through it.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "a"));
        await writeFileContent(
          join(outputRoot, "a\\b", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );
        const outsideDir = join(testDir, "outside-home");
        await writeFileContent(
          join(outsideDir, ".claude", "skills", "private-skill", "SKILL.md"),
          "---\nname: private-skill\ndescription: Private description\n---\nPrivate body",
        );
        await symlink(outsideDir, join(outputRoot, "a", "b"));

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames).not.toContain("private-skill");
        expect(dirNames).not.toContain("decoy");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not reach an excluded tree through a backslash name",
      async () => {
        // The exclusions are glob `ignore` patterns, matched against the path the
        // scan reports. `x\\..\\node_modules` matches none of them, yet reads as
        // `x/../node_modules` -- the dependency tree they name. The name is
        // refused, and the excluded trees stay out of the import.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "x"));
        await writeFileContent(
          join(outputRoot, "node_modules", ".claude", "skills", "dep-skill", "SKILL.md"),
          "---\nname: dep-skill\ndescription: Dependency description\n---\nDependency body",
        );
        await writeFileContent(
          join(outputRoot, "dist", ".claude", "skills", "built-skill", "SKILL.md"),
          "---\nname: built-skill\ndescription: Built description\n---\nBuilt body",
        );
        // The decoys have to hold a skills directory of their own, because that is
        // what makes the scan report the rewritten path in the first place.
        await writeFileContent(
          join(outputRoot, "x\\..\\node_modules", ".claude", "skills", "decoy-a", "SKILL.md"),
          "---\nname: decoy-a\ndescription: Decoy description\n---\nDecoy body",
        );
        await writeFileContent(
          join(outputRoot, "x\\..\\dist", ".claude", "skills", "decoy-b", "SKILL.md"),
          "---\nname: decoy-b\ndescription: Decoy description\n---\nDecoy body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames).not.toContain("dep-skill");
        expect(dirNames).not.toContain("built-skill");
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not reach an excluded tree through a link a backslash name spells",
      async () => {
        // No `..` is needed to reach the dependency tree: `a\\b` reads as `a/b`,
        // and `a/b` here is a link into `node_modules`, which the scan does not
        // follow.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await ensureDir(join(outputRoot, "a"));
        await writeFileContent(
          join(outputRoot, "node_modules", "pkg", ".claude", "skills", "dep-skill", "SKILL.md"),
          "---\nname: dep-skill\ndescription: Dependency description\n---\nDependency body",
        );
        await writeFileContent(
          join(outputRoot, "a\\b", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );
        await symlink(join(outputRoot, "node_modules", "pkg"), join(outputRoot, "a", "b"));

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        expect(toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName())).not.toContain(
          "dep-skill",
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not read the project's own skills directory as a nested root",
      async () => {
        // A directory named `x\\..` is reported at `x/..`, which folds onto the
        // project root and so names the tool's own skills directory. A nested
        // root is imported leniently, which would downgrade an invalid skill of
        // the project's own from an error to a warning.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, ".claude", "skills", "own-skill", "SKILL.md"),
          "---\nname: own-skill\ndescription: Own description\n---\nOwn body",
        );
        await writeFileContent(
          join(outputRoot, "x\\..", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );

        const roots = await ClaudecodeSkill.getConfiguredImportRoots({ outputRoot, logger });

        expect(roots.map((root) => root.relativeDirPath)).not.toContain(join(".claude", "skills"));
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not read a nested root that resolves onto the project's own linked skills directory",
      async () => {
        // The project's own `.claude/skills` is itself a link into the project.
        // The directory it stands for is then reported by the scan under its
        // own name, and telling it apart from a nested root by where it
        // resolves only works if the tool's own root is seeded under that
        // resolved spelling too -- not only under its literal one.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, "shared", ".claude", "skills", "own-skill", "SKILL.md"),
          "---\nname: own-skill\ndescription: Own description\n---\nOwn body",
        );
        await ensureDir(join(outputRoot, ".claude"));
        await symlink(
          join(outputRoot, "shared", ".claude", "skills"),
          join(outputRoot, ".claude", "skills"),
        );
        await writeFileContent(
          join(outputRoot, "apps", "web", ".claude", "skills", "deploy", "SKILL.md"),
          "---\nname: deploy\ndescription: Deploy description\n---\nDeploy body",
        );

        const roots = await ClaudecodeSkill.getConfiguredImportRoots({ outputRoot, logger });

        expect(roots.map((root) => root.relativeDirPath)).toEqual([
          join("apps", "web", ".claude", "skills"),
        ]);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should import each skill once when the project's own skills directory is a link",
      async () => {
        // Same layout as above, taken through the processor: the project's own
        // skill is read once through the link, unscoped, and the genuine nested
        // root's skill is read once and scoped to where it was found. This pins
        // the processor-level outcome only; without the seed the duplicate read
        // of own-skill would be absorbed as a quiet same-name overlay, so the
        // seed itself is pinned by the getConfiguredImportRoots test above.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, "shared", ".claude", "skills", "own-skill", "SKILL.md"),
          "---\nname: own-skill\ndescription: Own description\n---\nOwn body",
        );
        await ensureDir(join(outputRoot, ".claude"));
        await symlink(
          join(outputRoot, "shared", ".claude", "skills"),
          join(outputRoot, ".claude", "skills"),
        );
        await writeFileContent(
          join(outputRoot, "apps", "web", ".claude", "skills", "deploy", "SKILL.md"),
          "---\nname: deploy\ndescription: Deploy description\n---\nDeploy body",
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames.filter((name) => name === "own-skill")).toHaveLength(1);
        expect(dirNames.filter((name) => name === "deploy")).toHaveLength(1);
        const byName = new Map(
          toolDirs.map((dir) => [(dir as ClaudecodeSkill).getDirName(), dir as ClaudecodeSkill]),
        );
        expect(
          byName.get("own-skill")?.toRulesyncSkill().getFrontmatter().claudecode,
        ).toBeUndefined();
        expect(byName.get("deploy")?.toRulesyncSkill().getFrontmatter().claudecode).toEqual({
          paths: ["apps/web/**"],
        });
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not record a nested root through a link or a backslash name",
      async () => {
        // `a\\b` reads as `a/b`, which here is a link to `real\\c`. The scan
        // follows no link, and both backslash names are refused, so no nested
        // root is recorded and neither skill is imported.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, "a\\b", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );
        await writeFileContent(
          join(outputRoot, "real\\c", ".claude", "skills", "linked", "SKILL.md"),
          "---\nname: linked\ndescription: Linked description\n---\nLinked body",
        );
        await ensureDir(join(outputRoot, "a"));
        await symlink(join(outputRoot, "real\\c"), join(outputRoot, "a", "b"));

        const roots = await ClaudecodeSkill.getConfiguredImportRoots({ outputRoot, logger });
        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        expect(roots).toEqual([]);
        const dirNames = toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName());
        expect(dirNames).not.toContain("linked");
        expect(dirNames).not.toContain("decoy");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not reach a linked skills directory through a backslash name",
      async () => {
        // `a\\b` reads as `a/b`, and `a/b/.claude/skills` here is a link into the
        // dependency tree that the scan does not follow.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(
          join(outputRoot, "node_modules", "skills", "evil-skill", "SKILL.md"),
          "---\nname: evil-skill\ndescription: Evil description\n---\nEvil body",
        );
        await writeFileContent(
          join(outputRoot, "a\\b", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );
        await ensureDir(join(outputRoot, "a", "b", ".claude"));
        await symlink(
          join(outputRoot, "node_modules", "skills"),
          join(outputRoot, "a", "b", ".claude", "skills"),
        );

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        expect(toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName())).not.toContain(
          "evil-skill",
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not reach a skills link onto the project root through a backslash name",
      async () => {
        // The shallowest shape of the same link: read as a skills tree, the
        // project root would hand every directory in it to the importer as a
        // skill.
        const logger = createMockLogger();
        const outputRoot = join(testDir, "project");
        await writeFileContent(join(outputRoot, "some-dir", "notes.md"), "Not a skill at all");
        await writeFileContent(
          join(outputRoot, "a\\b", ".claude", "skills", "decoy", "SKILL.md"),
          "---\nname: decoy\ndescription: Decoy description\n---\nDecoy body",
        );
        await ensureDir(join(outputRoot, "a", "b", ".claude"));
        await symlink(outputRoot, join(outputRoot, "a", "b", ".claude", "skills"));

        const toolDirs = await new SkillsProcessor({
          logger,
          outputRoot,
          toolTarget: "claudecode",
        }).loadToolDirs();

        expect(toolDirs.map((dir) => (dir as ClaudecodeSkill).getDirName())).not.toContain(
          "some-dir",
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it("should still abort import for non-lenient tools when a declared-root skill is invalid", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      const badDir = join(testDir, ".rovodev", "skills", "bad-skill");
      await ensureDir(badDir);
      await writeFileContent(
        join(badDir, "SKILL.md"),
        `---
name: bad-skill
---
Missing description`,
      );

      await expect(processor.loadToolDirs()).rejects.toThrow(/Invalid frontmatter/);
    });
  });

  describe("empty description warning on import", () => {
    const IMPORTS_ANYWAY = "Rulesync imports it anyway";

    async function writeEmptyDescriptionSkill({
      rootDir,
      base,
      dirName,
      name = dirName,
      body = "Body.",
    }: {
      rootDir: string;
      base: string;
      dirName: string;
      name?: string;
      body?: string;
    }): Promise<string> {
      const skillFilePath = join(rootDir, base, dirName, "SKILL.md");
      await writeFileContent(skillFilePath, `---\nname: ${name}\ndescription: ""\n---\n\n${body}`);
      return skillFilePath;
    }

    // The warning used to be raised by the loaders, through the fallback
    // logger, so both destinations are read: one that came back there would
    // otherwise go unseen by a test that only watches the processor's logger.
    let fallbackWarn: MockInstance<(typeof fallbackLogger)["warn"]>;
    beforeEach(() => {
      fallbackWarn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    });

    function importsAnywayWarnings(logger: ReturnType<typeof createMockLogger>): string[] {
      return [...logger.warn.mock.calls, ...fallbackWarn.mock.calls]
        .map(([message]) => message)
        .filter((message) => message.includes(IMPORTS_ANYWAY));
    }

    it("warns exactly once about a skill it imports with an empty description", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const skillFilePath = await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".cursor", "skills"),
        dirName: "empty",
      });
      await writeSkill({
        testDir,
        base: join(".cursor", "skills"),
        dirName: "described",
        body: "Body.",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs.map((dir) => dir.getDirName()).toSorted()).toEqual(["described", "empty"]);
      expect(importsAnywayWarnings(logger)).toEqual([
        `${toPosixPath(skillFilePath)}: \`description\` is required and must not be empty; conformant clients skip a skill without one. Rulesync imports it anyway so the content is not lost; fill it in before relying on this skill.`,
      ]);
    });

    it("stays quiet about a shadowed duplicate, and names the copy that is imported", async () => {
      // junie reads `.junie/skills` first and `.agents/skills` as an import-only
      // root; the copy in the second root loses the name and is not imported.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const claimed = await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".junie", "skills"),
        dirName: "dup-skill",
        body: "from-junie",
      });
      await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
        body: "from-agents",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs.map((dir) => (dir as JunieSkill).getBody())).toEqual(["from-junie"]);
      const warnings = importsAnywayWarnings(logger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(toPosixPath(claimed));
    });

    it("stays quiet about a shadowed duplicate whose winner has a description", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      await writeSkill({
        testDir,
        base: join(".junie", "skills"),
        dirName: "dup-skill",
        body: "from-junie",
      });
      await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".agents", "skills"),
        dirName: "dup-skill",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(importsAnywayWarnings(logger)).toEqual([]);
    });

    it("stays quiet about a junie skill skipped for a directory-name mismatch", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".junie", "skills"),
        dirName: "actual-dir",
        name: "another-name",
      });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^Skipping ".*actual-dir": /));
      expect(importsAnywayWarnings(logger)).toEqual([]);
    });

    it("stays quiet about a warp skill skipped for having nothing to derive a description from", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });
      await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".warp", "skills"),
        dirName: "headings-only",
        body: "# Title\n",
      });
      const derived = await writeEmptyDescriptionSkill({
        rootDir: testDir,
        base: join(".warp", "skills"),
        dirName: "derived",
        body: "Derived from body.",
      });

      const toolDirs = await processor.loadToolDirs();

      // The one with a paragraph is imported under a derived description, and
      // its file still has the empty one other clients skip it for.
      expect(toolDirs.map((dir) => dir.getDirName())).toEqual(["derived"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Skipping ".*headings-only": /),
      );
      const warnings = importsAnywayWarnings(logger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(toPosixPath(derived));
    });

    it("warns about a flat-file skill it imports with an empty description (kimi-code)", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kimi-code",
      });
      const { relativeDirPath } = await (processor as any).getToolSettablePaths();
      const flatFilePath = join(testDir, relativeDirPath, "flat.md");
      await writeFileContent(flatFilePath, '---\nname: flat\ndescription: ""\n---\n\nBody.');

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      const warnings = importsAnywayWarnings(logger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(toPosixPath(flatFilePath));
    });

    it("stays quiet about a simulated skill, which is never converted back", async () => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
      });
      const { relativeDirPath } = await (processor as any).getToolSettablePaths();
      await writeEmptyDescriptionSkill({ rootDir: testDir, base: relativeDirPath, dirName: "sim" });

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(await processor.convertToolDirsToRulesyncDirs(toolDirs)).toEqual([]);
      expect(importsAnywayWarnings(logger)).toEqual([]);
    });

    it.each([
      {
        scope: "project",
        global: false,
        expectedTargets: [
          "agentsskills",
          "claudecode",
          "codexcli",
          "copilot",
          "cursor",
          "junie",
          "opencode",
          "warp",
        ],
      },
      {
        scope: "global",
        global: true,
        // `fx` and `zero` have no project scope, so only this run reaches them.
        expectedTargets: ["claudecode", "codexcli", "cursor", "fx", "zero"],
      },
    ])(
      "warns once for every $scope-scope target that imports the skill and never for one that drops it",
      async ({ scope, global, expectedTargets }) => {
        // Guards the path from each tool's loader to the processor: a loader that
        // stopped handing `onEmptyDescription` down would import without a word.
        const warnedTargets: string[] = [];
        for (const [target, factory] of toolSkillFactories) {
          if (!(global ? factory.meta.supportsGlobal : factory.meta.supportsProject)) {
            continue;
          }
          const rootDir = join(testDir, "per-target", scope, target);
          const logger = createMockLogger();
          const processor = new SkillsProcessor({
            logger,
            outputRoot: rootDir,
            toolTarget: target,
            global,
          });
          let importedCount = 0;
          try {
            const { relativeDirPath } = await (processor as any).getToolSettablePaths();
            await writeEmptyDescriptionSkill({ rootDir, base: relativeDirPath, dirName: "empty" });
            importedCount = (
              await processor.convertToolDirsToRulesyncDirs(await processor.loadToolDirs())
            ).length;
          } catch {
            // A target that refuses the skill, or cannot be imported from at all,
            // imports nothing; it must not claim otherwise.
          }

          expect({ target, warnings: importsAnywayWarnings(logger).length }).toEqual({
            target,
            warnings: importedCount,
          });
          if (importedCount > 0) {
            warnedTargets.push(target);
          }
        }

        expect(warnedTargets).toEqual(expect.arrayContaining(expectedTargets));
      },
    );
  });

  describe("loadReasonixSkills", () => {
    let processor: SkillsProcessor;
    const reasonixSkillsDir = join(".reasonix", "skills");

    const writeReasonixSkillMd = async (name: string, extraFrontmatter = ""): Promise<void> => {
      const skillDir = join(testDir, reasonixSkillsDir, name);
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} description\n${extraFrontmatter}---\n\n${name} body`,
      );
    };

    beforeEach(() => {
      processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "reasonix",
      });
    });

    it("should not import subagent profile directories as skills", async () => {
      await writeReasonixSkillMd("plain-skill");
      await writeReasonixSkillMd("agent-profile", "invocation: manual\nrunAs: subagent\n");

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]?.getDirName()).toBe("plain-skill");
    });

    it("should not enumerate subagent profile directories as deletion candidates", async () => {
      await writeReasonixSkillMd("plain-skill");
      await writeReasonixSkillMd("agent-profile", "invocation: manual\nrunAs: subagent\n");

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete).toHaveLength(1);
      expect(dirsToDelete[0]?.getDirName()).toBe("plain-skill");
    });
  });

  describe("loadClaudecodeSkills", () => {
    let processor: SkillsProcessor;

    beforeEach(() => {
      processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should return empty array when skills directory does not exist", async () => {
      const toolDirs = await processor.loadToolDirs();
      expect(toolDirs).toEqual([]);
    });

    it("should load claudecode skill files from .claude/skills", async () => {
      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(skillsDir);

      const skillDir = join(skillsDir, "claude-skill");
      await ensureDir(skillDir);

      const skillContent = `---
name: claude-skill
description: Claude skill description
---
Claude skill content`;

      await writeFileContent(join(skillDir, "SKILL.md"), skillContent);

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(1);
      expect(toolDirs[0]).toBeInstanceOf(ClaudecodeSkill);
      const claudecodeSkill = toolDirs[0] as ClaudecodeSkill;
      expect(claudecodeSkill.getFrontmatter().name).toBe("claude-skill");
    });

    it("should load multiple claudecode skill directories", async () => {
      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(skillsDir);

      const skill1Dir = join(skillsDir, "skill-1");
      const skill2Dir = join(skillsDir, "skill-2");
      await ensureDir(skill1Dir);
      await ensureDir(skill2Dir);

      const skill1Content = `---
name: skill-1
description: First Claude skill
---
First content`;

      const skill2Content = `---
name: skill-2
description: Second Claude skill
---
Second content`;

      await writeFileContent(join(skill1Dir, "SKILL.md"), skill1Content);
      await writeFileContent(join(skill2Dir, "SKILL.md"), skill2Content);

      const toolDirs = await processor.loadToolDirs();

      expect(toolDirs).toHaveLength(2);
      expect(toolDirs.every((dir) => dir instanceof ClaudecodeSkill)).toBe(true);

      const names = toolDirs
        .map((dir) => (dir as ClaudecodeSkill).getFrontmatter().name)
        .toSorted();
      expect(names).toEqual(["skill-1", "skill-2"]);
    });

    it("should skip a skill directory that fails to load with a warning", async () => {
      // Claude Code keeps loading the other skills when one SKILL.md is
      // broken, so import skips that one instead of aborting the run.
      const logger = createMockLogger();
      const lenientProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(skillsDir);

      const invalidSkillDir = join(skillsDir, "invalid");
      await ensureDir(invalidSkillDir);

      // Create invalid skill (no frontmatter)
      await writeFileContent(
        join(invalidSkillDir, "SKILL.md"),
        "Invalid format without frontmatter",
      );

      const toolDirs = await lenientProcessor.loadToolDirs();

      expect(toolDirs).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".claude", "skills", "invalid")),
      );
    });

    it("should keep importing the other skills when one SKILL.md has unparseable YAML", async () => {
      const logger = createMockLogger();
      const lenientProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(join(skillsDir, "broken"));
      await ensureDir(join(skillsDir, "fix-issue"));
      // `[filename] [format]` unquoted is not valid YAML.
      await writeFileContent(
        join(skillsDir, "broken", "SKILL.md"),
        `---
name: broken
description: Broken skill
argument-hint: [filename] [format]
---
Body`,
      );
      await writeFileContent(
        join(skillsDir, "fix-issue", "SKILL.md"),
        `---
name: fix-issue
description: Fix a GitHub issue
argument-hint: [issue-number]
---
Fix issue $ARGUMENTS.`,
      );

      const toolDirs = await lenientProcessor.loadToolDirs();

      expect(toolDirs.map((dir) => dir.getDirName())).toEqual(["fix-issue"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".claude", "skills", "broken")),
      );
    });

    it("should import Warp skills with optional frontmatter and skip one with no derivable description", async () => {
      const logger = createMockLogger();
      const warpProcessor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "warp",
      });
      const skillsDir = join(testDir, ".warp", "skills");
      await ensureDir(join(skillsDir, "ok"));
      await ensureDir(join(skillsDir, "no-fm"));
      await ensureDir(join(skillsDir, "headings-only"));
      await writeFileContent(
        join(skillsDir, "ok", "SKILL.md"),
        "---\nname: ok\ndescription: Explicit skill\n---\n\nValid body.",
      );
      await writeFileContent(
        join(skillsDir, "no-fm", "SKILL.md"),
        "# Deploy\n\nDeploys the project.",
      );
      await writeFileContent(join(skillsDir, "headings-only", "SKILL.md"), "# Only a heading\n");

      const toolDirs = await warpProcessor.loadToolDirs();

      expect(toolDirs.map((dir) => dir.getDirName()).toSorted()).toEqual(["no-fm", "ok"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".warp", "skills", "headings-only")),
      );
    });

    describe("global mode", () => {
      it("should use global paths when global=true", async () => {
        const globalProcessor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const globalSkillsDir = join(testDir, ".claude", "skills");
        await ensureDir(globalSkillsDir);

        const skillDir = join(globalSkillsDir, "global-skill");
        await ensureDir(skillDir);

        const skillContent = `---
name: global-skill
description: Global skill description
---
Global skill content`;

        await writeFileContent(join(skillDir, "SKILL.md"), skillContent);

        const toolDirs = await globalProcessor.loadToolDirs();

        expect(toolDirs).toHaveLength(1);
        expect(toolDirs[0]).toBeInstanceOf(ClaudecodeSkill);
        const claudecodeSkill = toolDirs[0] as ClaudecodeSkill;
        expect(claudecodeSkill.getFrontmatter().name).toBe("global-skill");
      });

      it("should return empty array when global skills directory does not exist", async () => {
        const globalProcessor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const toolDirs = await globalProcessor.loadToolDirs();
        expect(toolDirs).toEqual([]);
      });
    });
  });

  describe("Zed commands in the shared .agents/skills tree", () => {
    it.each([false, true])(
      "should neither import nor delete a directory a zed command owns (global: %s)",
      async (global) => {
        const inputRoot = join(testDir, ".rulesync");
        await writeFileContent(
          join(inputRoot, "commands", "deploy.md"),
          "---\ntargets: ['zed']\n---\nDeploy.\n",
        );
        await writeFileContent(
          join(inputRoot, "commands", "other.md"),
          "---\ntargets: ['claudecode']\n---\nOther.\n",
        );
        for (const name of ["deploy", "other", "real"]) {
          await writeFileContent(
            join(testDir, ".agents", "skills", name, "SKILL.md"),
            `---\nname: ${name}\ndescription: d\ndisable-model-invocation: true\n---\nbody\n`,
          );
        }

        for (const toolTarget of ["zed", "agentsskills"] as const) {
          const processor = new SkillsProcessor({
            logger: createMockLogger(),
            outputRoot: testDir,
            inputRoots: [inputRoot],
            toolTarget,
            global,
          });
          const names = (dirs: { getDirName(): string }[]) =>
            dirs.map((dir) => dir.getDirName()).toSorted();
          expect(names(await processor.loadToolDirs())).toEqual(["other", "real"]);
          expect(names(await processor.loadToolDirsToDelete())).toEqual(["other", "real"]);
        }
      },
    );
  });

  it.each([false, true])(
    "should keep a same-named skill not written by a zed command a skill (global: %s)",
    async (global) => {
      // A command named like a hand-written skill, kept by someone who does not
      // use Zed: the skill lacks the `disable-model-invocation: true` a Zed
      // command is written with, so it is still imported. The project command
      // targets Zed only, since the project tree also holds Antigravity
      // commands, which claim their names on their own.
      const inputRoot = join(testDir, ".rulesync");
      await writeFileContent(
        join(inputRoot, "commands", "deploy.md"),
        global ? "Deploy.\n" : "---\ntargets: ['zed']\n---\nDeploy.\n",
      );
      await writeFileContent(
        join(testDir, ".agents", "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: d\n---\nbody\n",
      );
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [inputRoot],
        toolTarget: "agentsskills",
        global,
      });
      expect((await processor.loadToolDirs()).map((dir) => dir.getDirName())).toEqual(["deploy"]);
    },
  );

  it.each([false, true])(
    "should neither import nor delete a directory a codexcli command generated (global: %s)",
    async (global) => {
      const inputRoot = join(testDir, ".rulesync");
      for (const name of ["deploy", "sub/検証", ".curated/fetched", "extended", "hand", "both"]) {
        await writeFileContent(
          join(inputRoot, "commands", `${name}.md`),
          "---\ntargets: ['codexcli']\n---\nDo it.\n",
        );
      }
      await writeFileContent(
        join(inputRoot, "commands", "other.md"),
        "---\ntargets: ['claudecode']\n---\nOther.\n",
      );
      // A rulesync skill of the same directory takes precedence over the command.
      await writeFileContent(
        join(inputRoot, "skills", "both", "SKILL.md"),
        "---\nname: both\ndescription: d\ntargets: ['zed']\n---\nbody\n",
      );
      // "gone" is the directory of a removed command: an ordinary orphan.
      for (const name of [
        "deploy",
        "検証",
        "fetched",
        "extended",
        "hand",
        "both",
        "other",
        "gone",
      ]) {
        const skillDir = join(testDir, ".agents", "skills", name);
        await writeFileContent(
          join(skillDir, "SKILL.md"),
          `---\nname: ${name}\ndescription: d\ndisable-model-invocation: true\n---\nbody\n`,
        );
        const marker =
          name === "hand" ? "" : `# Generated by Rulesync from the command "${name}"\n`;
        await writeFileContent(
          join(skillDir, "agents", "openai.yaml"),
          `${marker}policy:\n  allow_implicit_invocation: false\n`,
        );
      }

      // A file added to a command's directory must not turn it into an orphan.
      await writeFileContent(
        join(testDir, ".agents", "skills", "extended", "notes.md"),
        "My notes.\n",
      );

      for (const toolTarget of ["codexcli", "agentsskills", "zed"] as const) {
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          inputRoots: [inputRoot],
          toolTarget,
          global,
        });
        const names = (dirs: { getDirName(): string }[]) =>
          dirs.map((dir) => dir.getDirName()).toSorted();
        // An import leaves the directories of missing commands out: as ordinary
        // skills, other tools could invoke them on their own.
        expect(names(await processor.loadToolDirs())).toEqual(["both", "hand"]);
        expect(processor.getSkippedDirCount()).toBe(6);
        expect(names(await processor.loadToolDirsToDelete())).toEqual([
          "both",
          "gone",
          "hand",
          "other",
        ]);
      }
    },
  );

  describe("directories that share a name with a command", () => {
    const skillsDirPaths = {
      devin: join(".devin", "skills"),
      warp: join(".warp", "skills"),
      "kimi-code": KIMI_CODE_SKILLS_DIR_PATH,
    };
    const targets = ["devin", "warp", "kimi-code"] as const;

    const writeCommand = (path: string, target: string, body = "Do it.") =>
      writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, path),
        `---\ntargets: ["${target}"]\n---\n${body}\n`,
      );
    const createProcessor = (
      toolTarget: (typeof targets)[number],
      flattenedCommandNaming?: "basename" | "path",
    ) => {
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget,
        flattenedCommandNaming,
      });
      return { logger, processor };
    };
    /** What `generate --delete` does with a source that has no skills. */
    const sweep = async (
      toolTarget: (typeof targets)[number],
      flattenedCommandNaming?: "basename" | "path",
    ) => {
      const { processor } = createProcessor(toolTarget, flattenedCommandNaming);
      await processor.removeOrphanAiDirs(await processor.loadToolDirsToDelete(), []);
    };
    const existing = async (toolTarget: (typeof targets)[number], dirNames: string[]) => {
      const kept: string[] = [];
      for (const dirName of dirNames) {
        if (await directoryExists(join(testDir, skillsDirPaths[toolTarget], dirName))) {
          kept.push(dirName);
        }
      }
      return kept;
    };

    it.each(targets)(
      "should import and sweep a %s skill named like a command for other tools",
      async (toolTarget) => {
        await writeCommand("foo.md", "claudecode");
        await writeCommand("bar.md", toolTarget);
        const base = skillsDirPaths[toolTarget];
        await writeSkill({ testDir, base, dirName: "foo", body: "Mine." });
        await writeSkill({ testDir, base, dirName: "bar", body: "Do it." });

        const { processor, logger } = createProcessor(toolTarget);
        expect((await processor.loadToolDirs()).map((dir) => dir.getDirName())).toEqual(["foo"]);
        expect(logger.warn).not.toHaveBeenCalled();
        await sweep(toolTarget);
        expect(await existing(toolTarget, ["foo", "bar"])).toEqual(["bar"]);
      },
    );

    describe.each(targets)("the directories of a nested %s command", (target) => {
      const base = skillsDirPaths[target];
      const importedNames = async (naming: "basename" | "path") => {
        const { processor, logger } = createProcessor(target, naming);
        const names = (await processor.loadToolDirs()).map((dir) => dir.getDirName());
        return { names, warnings: logger.warn.mock.calls.length };
      };

      beforeEach(async () => {
        await writeCommand("git/commit.md", target);
      });

      it.each([
        ["basename", "commit", "git-commit"],
        ["path", "git-commit", "commit"],
      ] as const)("should own only the %s name", async (naming, ownName, otherName) => {
        for (const dirName of [ownName, otherName]) {
          await writeSkill({ testDir, base, dirName, body: "Do it." });
        }

        // Output from before the setting was changed is no skill of the user's,
        // but only the body tells, and the sweep below removes it.
        expect(await importedNames(naming)).toEqual({ names: [], warnings: 1 });

        await sweep(target, naming);
        expect(await existing(target, ["commit", "git-commit"])).toEqual([ownName]);
      });

      it.each([
        ["basename", "git-commit"],
        ["path", "commit"],
      ] as const)("should import a skill of the other name under %s", async (naming, otherName) => {
        await writeSkill({ testDir, base, dirName: otherName, body: "Edited." });
        expect(await importedNames(naming)).toEqual({ names: [otherName], warnings: 0 });

        // Even what the command says, when a rulesync skill has the name.
        await writeSkill({ testDir, base, dirName: otherName, body: "Do it." });
        await writeSkill({
          testDir,
          base: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
          dirName: otherName,
          body: "Do it.",
        });
        expect(await importedNames(naming)).toEqual({ names: [otherName], warnings: 0 });
      });
    });

    describe.each([
      { target: "copilot", tool: "copilot", base: join(".github", "skills") },
      { target: "copilot", tool: "copilotcli", base: join(".github", "skills") },
      { target: "antigravity-cli", tool: "antigravity-ide", base: join(".agents", "skills") },
      { target: "antigravity-cli", tool: "agentsskills", base: join(".agents", "skills") },
      { target: "zed", tool: "agentsskills", base: join(".agents", "skills") },
      { target: "codexcli", tool: "zed", base: join(".agents", "skills") },
    ] as const)(
      "the directories of a nested $target command, as $tool skills",
      ({ target, tool, base }) => {
        const writeOutput = async (dirName: string, body: string) => {
          await writeFileContent(
            join(testDir, base, dirName, "SKILL.md"),
            `---\nname: ${dirName}\ndescription: d\ndisable-model-invocation: true\n---\n${body}\n`,
          );
          if (target === "codexcli") {
            await writeFileContent(
              join(testDir, base, dirName, "agents", "openai.yaml"),
              `# Generated by Rulesync from the command "${dirName}"\npolicy: {}\n`,
            );
          }
        };
        const process = (flattenedCommandNaming: "basename" | "path") => {
          const logger = createMockLogger();
          const processor = new SkillsProcessor({
            logger,
            outputRoot: testDir,
            inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
            toolTarget: tool,
            flattenedCommandNaming,
          });
          return { logger, processor };
        };
        const names = (dirs: { getDirName(): string }[]) => dirs.map((dir) => dir.getDirName());

        it.each([
          ["basename", "commit", "git-commit"],
          ["path", "git-commit", "commit"],
        ] as const)("should own only the %s name", async (naming, ownName, otherName) => {
          await writeCommand("git/commit.md", target);
          await writeOutput(ownName, "Do it.");
          await writeOutput(otherName, "Do it.");

          // Output from before the setting was changed is no skill.
          const { processor, logger } = process(naming);
          expect(await processor.loadToolDirs()).toEqual([]);
          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("now writes under another name"),
          );
          expect(names(await processor.loadToolDirsToDelete())).toEqual([otherName]);

          if (target === "codexcli") {
            // Its marker tells outdated output too.
            await writeOutput(otherName, "Old text.");
            const outdated = process(naming);
            expect(await outdated.processor.loadToolDirs()).toEqual([]);
            const [message] = outdated.logger.warn.mock.calls.at(-1) ?? [];
            expect(message).toContain(".rulesync/commands/git/commit.md");
            expect(message).toContain("`flattenedCommandNaming` now writes under another name");
            expect(message).not.toContain("Restore the command");
          }

          // A skill somebody wrote by hand is imported.
          await writeSkill({ testDir, base, dirName: otherName, body: "Mine." });
          await rm(join(testDir, base, otherName, "agents"), { recursive: true, force: true });
          expect(names(await process(naming).processor.loadToolDirs())).toEqual([otherName]);
        });
      },
    );

    it.each(targets)(
      "should sweep a %s directory that differs in case only beside the exact one",
      async (target) => {
        await writeCommand("deploy.md", target);
        await writeCommand("review.md", target);
        const base = skillsDirPaths[target];
        // "Review" has no exact counterpart, as after a rename on macOS.
        for (const dirName of ["Deploy", "Review", "deploy"]) {
          await writeSkill({ testDir, base, dirName, body: "Do it." });
        }
        const [upper, lower] = await Promise.all(
          ["Deploy", "deploy"].map((name) => stat(join(testDir, base, name))),
        );

        await sweep(target);
        // Where both names are one directory, it must survive.
        expect(await existing(target, ["Deploy", "Review", "deploy"])).toEqual(
          upper?.ino === lower?.ino ? ["Deploy", "Review", "deploy"] : ["Review", "deploy"],
        );
      },
    );

    it("should warn once about each skipped directory that is not the command's output", async () => {
      for (const name of ["one", "two", "own", "extended"]) {
        await writeCommand(`${name}.md`, "kimi-code");
      }
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "broken.md"),
        "No frontmatter.",
      );
      const base = KIMI_CODE_SKILLS_DIR_PATH;
      for (const dirName of ["one", "two", "extended"]) {
        await writeSkill({ testDir, base, dirName, body: "Do it." });
      }
      for (const dirName of ["own", "broken"]) {
        await writeSkill({ testDir, base, dirName, body: "Mine." });
      }
      await writeFileContent(join(testDir, base, "extended", "notes.md"), "Mine.");

      const { processor, logger } = createProcessor("kimi-code");
      expect(await processor.loadToolDirs()).toEqual([]);

      const warnings = logger.warn.mock.calls.map(([message]) => message).toSorted();
      expect(warnings).toHaveLength(3);
      for (const [index, name] of ["broken", "extended", "own"].entries()) {
        expect(warnings[index]).toContain(JSON.stringify(join(base, name)));
        expect(warnings[index]).toContain(`".rulesync/commands/${name}.md"`);
        expect(warnings[index]).toContain(
          name === "broken" ? "could not be read" : "does not hold what that command generates",
        );
      }
      expect(logger.info.mock.calls).toEqual([
        ["Skipped 2 skill directories of kimi-code that rulesync generated from commands."],
      ]);
    });

    it.each([
      ["as Antigravity writes it", "Do it."],
      ["as Zed writes it", "---\nold: x\n---\nDo it."],
    ])(
      "should not warn about a command with a frontmatter block in its body, %s",
      async (_label, body) => {
        await writeCommand("deploy.md", "*", "---\nold: x\n---\nDo it.");
        const base = join(".agents", "skills");
        await writeSkill({ testDir, base, dirName: "deploy", body });

        const logger = createMockLogger();
        const processor = new SkillsProcessor({
          logger,
          outputRoot: testDir,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          toolTarget: "agentsskills",
        });
        expect(await processor.loadToolDirs()).toEqual([]);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it("should not follow a link out of the project when judging a skipped directory", async () => {
      await writeCommand("deploy.md", "kimi-code");
      const base = KIMI_CODE_SKILLS_DIR_PATH;
      const project = join(testDir, "project");
      await writeSkill({ testDir: project, base, dirName: "deploy", body: "Do it." });
      await writeFileContent(join(testDir, "outside", "secret.md"), "secret");
      await symlink(join(testDir, "outside"), join(project, base, "deploy", "agents"));

      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: project,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "kimi-code",
      });
      const loaded = await loadInsideOutputRoot({
        outputRoot: project,
        global: false,
        feature: "skills",
        operation: "import",
        logger,
        load: () => processor.loadToolDirs(),
      });

      expect(loaded).toEqual([]);
      // Only the refused link is reported: what it leads to was not listed.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Not reading"));
    });

    it("should name the command that claims a directory of the shared .agents/skills tree", async () => {
      const markers = `# Generated by Rulesync from the command "codex"\npolicy: {}\n`;
      await writeCommand("codex.md", "codexcli");
      await writeCommand("agy.md", "antigravity-cli");
      await writeCommand("zed.md", "zed");
      const base = join(".agents", "skills");
      for (const dirName of ["codex", "agy", "zed"]) {
        await writeFileContent(
          join(testDir, base, dirName, "SKILL.md"),
          `---\nname: ${dirName}\ndescription: d\ndisable-model-invocation: true\n---\nMine.\n`,
        );
      }
      await writeFileContent(join(testDir, base, "codex", "agents", "openai.yaml"), markers);

      const logger = createMockLogger();
      for (const toolTarget of ["codexcli", "agentsskills"] as const) {
        await new SkillsProcessor({
          logger,
          outputRoot: testDir,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          toolTarget,
        }).loadToolDirs();
      }

      // Both targets read the tree; each directory is reported once.
      const warnings = logger.warn.mock.calls.map(([message]) => message).toSorted();
      expect(warnings).toHaveLength(3);
      for (const [index, name] of ["agy", "codex", "zed"].entries()) {
        expect(warnings[index]).toContain(`".rulesync/commands/${name}.md"`);
      }
    });
  });

  describe("loadToolDirsToDelete", () => {
    it("keeps effective Zed command output when sweeping skills from two input roots", async () => {
      const shared = join(testDir, "shared");
      const local = join(testDir, "local");
      const skills = join(testDir, ".agents", "skills");
      const zedCommand = '---\ntargets: ["zed"]\n---\nBody\n';
      await writeFileContent(join(shared, "commands", "deploy.md"), zedCommand);
      await writeFileContent(join(shared, "commands", "review.md"), zedCommand);
      await writeFileContent(
        join(local, "commands", "DEPLOY.md"),
        '---\ntargets: ["claudecode"]\n---\nBody\n',
      );
      for (const name of ["deploy", "review"]) {
        await writeFileContent(
          join(skills, name, "SKILL.md"),
          `---\nname: ${name}\ndescription: d\ndisable-model-invocation: true\n---\nBody\n`,
        );
      }

      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [shared, local],
        toolTarget: "zed",
      });
      await processor.removeOrphanAiDirs(await processor.loadToolDirsToDelete(), []);

      expect(await directoryExists(join(skills, "review"))).toBe(true);
      expect(await directoryExists(join(skills, "deploy"))).toBe(false);
    });

    it("should return the same dirs as loadToolDirs", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(skillsDir);

      const skillDir = join(skillsDir, "test-skill");
      await ensureDir(skillDir);

      const skillContent = `---
name: test-skill
description: Test skill
---
Test skill content`;

      await writeFileContent(join(skillDir, "SKILL.md"), skillContent);

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete).toHaveLength(1);
      expect(dirsToDelete[0]).toBeInstanceOf(ClaudecodeSkill);
      expect(dirsToDelete[0]?.getDirName()).toBe("test-skill");
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "should keep an unreadable global copilot skill named after a command a candidate, with a warning",
      async () => {
        // Whether a copilot command generated it cannot be told, so it stays
        // an ordinary personal skill, as before; the skills side now says so,
        // since the commands side only reports the command it skips.
        const logger = createMockLogger();
        const processor = new SkillsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "copilot",
          global: true,
        });
        await writeFileContent(
          join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review.md"),
          '---\ntargets: ["copilot"]\ndescription: Review\n---\nBody\n',
        );
        const skillDir = join(testDir, ".copilot", "skills", "review");
        await writeFileContent(
          join(skillDir, "SKILL.md"),
          "---\nname: review\ndescription: Review\ndisable-model-invocation: true\n---\nBody\n",
        );
        await chmod(skillDir, 0o000);
        let dirsToDelete: Awaited<ReturnType<SkillsProcessor["loadToolDirsToDelete"]>>;
        try {
          dirsToDelete = await processor.loadToolDirsToDelete();
        } finally {
          await chmod(skillDir, 0o755);
        }

        expect(dirsToDelete.map((dir) => dir.getDirName())).toEqual(["review"]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `${join(".copilot", "skills", "review")} in the home directory could not be read`,
          ),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should skip a project skills root reached through a linked parent directory",
      async () => {
        // A committed `.claude -> other` would otherwise let this target's sweep
        // treat the skills under `other/skills` as its own orphans.
        const logger = createMockLogger();
        const processor = new SkillsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        });
        await writeFileContent(
          join(testDir, "other", "skills", "mine", "SKILL.md"),
          "---\nname: mine\ndescription: Test skill\n---\nContent",
        );
        await symlink(join(testDir, "other"), join(testDir, ".claude"));

        expect(await processor.loadToolDirsToDelete()).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("it is reached through a symbolic link"),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn and skip a skills root that is a symbolic link, even one inside the output root",
      async () => {
        // A dotfiles checkout linked from inside the home directory. Sweeping
        // through the link could delete entries rulesync does not manage, and
        // the writes already landed, so the root is skipped rather than
        // failing the run.
        const logger = createMockLogger();
        const processor = new SkillsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        });
        const linkedSkillsDir = join(testDir, "dotfiles", "claude-skills");
        await writeFileContent(
          join(linkedSkillsDir, "stale", "SKILL.md"),
          "---\nname: stale\ndescription: Test skill\n---\nContent",
        );
        await ensureDir(join(testDir, ".claude"));
        await symlink(linkedSkillsDir, join(testDir, ".claude", "skills"));

        expect(await processor.loadToolDirsToDelete()).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Skipping the orphan sweep"),
        );
      },
    );

    it("should sweep gitlabduo's .agents/skills but never its import-only skills/ root", async () => {
      // GitLab Duo also reads the repository-root `skills/`, which routinely
      // holds hand-authored skills rulesync never generated, so only the
      // `.agents/skills/` root rulesync writes is swept.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "gitlabduo",
      });
      await writeFileContent(
        join(testDir, "skills", "hand-authored", "SKILL.md"),
        "---\nname: hand-authored\ndescription: Test skill\n---\nContent",
      );
      await writeFileContent(
        join(testDir, ".agents", "skills", "orphan", "SKILL.md"),
        "---\nname: orphan\ndescription: Test skill\n---\nContent",
      );

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((dir) => dir.getRelativePathFromCwd())).toEqual([
        ".agents/skills/orphan",
      ]);
    });

    it("should not sweep a cursor category folder without SKILL.md", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });
      await writeFileContent(
        join(testDir, ".cursor", "skills", "shipping", "land-it", "SKILL.md"),
        "---\nname: land-it\ndescription: Test skill\n---\nContent",
      );
      await writeFileContent(
        join(testDir, ".cursor", "skills", "orphan", "SKILL.md"),
        "---\nname: orphan\ndescription: Test skill\n---\nContent",
      );

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((dir) => dir.getDirName())).toEqual(["orphan"]);
    });

    it("should still sweep the global gitlabduo skills root", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "gitlabduo",
        global: true,
      });
      await writeFileContent(
        join(testDir, ".gitlab", "duo", "skills", "orphan", "SKILL.md"),
        "---\nname: orphan\ndescription: Test skill\n---\nContent",
      );

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((dir) => dir.getDirName())).toEqual(["orphan"]);
    });

    it("should report a skill directory whose name contains a backslash", async () => {
      // A `*` glob rewrites the backslash into a separator, so the candidate it
      // used to yield was `<root>/slash` — a directory that does not exist. The
      // real one cannot be swept either, since a directory name may not hold a
      // separator, so the run says so instead of quietly building a candidate
      // for nothing. The skill beside it is still swept.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const skillsDir = join(testDir, ".claude", "skills");
      const frontmatter = "---\nname: a-skill\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "back\\slash", "SKILL.md"), frontmatter);
      await writeFileContent(join(skillsDir, "plain", "SKILL.md"), frontmatter);

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((dir) => dir.getDirName())).toEqual(["plain"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("a skill directory name cannot contain a path separator"),
      );
    });

    it("should not sweep a hidden directory beside the skills", async () => {
      // A user who keeps `.claude/skills/` under its own version control has a
      // `.git` there. The glob this replaced never returned a hidden entry, and
      // `generate --delete` removes every candidate it is handed, so including
      // one here would delete a tree rulesync never wrote.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const skillsDir = join(testDir, ".claude", "skills");
      const frontmatter = "---\nname: plain\ndescription: Test skill\n---\nContent";
      await writeFileContent(join(skillsDir, "plain", "SKILL.md"), frontmatter);
      await ensureDir(join(skillsDir, ".git"));

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((dir) => dir.getDirName())).toEqual(["plain"]);
    });

    it("should succeed even when SKILL.md has broken frontmatter", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(skillsDir);

      const skillDir = join(skillsDir, "broken-skill");
      await ensureDir(skillDir);

      // File with broken YAML frontmatter (unclosed bracket, invalid syntax)
      const brokenFrontmatter = `---
name: [broken-skill
description: This frontmatter is invalid YAML
  - unclosed bracket
  invalid: : syntax
---
Content that would fail parsing`;

      await writeFileContent(join(skillDir, "SKILL.md"), brokenFrontmatter);

      // forDeletion should succeed without parsing file content
      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete).toHaveLength(1);
      expect(dirsToDelete[0]).toBeInstanceOf(ClaudecodeSkill);
      expect(dirsToDelete[0]?.getDirName()).toBe("broken-skill");
    });

    it("should return empty array when no dirs exist", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const dirsToDelete = await processor.loadToolDirsToDelete();
      expect(dirsToDelete).toEqual([]);
    });

    it("should list rovodev skills in both .rovodev/skills and .agents/skills for deletion", async () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "rovodev",
      });
      const rovoDir = join(testDir, ".rovodev", "skills", "a-skill");
      const agentsDir = join(testDir, ".agents", "skills", "b-skill");
      await ensureDir(rovoDir);
      await ensureDir(agentsDir);
      await writeFileContent(join(rovoDir, "SKILL.md"), "x");
      await writeFileContent(join(agentsDir, "SKILL.md"), "y");

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete).toHaveLength(2);
      const roots = dirsToDelete.map((d) => (d as RovodevSkill).getRelativeDirPath()).toSorted();
      expect(roots).toEqual([join(".agents", "skills"), join(".rovodev", "skills")]);
    });

    it.each([
      ["rovodev", ".rovodev"],
      ["augmentcode", ".augment"],
    ] as const)(
      "should never list ~/.agents/skills for deletion in global %s mode",
      async (toolTarget, configDir) => {
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget,
          global: true,
        });
        const ownDir = join(testDir, configDir, "skills", "orphan-skill");
        const agentsDir = join(testDir, ".agents", "skills", "user-skill");
        await ensureDir(ownDir);
        await ensureDir(agentsDir);
        await writeFileContent(join(ownDir, "SKILL.md"), "x");
        await writeFileContent(join(agentsDir, "SKILL.md"), "y");

        const dirsToDelete = await processor.loadToolDirsToDelete();

        expect(dirsToDelete.map((d) => d.getRelativeDirPath())).toEqual([
          join(configDir, "skills"),
        ]);
        expect(dirsToDelete.map((d) => d.getDirName())).toEqual(["orphan-skill"]);
      },
    );

    it("should not delete the shared takt facet root when no takt skill is generated", async () => {
      // Regression test for #2777. `TaktSkill` emits flat files under
      // `.takt/facets/knowledge`, so `getDirPath()` returns that shared root for
      // every enumerated candidate. Sweeping the root when the run generated no
      // takt skill deleted it outright, along with anything the user had put
      // there by hand.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "takt" });

      const knowledgeDir = join(testDir, ".takt", "facets", "knowledge");
      const handAuthoredDir = join(knowledgeDir, "my-notes");
      await ensureDir(handAuthoredDir);
      await writeFileContent(join(handAuthoredDir, "notes.md"), "hand-authored");

      const dirsToDelete = await processor.loadToolDirsToDelete();
      const removedCount = await processor.removeOrphanAiDirs(dirsToDelete, []);

      expect(removedCount).toBe(0);
      expect(await directoryExists(knowledgeDir)).toBe(true);
      expect(await directoryExists(handAuthoredDir)).toBe(true);
      // A tool that flattens into a shared root is an expected shape, not a
      // contract mismatch, so it is skipped quietly: the positional backstop
      // added for #2786 must not turn this path into a user-facing warning.
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("is a shared root, not a directory of its own"),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should sweep the flat takt knowledge files no source produces", async () => {
      // Regression test for #2785. The shared facet root gets no per-skill
      // directory, so the directory sweep above finds nothing to remove and a
      // renamed skill left its old file behind forever.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "takt" });

      const knowledgeDir = join(testDir, TAKT_SKILLS_DIR_PATH);
      await ensureDir(knowledgeDir);
      await writeFileContent(join(knowledgeDir, "runbook.md"), "the old name");
      await writeFileContent(join(knowledgeDir, "renamed.md"), "the new name");
      const handAuthoredDir = join(knowledgeDir, "my-notes");
      await ensureDir(handAuthoredDir);
      await writeFileContent(join(handAuthoredDir, "notes.md"), "hand-authored");

      const generated = new TaktSkill({
        outputRoot: testDir,
        relativeDirPath: TAKT_SKILLS_DIR_PATH,
        dirName: "renamed",
        fileName: "renamed.md",
        body: "the new name",
      });

      const filesToDelete = await processor.loadToolFlatFilesToDelete();
      const removedCount = await processor.removeOrphanFlatFiles({
        existingFlatFiles: filesToDelete,
        generatedDirs: [generated],
      });

      expect(removedCount).toBe(1);
      expect(await fileExists(join(knowledgeDir, "runbook.md"))).toBe(false);
      expect(await fileExists(join(knowledgeDir, "renamed.md"))).toBe(true);
      // The root itself and anything nested in it are not this sweep's to take.
      expect(await directoryExists(knowledgeDir)).toBe(true);
      expect(await fileExists(join(handAuthoredDir, "notes.md"))).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should sweep the flat takt knowledge files in global scope too", async () => {
      // takt skills are global-capable and the facet root is the same relative
      // path under the home directory, so the sweep has to reach it there as
      // well — the pseudo-home stands in for `~` (testing guidelines).
      const logger = createMockLogger();
      const processor = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "takt",
        global: true,
      });

      const knowledgeDir = join(testDir, TAKT_SKILLS_DIR_PATH);
      await ensureDir(knowledgeDir);
      await writeFileContent(join(knowledgeDir, "runbook.md"), "the old name");
      await writeFileContent(join(knowledgeDir, "renamed.md"), "the new name");

      const generated = new TaktSkill({
        outputRoot: testDir,
        relativeDirPath: TAKT_SKILLS_DIR_PATH,
        dirName: "renamed",
        fileName: "renamed.md",
        body: "the new name",
        global: true,
      });

      const removedCount = await processor.removeOrphanFlatFiles({
        existingFlatFiles: await processor.loadToolFlatFilesToDelete(),
        generatedDirs: [generated],
      });

      expect(removedCount).toBe(1);
      expect(await fileExists(join(knowledgeDir, "runbook.md"))).toBe(false);
      expect(await fileExists(join(knowledgeDir, "renamed.md"))).toBe(true);
    });

    it("should leave every flat file alone when this run generated none", async () => {
      // A takt user who keeps their own notes directly in the facet root, and
      // whose `.rulesync/skills/` holds nothing that targets takt. The root has
      // no source behind it, so it is not rulesync's to empty.
      const logger = createMockLogger();
      const processor = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "takt" });

      const knowledgeDir = join(testDir, TAKT_SKILLS_DIR_PATH);
      await ensureDir(knowledgeDir);
      await writeFileContent(join(knowledgeDir, "architecture.md"), "hand-authored");

      const removedCount = await processor.removeOrphanFlatFiles({
        existingFlatFiles: await processor.loadToolFlatFilesToDelete(),
        generatedDirs: [],
      });

      expect(removedCount).toBe(0);
      expect(await fileExists(join(knowledgeDir, "architecture.md"))).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should leave a flat file whose name takt could never have written", async () => {
      // The shared facet root is a place a user may also keep notes of their
      // own. A name rulesync could not have produced — it would have been
      // rejected as a facet name — is nobody's orphan.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "takt",
      });

      const knowledgeDir = join(testDir, TAKT_SKILLS_DIR_PATH);
      await ensureDir(knowledgeDir);
      await writeFileContent(join(knowledgeDir, "Design Doc.md"), "hand-authored");
      await writeFileContent(join(knowledgeDir, "runbook.md"), "generated once");

      const filesToDelete = await processor.loadToolFlatFilesToDelete();

      expect(filesToDelete.map((file) => file.getDirName())).toEqual(["runbook"]);
    });

    it("should never list a directory-based tool's stray markdown file for deletion", async () => {
      // Only a tool that flattens into a shared root writes a bare `<name>.md`
      // there. For every other tool a Markdown file beside its skill
      // directories is something else entirely, and sweeping it would delete a
      // file rulesync never wrote.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const skillsDir = join(testDir, ".claude", "skills");
      await ensureDir(join(skillsDir, "own-skill"));
      await writeFileContent(join(skillsDir, "own-skill", "SKILL.md"), "x");
      await writeFileContent(join(skillsDir, "README.md"), "not a skill");

      expect(await processor.loadToolFlatFilesToDelete()).toEqual([]);
    });

    it("should never list an importOnlySkillRoots skill for deletion", async () => {
      // The shared `.agents/skills/` tree is read-only for every target that
      // declares it under `importOnlySkillRoots` (junie, vibe, kimi-code):
      // another tool owns those directories, so orphan deletion must skip
      // them. Deletion reads `toolSkillSearchRoots` (primary +
      // `alternativeSkillRoots`) rather than `toolSkillImportRoots`, and this
      // pins that difference — swapping the two would silently start pruning
      // foreign skills. The same roots resolve under the user's home directory
      // in global mode, which is what makes the invariant worth pinning, but
      // this case exercises project scope.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "skills", "own-skill");
      const sharedDir = join(testDir, ".agents", "skills", "foreign-skill");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);
      await writeFileContent(join(junieDir, "SKILL.md"), "x");
      await writeFileContent(join(sharedDir, "SKILL.md"), "y");

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((d) => d.getRelativeDirPath())).toEqual([join(".junie", "skills")]);
      expect(dirsToDelete.map((d) => d.getDirName())).toEqual(["own-skill"]);
    });

    it("should never list the import-only .agents/skills root for warp deletion", async () => {
      // warp shares the `.agents/skills/` tree with every other Agent Skills
      // client (and, in global mode, `~/.agents/skills/`), so `--delete` for
      // the warp target must only ever prune `.warp/skills/`.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "warp",
      });
      const warpDir = join(testDir, ".warp", "skills", "own-skill");
      const sharedDir = join(testDir, ".agents", "skills", "foreign-skill");
      await ensureDir(warpDir);
      await ensureDir(sharedDir);
      await writeFileContent(join(warpDir, "SKILL.md"), "x");
      await writeFileContent(join(sharedDir, "SKILL.md"), "y");

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((d) => d.getRelativeDirPath())).toEqual([join(".warp", "skills")]);
      expect(dirsToDelete.map((d) => d.getDirName())).toEqual(["own-skill"]);
    });
    it("should never list the import-only .agents/skills root for qwencode deletion", async () => {
      // Like warp, qwencode reads the shared `.agents/skills/` tree (and
      // `~/.agents/skills/` in global mode) but `--delete` must only ever prune
      // `.qwen/skills/`.
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "qwencode",
      });
      const qwenDir = join(testDir, ".qwen", "skills", "own-skill");
      const sharedDir = join(testDir, ".agents", "skills", "foreign-skill");
      await ensureDir(qwenDir);
      await ensureDir(sharedDir);
      await writeFileContent(join(qwenDir, "SKILL.md"), "x");
      await writeFileContent(join(sharedDir, "SKILL.md"), "y");

      const dirsToDelete = await processor.loadToolDirsToDelete();

      expect(dirsToDelete.map((d) => d.getRelativeDirPath())).toEqual([join(".qwen", "skills")]);
      expect(dirsToDelete.map((d) => d.getDirName())).toEqual(["own-skill"]);
    });

    it.each([{ global: false }, { global: true }])(
      "should never list the import-only .agents/skills root for codebuddy deletion (global: $global)",
      async ({ global }) => {
        const processor = new SkillsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "codebuddy",
          global,
        });
        await writeFileContent(join(testDir, ".codebuddy", "skills", "own-skill", "SKILL.md"), "x");
        await writeFileContent(join(testDir, ".agents", "skills", "foreign", "SKILL.md"), "y");

        const dirsToDelete = await processor.loadToolDirsToDelete();

        expect(dirsToDelete.map((d) => join(d.getRelativeDirPath(), d.getDirName()))).toEqual([
          join(".codebuddy", "skills", "own-skill"),
        ]);
      },
    );
  });

  describe("listSweepRootEntryNames", () => {
    it("gives a <name>.md entry's stem only for a tool whose skills can be flat files", async () => {
      const logger = createMockLogger();
      await writeFileContent(join(testDir, ".claude", "skills", "lark-doc.md"), "stray");
      await writeFileContent(join(testDir, ".claude", "skills", "demo", "SKILL.md"), "skill");
      await writeFileContent(join(testDir, TAKT_SKILLS_DIR_PATH, "lark-wiki.md"), "flat skill");

      const claudecode = new SkillsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      expect((await claudecode.listSweepRootEntryNames()).toSorted()).toEqual([
        "demo",
        "lark-doc.md",
      ]);

      const takt = new SkillsProcessor({ logger, outputRoot: testDir, toolTarget: "takt" });
      expect((await takt.listSweepRootEntryNames()).toSorted()).toEqual([
        "lark-wiki",
        "lark-wiki.md",
      ]);
    });

    it("gives the stem for a tool that reads flat-file skills without sweeping them", async () => {
      // Kimi Code reads a `<name>.md` in its skills directory as a skill
      // (`fromFlatFile`), though the sweep never removes one.
      await writeFileContent(join(testDir, KIMI_CODE_SKILLS_DIR_PATH, "lark-doc.md"), "flat");
      await writeFileContent(join(testDir, KIMI_CODE_SKILLS_DIR_PATH, "demo", "SKILL.md"), "skill");

      const kimi = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "kimi-code",
      });
      expect((await kimi.listSweepRootEntryNames()).toSorted()).toEqual([
        "demo",
        "lark-doc",
        "lark-doc.md",
      ]);
    });
  });

  describe("getToolTargets", () => {
    it("should return supported non-simulated project targets by default", () => {
      const targets = SkillsProcessor.getToolTargets();
      expect(new Set(targets)).toEqual(
        new Set([
          "agentsskills",
          "aiassistant",
          "aiderdesk",
          "androidstudio",
          "amp",
          "antigravity-cli",
          "antigravity-ide",
          "antigravity-plugin",
          "augmentcode",
          "augmentcode-plugin",
          "bb",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "codexcli-plugin",
          "commandcode",
          "commandcode-plugin",
          "continue",
          "copilot",
          "copilotcli",
          "copilotcli-plugin",
          "cortexcode",
          "crush",
          "cursor",
          "deepagents",
          "factorydroid",
          "gajaecode",
          "goose",
          "hermesagent",
          "gitlabduo",
          "gitlabduo-plugin",
          "grokbuild",
          "junie",
          "kilo",
          "kimchi",
          "kimi-code",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "musecode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "openbitfun",
          "opencodev1",
          "pi",
          "pool",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "replit",
          "roo",
          "zoocode",
          "rovodev",
          "takt",
          "theia",
          "trae",
          "vibe",
          "vibe-plugin",
          "warp",
          "warpfactory",
          "xum",
          "jcode",
          "devin",
          "devin-plugin",
          "zed",
          "zcode",
          "zcode-plugin",
          "dsh",
          "openclaw",
          "deepcode",
        ]),
      );
    });

    it("should return all targets including simulated when includeSimulated is true", () => {
      const targets = SkillsProcessor.getToolTargets({ includeSimulated: true });
      expect(new Set(targets)).toEqual(
        new Set([
          "agentsmd",
          "agentsskills",
          "aiassistant",
          "aiderdesk",
          "androidstudio",
          "amp",
          "antigravity-cli",
          "antigravity-ide",
          "antigravity-plugin",
          "augmentcode",
          "augmentcode-plugin",
          "bb",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "codexcli-plugin",
          "commandcode",
          "commandcode-plugin",
          "continue",
          "copilot",
          "copilotcli",
          "copilotcli-plugin",
          "cortexcode",
          "crush",
          "cursor",
          "deepagents",
          "factorydroid",
          "gajaecode",
          "goose",
          "hermesagent",
          "gitlabduo",
          "gitlabduo-plugin",
          "grokbuild",
          "junie",
          "kilo",
          "kimchi",
          "kimi-code",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "musecode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "openbitfun",
          "opencodev1",
          "pi",
          "pool",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "replit",
          "roo",
          "zoocode",
          "rovodev",
          "takt",
          "theia",
          "trae",
          "vibe",
          "vibe-plugin",
          "warp",
          "warpfactory",
          "xum",
          "jcode",
          "devin",
          "devin-plugin",
          "zed",
          "zcode",
          "zcode-plugin",
          "dsh",
          "openclaw",
          "deepcode",
        ]),
      );
    });

    it("should return only non-simulated targets when includeSimulated is false", () => {
      const targets = SkillsProcessor.getToolTargets({ includeSimulated: false });
      expect(new Set(targets)).toEqual(
        new Set([
          "agentsskills",
          "aiassistant",
          "aiderdesk",
          "androidstudio",
          "amp",
          "antigravity-cli",
          "antigravity-ide",
          "antigravity-plugin",
          "augmentcode",
          "augmentcode-plugin",
          "bb",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "codexcli-plugin",
          "commandcode",
          "commandcode-plugin",
          "continue",
          "copilot",
          "copilotcli",
          "copilotcli-plugin",
          "cortexcode",
          "crush",
          "cursor",
          "deepagents",
          "factorydroid",
          "gajaecode",
          "goose",
          "hermesagent",
          "gitlabduo",
          "gitlabduo-plugin",
          "grokbuild",
          "junie",
          "kilo",
          "kimchi",
          "kimi-code",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "musecode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "openbitfun",
          "opencodev1",
          "pi",
          "pool",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "replit",
          "roo",
          "zoocode",
          "rovodev",
          "takt",
          "theia",
          "trae",
          "vibe",
          "vibe-plugin",
          "warp",
          "warpfactory",
          "xum",
          "jcode",
          "devin",
          "devin-plugin",
          "zed",
          "zcode",
          "zcode-plugin",
          "dsh",
          "openclaw",
          "deepcode",
        ]),
      );
    });

    it("should be callable without instance", () => {
      expect(() => SkillsProcessor.getToolTargets()).not.toThrow();
    });
  });

  describe("getSimulatedConventionSection", () => {
    it("returns an empty string when there are no skills to list", () => {
      expect(SkillsProcessor.getSimulatedConventionSection({ skillList: [] })).toBe("");
    });

    it("wraps every line at 80 columns without changing the wording", () => {
      // The TOON rows carry each skill's own name and description, so short
      // ones are used here; only the fixed prose is wrapped by rulesync.
      const section = SkillsProcessor.getSimulatedConventionSection({
        skillList: [
          {
            name: "pdf",
            description: "Extract text from PDFs",
            path: ".agents/skills/pdf/SKILL.md",
          },
        ],
      });
      expectMarkdownLinesWithin({ text: section, width: 80 });
      expect(section.split("\n")[0]).toBe("## Simulated Skills");
      expect(section.split("\n\n").map((paragraph) => paragraph.replaceAll("\n", " "))).toContain(
        "Simulated skills are specialized capabilities that can be invoked to handle specific types of tasks. When you determine that a skill would be helpful for the current task, read the corresponding SKILL.md file and execute its instructions.",
      );
      expect(section).toContain("pdf,Extract text from PDFs,@.agents/skills/pdf/SKILL.md");
    });
  });

  describe("getToolTargetsSimulated", () => {
    it("should return simulated tool targets", () => {
      const targets = SkillsProcessor.getToolTargetsSimulated();
      expect(new Set(targets)).toEqual(new Set(["agentsmd"]));
    });
  });

  describe("getToolTargets with global: true", () => {
    it("should return global targets when global option is true", () => {
      const targets = SkillsProcessor.getToolTargets({ global: true });
      expect(targets).toEqual([
        "agentsskills",
        "aiderdesk",
        "androidstudio",
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "augmentcode",
        "bob",
        "claudecode",
        "claudecode-legacy",
        "cline",
        "codebuddy",
        "codewhale",
        "codexcli",
        "commandcode",
        "continue",
        "copilot",
        "copilotcli",
        "cortexcode",
        "crush",
        "cursor",
        "deepagents",
        "factorydroid",
        "freehand",
        "fx",
        "goose",
        "hermesagent",
        "gitlabduo",
        "grokbuild",
        "junie",
        "kilo",
        "lettacode",
        "kimchi",
        "kimi-code",
        "kiro-cli",
        "kiro-ide",
        "maki",
        "mimocode",
        "musecode",
        "gajaecode",
        "omp",
        "opencode",
        "opencodev1",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "replit",
        "roo",
        "zoocode",
        "rovo",
        "rovodev",
        "takt",
        "theia",
        "trae",
        "vibe",
        "warp",
        "openbitfun",
        "xum",
        "jcode",
        "devin",
        "zcode",
        "zero",
        "zed",
        "dsh",
        "openclaw",
        "bb",
        "deepcode",
      ]);
    });

    it("should be callable without instance", () => {
      expect(() => SkillsProcessor.getToolTargets({ global: true })).not.toThrow();
    });
  });

  describe("type exports and constants", () => {
    it("should export SkillsProcessorToolTargetSchema", () => {
      expect(SkillsProcessorToolTargetSchema).toBeDefined();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "claudecode")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "claudecode-legacy")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "kilo")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "kiro")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "opencode")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "roo")).not.toThrow();
      expect(() => v.parse(SkillsProcessorToolTargetSchema, "invalid")).toThrow();
    });
  });

  describe("inheritance from DirFeatureProcessor", () => {
    it("should extend DirFeatureProcessor", () => {
      const processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SkillsProcessor);
      expect(typeof processor.convertRulesyncDirsToToolDirs).toBe("function");
      expect(typeof processor.convertToolDirsToRulesyncDirs).toBe("function");
      expect(typeof processor.loadRulesyncDirs).toBe("function");
      expect(typeof processor.loadToolDirs).toBe("function");
    });
  });

  describe("writeAiDirs", () => {
    let processor: SkillsProcessor;

    beforeEach(() => {
      processor = new SkillsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should write skill file with frontmatter that can be read back", async () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "Test skill content",
        validate: false,
      });

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill]);
      expect(toolDirs).toHaveLength(1);

      await processor.writeAiDirs(toolDirs);

      const loadedDirs = await processor.loadToolDirs();
      expect(loadedDirs).toHaveLength(1);

      const loadedSkill = loadedDirs[0] as ClaudecodeSkill;
      expect(loadedSkill.getFrontmatter().name).toBe("test-skill");
      expect(loadedSkill.getFrontmatter().description).toBe("Test skill description");
      expect(loadedSkill.getBody()).toBe("Test skill content");
    });

    it("should write skill file with allowed-tools frontmatter", async () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "tool-skill",
        frontmatter: {
          name: "tool-skill",
          description: "Skill with allowed tools",
          claudecode: {
            "allowed-tools": ["Bash", "Read", "Write"],
          },
        },
        body: "Skill body",
        validate: false,
      });

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill]);
      await processor.writeAiDirs(toolDirs);

      const loadedDirs = await processor.loadToolDirs();
      const loadedSkill = loadedDirs[0] as ClaudecodeSkill;

      expect(loadedSkill.getFrontmatter()["allowed-tools"]).toEqual(["Bash", "Read", "Write"]);
    });

    it("should write supporting files byte for byte", async () => {
      // A PNG header (invalid UTF-8) and a CRLF text file with no trailing
      // newline: both must land on disk exactly as they came in.
      const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
      const crlfBuffer = Buffer.from("first\r\nsecond   ");
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "asset-skill",
        frontmatter: {
          name: "asset-skill",
          description: "Skill with supporting files",
        },
        body: "Skill body",
        otherFiles: [
          { relativeFilePathToDirPath: "diagram.png", fileBuffer: pngBuffer },
          { relativeFilePathToDirPath: join("data", "fixture.txt"), fileBuffer: crlfBuffer },
        ],
        validate: false,
      });

      const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill]);
      const firstWrite = await processor.writeAiDirs(toolDirs);
      expect(firstWrite.count).toBe(1);

      const skillDir = join(testDir, ".claude", "skills", "asset-skill");
      expect(await readFileBuffer(join(skillDir, "diagram.png"))).toEqual(pngBuffer);
      expect(await readFileBuffer(join(skillDir, "data", "fixture.txt"))).toEqual(crlfBuffer);

      // Writing again finds nothing to do, so the bytes are stable.
      const secondWrite = await processor.writeAiDirs(toolDirs);
      expect(secondWrite.count).toBe(0);
    });

    it.skipIf(process.platform === "win32")(
      "should write an executable supporting script executable, and restore a stripped bit",
      async () => {
        const rulesyncSkill = new RulesyncSkill({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
          dirName: "script-skill",
          frontmatter: {
            name: "script-skill",
            description: "Skill with a script",
          },
          body: "Skill body",
          otherFiles: [
            {
              relativeFilePathToDirPath: join("scripts", "run.sh"),
              fileBuffer: Buffer.from("#!/bin/sh\necho hi\n"),
              fileMode: 0o755,
            },
            { relativeFilePathToDirPath: "notes.md", fileBuffer: Buffer.from("plain\n") },
          ],
          validate: false,
        });

        const toolDirs = await processor.convertRulesyncDirsToToolDirs([rulesyncSkill]);
        const firstWrite = await processor.writeAiDirs(toolDirs);
        expect(firstWrite.count).toBe(1);

        const skillDir = join(testDir, ".claude", "skills", "script-skill");
        const scriptPath = join(skillDir, "scripts", "run.sh");
        expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);
        expect((await stat(join(skillDir, "notes.md"))).mode & 0o111).toBe(0);

        // A copy whose bit was stripped is repaired even though its bytes
        // match, and that repair is not reported as a change.
        await chmod(scriptPath, 0o644);
        const secondWrite = await processor.writeAiDirs(toolDirs);
        expect(secondWrite.count).toBe(0);
        expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);
      },
    );
  });
});
