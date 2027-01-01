import { chmod } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CopilotSkill } from "../skills/copilot-skill.js";
import { CopilotcliSkill } from "../skills/copilotcli-skill.js";
import {
  copilotCommandSkillName,
  globalCommandSkillDirWriteBlockReason,
  isCopilotCommandSkillDir,
} from "./copilot-command-skill-ownership.js";

// Lets a test make `readdir` of one directory fail with an error code that a
// real filesystem cannot be made to raise on demand (`ELOOP`, `EIO`); every
// other call goes to the real implementation.
const readdirFailure = vi.hoisted(() => ({
  path: undefined as string | undefined,
  code: "",
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    if (readdirFailure.path !== undefined && args[0] === readdirFailure.path) {
      throw Object.assign(
        new Error(`${readdirFailure.code}: injected failure, readdir '${readdirFailure.path}'`),
        { code: readdirFailure.code },
      );
    }
    return await actual.readdir(...args);
  }) as typeof actual.readdir;
  return { ...actual, readdir };
});

describe("copilot-command-skill-ownership", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let inputRoot: string;
  const skillsDir = join(".github", "skills");
  const globalSkillsDir = join(".copilot", "skills");

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    inputRoot = join(testDir, ".rulesync");
  });

  afterEach(async () => {
    readdirFailure.path = undefined;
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
          flattenedCommandNaming: "basename",
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review-pr",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(true);
    });

    it.each([false, true])("claims an unreadable command's skill (global: %s)", async (global) => {
      const relativeDirPath = global ? globalSkillsDir : skillsDir;
      const skillPath = join(testDir, relativeDirPath, "review", "SKILL.md");
      await writeFileContent(join(inputRoot, "commands", "review.md"), "Missing frontmatter\n");
      await writeFileContent(
        skillPath,
        "---\nname: review\ndescription: A command\ndisable-model-invocation: true\n---\nBody\n",
      );
      const owns = () =>
        isCopilotCommandSkillDir({
          flattenedCommandNaming: "basename",
          outputRoot: testDir,
          relativeDirPath,
          dirName: "review",
          inputRoots: [inputRoot],
          global,
        });

      expect(await owns()).toBe(true);
      if (global) {
        await writeFileContent(skillPath, "---\nname: review\ndescription: Mine\n---\nBody\n");
        expect(await owns()).toBe(false);
      }
    });

    it.each([
      ["basename", "review"],
      ["path", "tools-review"],
    ] as const)("claims a nested command only under its %s name", async (naming, ownName) => {
      await writeCommand(join("tools", "review.md"), ["copilot"]);
      for (const dirName of ["review", "tools-review"]) {
        await expect(
          isCopilotCommandSkillDir({
            flattenedCommandNaming: naming,
            outputRoot: testDir,
            relativeDirPath: skillsDir,
            dirName,
            inputRoots: [inputRoot],
            global: false,
          }),
        ).resolves.toBe(dirName === ownName);
      }
    });

    it("claims a directory for a curated (sources) command", async () => {
      await writeCommand(join(".curated", "fetched.md"), ["*"]);
      await expect(
        isCopilotCommandSkillDir({
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
          outputRoot: testDir,
          relativeDirPath: skillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
        }),
      ).resolves.toBe(false);
      await expect(
        isCopilotCommandSkillDir({
          flattenedCommandNaming: "basename",
          outputRoot: testDir,
          relativeDirPath: join(".copilot", "skills"),
          dirName: "review",
          inputRoots: [inputRoot],
          global: false,
        }),
      ).resolves.toBe(false);
      await expect(
        isCopilotCommandSkillDir({
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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
          flattenedCommandNaming: "basename",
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

    it("owns a global hand-written skill the command refuses to overwrite, without a warning", async () => {
      await writeCommand("review.md", ["copilot"]);
      await writeFileContent(
        join(testDir, globalSkillsDir, "review", "SKILL.md"),
        "---\nname: review\ndescription: My own skill\n---\nMine.\n",
      );
      const logger = createMockLogger();
      await expect(
        skillClass.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: globalSkillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
          logger,
        }),
      ).resolves.toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("does not own, nor warn about, a global directory in the shape the command writes", async () => {
      await writeCommand("review.md", ["copilot"]);
      await writeFileContent(
        join(testDir, globalSkillsDir, "review", "SKILL.md"),
        "---\nname: review\ndescription: A command\ndisable-model-invocation: true\n---\nBody\n",
      );
      const logger = createMockLogger();
      await expect(
        skillClass.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: globalSkillsDir,
          dirName: "review",
          inputRoots: [inputRoot],
          global: true,
          logger,
        }),
      ).resolves.toBe(false);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  it("does not report a global regular file named after a command as unreadable", async () => {
    await writeCommand("review.md", ["copilot"]);
    await writeFileContent(join(testDir, globalSkillsDir, "review"), "Personal content\n");
    const logger = createMockLogger();
    await expect(
      isCopilotCommandSkillDir({
        flattenedCommandNaming: "basename",
        outputRoot: testDir,
        relativeDirPath: globalSkillsDir,
        dirName: "review",
        inputRoots: [inputRoot],
        global: true,
        logger,
      }),
    ).resolves.toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe("global skill directory that cannot be read", () => {
    const skillDir = () => join(testDir, globalSkillsDir, "review");
    const commandShapedSkill =
      "---\nname: review\ndescription: A command\ndisable-model-invocation: true\n---\nBody\n";
    const isDirOwnedBy = ({
      skillClass,
      logger,
    }: {
      skillClass: typeof CopilotSkill | typeof CopilotcliSkill;
      logger: ReturnType<typeof createMockLogger>;
    }) =>
      skillClass.isDirOwned({
        outputRoot: testDir,
        relativeDirPath: globalSkillsDir,
        dirName: "review",
        inputRoots: [inputRoot],
        global: true,
        logger,
      });
    const expectUnreadableWarning = ({
      logger,
      failedPath,
    }: {
      logger: ReturnType<typeof createMockLogger>;
      failedPath: string;
    }) => {
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(
        message.startsWith(
          `${join(".copilot", "skills", "review")} in the home directory could not be read (`,
        ),
      ).toBe(true);
      expect(message).toContain("EACCES: permission denied");
      expect(message).toContain(failedPath);
      expect(
        message.endsWith(
          "), so rulesync cannot tell whether a copilot command generated it and handles it like " +
            "any other personal skill, which a skills --delete run treats as an orphan; fix its " +
            "permissions",
        ),
      ).toBe(true);
    };

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "stays a skill for both skills targets and is reported once, with the error",
      async () => {
        await writeCommand("review.md", ["copilot"]);
        await writeFileContent(join(skillDir(), "SKILL.md"), commandShapedSkill);
        const logger = createMockLogger();
        await chmod(skillDir(), 0o000);
        try {
          for (const skillClass of [CopilotSkill, CopilotcliSkill, CopilotSkill]) {
            await expect(isDirOwnedBy({ skillClass, logger })).resolves.toBe(true);
          }
        } finally {
          await chmod(skillDir(), 0o755);
        }
        expectUnreadableWarning({
          logger,
          failedPath: join(".copilot", "skills", "review", "SKILL.md"),
        });
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "stays a skill, with a warning, when only its SKILL.md cannot be read",
      async () => {
        await writeCommand("review.md", ["copilot"]);
        const skillFilePath = join(skillDir(), "SKILL.md");
        await writeFileContent(skillFilePath, commandShapedSkill);
        const logger = createMockLogger();
        await chmod(skillFilePath, 0o000);
        try {
          await expect(isDirOwnedBy({ skillClass: CopilotSkill, logger })).resolves.toBe(true);
        } finally {
          await chmod(skillFilePath, 0o644);
        }
        expectUnreadableWarning({
          logger,
          failedPath: join(".copilot", "skills", "review", "SKILL.md"),
        });
      },
    );

    it.each(["ELOOP", "EIO"])(
      "reports a readdir %s failure with its code and without the permissions hint",
      async (code) => {
        await writeCommand("review.md", ["copilot"]);
        await writeFileContent(join(skillDir(), "SKILL.md"), commandShapedSkill);
        readdirFailure.path = skillDir();
        readdirFailure.code = code;
        const logger = createMockLogger();

        await expect(isDirOwnedBy({ skillClass: CopilotSkill, logger })).resolves.toBe(true);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(logger.warn.mock.calls[0]?.[0]);
        expect(message).toContain(
          `${join(".copilot", "skills", "review")} in the home directory could not be read (`,
        );
        expect(message).toContain(`${code}: injected failure`);
        expect(message).toContain("which a skills --delete run treats as an orphan");
        expect(message).not.toContain("fix its permissions");

        const reason = await globalCommandSkillDirWriteBlockReason({
          outputRoot: testDir,
          dirName: "review",
        });
        expect(reason).toBe(
          `${join(".copilot", "skills", "review")} in the home directory could not be read, so ` +
            "rulesync does not overwrite it; rename the command",
        );
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "is not inspected, and not reported, when no copilot command has its name",
      async () => {
        await writeCommand("review.md", ["claudecode"]);
        await writeFileContent(join(skillDir(), "SKILL.md"), "---\nname: review\n---\nBody\n");
        const logger = createMockLogger();
        await chmod(skillDir(), 0o000);
        try {
          await expect(isDirOwnedBy({ skillClass: CopilotSkill, logger })).resolves.toBe(true);
        } finally {
          await chmod(skillDir(), 0o755);
        }
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );
  });
});
