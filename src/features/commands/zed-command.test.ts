import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CommandsProcessor } from "./commands-processor.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { zedCommandSkillNameExists } from "./zed-command-skill-name.js";
import { ZedCommand } from "./zed-command.js";

const SKILLS_DIR = join(".agents", "skills");

const makeCommand = ({
  relativeFilePath,
  frontmatter = {},
}: {
  relativeFilePath: string;
  frontmatter?: Record<string, unknown>;
}) =>
  new RulesyncCommand({
    relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
    relativeFilePath,
    frontmatter: { targets: ["*"], ...frontmatter },
    body: "Review the diff carefully.",
  });

describe("ZedCommand", () => {
  describe("getSettablePaths", () => {
    it("should return the shared .agents/skills directory at both scopes", () => {
      expect(ZedCommand.getSettablePaths().relativeDirPath).toBe(SKILLS_DIR);
      expect(ZedCommand.getSettablePaths({ global: true }).relativeDirPath).toBe(SKILLS_DIR);
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should target commands for zed or every tool only", () => {
      expect(
        ZedCommand.isTargetedByRulesyncCommand(makeCommand({ relativeFilePath: "a.md" })),
      ).toBe(true);
      expect(
        ZedCommand.isTargetedByRulesyncCommand(
          makeCommand({ relativeFilePath: "a.md", frontmatter: { targets: ["zed"] } }),
        ),
      ).toBe(true);
      expect(
        ZedCommand.isTargetedByRulesyncCommand(
          makeCommand({ relativeFilePath: "a.md", frontmatter: { targets: ["claudecode"] } }),
        ),
      ).toBe(false);
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should emit a user-invoked SKILL.md under a per-command directory", () => {
      const command = ZedCommand.fromRulesyncCommand({
        outputRoot: ".",
        rulesyncCommand: makeCommand({
          relativeFilePath: "review-pr.md",
          frontmatter: { description: "Review the current changes" },
        }),
      });

      expect(command.getRelativeDirPath()).toBe(join(SKILLS_DIR, "review-pr"));
      expect(command.getRelativeFilePath()).toBe("SKILL.md");
      const content = command.getFileContent();
      expect(content).toContain("name: review-pr");
      expect(content).toContain("description: Review the current changes");
      expect(content).toContain("disable-model-invocation: true");
      expect(content).toContain("Review the diff carefully.");
      expect(content).not.toContain("targets:");
    });

    it("should fall back to a generated description", () => {
      const command = ZedCommand.fromRulesyncCommand({
        outputRoot: ".",
        rulesyncCommand: makeCommand({ relativeFilePath: "deploy.md" }),
      });
      expect(command.getFileContent()).toContain("description: deploy command");
    });

    it("should claim the emitted skill directory", () => {
      const command = ZedCommand.fromRulesyncCommand({
        outputRoot: "/root",
        rulesyncCommand: makeCommand({ relativeFilePath: "deploy.md" }),
      });
      expect(command.getClaimedDirPaths()).toEqual([join("/root", SKILLS_DIR, "deploy")]);
    });
  });

  describe("getWriteBlockReason", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;
    let inputRoot: string;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      inputRoot = join(testDir, ".rulesync");
    });

    afterEach(async () => {
      await cleanup();
    });

    it("should allow a command with a valid Zed skill name", async () => {
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand: makeCommand({ relativeFilePath: "review-pr.md" }),
          global: false,
          inputRoots: [inputRoot],
        }),
      ).toBeNull();
    });

    it.each(["Deploy.md", "review_pr.md", "v1.2.md", "a--b.md", `${"a".repeat(65)}.md`])(
      "should block %s, a name Zed does not load",
      async (relativeFilePath) => {
        const reason = await ZedCommand.getWriteBlockReason({
          rulesyncCommand: makeCommand({ relativeFilePath }),
          global: false,
          inputRoots: [inputRoot],
        });
        expect(reason).toContain("Zed loads a command only as a skill");
      },
    );

    it("should block a command when a rulesync skill writes the same directory", async () => {
      await writeFileContent(
        join(inputRoot, "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: d\ntargets: ['*']\n---\nbody\n",
      );
      const reason = await ZedCommand.getWriteBlockReason({
        rulesyncCommand: makeCommand({ relativeFilePath: "deploy.md" }),
        global: true,
        inputRoots: [inputRoot],
      });
      expect(reason).toContain("takes precedence");
    });

    it("should defer to an Antigravity target emitting the same project skill in the run", async () => {
      const rulesyncCommand = makeCommand({ relativeFilePath: "deploy.md" });
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand,
          global: false,
          inputRoots: [inputRoot],
          runToolTargets: ["zed", "antigravity-ide"],
        }),
      ).toContain("Antigravity");
      // Not in the run, or in the global scope where Antigravity writes elsewhere.
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand,
          global: false,
          inputRoots: [inputRoot],
          runToolTargets: ["zed"],
        }),
      ).toBeNull();
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand,
          global: true,
          inputRoots: [inputRoot],
          runToolTargets: ["zed", "antigravity-ide"],
        }),
      ).toBeNull();
    });

    it("should not defer when Antigravity names the command differently", async () => {
      const rulesyncCommand = makeCommand({
        relativeFilePath: "deploy.md",
        frontmatter: { antigravity: { trigger: "/ship" } },
      });
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand,
          global: false,
          inputRoots: [inputRoot],
          runToolTargets: ["zed", "antigravity-cli"],
        }),
      ).toBeNull();
    });

    it("should not defer when the command does not target Antigravity", async () => {
      const rulesyncCommand = makeCommand({
        relativeFilePath: "deploy.md",
        frontmatter: { targets: ["zed"] },
      });
      expect(
        await ZedCommand.getWriteBlockReason({
          rulesyncCommand,
          global: false,
          inputRoots: [inputRoot],
          runToolTargets: ["zed", "antigravity-ide"],
        }),
      ).toBeNull();
    });
  });
});

describe("zedCommandSkillNameExists", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let inputRoot: string;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    inputRoot = join(testDir, ".rulesync");
  });

  afterEach(async () => {
    await cleanup();
  });

  const writeCommand = async (relativeFilePath: string, targets: string) => {
    await writeFileContent(
      join(inputRoot, "commands", relativeFilePath),
      `---\ntargets: ${targets}\n---\nBody\n`,
    );
  };

  const exists = (
    dirName: string,
    global = false,
    flattenedCommandNaming: "basename" | "path" = "basename",
  ) =>
    zedCommandSkillNameExists({
      flattenedCommandNaming,
      inputRoots: [inputRoot],
      dirName,
      skillsRelativeDirPath: SKILLS_DIR,
      global,
    });

  it("should match zed-targeted commands by slug and the configured flattened spelling", async () => {
    await writeCommand("deploy.md", '["*"]');
    await writeCommand(join("git", "commit.md"), '["zed"]');
    await writeCommand("other.md", '["claudecode"]');

    expect(await exists("deploy")).toBe(true);
    expect(await exists("deploy", true)).toBe(true);
    expect(await exists("commit")).toBe(true);
    expect(await exists("git-commit")).toBe(false);
    expect(await exists("git-commit", false, "path")).toBe(true);
    expect(await exists("commit", false, "path")).toBe(false);
    expect(await exists("other")).toBe(false);
    expect(await exists("missing")).toBe(false);
  });

  it("matches a curated command after skipping a matching command for another tool", async () => {
    await writeCommand(join(".curated", "a", "deploy.md"), '["claudecode"]');
    await writeCommand(join(".curated", "b", "deploy.md"), '["zed"]');
    expect(await exists("deploy")).toBe(true);
  });

  it("matches the filename when a command cannot be read", async () => {
    await writeFileContent(join(inputRoot, "commands", "deploy.md"), "Missing frontmatter\n");

    expect(await exists("deploy")).toBe(true);
    await writeFileContent(
      join(inputRoot, "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: d\ntargets: ['zed']\n---\nbody\n",
    );
    expect(await exists("deploy")).toBe(false);
  });

  it("should not claim a name the command is never written under", async () => {
    // `v1.2.md` is skipped for Zed rather than renamed to `v1-2`, and
    // `Deploy.md` is a name Zed does not load.
    await writeCommand("v1.2.md", '["*"]');
    await writeCommand("Deploy.md", '["*"]');
    expect(await exists("v1-2")).toBe(false);
    expect(await exists("Deploy")).toBe(false);
  });

  it("should leave the directory to a rulesync skill written to the same tree", async () => {
    await writeCommand("deploy.md", '["*"]');
    await writeFileContent(
      join(inputRoot, "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: d\ntargets: ['zed']\n---\nbody\n",
    );
    expect(await exists("deploy")).toBe(false);
  });
});

describe("CommandsProcessor with the zed target", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should pass the run's targets to the write gate", async () => {
    const convert = (runToolTargets: ("zed" | "antigravity-ide")[]) =>
      new CommandsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [join(testDir, ".rulesync")],
        toolTarget: "zed",
        runToolTargets,
      }).convertRulesyncFilesToToolFiles([makeCommand({ relativeFilePath: "deploy.md" })]);

    const alone = await convert(["zed"]);
    expect(alone.map((file) => file.getRelativePathFromCwd())).toEqual([
      join(SKILLS_DIR, "deploy", "SKILL.md"),
    ]);
    expect(await convert(["zed", "antigravity-ide"])).toEqual([]);
  });
});
