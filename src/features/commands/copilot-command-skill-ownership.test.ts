import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CopilotSkill } from "../skills/copilot-skill.js";
import { CopilotcliSkill } from "../skills/copilotcli-skill.js";
import {
  copilotCommandSkillName,
  isCopilotCommandSkillDir,
} from "./copilot-command-skill-ownership.js";

describe("copilot-command-skill-ownership", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let inputRoot: string;
  const skillsDir = join(".github", "skills");

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    inputRoot = join(testDir, ".rulesync");
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const writeCommand = async (fileName: string, targets: string[]) => {
    await writeFileContent(
      join(inputRoot, "commands", fileName),
      `---\ntargets: ${JSON.stringify(targets)}\ndescription: A command\n---\nBody`,
    );
  };

  describe("copilotCommandSkillName", () => {
    it("lowercases and replaces characters outside [a-z0-9-]", () => {
      expect(copilotCommandSkillName("review-pr.md")).toBe("review-pr");
      expect(copilotCommandSkillName("Fix_Bug.v2.md")).toBe("fix-bug-v2");
    });

    it("collapses and trims hyphens and caps the length at 64", () => {
      expect(copilotCommandSkillName("_a__b_.md")).toBe("a-b");
      expect(copilotCommandSkillName(`${"a".repeat(70)}.md`)).toBe("a".repeat(64));
      expect(copilotCommandSkillName("___.md")).toBe("command");
    });
  });

  describe("isCopilotCommandSkillDir", () => {
    it("claims a project skill directory named after a command targeting copilot", async () => {
      await writeCommand("Review_PR.md", ["copilot"]);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review-pr",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(true);
    });

    it("claims a nested command under both flattened spellings", async () => {
      await writeCommand(join("tools", "review.md"), ["copilot"]);
      for (const dirName of ["review", "tools-review"]) {
        await expect(
          isCopilotCommandSkillDir({
            outputRoot: testDir,
            relativeDirPath: skillsDir,
            dirName,
            inputRoots: [inputRoot],
            global: false,
          }),
        ).resolves.toBe(true);
      }
    });

    it("claims a directory for a curated (sources) command", async () => {
      await writeCommand(join(".curated", "fetched.md"), ["*"]);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "fetched",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(true);
    });

    it("lets a later input root override the targets of the same command", async () => {
      await writeCommand("review.md", ["copilot"]);
      const overlayRoot = join(testDir, ".rulesync.local");
      await writeFileContent(
        join(overlayRoot, "commands", "review.md"),
        '---\ntargets: ["claudecode"]\ndescription: A command\n---\nBody',
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot, overlayRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("lets a later input root override a command whose path differs only in case", async () => {
      await writeCommand("Review.md", ["copilot"]);
      const overlayRoot = join(testDir, ".rulesync.local");
      await writeFileContent(
        join(overlayRoot, "commands", "review.md"),
        '---\ntargets: ["claudecode"]\ndescription: A command\n---\nBody',
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot, overlayRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("does not claim a directory for a command aimed at other tools", async () => {
      await writeCommand("review.md", ["claudecode"]);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("claims a global ~/.copilot/skills directory named after a command targeting copilot", async () => {
      await writeCommand("review.md", ["copilot"]);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(true);
    });

    it("does not claim a global hand-written skill the command refuses to overwrite", async () => {
      await writeCommand("review.md", ["copilot"]);
      await writeFileContent(
        join(testDir, ".copilot", "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: My own skill\n---\nMine.\n",
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(false);
    });

    it("claims a global directory holding a skill rulesync generated from the command", async () => {
      await writeCommand("review.md", ["copilot"]);
      await writeFileContent(
        join(testDir, ".copilot", "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: A command\ndisable-model-invocation: true\n---\nBody\n",
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(true);
    });

    it("does not claim a directory outside the skills tree of the scope", async () => {
      await writeCommand("review.md", ["*"]);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(false);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".agents", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("leaves the directory to a same-named rulesync skill that takes precedence", async () => {
      await writeCommand("review.md", ["*"]);
      await writeFileContent(
        join(inputRoot, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review skill\ntargets: ['*']\n---\nBody",
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("leaves a global directory to a same-named rulesync skill that takes precedence", async () => {
      await writeCommand("review.md", ["*"]);
      await writeFileContent(
        join(inputRoot, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review skill\ntargets: ['copilotcli']\n---\nBody",
      );
      await expect(
        isCopilotCommandSkillDir({
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(false);
    });
  });

  describe.each([
    ["CopilotSkill", CopilotSkill],
    ["CopilotcliSkill", CopilotcliSkill],
  ])("%s.isDirOwned", (_name, skillClass) => {
    it("does not own a directory a copilot command emits", async () => {
      await writeCommand("review.md", ["*"]);
      await expect(
        skillClass.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
    });

    it("owns any other skill directory", async () => {
      await writeCommand("review.md", ["*"]);
      await expect(
        skillClass.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "other",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(true);
    });
  });
});
