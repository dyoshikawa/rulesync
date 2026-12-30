import { chmod, lstat } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { recordPreviewWrite, withPreviewWriteOverlay } from "../../utils/preview-write-overlay.js";
import {
  commandSlug,
  holdsOnlyCommandOutput,
  type MatchingCommand,
  rulesyncCommandSlugExists as slugExists,
} from "./command-skill-ownership.js";

/** Root and Windows read what a mode forbids. */
const ignoresFileModes = process.platform === "win32" || process.getuid?.() === 0;

describe("commandSlug", () => {
  it("should strip the .md extension and keep safe characters", () => {
    expect(commandSlug("review-pr.md")).toBe("review-pr");
    expect(commandSlug("deep/nested/review_pr.md")).toBe("review_pr");
  });

  it("should replace characters other than letters, digits, _ and - with dashes", () => {
    expect(commandSlug("my command!.md")).toBe("my-command-");
    expect(commandSlug("検証 v1.2.md")).toBe("検証-v1-2");
  });

  it("should give non-ASCII command names their own slugs", () => {
    expect(["検証.md", "設計.md"].map(commandSlug)).toEqual(["検証", "設計"]);
  });

  it("should normalize a decomposed file name to NFC", () => {
    const decomposed = "デプロイ.md".normalize("NFD");

    expect(decomposed).not.toBe("デプロイ.md");
    expect(commandSlug(decomposed)).toBe("デプロイ");
  });
});

describe("rulesyncCommandSlugExists", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  const skillsDir = (): string => join(testDir, ".kimi-code", "skills");
  const rulesyncCommandSlugExists = (
    params: Pick<Parameters<typeof slugExists>[0], "inputRoots" | "dirName"> &
      Partial<Parameters<typeof slugExists>[0]>,
  ): Promise<boolean> =>
    slugExists({
      skillsDirPath: skillsDir(),
      toolTarget: "kimi-code",
      flattenedCommandNaming: "basename",
      ...params,
    });

  it("should return true when a command file matches the slug", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      "Review.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "review-pr",
      }),
    ).toBe(true);
  });

  it("should match nested command files by their slug-converted basename", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "git", "my command.md"),
      "Commit.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "my-command",
      }),
    ).toBe(true);
  });

  it("should only match a non-ASCII command by its own name", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "検証.md"),
      "Review.",
    );

    const inputRoots = [join(testDir, RULESYNC_RELATIVE_DIR_PATH)];
    expect(await rulesyncCommandSlugExists({ inputRoots, dirName: "検証" })).toBe(true);
    expect(await rulesyncCommandSlugExists({ inputRoots, dirName: "--" })).toBe(false);
  });

  it("should match a command whose directory name is decomposed on disk", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "デプロイ.md"),
      "Deploy.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "デプロイ".normalize("NFD"),
      }),
    ).toBe(true);
  });

  it("should return false when no command matches", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      "Review.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "other",
      }),
    ).toBe(false);
  });

  it("should return false when the commands directory does not exist", async () => {
    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "review-pr",
      }),
    ).toBe(false);
  });

  it("should only count commands targeting the given tool ", async () => {
    const inputRoots = [join(testDir, RULESYNC_RELATIVE_DIR_PATH)];
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "claude-only.md"),
      '---\ntargets: ["claudecode"]\n---\nClaude only.',
    );
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "kimi-only.md"),
      '---\ntargets: ["kimi-code"]\n---\nKimi only.',
    );
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "everyone.md"),
      "---\ndescription: All\n---\nAll.",
    );

    const exists = (dirName: string) =>
      rulesyncCommandSlugExists({ inputRoots, dirName, toolTarget: "kimi-code" });
    expect(await exists("claude-only")).toBe(false);
    expect(await exists("kimi-only")).toBe(true);
    expect(await exists("everyone")).toBe(true);
  });

  it("should match a curated command installed from a source", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched.md"),
      '---\ntargets: ["kimi-code"]\n---\nFetched.',
    );

    const inputRoots = [join(testDir, RULESYNC_RELATIVE_DIR_PATH)];
    expect(await rulesyncCommandSlugExists({ inputRoots, dirName: "fetched" })).toBe(true);
    expect(
      await rulesyncCommandSlugExists({ inputRoots, dirName: "fetched", toolTarget: "kimi-code" }),
    ).toBe(true);
  });

  it("should count a curated command without targets for the given tool", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched.md"),
      "---\ndescription: Fetched command\n---\nFetched.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "fetched",
        toolTarget: "devin",
      }),
    ).toBe(true);
  });

  it("should use the last input root for a case-folded command path", async () => {
    const baseRoot = join(testDir, RULESYNC_RELATIVE_DIR_PATH);
    const overlayRoot = join(testDir, ".rulesync.local");
    await writeFileContent(
      join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "Deploy.md"),
      '---\ntargets: ["kimi-code"]\n---\nFetched.',
    );
    await writeFileContent(
      join(overlayRoot, "commands", "deploy.md"),
      '---\ntargets: ["claudecode"]\n---\nLocal.',
    );

    const kimi = { dirName: "deploy", toolTarget: "kimi-code" } as const;
    expect(await rulesyncCommandSlugExists({ ...kimi, inputRoots: [baseRoot, overlayRoot] })).toBe(
      false,
    );
    expect(await rulesyncCommandSlugExists({ ...kimi, inputRoots: [overlayRoot, baseRoot] })).toBe(
      true,
    );
  });

  it.each([
    ["a curated command", RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH],
    ["a command of a later root", join(".rulesync.local", "commands")],
  ])("should count %s that cannot be read", async (_label, unreadableDirPath) => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
      '---\ntargets: ["kimi-code"]\n---\nDeploy.',
    );
    await writeFileContent(join(testDir, unreadableDirPath, "deploy.md"), "No frontmatter.");
    await writeFileContent(join(testDir, unreadableDirPath, "broken.md"), "No frontmatter.");
    const inputRoots = [RULESYNC_RELATIVE_DIR_PATH, ".rulesync.local"].map((root) =>
      join(testDir, root),
    );

    for (const dirName of ["deploy", "broken"]) {
      expect(
        await rulesyncCommandSlugExists({ inputRoots, dirName, toolTarget: "kimi-code" }),
      ).toBe(true);
    }
  });

  it.each(["devin", "warp"] as const)(
    "should not count a local or curated command that targets other tools than %s",
    async (toolTarget) => {
      for (const [dirPath, name, target] of [
        [RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched", toolTarget],
        [RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched-other", "claudecode"],
        [RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "local", toolTarget],
        [RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "local-other", "claudecode"],
      ] as const) {
        await writeFileContent(
          join(testDir, dirPath, `${name}.md`),
          `---\ntargets: ["${target}"]\n---\nBody.`,
        );
      }

      const exists = (dirName: string) =>
        rulesyncCommandSlugExists({
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          dirName,
          toolTarget,
        });
      expect(await exists("fetched")).toBe(true);
      expect(await exists("fetched-other")).toBe(false);
      expect(await exists("local")).toBe(true);
      expect(await exists("local-other")).toBe(false);
    },
  );

  it("should let a local command shadow a curated one of the same path", async () => {
    // The paths differ only in case, which is one command to the commands feature.
    await writeFileContent(
      join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "Deploy.md"),
      '---\ntargets: ["kimi-code"]\n---\nFetched.',
    );
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
      '---\ntargets: ["claudecode"]\n---\nLocal.',
    );

    const inputRoots = [join(testDir, RULESYNC_RELATIVE_DIR_PATH)];
    for (const dirName of ["Deploy", "deploy"]) {
      expect(
        await rulesyncCommandSlugExists({ inputRoots, dirName, toolTarget: "kimi-code" }),
      ).toBe(false);
    }
  });

  it("should match a directory whose name differs from the slug only in case", async () => {
    // `Deploy.md` was renamed: on macOS and Windows the new command is written
    // into the directory that still has the old spelling.
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
      "Deploy.",
    );

    expect(
      await rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName: "Deploy",
      }),
    ).toBe(true);
  });

  describe("a directory whose name differs from the slug only in case", () => {
    const deployExists = (dirName: string): Promise<boolean> =>
      rulesyncCommandSlugExists({
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        dirName,
      });

    beforeEach(async () => {
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
        "---\ndescription: d\n---\nDeploy.",
      );
      await ensureDir(join(skillsDir(), "Deploy"));
    });

    it("should match without a directory of the exact name", async () => {
      expect(await deployExists("Deploy")).toBe(true);
    });

    it("should not match beside a directory of the exact name, unless both are one", async () => {
      await ensureDir(join(skillsDir(), "deploy"));
      const [upper, lower] = await Promise.all(
        ["Deploy", "deploy"].map((name) => lstat(join(skillsDir(), name))),
      );

      // On a case-insensitive file system the second `ensureDir` made nothing.
      expect(await deployExists("Deploy")).toBe(upper?.ino === lower?.ino);
      expect(await deployExists("deploy")).toBe(true);
    });

    it.skipIf(ignoresFileModes)(
      "should match when the parent cannot be listed to show both names",
      async () => {
        await ensureDir(join(skillsDir(), "deploy"));
        await chmod(skillsDir(), 0o311);
        try {
          expect(await deployExists("Deploy")).toBe(true);
        } finally {
          await chmod(skillsDir(), 0o755);
        }
      },
    );

    it("should match beside a file of the exact name", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "notes.md"),
        "---\ndescription: d\n---\nNotes.",
      );
      await writeFileContent(join(skillsDir(), "notes"), "a file");

      expect(
        await rulesyncCommandSlugExists({
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          dirName: "Notes",
        }),
      ).toBe(true);
    });

    it("should decide a preview like the run that writes the command", async () => {
      const isCaseSensitive = await lstat(join(skillsDir(), "deploy")).then(
        () => false,
        () => true,
      );
      await withPreviewWriteOverlay(async () => {
        recordPreviewWrite({ filePath: join(skillsDir(), "deploy", "SKILL.md"), content: "x" });

        expect(await deployExists("Deploy")).toBe(!isCaseSensitive);
      });
    });
  });

  it.each([
    ["basename", "commit", "git-commit"],
    ["path", "git-commit", "commit"],
  ] as const)(
    "should match a nested command by its %s name and only report the other",
    async (flattenedCommandNaming, ownName, otherName) => {
      const filePath = join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "git", "commit.md");
      await writeFileContent(filePath, "---\ndescription: d\n---\nCommit.");
      const check = async (dirName: string) => {
        const commands: MatchingCommand[] = [];
        const exists = await rulesyncCommandSlugExists({
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          dirName,
          flattenedCommandNaming,
          onCommandMatch: (command) => commands.push(command),
        });
        return { exists, commands };
      };

      const match = { filePath, bodies: ["Commit."] };
      expect(await check(ownName)).toEqual({ exists: true, commands: [match] });
      expect(await check(otherName)).toEqual({
        exists: false,
        commands: [{ ...match, byOtherNaming: true }],
      });
      expect(await check("git")).toEqual({ exists: false, commands: [] });
    },
  );

  it("should report every matching command, one that cannot be read without a body", async () => {
    const commandsDir = join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
    await writeFileContent(join(commandsDir, "a", "x.md"), "---\ndescription: d\n---\nOne.");
    await writeFileContent(join(commandsDir, "b", "x.md"), "No frontmatter.");
    const commands: MatchingCommand[] = [];

    await rulesyncCommandSlugExists({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      dirName: "x",
      onCommandMatch: (command) => commands.push(command),
    });

    expect(commands.toSorted((a, b) => a.filePath.localeCompare(b.filePath))).toEqual([
      { filePath: join(commandsDir, "a", "x.md"), bodies: ["One."] },
      { filePath: join(commandsDir, "b", "x.md"), bodies: undefined },
    ]);
  });
});

describe("holdsOnlyCommandOutput", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  const skillFile = "---\nname: deploy\n---\nDeploy.\n\nNow.\n";
  it.each<[string, Record<string, string>, boolean]>([
    ["the body of the command", { "SKILL.md": skillFile }, true],
    ["the body with CRLF line ends", { "SKILL.md": skillFile.replaceAll("\n", "\r\n") }, true],
    ["a hidden file", { "SKILL.md": skillFile, ".DS_Store": "x" }, true],
    ["the Codex CLI sidecar", { "SKILL.md": skillFile, "agents/openai.yaml": "x" }, true],
    ["another body", { "SKILL.md": "---\nname: deploy\n---\nMine.\n" }, false],
    ["an added file", { "SKILL.md": skillFile, "run.sh": "x" }, false],
    ["an added agents file", { "SKILL.md": skillFile, "agents/mine.md": "x" }, false],
    ["malformed frontmatter", { "SKILL.md": "---\na: [\n---\nDeploy.\n\nNow.\n" }, false],
    ["no SKILL.md", { "notes.md": "x" }, false],
  ])("should judge a directory with %s", async (_label, files, expected) => {
    const skillDirPath = join(testDir, "deploy");
    for (const [name, content] of Object.entries(files)) {
      await writeFileContent(join(skillDirPath, name), content);
    }

    expect(
      await holdsOnlyCommandOutput({
        skillDirPath,
        commands: [
          { filePath: "a.md", bodies: undefined },
          { filePath: "b.md", bodies: ["Deploy.\n\nNow."] },
        ],
      }),
    ).toBe(expected);
  });

  it.skipIf(ignoresFileModes).each([
    ["", 0o000],
    ["", 0o311],
    ["agents", 0o000],
    ["agents", 0o311],
  ])("should not count a directory whose %j part has mode %o", async (subdir, mode) => {
    const skillDirPath = join(testDir, "deploy");
    await writeFileContent(join(skillDirPath, "SKILL.md"), skillFile);
    await writeFileContent(join(skillDirPath, "agents", "mine.md"), "x");
    const commands = [{ filePath: "b.md", bodies: ["Deploy.\n\nNow."] }];
    await chmod(join(skillDirPath, subdir), mode);
    try {
      expect(await holdsOnlyCommandOutput({ skillDirPath, commands })).toBe(false);
    } finally {
      await chmod(join(skillDirPath, subdir), 0o755);
    }
  });
});
