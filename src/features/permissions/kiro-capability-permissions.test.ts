import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  KiroCapabilityPermissions,
  KiroScopedPermissions,
  KiroUniversalPermissions,
} from "./kiro-capability-permissions.js";
import { KiroPermissions } from "./kiro-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissions(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify(config),
  });
}

describe("KiroCapabilityPermissions", () => {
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

  const permissionsPath = (): string => join(testDir, ".kiro", "settings", "permissions.yaml");

  it("targets ~/.kiro/settings/permissions.yaml", () => {
    expect(KiroCapabilityPermissions.getSettablePaths()).toEqual({
      relativeDirPath: join(".kiro", "settings"),
      relativeFilePath: "permissions.yaml",
    });
  });

  it("is never deletable and is not created for an empty payload", () => {
    const perms = new KiroCapabilityPermissions({
      relativeDirPath: join(".kiro", "settings"),
      relativeFilePath: "permissions.yaml",
      fileContent: "",
      validate: false,
      global: true,
    });
    expect(perms.isDeletable()).toBe(false);
    expect(perms.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });

  it("maps canonical categories to capability rules, keeping ask", async () => {
    const logger = createMockLogger();
    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: {
          bash: { "*": "ask", "git status *": "allow", "rm *": "deny" },
          edit: { "src/**": "allow" },
          write: { "src/**": "allow", "**/*.pem": "deny" },
          read: { "*": "allow" },
          webfetch: { "*": "deny" },
          websearch: { "*": "allow" },
          grep: { "*": "allow" },
        },
      }),
    });

    expect(load(perms.getFileContent())).toEqual({
      rules: [
        { capability: "shell", effect: "ask" },
        { capability: "shell", match: ["git status *"], effect: "allow" },
        { capability: "shell", match: ["rm *"], effect: "deny" },
        { capability: "fs_write", match: ["src/**"], effect: "allow" },
        { capability: "fs_write", match: ["**/*.pem"], effect: "deny" },
        { capability: "fs_read", effect: "allow" },
        { capability: "web_fetch", effect: "deny" },
        { capability: "web_search", effect: "allow" },
      ],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "Kiro permissions.yaml has no capability for category: grep. Skipping.",
    );
  });

  it("groups patterns sharing a capability and effect into one match list", async () => {
    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({
        permission: { bash: { "git *": "allow", "npm *": "allow" } },
      }),
    });
    expect(load(perms.getFileContent())).toEqual({
      rules: [{ capability: "shell", match: ["git *", "npm *"], effect: "allow" }],
    });
  });

  it("removes only exact duplicates and never loosens an existing rule", async () => {
    await writeFileContent(
      permissionsPath(),
      [
        "version: 1",
        "rules:",
        "  - capability: shell",
        "    match: ['rm -rf *']",
        "    effect: deny",
        "  - capability: shell",
        "    match: ['ls *', 'git *']",
        "    effect: ask",
        "  - capability: shell",
        "    match: ['npm test', 'git status']",
        "    effect: allow",
        "  - capability: fs_read",
        "    effect: allow",
        "  - capability: shell",
        "    match: ['npm *']",
        "    exclude: ['npm publish*']",
        "    effect: allow",
        "  - capability: mcp",
        "    match: ['github/*']",
        "    effect: deny",
        "",
      ].join("\n"),
    );

    const logger = createMockLogger();
    const generate = async (): Promise<KiroCapabilityPermissions> => {
      const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: rulesyncPermissions({
          permission: { bash: { "git *": "allow", "git status": "allow" } },
        }),
      });
      await writeFileContent(permissionsPath(), perms.getFileContent());
      return perms;
    };

    const first = await generate();
    expect(load(first.getFileContent())).toEqual({
      version: 1,
      rules: [
        { capability: "shell", match: ["rm -rf *"], effect: "deny" },
        // Same pattern, different effect: kept, so Kiro's deny > ask > allow
        // still resolves `git *` to ask.
        { capability: "shell", match: ["ls *", "git *"], effect: "ask" },
        // `git status` is an exact duplicate of a generated entry and moves
        // into the generated rule; `npm test` stays.
        { capability: "shell", match: ["npm test"], effect: "allow" },
        { capability: "fs_read", effect: "allow" },
        { capability: "shell", match: ["npm *"], exclude: ["npm publish*"], effect: "allow" },
        { capability: "mcp", match: ["github/*"], effect: "deny" },
        { capability: "shell", match: ["git *", "git status"], effect: "allow" },
      ],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('already has a shell rule for "git *" with effect "ask"'),
    );

    // Rerunning generate is idempotent.
    const second = await generate();
    expect(second.getFileContent()).toBe(first.getFileContent());
  });

  it("keeps every existing rule when rulesync has no Kiro-mapped rules", async () => {
    const existing = [
      "# hand-written",
      "rules:",
      "  - capability: shell",
      "    match: ['rm -rf *']",
      "    effect: deny",
      "  - capability: shell",
      "    effect: allow",
      "",
    ].join("\n");
    await writeFileContent(permissionsPath(), existing);

    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: { grep: { "*": "allow" } } }),
    });
    // Nothing changed, so the content is returned verbatim, comments included.
    expect(perms.getFileContent()).toBe(existing);
  });

  it("keeps an existing rule with an empty match list", async () => {
    await writeFileContent(
      permissionsPath(),
      ["rules:", "  - capability: shell", "    match: []", "    effect: allow", ""].join("\n"),
    );

    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: { bash: { "*": "allow" } } }),
    });
    expect(load(perms.getFileContent())).toEqual({
      rules: [
        { capability: "shell", match: [], effect: "allow" },
        { capability: "shell", effect: "allow" },
      ],
    });
  });

  it("does not retract rules a previous run wrote, and warns about them", async () => {
    const logger = createMockLogger();
    const generate = async (permission: Record<string, unknown>): Promise<string> => {
      const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: rulesyncPermissions({ permission }),
      });
      await writeFileContent(permissionsPath(), perms.getFileContent());
      return perms.getFileContent();
    };

    await generate({ bash: { "git *": "allow", "curl *": "allow" } });
    expect(logger.warn).not.toHaveBeenCalled();

    const content = await generate({ bash: { "git *": "allow" } });
    expect(load(content)).toEqual({
      rules: [
        { capability: "shell", match: ["curl *"], effect: "allow" },
        { capability: "shell", match: ["git *"], effect: "allow" },
      ],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Rulesync never removes rules from this file"),
    );
  });

  it("replaces a match-less duplicate and keeps a conflicting match-less rule", async () => {
    await writeFileContent(
      permissionsPath(),
      "rules:\n  - capability: fs_read\n    effect: allow\n  - capability: fs_write\n    effect: deny\n",
    );
    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({
        permission: { read: { "*": "allow" }, write: { "*": "allow" } },
      }),
    });
    expect(load(perms.getFileContent())).toEqual({
      rules: [
        { capability: "fs_write", effect: "deny" },
        { capability: "fs_read", effect: "allow" },
        { capability: "fs_write", effect: "allow" },
      ],
    });
  });

  it("warns on workspace-relative filesystem patterns", async () => {
    const logger = createMockLogger();
    await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: {
          read: { "*": "allow", "/etc/**": "deny", "~/.ssh/**": "deny", "**/*.pem": "deny" },
          edit: { "src/**": "allow" },
          bash: { "git *": "allow" },
        },
      }),
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('edit pattern "src/**"'));
  });

  it("writes nothing when there is no file and no rule maps", async () => {
    const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    expect(perms.getFileContent()).toBe("");
  });

  it("warns that the kiro toolsSettings override does not apply", async () => {
    const logger = createMockLogger();
    await KiroCapabilityPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: {},
        kiro: { toolsSettings: { shell: { autoAllowReadonly: true } } },
      }),
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("kiro.toolsSettings"));
  });

  it("rejects an existing file whose rules is not a list", async () => {
    await writeFileContent(permissionsPath(), "rules: nope\n");
    await expect(
      KiroCapabilityPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ permission: {} }),
      }),
    ).rejects.toThrow("'rules' is not a list");
  });

  it("imports managed rules, keeping the stricter effect on overlap", async () => {
    await writeFileContent(
      permissionsPath(),
      [
        "rules:",
        "  - capability: shell",
        "    match: ['git *', 'rm *']",
        "    effect: allow",
        "  - capability: shell",
        "    match: ['rm *']",
        "    effect: deny",
        "  - capability: fs_read",
        "    effect: ask",
        "  - capability: fs_write",
        "    match: ['src/**']",
        "    effect: allow",
        "  - capability: web_fetch",
        "    effect: allow",
        "  - capability: web_search",
        "    effect: deny",
        "  - capability: shell",
        "    match: ['npm *']",
        "    exclude: ['npm publish*']",
        "    effect: allow",
        "  - capability: mcp",
        "    effect: allow",
        "  - capability: shell",
        "    effect: bogus",
        "",
      ].join("\n"),
    );

    const perms = await KiroCapabilityPermissions.fromFile({ outputRoot: testDir });
    expect(perms.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "git *": "allow", "rm *": "deny" },
      read: { "*": "ask" },
      write: { "src/**": "allow" },
      webfetch: { "*": "allow" },
      websearch: { "*": "deny" },
    });
  });

  it("imports an empty permission block from a missing file", async () => {
    const perms = await KiroCapabilityPermissions.fromFile({ outputRoot: testDir });
    expect(perms.toRulesyncPermissions().getJson().permission).toEqual({});
  });

  describe("tool names that match Object.prototype members", () => {
    it("skips a category named like a prototype member as having no capability", async () => {
      const logger = createMockLogger();
      const perms = await KiroCapabilityPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: rulesyncPermissions({
          permission: { bash: { ls: "allow" }, toString: { "*": "allow" } },
        }),
      });

      expect(load(perms.getFileContent())).toEqual({
        rules: [{ capability: "shell", match: ["ls"], effect: "allow" }],
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("category: toString"));
    });
  });

  describe("names that match Object.prototype members on import", () => {
    it("imports a match pattern named like a prototype member into its own entry", async () => {
      await writeFileContent(
        join(testDir, ".kiro", "settings", "permissions.yaml"),
        [
          "rules:",
          "  - capability: shell",
          "    match: ['toString']",
          "    effect: allow",
          "",
        ].join("\n"),
      );

      const perms = await KiroCapabilityPermissions.fromFile({ outputRoot: testDir });
      expect(perms.toRulesyncPermissions().getJson().permission).toEqual({
        bash: { toString: "allow" },
      });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
      expect(Object.hasOwn(Object.prototype.toString, "toString")).toBe(false);
    });
  });
});

describe("KiroScopedPermissions", () => {
  it("uses the agent config in project scope and permissions.yaml in global scope", () => {
    expect(KiroScopedPermissions.getSettablePaths()).toEqual(
      KiroUniversalPermissions.getSettablePaths(),
    );
    expect(KiroScopedPermissions.getSettablePaths({ global: true })).toEqual(
      KiroCapabilityPermissions.getSettablePaths(),
    );
  });

  it("writes the universal agent config in project scope", async () => {
    const perms = await KiroScopedPermissions.fromRulesyncPermissions({
      outputRoot: "/nonexistent-rulesync-test-root",
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    expect(perms).toBeInstanceOf(KiroUniversalPermissions);
  });
});

describe("KiroUniversalPermissions", () => {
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

  const agentPath = (): string => join(testDir, ".kiro", "agents", "default.json");

  it("writes the V2 fields and the V3 permissions block, keeping ask natively", async () => {
    const logger = createMockLogger();
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: {
          bash: { "git *": "allow", "git push *": "ask", "rm -rf *": "deny" },
          read: { ".env": "deny" },
          webfetch: { "*": "allow" },
        },
      }),
    });
    const json = JSON.parse(perms.getFileContent());

    expect(json.toolsSettings.shell).toEqual({ allowedCommands: [], deniedCommands: ["rm -rf *"] });
    expect(json.allowedTools).toEqual(["web_fetch"]);
    expect(json.permissions).toEqual({
      rules: [
        { capability: "shell", match: ["git *"], effect: "allow" },
        { capability: "shell", match: ["git push *"], effect: "ask" },
        { capability: "shell", match: ["rm -rf *"], effect: "deny" },
        { capability: "fs_read", match: [".env"], effect: "deny" },
        { capability: "web_fetch", effect: "allow" },
      ],
    });
    // The ask is written to permissions.rules, so the V2 "ask is unsupported"
    // warning is not emitted; the relative `.env` is not flagged either.
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('do not support "ask"'))).toBe(false);
    expect(warnings.some((message) => message.includes("is relative"))).toBe(false);
  });

  it("writes an empty permissions block so Kiro treats the file as universal", async () => {
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    const json = JSON.parse(perms.getFileContent());
    expect(json.permissions).toEqual({ rules: [] });
    expect(json.toolsSettings).toBeDefined();
  });

  it("replaces managed allows and keeps unmanaged rules, excludes, other keys and restrictions", async () => {
    await writeFileContent(
      agentPath(),
      JSON.stringify({
        name: "default",
        prompt: "Be helpful.",
        kiroUpgrade: { version: 1 },
        permissions: {
          policies: ["approve-for-me"],
          rules: [
            { capability: "mcp", match: ["github/*"], effect: "allow" },
            { capability: "shell", match: ["old *"], effect: "allow" },
            { capability: "shell", match: ["rm *", "npm publish *"], effect: "deny" },
            { capability: "fs_write", match: ["**"], exclude: ["dist/**"], effect: "allow" },
          ],
        },
      }),
    );
    const logger = createMockLogger();
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: { bash: { "npm *": "allow", "npm publish *": "deny" } },
      }),
    });
    const json = JSON.parse(perms.getFileContent());

    expect(json.name).toBe("default");
    expect(json.kiroUpgrade).toEqual({ version: 1 });
    expect(json.permissions).toEqual({
      policies: ["approve-for-me"],
      rules: [
        { capability: "mcp", match: ["github/*"], effect: "allow" },
        { capability: "shell", match: ["rm *"], effect: "deny" },
        { capability: "fs_write", match: ["**"], exclude: ["dist/**"], effect: "allow" },
        { capability: "shell", match: ["npm *"], effect: "allow" },
        { capability: "shell", match: ["npm publish *"], effect: "deny" },
      ],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("shell rm * (deny)"));
  });

  it("is idempotent across runs", async () => {
    const config = rulesyncPermissions({
      permission: { bash: { "git *": "allow", "git push *": "ask" }, grep: { ".env": "deny" } },
    });
    const first = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: config,
    });
    await writeFileContent(agentPath(), first.getFileContent());
    const second = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: config,
    });
    expect(second.getFileContent()).toBe(first.getFileContent());
  });

  it("writes grep / glob restrictions as fs_read rules and keeps search allows in V2 only", async () => {
    const logger = createMockLogger();
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: { grep: { "src/**": "allow", ".env": "deny" }, glob: { "secrets/**": "ask" } },
      }),
    });
    const json = JSON.parse(perms.getFileContent());
    expect(json.permissions.rules).toEqual([
      { capability: "fs_read", match: [".env"], effect: "deny" },
      { capability: "fs_read", match: ["secrets/**"], effect: "ask" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('grep allow rule for "src/**" is written only to toolsSettings.grep'),
    );

    // Import does not turn the fs_read copy of a restriction the V2 fields
    // also hold into a new read rule. The V2 fields have no ask tier, so the
    // glob ask comes back as the read ask V3 enforces.
    await writeFileContent(agentPath(), perms.getFileContent());
    const imported = await KiroUniversalPermissions.fromFile({ outputRoot: testDir });
    expect(imported.toRulesyncPermissions().getJson().permission).toEqual({
      grep: { "src/**": "allow", ".env": "deny" },
      read: { "secrets/**": "ask" },
    });
  });

  it("holds back V3 allows that an all-tools '*' restriction overlaps", async () => {
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({
        permission: { "*": { "git push *": "deny" }, bash: { "git *": "allow" } },
      }),
    });
    const rules = JSON.parse(perms.getFileContent()).permissions.rules;
    expect(rules).toContainEqual({ capability: "shell", match: ["git push *"], effect: "deny" });
    expect(rules).not.toContainEqual({ capability: "shell", match: ["git *"], effect: "allow" });
  });

  it("warns about kiro.toolsSettings fields that only CLI 2.x reads", async () => {
    const logger = createMockLogger();
    await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({
        permission: {},
        kiro: {
          toolsSettings: { shell: { denyByDefault: true }, web_fetch: { blocked: [".*evil.*"] } },
        },
      }),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "shell.denyByDefault, web_fetch.blocked are read only by Kiro CLI 2.x",
      ),
    );
  });

  it("warns about CLI 2.x-only restrictions already in the agent config", async () => {
    await writeFileContent(
      agentPath(),
      JSON.stringify({
        toolsSettings: {
          web_fetch: { blocked: [".*evil.*"] },
          grep: { allowedPaths: [], deniedPaths: ["secrets/**"] },
        },
      }),
    );
    const logger = createMockLogger();
    await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("toolsSettings web_fetch.blocked, grep.deniedPaths are read only"),
    );
  });

  it("keeps the permissions block when the deprecated kiro alias writes the same file", async () => {
    const universal = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: { bash: { "npm *": "allow" } } }),
    });
    await writeFileContent(agentPath(), universal.getFileContent());
    const alias = await KiroPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: { bash: { "npm *": "allow" } } }),
    });
    expect(JSON.parse(alias.getFileContent()).permissions).toEqual(
      JSON.parse(universal.getFileContent()).permissions,
    );
  });

  it("keeps existing rules it cannot read back verbatim", async () => {
    const malformed = [
      { capability: "shell", match: "rm *", effect: "deny" },
      { capability: "shell", match: [], effect: "deny" },
      { capability: "shell", match: ["git *"], effect: "evaluate" },
    ];
    await writeFileContent(agentPath(), JSON.stringify({ permissions: { rules: malformed } }));
    const perms = await KiroUniversalPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    expect(JSON.parse(perms.getFileContent()).permissions.rules).toEqual(malformed);
  });

  it("warns when the deprecated kiro alias finds a permissions block it does not update", async () => {
    await writeFileContent(agentPath(), JSON.stringify({ permissions: { rules: [] } }));
    const logger = createMockLogger();
    await KiroPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: rulesyncPermissions({ permission: {} }),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("which the deprecated 'kiro' target does not update"),
    );
  });

  it("rejects an existing permissions field that is not an object", async () => {
    await writeFileContent(agentPath(), JSON.stringify({ permissions: ["shell"] }));
    await expect(
      KiroUniversalPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ permission: {} }),
      }),
    ).rejects.toThrow("'permissions' field is not an object");
  });

  it("rejects existing permissions.rules that is not a list", async () => {
    await writeFileContent(agentPath(), JSON.stringify({ permissions: { rules: {} } }));
    await expect(
      KiroUniversalPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ permission: {} }),
      }),
    ).rejects.toThrow("'permissions.rules' field is not a list");
  });

  it("imports the V3 rules on top of the V2 fields, keeping the stricter effect", async () => {
    await writeFileContent(
      agentPath(),
      JSON.stringify({
        allowedTools: [],
        toolsSettings: { shell: { allowedCommands: ["ls *"], deniedCommands: [] } },
        permissions: {
          rules: [
            { capability: "shell", match: ["git *"], effect: "allow" },
            { capability: "shell", match: ["git push *"], effect: "ask" },
            { capability: "shell", match: ["ls *"], effect: "deny" },
            { capability: "mcp", match: ["github/*"], effect: "allow" },
          ],
        },
      }),
    );
    const perms = await KiroUniversalPermissions.fromFile({ outputRoot: testDir });
    expect(perms.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "ls *": "deny", "git *": "allow", "git push *": "ask" },
    });
  });

  it("leaves the V2-only KiroPermissions output without a permissions block", async () => {
    const perms = await KiroPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions({ permission: { bash: { "npm *": "allow" } } }),
    });
    expect(JSON.parse(perms.getFileContent()).permissions).toBeUndefined();
  });
});
