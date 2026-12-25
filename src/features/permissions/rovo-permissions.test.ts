import { join } from "node:path";

import { dump, load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RovoPermissions } from "./rovo-permissions.js";
import { RovodevPermissions } from "./rovodev-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissions(
  permission: Record<string, Record<string, string>>,
): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
  });
}

describe("RovoPermissions", () => {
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

  it("should use ~/.rovo/config.yml, leaving rovodev on ~/.rovodev/config.yml", () => {
    expect(RovoPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".rovo",
      relativeFilePath: "config.yml",
    });
    expect(RovodevPermissions.getSettablePaths({ global: true }).relativeDirPath).toBe(".rovodev");
  });

  it("should merge toolPermissions into ~/.rovo/config.yml, keeping the other keys", async () => {
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      dump({
        version: 1,
        agent: { modelId: "claude" },
        mcp: { mcpConfigPath: "/home/me/.rovo/mcp.json", allowedMcpServers: ["keep-me"] },
        toolPermissions: { bash: { runInSandbox: false } },
      }),
    );
    await writeFileContent(join(testDir, ".rovodev", "config.yml"), dump({ rovodevOnly: true }));

    const permissions = await RovoPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ bash: { "*": "ask" }, edit: { "*": "deny" } }),
      logger: createMockLogger(),
      global: true,
    });

    expect(permissions).toBeInstanceOf(RovoPermissions);
    expect(permissions.getRelativeDirPath()).toBe(".rovo");
    const config = load(permissions.getFileContent()) as Record<string, any>;
    expect(config.version).toBe(1);
    expect(config.agent).toEqual({ modelId: "claude" });
    expect(config.mcp).toEqual({
      mcpConfigPath: "/home/me/.rovo/mcp.json",
      allowedMcpServers: ["keep-me"],
    });
    expect(config.rovodevOnly).toBeUndefined();
    expect(config.toolPermissions.bash).toEqual({ default: "ask", runInSandbox: false });
    expect(config.toolPermissions.tools.create_file).toBe("deny");
  });

  it("should name Rovo CLI in its warnings", async () => {
    const logger = createMockLogger();
    await RovoPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ webfetch: { "*": "deny" } }),
      logger,
      global: true,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI permissions have no target for the "webfetch" category. Skipping it.',
    );
  });

  it("should import ~/.rovo/config.yml, not ~/.rovodev/config.yml", async () => {
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      dump({ toolPermissions: { bash: { default: "deny" } } }),
    );
    await writeFileContent(
      join(testDir, ".rovodev", "config.yml"),
      dump({ toolPermissions: { bash: { default: "allow" } } }),
    );

    const permissions = await RovoPermissions.fromFile({ outputRoot: testDir, global: true });

    expect(permissions).toBeInstanceOf(RovoPermissions);
    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "*": "deny" },
    });
  });
});
