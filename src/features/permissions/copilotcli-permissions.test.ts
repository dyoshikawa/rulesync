import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { CopilotcliPermissions } from "./copilotcli-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const PROJECT_DIR = join(".github", "copilot");
const GLOBAL_DIR = ".copilot";
const SETTINGS_FILE = "settings.json";

function createRulesyncPermissions(permission: Record<string, Record<string, string>>) {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
    validate: true,
  });
}

function createRulesyncPermissionsFromJson(json: Record<string, unknown>) {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify(json),
    validate: true,
  });
}

async function writeSettings({
  testDir,
  relativeDirPath,
  settings,
}: {
  testDir: string;
  relativeDirPath: string;
  settings: Record<string, unknown>;
}): Promise<void> {
  const dir = join(testDir, relativeDirPath);
  await ensureDir(dir);
  await writeFileContent(join(dir, SETTINGS_FILE), JSON.stringify(settings, null, 2));
}

describe("CopilotcliPermissions", () => {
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

  describe("getSettablePaths", () => {
    it("returns the repository settings path for project scope", () => {
      const paths = CopilotcliPermissions.getSettablePaths();
      expect(paths.relativeDirPath).toBe(PROJECT_DIR);
      expect(paths.relativeFilePath).toBe(SETTINGS_FILE);
    });

    it("returns the user settings path for global scope", () => {
      const paths = CopilotcliPermissions.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(GLOBAL_DIR);
      expect(paths.relativeFilePath).toBe(SETTINGS_FILE);
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("writes deniedUrls at project scope and omits ask patterns", async () => {
      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: {
            "https://evil.example.com/*": "deny",
            "https://internal.example.com/*": "deny",
            "https://ask.example.com/*": "ask",
          },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.deniedUrls).toEqual([
        "https://evil.example.com/*",
        "https://internal.example.com/*",
      ]);
      expect(json).not.toHaveProperty("allowedUrls");
    });

    it("drops project-scope allow rules with a warning", async () => {
      const logger = createMockLogger();

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://docs.example.com/*": "allow", "https://evil.example.com/*": "deny" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.deniedUrls).toEqual(["https://evil.example.com/*"]);
      expect(json).not.toHaveProperty("allowedUrls");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("allowedUrls"));
    });

    it("writes both URL lists at global scope without warning", async () => {
      const logger = createMockLogger();

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        logger,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://docs.example.com/*": "allow", "https://evil.example.com/*": "deny" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.allowedUrls).toEqual(["https://docs.example.com/*"]);
      expect(json.deniedUrls).toEqual(["https://evil.example.com/*"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("preserves foreign keys owned by other features and users", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: {
          model: "claude-sonnet-4.5",
          effortLevel: "high",
          hooks: { sessionStart: [{ type: "command", command: "echo hi" }] },
          deniedUrls: ["https://stale.example.com/*"],
        },
      });

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://evil.example.com/*": "deny" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.model).toBe("claude-sonnet-4.5");
      expect(json.effortLevel).toBe("high");
      expect(json.hooks).toEqual({ sessionStart: [{ type: "command", command: "echo hi" }] });
      // rulesync owns the URL lists, so the stale entry is replaced wholesale.
      expect(json.deniedUrls).toEqual(["https://evil.example.com/*"]);
    });

    it("leaves both URL keys untouched when the canonical config states no webfetch category", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          allowedUrls: ["https://hand-written.example.com/*"],
          deniedUrls: ["https://hand-denied.example.com/*"],
        },
      });

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "git *": "allow" } }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.allowedUrls).toEqual(["https://hand-written.example.com/*"]);
      expect(json.deniedUrls).toEqual(["https://hand-denied.example.com/*"]);
    });

    it("retracts an owned key when the stated category yields no entry for it", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          allowedUrls: ["https://stale.example.com/*"],
          deniedUrls: ["https://stale-denied.example.com/*"],
        },
      });

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://ask.example.com/*": "ask" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json).not.toHaveProperty("allowedUrls");
      expect(json).not.toHaveProperty("deniedUrls");
    });

    it("reads a project-scope allow rule from the copilotcli tool-scoped override", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { webfetch: { "https://shared.example.com/*": "deny" } },
          copilotcli: { permission: { webfetch: { "https://cli.example.com/*": "deny" } } },
        }),
        validate: true,
      });

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions.forTarget({ toolTarget: "copilotcli" }),
      });

      const json = JSON.parse(permissions.getFileContent());
      // The tool-scoped category replaces the shared one wholesale.
      expect(json.deniedUrls).toEqual(["https://cli.example.com/*"]);
    });
  });

  describe("defaultPermissionMode override", () => {
    it.each(["manual", "assisted"])(
      "writes defaultPermissionMode %s at global scope and keeps unrelated keys",
      async (mode) => {
        await writeSettings({
          testDir,
          relativeDirPath: GLOBAL_DIR,
          settings: { model: "claude-sonnet-4.5", deniedUrls: ["https://keep.example.com/*"] },
        });
        const logger = createMockLogger();

        const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          global: true,
          logger,
          rulesyncPermissions: createRulesyncPermissionsFromJson({
            permission: {},
            copilotcli: { defaultPermissionMode: mode },
          }).forTarget({ toolTarget: "copilotcli" }),
        });

        const json = JSON.parse(permissions.getFileContent());
        expect(json.defaultPermissionMode).toBe(mode);
        expect(json.model).toBe("claude-sonnet-4.5");
        // No webfetch category stated, so the URL list stays as the user left it.
        expect(json.deniedUrls).toEqual(["https://keep.example.com/*"]);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it("warns when writing allow-all at global scope", async () => {
      const logger = createMockLogger();

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        logger,
        rulesyncPermissions: createRulesyncPermissionsFromJson({
          permission: {},
          copilotcli: { defaultPermissionMode: "allow-all" },
        }).forTarget({ toolTarget: "copilotcli" }),
      });

      expect(JSON.parse(permissions.getFileContent()).defaultPermissionMode).toBe("allow-all");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"allow-all"'));
    });

    it("leaves a hand-set defaultPermissionMode untouched when the override does not author it", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { defaultPermissionMode: "assisted" },
      });

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://evil.example.com/*": "deny" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.defaultPermissionMode).toBe("assisted");
      expect(json.deniedUrls).toEqual(["https://evil.example.com/*"]);
    });

    it("skips defaultPermissionMode at project scope with a warning", async () => {
      const logger = createMockLogger();

      const permissions = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: createRulesyncPermissionsFromJson({
          permission: { webfetch: { "https://evil.example.com/*": "deny" } },
          copilotcli: { defaultPermissionMode: "assisted" },
        }).forTarget({ toolTarget: "copilotcli" }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json).not.toHaveProperty("defaultPermissionMode");
      expect(json.deniedUrls).toEqual(["https://evil.example.com/*"]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("defaultPermissionMode"));
    });

    it("rejects a mode outside the Copilot CLI enum", () => {
      expect(() =>
        createRulesyncPermissionsFromJson({
          permission: {},
          // The VS Code `copilot` target's value, not a Copilot CLI mode.
          copilotcli: { defaultPermissionMode: "autopilot" },
        }),
      ).toThrow();
    });

    it("imports a user-scope defaultPermissionMode into the copilotcli override", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { defaultPermissionMode: "assisted", model: "claude-sonnet-4.5" },
      });

      const permissions = await CopilotcliPermissions.fromFile({
        outputRoot: testDir,
        global: true,
      });
      const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

      expect(json.copilotcli).toEqual({ defaultPermissionMode: "assisted" });
      expect(json.permission).toEqual({});
    });

    it("ignores an unknown user-scope mode and a project-scope mode on import", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { defaultPermissionMode: "bogus" },
      });
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: { defaultPermissionMode: "assisted" },
      });

      const globalJson = JSON.parse(
        (await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true }))
          .toRulesyncPermissions()
          .getFileContent(),
      );
      const projectJson = JSON.parse(
        (await CopilotcliPermissions.fromFile({ outputRoot: testDir }))
          .toRulesyncPermissions()
          .getFileContent(),
      );

      expect(globalJson).not.toHaveProperty("copilotcli");
      expect(projectJson).not.toHaveProperty("copilotcli");
    });

    it("round-trips a global-scope defaultPermissionMode", async () => {
      const generated = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: createRulesyncPermissionsFromJson({
          permission: { webfetch: { "https://docs.example.com/*": "allow" } },
          copilotcli: { defaultPermissionMode: "manual" },
        }).forTarget({ toolTarget: "copilotcli" }),
      });
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: JSON.parse(generated.getFileContent()),
      });

      const reloaded = await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(reloaded.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({ "https://docs.example.com/*": "allow" });
      expect(json.copilotcli).toEqual({ defaultPermissionMode: "manual" });
    });
  });

  describe("fromFile / toRulesyncPermissions", () => {
    it("imports deniedUrls at project scope and ignores an unread allowedUrls", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: {
          deniedUrls: ["https://evil.example.com/*"],
          // Not accepted at repository scope upstream, so it must not become an
          // enforced allow rule after an import.
          allowedUrls: ["https://ignored.example.com/*"],
          model: "claude-sonnet-4.5",
        },
      });

      const permissions = await CopilotcliPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({ "https://evil.example.com/*": "deny" });
    });

    it("imports both URL lists at global scope", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          allowedUrls: ["https://docs.example.com/*"],
          deniedUrls: ["https://evil.example.com/*"],
        },
      });

      const permissions = await CopilotcliPermissions.fromFile({
        outputRoot: testDir,
        global: true,
      });
      const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({
        "https://docs.example.com/*": "allow",
        "https://evil.example.com/*": "deny",
      });
    });

    it("imports a pattern present in both lists as deny", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          allowedUrls: ["https://both.example.com/*"],
          deniedUrls: ["https://both.example.com/*"],
        },
      });

      const permissions = await CopilotcliPermissions.fromFile({
        outputRoot: testDir,
        global: true,
      });
      const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({ "https://both.example.com/*": "deny" });
    });

    it("round-trips a global-scope config", async () => {
      const generated = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://docs.example.com/*": "allow", "https://evil.example.com/*": "deny" },
        }),
      });
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: JSON.parse(generated.getFileContent()),
      });

      const reloaded = await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(reloaded.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({
        "https://docs.example.com/*": "allow",
        "https://evil.example.com/*": "deny",
      });
    });

    it("round-trips a project-scope deny config", async () => {
      const generated = await CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          webfetch: { "https://evil.example.com/*": "deny" },
        }),
      });
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: JSON.parse(generated.getFileContent()),
      });

      const reloaded = await CopilotcliPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(reloaded.toRulesyncPermissions().getFileContent());

      expect(json.permission.webfetch).toEqual({ "https://evil.example.com/*": "deny" });
    });

    it("returns an empty permission block when no URL list is present", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: { model: "claude-sonnet-4.5" },
      });

      const permissions = await CopilotcliPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

      expect(json.permission).toEqual({});
    });

    it("throws on a settings file that cannot be parsed", async () => {
      const dir = join(testDir, PROJECT_DIR);
      await ensureDir(dir);
      await writeFileContent(join(dir, SETTINGS_FILE), "{ not json");

      const permissions = await CopilotcliPermissions.fromFile({ outputRoot: testDir });

      expect(() => permissions.toRulesyncPermissions()).toThrow(
        /Failed to parse Copilot CLI settings/,
      );
    });
  });

  describe("names that match Object.prototype members on import", () => {
    it("imports an allowed URL named like a prototype member as an allow rule", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { allowedUrls: ["toString"] },
      });

      const permissions = await CopilotcliPermissions.fromFile({
        outputRoot: testDir,
        global: true,
      });
      expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
        webfetch: { toString: "allow" },
      });
    });
  });

  describe("sandbox, disabledSkills and disabledSubagents overrides", () => {
    async function generate({
      copilotcli,
      global = true,
      logger = createMockLogger(),
    }: {
      copilotcli: Record<string, unknown>;
      global?: boolean;
      logger?: ReturnType<typeof createMockLogger>;
    }) {
      return CopilotcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global,
        logger,
        rulesyncPermissions: createRulesyncPermissionsFromJson({
          permission: {},
          copilotcli,
        }).forTarget({ toolTarget: "copilotcli" }),
      });
    }

    it("merges authored sandbox leaves into the user's existing sandbox block", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          model: "claude-sonnet-4.5",
          sandbox: {
            enabled: true,
            userPolicy: {
              capabilities: [],
              filesystem: { readonlyPaths: ["/opt/tools"] },
            },
          },
        },
      });
      const logger = createMockLogger();

      const permissions = await generate({
        logger,
        copilotcli: {
          sandbox: {
            userPolicy: {
              filesystem: { deniedPaths: [".env"] },
              network: { blockedHosts: ["10.0.0.0/8"] },
            },
          },
        },
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json.model).toBe("claude-sonnet-4.5");
      expect(json.sandbox).toEqual({
        enabled: true,
        userPolicy: {
          capabilities: [],
          filesystem: { readonlyPaths: ["/opt/tools"], deniedPaths: [".env"] },
          network: { blockedHosts: ["10.0.0.0/8"] },
        },
      });
      // Only restricting values were authored, so there is nothing to warn about.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("names every authored value that loosens the sandbox in one warning", async () => {
      const logger = createMockLogger();

      const permissions = await generate({
        logger,
        copilotcli: {
          sandbox: {
            enabled: false,
            auth: { gh: true },
            credentials: { envVars: { NPM_TOKEN: { injectHosts: ["*.npmjs.org"] } } },
            userPolicy: {
              network: { extraCaCertificates: ["/etc/ssl/corp.pem"] },
              filesystem: { enumeratePaths: ["C:\\Users"] },
              seatbelt: { extraMachLookups: ["com.apple.foo"] },
            },
          },
        },
      });

      expect(JSON.parse(permissions.getFileContent()).sandbox.enabled).toBe(false);
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      const summary = messages.find((message) => message.includes("trust-affecting"));
      expect(summary).toBeDefined();
      for (const label of [
        "sandbox.enabled",
        "sandbox.auth.gh",
        'sandbox.credentials.envVars\' — lets the sandbox send the named environment variables\' values to the listed hosts: "NPM_TOKEN" -> "*.npmjs.org"',
        "sandbox.userPolicy.network.extraCaCertificates",
        "sandbox.userPolicy.filesystem.enumeratePaths",
        "sandbox.userPolicy.seatbelt.extraMachLookups",
      ]) {
        expect(summary).toContain(label);
      }
      expect(messages.some((message) => message.includes("matching a wildcard"))).toBe(true);
    });

    it("warns when an authored list drops entries of a restricting list in the file", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: { userPolicy: { filesystem: { deniedPaths: [".env", "secrets/"] } } },
        },
      });
      const logger = createMockLogger();

      await generate({
        logger,
        copilotcli: { sandbox: { userPolicy: { filesystem: { deniedPaths: [".env"] } } } },
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("sandbox.userPolicy.filesystem.deniedPaths"),
      );
    });

    it("skips the sandbox at project scope with a warning", async () => {
      const logger = createMockLogger();

      const permissions = await generate({
        global: false,
        logger,
        copilotcli: { sandbox: { enabled: true } },
      });

      expect(JSON.parse(permissions.getFileContent())).not.toHaveProperty("sandbox");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"copilotcli.sandbox"'));
    });

    it.each([
      ["a new top-level key", { allowTempStorage: false }, "copilotcli.sandbox.allowTempStorage"],
      [
        "a misspelled restriction",
        { userPolicy: { filesystem: { deniedPath: ["~/.ssh"] } } },
        "copilotcli.sandbox.userPolicy.filesystem.deniedPath",
      ],
      [
        "a new section",
        { userPolicy: { other: { on: 1 } } },
        "copilotcli.sandbox.userPolicy.other",
      ],
      [
        "an OS branch Copilot CLI does not have",
        { userPolicy: { filesystem: { platforms: { darwin: { deniedPaths: ["~/.ssh"] } } } } },
        "copilotcli.sandbox.userPolicy.filesystem.platforms.darwin",
      ],
    ])("names %s as something it cannot generate", (_label, sandbox, path) => {
      const problem = CopilotcliPermissions.describeSourceError({
        config: { permission: {}, copilotcli: { sandbox: { enabled: true, ...sandbox } } },
      });

      expect(problem).toContain(`does not know "${path}"`);
      expect(problem).toContain("by hand");
    });

    it.each(["failIfUnavailable", "learningMode"])(
      "names %s as administrator-only, without advice to set it by hand",
      (key) => {
        const problem = CopilotcliPermissions.describeSourceError({
          config: { permission: {}, copilotcli: { sandbox: { [key]: true } } },
        });

        expect(problem).toContain(`"copilotcli.sandbox.${key}" is administrator-only`);
        expect(problem).not.toContain("by hand");
      },
    );

    it("finds nothing wrong with a sandbox of known keys, or with none", () => {
      const sandbox = {
        enabled: true,
        credentials: { envVars: { NPM_TOKEN: { injectHosts: ["registry.npmjs.org"] } } },
        userPolicy: { network: { proxy: { url: "http://proxy.example:8080" } } },
      };
      for (const copilotcli of [undefined, {}, { sandbox: {} }, { sandbox }]) {
        const config = { permission: {}, copilotcli };
        expect(CopilotcliPermissions.describeSourceError({ config })).toBeUndefined();
      }
    });

    it("refuses to import over a sandbox key it does not know", async () => {
      const file = await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true });

      expect(() =>
        file.getOverrideValuesNotRead({ existingBlock: { sandbox: { deniedPath: [".env"] } } }),
      ).toThrow('"copilotcli.sandbox.deniedPath"');
      expect(
        file.getOverrideValuesNotRead({ existingBlock: { sandbox: { enabled: true } } }),
      ).toEqual({});
    });

    it("still rejects a known sandbox key of the wrong type and an unknown proxy key", () => {
      for (const sandbox of [
        { enabled: "true" },
        { sandboxMcpServers: "no" },
        { userPolicy: { network: { proxy: { url: "http://proxy.example", token: "x" } } } },
      ]) {
        expect(() =>
          createRulesyncPermissionsFromJson({ permission: {}, copilotcli: { sandbox } }),
        ).toThrow();
      }
    });

    it.each([
      ["sandboxMcpServers", false],
      ["sandboxLspServers", false],
      ["sandboxExtensions", false],
      ["computerUseBypass", true],
      ["allowDevToolAccess", true],
      ["addCurrentWorkingDirectory", true],
    ])("writes sandbox.%s, warns only when it is %s, and imports it", async (key, widening) => {
      for (const value of [true, false]) {
        const logger = createMockLogger();
        const permissions = await generate({ logger, copilotcli: { sandbox: { [key]: value } } });

        expect(JSON.parse(permissions.getFileContent()).sandbox).toEqual({ [key]: value });
        const warnings = logger.warn.mock.calls.map(([message]) => String(message));
        expect(warnings).toEqual(
          value === widening ? [expect.stringContaining(`'sandbox.${key}' —`)] : [],
        );
        expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent()).copilotcli).toEqual(
          { sandbox: { [key]: value } },
        );
      }
    });

    it("writes per-OS filesystem lists beside the file's other lists, and names the ones that loosen", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: {
            userPolicy: {
              filesystem: {
                deniedPaths: ["/common"],
                platforms: {
                  linux: { deniedPaths: ["/a", "/b"], readonlyPaths: ["/opt"] },
                  windows: { deniedPaths: ["C:\\\\secrets"] },
                },
              },
            },
          },
        },
      });
      const logger = createMockLogger();

      const permissions = await generate({
        logger,
        copilotcli: {
          sandbox: {
            userPolicy: {
              filesystem: {
                platforms: {
                  linux: { deniedPaths: ["/a"], enumeratePaths: [] },
                  macos: { readwritePaths: ["/Volumes/x"], deniedPaths: ["/Users/me/.ssh"] },
                },
              },
            },
          },
        },
      });

      const { sandbox } = JSON.parse(permissions.getFileContent());
      expect(sandbox.userPolicy.filesystem).toEqual({
        deniedPaths: ["/common"],
        platforms: {
          linux: { deniedPaths: ["/a"], readonlyPaths: ["/opt"], enumeratePaths: [] },
          windows: { deniedPaths: ["C:\\\\secrets"] },
          macos: { readwritePaths: ["/Volumes/x"], deniedPaths: ["/Users/me/.ssh"] },
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).toContain("writing 2 trust-affecting");
      expect(message).toContain("platforms.linux.deniedPaths' — drops paths");
      expect(message).toContain("platforms.macos.readwritePaths' — adds paths");
      expect(
        JSON.parse(permissions.toRulesyncPermissions().getFileContent()).copilotcli.sandbox,
      ).toEqual(sandbox);
    });

    it.each([
      ["extraMachRegisters", { seatbelt: { extraMachRegisters: ["com.example.*"] } }],
      ["capabilities", { capabilities: ["packageQuery"] }],
    ])("warns about a non-empty %s, and about an empty one not", async (key, userPolicy) => {
      const loose = createMockLogger();
      await generate({ logger: loose, copilotcli: { sandbox: { userPolicy } } });
      expect(loose.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${key}' —`)));

      const empty = createMockLogger();
      const emptied = key === "capabilities" ? { [key]: [] } : { seatbelt: { [key]: [] } };
      await generate({ logger: empty, copilotcli: { sandbox: { userPolicy: emptied } } });
      expect(empty.warn).not.toHaveBeenCalled();
    });

    it("names the sandbox settings an import leaves out", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: {
            enabled: true,
            allowTempStorage: false,
            failIfUnavailable: true,
            userPolicy: {
              network: { proxy: { url: "http://proxy.example", password: "LITERAL" } },
              filesystem: { deniedPaths: "/one", platforms: { linux: "x" } },
            },
          },
        },
      });
      const logger = createMockLogger();

      const file = await CopilotcliPermissions.fromFile({
        outputRoot: testDir,
        global: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).toContain(
        'not importing "sandbox.allowTempStorage", "sandbox.userPolicy.filesystem.deniedPaths", "sandbox.userPolicy.filesystem.platforms.linux" from',
      );
      expect(message).not.toContain("LITERAL");
      expect(
        JSON.parse(file.toRulesyncPermissions().getFileContent()).copilotcli.sandbox.enabled,
      ).toBe(true);
    });

    it("writes disabledSkills at project scope and leaves a hand-written list alone when not authored", async () => {
      const written = await generate({
        global: false,
        copilotcli: { disabledSkills: ["legacy-skill"] },
      });
      expect(JSON.parse(written.getFileContent()).disabledSkills).toEqual(["legacy-skill"]);

      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: { disabledSkills: ["hand-written"] },
      });
      const untouched = await generate({ global: false, copilotcli: {} });
      expect(JSON.parse(untouched.getFileContent()).disabledSkills).toEqual(["hand-written"]);

      const retracted = await generate({ global: false, copilotcli: { disabledSkills: [] } });
      expect(JSON.parse(retracted.getFileContent())).not.toHaveProperty("disabledSkills");
    });

    it("writes subagents.disabledSubagents at global scope and keeps sibling subagents keys", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { subagents: { maxDepth: 2 } },
      });

      const written = await generate({ copilotcli: { disabledSubagents: ["explore"] } });
      expect(JSON.parse(written.getFileContent()).subagents).toEqual({
        maxDepth: 2,
        disabledSubagents: ["explore"],
      });

      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: JSON.parse(written.getFileContent()),
      });
      const retracted = await generate({ copilotcli: { disabledSubagents: [] } });
      expect(JSON.parse(retracted.getFileContent()).subagents).toEqual({ maxDepth: 2 });
    });

    it("skips disabledSubagents at project scope with a warning", async () => {
      const logger = createMockLogger();

      const permissions = await generate({
        global: false,
        logger,
        copilotcli: { disabledSubagents: ["explore"] },
      });

      expect(JSON.parse(permissions.getFileContent())).not.toHaveProperty("subagents");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"copilotcli.disabledSubagents"'),
      );
    });

    it("warns about unknown copilotcli override keys", async () => {
      const logger = createMockLogger();

      await generate({ logger, copilotcli: { disabledSkill: ["typo"] } });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"disabledSkill"'));
    });

    it("produces the same file on a second generate and round-trips through import", async () => {
      const copilotcli = {
        sandbox: {
          enabled: true,
          userPolicy: {
            network: {
              allowedHosts: ["github.com"],
              proxy: {
                url: "http://proxy.example:8080",
                username: "me",
                password: "${PROXY_PASSWORD}",
              },
            },
            filesystem: { deniedPaths: [".env"] },
          },
        },
        disabledSkills: ["legacy-skill"],
        disabledSubagents: ["explore"],
      };
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: { model: "claude-sonnet-4.5", sandbox: { userPolicy: { capabilities: [] } } },
      });

      const first = await generate({ copilotcli });
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: JSON.parse(first.getFileContent()),
      });
      const second = await generate({ copilotcli });
      expect(second.getFileContent()).toBe(first.getFileContent());

      const imported = JSON.parse(
        (await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true }))
          .toRulesyncPermissions()
          .getFileContent(),
      );
      // A password given as an environment variable reference is imported.
      expect(imported.copilotcli).toEqual({
        sandbox: {
          enabled: true,
          userPolicy: {
            network: {
              allowedHosts: ["github.com"],
              proxy: {
                url: "http://proxy.example:8080",
                username: "me",
                password: "${PROXY_PASSWORD}",
              },
            },
            filesystem: { deniedPaths: [".env"] },
            capabilities: [],
          },
        },
        disabledSkills: ["legacy-skill"],
        disabledSubagents: ["explore"],
      });
    });

    it("keeps the file's proxy password and username through import and generate", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: {
            enabled: true,
            allowBypass: true,
            userPolicy: {
              network: {
                proxy: { url: "http://proxy.example:8080", username: "me", password: "literal" },
              },
            },
          },
        },
      });

      const imported = (
        await CopilotcliPermissions.fromFile({ outputRoot: testDir, global: true })
      ).toRulesyncPermissions();
      // The literal password is a secret, so it never reaches the canonical file.
      expect(imported.getJson().copilotcli?.sandbox?.userPolicy?.network?.proxy).toEqual({
        url: "http://proxy.example:8080",
        username: "me",
      });

      const logger = createMockLogger();
      const regenerated = await generate({
        logger,
        copilotcli: imported.getJson().copilotcli ?? {},
      });
      expect(JSON.parse(regenerated.getFileContent()).sandbox.userPolicy.network.proxy).toEqual({
        url: "http://proxy.example:8080",
        username: "me",
        password: "literal",
      });
      // Every loosening value equals what the file already held.
      expect(logger.warn).not.toHaveBeenCalled();

      const urlOnly = await generate({
        copilotcli: {
          sandbox: { userPolicy: { network: { proxy: { url: "http://proxy.example:8080" } } } },
        },
      });
      expect(JSON.parse(urlOnly.getFileContent()).sandbox.userPolicy.network.proxy).toEqual({
        url: "http://proxy.example:8080",
        username: "me",
        password: "literal",
      });
    });

    it("rejects a literal proxy password and accepts an environment variable reference", () => {
      const withPassword = (password: string) =>
        createRulesyncPermissionsFromJson({
          permission: {},
          copilotcli: {
            sandbox: {
              userPolicy: { network: { proxy: { url: "http://proxy.example", password } } },
            },
          },
        });

      expect(() => withPassword("hunter2")).toThrow(/whole-field \$\{VAR\} or \$VAR/);
      expect(() => withPassword("prefix-${PROXY_PASSWORD}")).toThrow();
      expect(() => withPassword("${PROXY_PASSWORD}")).not.toThrow();
      expect(() => withPassword("$PROXY_PASSWORD")).not.toThrow();
    });

    it("does not carry the file's proxy credentials over to a different proxy url", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: {
            userPolicy: {
              network: {
                proxy: { url: "http://old.example", username: "me", password: "literal" },
              },
            },
          },
        },
      });
      const logger = createMockLogger();

      const permissions = await generate({
        logger,
        copilotcli: {
          sandbox: { userPolicy: { network: { proxy: { url: "http://new.example" } } } },
        },
      });

      expect(JSON.parse(permissions.getFileContent()).sandbox.userPolicy.network.proxy).toEqual({
        url: "http://new.example",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("username and password stored there were not carried over"),
      );
    });

    it("warns when the authored proxy url differs from the file's", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: GLOBAL_DIR,
        settings: {
          sandbox: { userPolicy: { network: { proxy: { url: "http://old.example" } } } },
        },
      });
      const logger = createMockLogger();

      await generate({
        logger,
        copilotcli: {
          sandbox: { userPolicy: { network: { proxy: { url: "http://new.example" } } } },
        },
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("sandbox.userPolicy.network.proxy"),
      );
    });

    it("imports disabledSkills but not sandbox or subagents at project scope", async () => {
      await writeSettings({
        testDir,
        relativeDirPath: PROJECT_DIR,
        settings: {
          disabledSkills: ["legacy-skill"],
          sandbox: { enabled: true },
          subagents: { disabledSubagents: ["explore"] },
        },
      });

      const imported = JSON.parse(
        (await CopilotcliPermissions.fromFile({ outputRoot: testDir }))
          .toRulesyncPermissions()
          .getFileContent(),
      );

      expect(imported.copilotcli).toEqual({ disabledSkills: ["legacy-skill"] });
    });
  });
});
