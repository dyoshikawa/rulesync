import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { commandSlug, rulesyncCommandSlugExists } from "./command-skill-ownership.js";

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

  it("should only count commands targeting the given tool when toolTarget is set", async () => {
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
    // Without toolTarget every command counts, as before.
    expect(await rulesyncCommandSlugExists({ inputRoots, dirName: "claude-only" })).toBe(true);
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
        curatedToolTarget: "devin",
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

    for (const curatedToolTarget of ["devin", "warp"] as const) {
      const params = { dirName: "deploy", curatedToolTarget };
      expect(
        await rulesyncCommandSlugExists({ ...params, inputRoots: [baseRoot, overlayRoot] }),
      ).toBe(true);
      expect(
        await rulesyncCommandSlugExists({ ...params, inputRoots: [overlayRoot, baseRoot] }),
      ).toBe(false);
    }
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

  it("should count only the curated commands that target curatedToolTarget", async () => {
    for (const [dirPath, name, target] of [
      [RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched", "devin"],
      [RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "fetched-other", "claudecode"],
      [RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "local-other", "claudecode"],
    ] as const) {
      await writeFileContent(
        join(testDir, dirPath, `${name}.md`),
        `---\ntargets: ["${target}"]\n---\nBody.`,
      );
    }

    const params = {
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      curatedToolTarget: "devin",
    } as const;
    expect(await rulesyncCommandSlugExists({ ...params, dirName: "fetched" })).toBe(true);
    expect(await rulesyncCommandSlugExists({ ...params, dirName: "fetched-other" })).toBe(false);
    // Every local command counts, whatever it targets.
    expect(await rulesyncCommandSlugExists({ ...params, dirName: "local-other" })).toBe(true);
  });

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
});
