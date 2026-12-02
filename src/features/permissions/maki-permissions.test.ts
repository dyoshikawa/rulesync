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
      write: { deny: ["*"] },
      edit: { deny: ["*"] },
      multiedit: { deny: ["*"] },
      edit_lines: { deny: ["*"] },
      insert_lines: { deny: ["*"] },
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

  it("should not let a server catch-all allow auto-approve a tool-level ask", async () => {
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          "mcp__srv__*": { "*": "allow" },
          mcp__srv__danger: { "*": "ask" },
          mcp__srv__safe: { "*": "allow" },
        },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      mcp: { srv: { default: "prompt", allow: ["safe"] } },
    });
  });

  it("should not let a top-level allow default auto-approve a skipped ask", async () => {
    const logger = createMockLogger();
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          "*": { "*": "allow" },
          bash: { "rm *": "ask", "ls *": "allow" },
          mcp__srv__danger: { "*": "ask" },
          webfetch: { "https://docs.rs/*": "allow" },
        },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      default: "allow",
      bash: { default: "prompt", allow: ["ls *"] },
      webfetch: { allow: ["https://docs.rs/*"] },
      mcp: { srv: { default: "prompt" } },
    });
    expect(logger.warn.mock.calls.map(([m]) => String(m)).join("\n")).toContain(
      'writing default = "prompt"',
    );
  });

  it("should downgrade a top-level allow when the all-tools category restricts a pattern", async () => {
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "*": "allow", ".env": "ask" } },
      }),
    });
    // The bash table inherits the downgraded top-level prompt.
    expect(smolToml.parse(permissions.getFileContent())).toEqual({ default: "prompt" });
  });

  it("should own the write tools' '*' deny entry only, and retract it with the catch-all deny", async () => {
    const filePath = join(testDir, ".maki", "permissions.toml");
    await writeFileContent(
      filePath,
      '[write]\nallow = ["/home/me/project/**"]\ndeny = ["/etc/**"]\n',
    );
    const denyAll = rulesyncPermissionsFrom({ permission: { "*": { "*": "deny" } } });
    const first = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: denyAll,
    });
    await writeFileContent(filePath, first.getFileContent());
    const second = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: denyAll,
    });
    expect(second.getFileContent()).toBe(first.getFileContent());
    expect(smolToml.parse(second.getFileContent())).toMatchObject({
      default: "deny",
      write: { allow: ["/home/me/project/**"], deny: ["/etc/**", "*"] },
      edit: { deny: ["*"] },
    });

    await writeFileContent(filePath, second.getFileContent());
    const retracted = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": { "*": "ask" } } }),
    });
    expect(smolToml.parse(retracted.getFileContent())).toEqual({
      default: "prompt",
      write: { allow: ["/home/me/project/**"], deny: ["/etc/**"] },
    });
  });

  it("should keep the top-level default when the all-tools category has no catch-all rule", async () => {
    await writeFileContent(join(testDir, ".maki", "permissions.toml"), 'default = "deny"\n');
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": { "rm *": "deny" } } }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      default: "deny",
      bash: { deny: ["rm *"] },
    });
  });

  it("should skip MCP categories whose server name Maki rejects", async () => {
    const logger = createMockLogger();
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          "mcp__my.server__tool": { "*": "allow" },
          mcp__bash__tool: { "*": "allow" },
          "mcp__ok-server__tool": { "*": "allow" },
        },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      mcp: { "ok-server": { allow: ["tool"] } },
    });
  });

  it("should not import a project default = allow, which Maki ignores", async () => {
    const logger = createMockLogger();
    await writeFileContent(
      join(testDir, ".maki", "permissions.toml"),
      [
        'default = "allow"',
        "[bash]",
        'default = "allow"',
        'deny = ["rm *"]',
        "[mcp.srv]",
        'default = "allow"',
        'allow = ["search"]',
      ].join("\n"),
    );
    const project = await MakiPermissions.fromFile({ outputRoot: testDir });
    expect(project.toRulesyncPermissions({ logger }).getJson().permission).toEqual({
      bash: { "rm *": "deny" },
      mcp__srv__search: { "*": "allow" },
    });
    expect(logger.warn.mock.calls.map(([m]) => String(m)).join("\n")).toContain(
      'ignores default = "allow"',
    );

    await writeFileContent(
      join(testDir, makiGlobalConfigDir(), "permissions.toml"),
      'default = "allow"\n',
    );
    const global = await MakiPermissions.fromFile({ outputRoot: testDir, global: true });
    expect(global.toRulesyncPermissions().getJson().permission).toEqual({
      "*": { "*": "allow" },
    });
  });

  describe("with a user-written [bash] and [mcp.srv] table", () => {
    const existing =
      '[bash]\nallow = ["npm test"]\ndeny = ["rm -rf *"]\n\n[mcp.srv]\ndeny = ["x"]\n';

    const generateTwice = async (
      permission: Record<string, unknown>,
      global = false,
    ): Promise<Record<string, unknown>> => {
      const filePath = join(testDir, global ? makiGlobalConfigDir() : ".maki", "permissions.toml");
      await writeFileContent(filePath, existing);
      const rulesyncPermissions = rulesyncPermissionsFrom({ permission });
      const first = await MakiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global,
        rulesyncPermissions,
      });
      await writeFileContent(filePath, first.getFileContent());
      const second = await MakiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global,
        rulesyncPermissions,
      });
      expect(second.getFileContent()).toBe(first.getFileContent());
      return smolToml.parse(second.getFileContent());
    };

    it("should not replace [bash] for an all-tools ask", async () => {
      expect(await generateTwice({ "*": { ".env": "ask" } })).toEqual({
        bash: { allow: ["npm test"], deny: ["rm -rf *"] },
        mcp: { srv: { deny: ["x"] } },
      });
    });

    it("should append an all-tools deny to [bash] and keep its entries", async () => {
      expect(await generateTwice({ "*": { secret: "deny" } })).toEqual({
        bash: { allow: ["npm test"], deny: ["rm -rf *", "secret"] },
        mcp: { srv: { deny: ["x"] } },
      });
    });

    it("should switch an allow default of [bash] to prompt for an all-tools ask", async () => {
      const filePath = join(testDir, makiGlobalConfigDir(), "permissions.toml");
      await writeFileContent(filePath, '[bash]\ndefault = "allow"\ndeny = ["rm -rf *"]\n');
      const permissions = await MakiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": { ".env": "ask" } } }),
      });
      expect(smolToml.parse(permissions.getFileContent())).toEqual({
        bash: { default: "prompt", deny: ["rm -rf *"] },
      });
    });

    it("should keep the server table when the generated one would be empty", async () => {
      expect(await generateTwice({ "mcp__srv__*": { "*": "allow" } })).toEqual({
        bash: { allow: ["npm test"], deny: ["rm -rf *"] },
        mcp: { srv: { deny: ["x"] } },
      });
    });
  });

  it.each([
    {
      name: "a bash allow turned into an ask",
      before: { bash: { "git push *": "allow" } },
      after: { bash: { "git push *": "ask" } },
    },
    {
      name: "an MCP tool allow turned into an ask",
      before: { mcp__srv__x: { "*": "allow" } },
      after: { mcp__srv__x: { "*": "ask" } },
    },
    {
      name: "a webfetch allow turned into an ask",
      before: { webfetch: { "evil.com": "allow" } },
      after: { webfetch: { "evil.com": "ask" } },
    },
    {
      name: "a bash category emptied",
      before: { bash: { "git *": "allow" } },
      after: { bash: {} },
    },
  ])("should not keep a stale allow after $name", async ({ before, after }) => {
    const filePath = join(testDir, ".maki", "permissions.toml");
    const generate = async (permission: Record<string, unknown>) => {
      const generated = await MakiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission }),
      });
      await writeFileContent(filePath, generated.getFileContent());
      return generated.getFileContent();
    };
    await generate(before);
    const first = await generate(after);
    const second = await generate(after);
    expect(second).toBe(first);
    expect(smolToml.parse(second)).toEqual({});
  });

  it("should keep only the user's deny list of a declared table that comes out empty", async () => {
    await writeFileContent(
      join(testDir, ".maki", "permissions.toml"),
      '[mcp.srv]\ndefault = "allow"\nallow = ["y"]\ndeny = ["x"]\n',
    );
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "mcp__srv__*": { "*": "allow" } },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      mcp: { srv: { deny: ["x"] } },
    });
  });

  it("should not let a top-level or server allow approve an MCP tool with argument-specific restrictions", async () => {
    const topLevel = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "*": "allow" }, mcp__srv__x: { foo: "ask" } },
      }),
    });
    expect(smolToml.parse(topLevel.getFileContent())).toEqual({
      default: "allow",
      mcp: { srv: { default: "prompt" } },
    });

    const server = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "mcp__srv__*": { "*": "allow" }, mcp__srv__x: { rm: "deny" } },
      }),
    });
    expect(smolToml.parse(server.getFileContent())).toEqual({
      mcp: { srv: { default: "prompt" } },
    });
  });

  it("should not let an inherited top-level allow from the existing file approve a skipped ask", async () => {
    await writeFileContent(
      join(testDir, makiGlobalConfigDir(), "permissions.toml"),
      'default = "allow"\n',
    );
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "rm *": "ask" } },
      }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({
      default: "allow",
      bash: { default: "prompt" },
    });
  });

  it("should write an edit/write catch-all deny to the write tools and downgrade a top-level allow for other restrictions", async () => {
    const logger = createMockLogger();
    const denied = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "*": "allow" }, edit: { "*": "deny" } },
      }),
    });
    expect(smolToml.parse(denied.getFileContent())).toEqual({
      default: "allow",
      write: { deny: ["*"] },
      edit: { deny: ["*"] },
      multiedit: { deny: ["*"] },
      edit_lines: { deny: ["*"] },
      insert_lines: { deny: ["*"] },
    });

    const restricted = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      global: true,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "*": "allow" }, write: { "secrets/**": "deny" } },
      }),
    });
    expect(smolToml.parse(restricted.getFileContent())).toEqual({ default: "prompt" });
  });

  it("should warn when it removes a write tool's deny = ['*']", async () => {
    const logger = createMockLogger();
    await writeFileContent(join(testDir, ".maki", "permissions.toml"), '[write]\ndeny = ["*"]\n');
    const permissions = await MakiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": { "*": "ask" } } }),
    });
    expect(smolToml.parse(permissions.getFileContent())).toEqual({ default: "prompt" });
    expect(logger.warn.mock.calls.map(([m]) => String(m)).join("\n")).toContain(
      'removing deny = ["*"] from [write]',
    );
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
