import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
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
});
