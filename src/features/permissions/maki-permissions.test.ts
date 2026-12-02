import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../../constants/maki-paths.js";
import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { MakiPermissions } from "./maki-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissionsFrom(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(config),
  });
}

describe("MakiPermissions", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should use .maki/permissions.toml and the user permissions.toml", () => {
    expect(MakiPermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".maki",
      relativeFilePath: "permissions.toml",
    });
    expect(MakiPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: makiGlobalConfigDir(),
      relativeFilePath: "permissions.toml",
    });
  });

  it("should map bash, web and MCP rules onto Maki's tables", async () => {
    const logger = createMockLogger();
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          "*": { "*": "deny" },
          bash: { "*": "ask", "cargo *": "allow", "git *": "allow", "sudo *": "deny" },
          webfetch: { "https://docs.rs/*": "allow" },
          websearch: { "*": "deny" },
          mcp__deepwiki__search: { "*": "allow" },
          mcp__deepwiki__fetch: { "*": "allow" },
          mcp__github__admin_delete: { "*": "deny" },
          mcp__github__list: { "repo/*": "allow" },
          read: { ".env": "deny" },
        },
      }),
    });

    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      default: "deny",
      bash: { default: "prompt", allow: ["cargo *", "git *"], deny: ["sudo *"] },
      webfetch: { allow: ["https://docs.rs/*"] },
      websearch: { default: "deny" },
      mcp: {
        deepwiki: { allow: ["search", "fetch"] },
        github: { deny: ["admin_delete"] },
      },
    });
    const warnings = logger.warn.mock.calls.map(([message]) => String(message)).join("\n");
    expect(warnings).toContain("read");
    expect(warnings).toContain("mcp__github__list: repo/*");
  });

  it("should skip a catch-all allow default in a project file but write it globally", async () => {
    const logger = createMockLogger();
    const project = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "*": "allow" }, mcp__srv__x: { "*": "allow" } },
      }),
    });
    expect(smolToml.parse(project.getFileContent())).toEqual({
      mcp: { srv: { allow: ["x"] } },
    });
    expect(logger.warn.mock.calls.map(([m]) => String(m)).join("\n")).toContain(
      'default = "allow"',
    );

    const global = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "*": "allow" }, "mcp__deepwiki__*": { "*": "allow" } },
      }),
    });
    expect(smolToml.parse(global.getFileContent())).toEqual({
      bash: { default: "allow" },
      mcp: { deepwiki: { default: "allow" } },
    });
  });

  it("should withhold an allow that a pattern-specific ask overlaps", async () => {
    const logger = createMockLogger();
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "git *": "allow", "git push *": "ask", "ls *": "allow" } },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      bash: { allow: ["ls *"] },
    });
    expect(logger.warn).toHaveBeenCalled();
  });

  it("should add pattern-specific all-tools denies to the bash deny list", async () => {
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "rm -rf *": "deny" }, bash: { "git *": "allow" } },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      bash: { allow: ["git *"], deny: ["rm -rf *"] },
    });
  });

  it("should keep tables rulesync does not manage and stay stable across regenerations", async () => {
    const filePath = join(testDir, ".maki", "permissions.toml");
    await writeFileContent(
      filePath,
      [
        'default = "prompt"',
        "",
        "[write]",
        'allow = ["/home/me/project/**"]',
        "",
        "[bash]",
        'allow = ["old *"]',
        "",
        "[mcp.other]",
        'allow = ["tool"]',
        "",
        "[mcp.github]",
        'allow = ["stale"]',
        "",
      ].join("\n"),
    );
    const rulesyncPermissions = rulesyncPermissionsFrom({
      permission: { bash: { "cargo *": "allow" }, mcp__github__list: { "*": "allow" } },
    });

    const first = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    await writeFileContent(filePath, first.getFileContent());
    const second = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    expect(second.getFileContent()).toBe(first.getFileContent());
    expect(smolToml.parse(second.getFileContent())).toEqual({
      default: "prompt",
      write: { allow: ["/home/me/project/**"] },
      bash: { allow: ["cargo *"] },
      mcp: { other: { allow: ["tool"] }, github: { allow: ["list"] } },
    });
  });

  it("should refuse to rewrite a file that does not parse", async () => {
    await writeFileContent(join(testDir, ".maki", "permissions.toml"), "[bash\nbroken");
    await expect(
      MakiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission: {} }),
      }),
    ).rejects.toThrow("Failed to parse Maki config");
  });

  it("should import the mapped tables back", async () => {
    await writeFileContent(
      join(testDir, ".maki", "permissions.toml"),
      [
        'default = "deny"',
        "[bash]",
        'default = "prompt"',
        'allow = ["cargo *", "git *"]',
        'deny = ["rm -rf *", "git *"]',
        "[webfetch]",
        "allow = true",
        "[read]",
        'default = "allow"',
        "[mcp.deepwiki]",
        'allow = ["search"]',
        'default = "deny"',
      ].join("\n"),
    );
    const permissions = await MakiPermissions.fromFile({ outputRoot: testDir });
    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
      "*": { "*": "deny" },
      bash: { "*": "ask", "cargo *": "allow", "git *": "deny", "rm -rf *": "deny" },
      webfetch: { "*": "allow" },
      "mcp__deepwiki__*": { "*": "deny" },
      mcp__deepwiki__search: { "*": "allow" },
    });
  });
});
