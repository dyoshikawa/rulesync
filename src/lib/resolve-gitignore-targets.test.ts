import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "../utils/file.js";
import { resolveGitignoreTargets } from "./resolve-gitignore-targets.js";

describe("resolveGitignoreTargets", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(resolve(testDir));
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("returns CLI targets verbatim when provided", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ targets: ["claudecode"], gitignoreTargetsOnly: true }),
    );

    const result = await resolveGitignoreTargets({ cliTargets: ["cursor"] });

    expect(result).toEqual(["cursor"]);
  });

  it("resolves a deprecated target alias in CLI targets", async () => {
    const result = await resolveGitignoreTargets({ cliTargets: ["grokcli", "cursor"] });
    expect(result).toEqual(["grokbuild", "cursor"]);
  });

  it("returns undefined when no config file exists (emit all tools)", async () => {
    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toBeUndefined();
  });

  it("returns config targets with agentsmd appended when gitignoreTargetsOnly is true (default)", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ targets: ["claudecode", "copilot"] }),
    );

    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toEqual(["claudecode", "copilot", "agentsmd"]);
  });

  it("does not duplicate agentsmd when already listed in config targets", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ targets: ["agentsmd", "claudecode"] }),
    );

    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toEqual(["agentsmd", "claudecode"]);
  });

  it("expands wildcard targets and still includes agentsmd", async () => {
    await writeFileContent(join(testDir, "rulesync.jsonc"), JSON.stringify({ targets: ["*"] }));

    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toContain("agentsmd");
  });

  it("returns undefined when gitignoreTargetsOnly is explicitly false", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        targets: ["claudecode"],
        gitignoreTargetsOnly: false,
      }),
    );

    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toBeUndefined();
  });

  it("applies gitignoreTargetsOnly when only rulesync.local.jsonc exists", async () => {
    await writeFileContent(
      join(testDir, "rulesync.local.jsonc"),
      JSON.stringify({ targets: ["cursor"] }),
    );

    const result = await resolveGitignoreTargets({ cliTargets: undefined });

    expect(result).toEqual(["cursor", "agentsmd"]);
  });
});
