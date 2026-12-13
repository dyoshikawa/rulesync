import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { recordRunFeatures, recordRunSharedEntries } from "../../utils/warned-once.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { TaktPermissions, taktIgnoreReadDeniesKey } from "./takt-permissions.js";

const makeRulesyncPermissions = (permission: Record<string, Record<string, string>>) =>
  new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
  });

const makeRulesyncPermissionsJson = (json: Record<string, unknown>) =>
  new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify(json),
  });

const toRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const writeRuntimeYaml = (root: string, yaml: string): Promise<void> =>
  writeFileContent(join(root, ".takt", "runtime.yaml"), yaml);

const readMode = (content: string, provider: string): unknown => {
  const parsed = toRecord(load(content));
  const profiles = toRecord(parsed.provider_profiles);
  const profile = toRecord(profiles[provider]);
  return profile.default_permission_mode;
};

describe("TaktPermissions", () => {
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
    it("writes to .takt/config.yaml", () => {
      expect(TaktPermissions.getSettablePaths()).toEqual({
        relativeDirPath: ".takt",
        relativeFilePath: "config.yaml",
      });
    });
  });

  describe("fromRulesyncPermissions (generate)", () => {
    it("derives readonly when any rule is deny", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "*": "allow", "rm *": "deny" },
        }),
      });

      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("readonly");
    });

    it("derives edit when an edit/write category has an allow rule", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          edit: { "*": "allow" },
          bash: { "*": "allow" },
        }),
      });

      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("edit");
    });

    it("derives full when only a bash category has an allow rule", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "*": "allow" },
        }),
      });

      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("full");
    });

    it("defaults an empty config to readonly", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({}),
      });

      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("readonly");
    });

    it("defaults to the claude-sdk provider when no provider key exists", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      const profiles = toRecord(parsed.provider_profiles);
      // Takt 0.68.0+ selects `claude-sdk` when no provider is configured and
      // does not resolve the `claude` alias for profile lookup.
      expect(Object.keys(profiles)).toEqual(["claude-sdk"]);
    });

    it("writes to claude-sdk instead of promoting a lone legacy claude profile", async () => {
      // Earlier rulesync versions wrote their fallback under `claude`; Takt
      // 0.68.0+ ignores it when no provider is configured.
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_profiles:", "  claude:", "    default_permission_mode: full"].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow", "rm *": "deny" } }),
      });

      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("readonly");
      // The old profile is left in place by the in-place merge.
      expect(readMode(permissions.getFileContent(), "claude")).toBe("full");
    });

    it("still promotes a lone non-claude profile when no provider key exists", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_profiles:", "  codex:", "    default_permission_mode: readonly"].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
      });

      const profiles = toRecord(toRecord(load(permissions.getFileContent())).provider_profiles);
      expect(Object.keys(profiles)).toEqual(["codex"]);
      expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
    });

    it("writes under the active provider and preserves other top-level keys + step overrides", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: codex",
          "model: gpt-5",
          "provider_profiles:",
          "  codex:",
          "    default_permission_mode: readonly",
          "    step_permission_overrides:",
          "      review: full",
          "  claude:",
          "    default_permission_mode: edit",
        ].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      // Other top-level keys preserved.
      expect(parsed.provider).toBe("codex");
      expect(parsed.model).toBe("gpt-5");

      const profiles = toRecord(parsed.provider_profiles);
      const codex = toRecord(profiles.codex);
      // Active provider's mode updated, step overrides preserved.
      expect(codex.default_permission_mode).toBe("full");
      expect(toRecord(codex.step_permission_overrides).review).toBe("full");
      // Other provider profile preserved untouched.
      expect(toRecord(profiles.claude).default_permission_mode).toBe("edit");
    });
  });

  describe("takt override (step_permission_overrides + provider_options)", () => {
    it("authors step_permission_overrides into the active provider profile", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { bash: { "*": "allow" } },
          takt: { step_permission_overrides: { ai_review: "readonly", build: "full" } },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      const claudeSdk = toRecord(toRecord(parsed.provider_profiles)["claude-sdk"]);
      // Derived coarse mode and per-step overrides coexist in the profile.
      expect(claudeSdk.default_permission_mode).toBe("full");
      expect(toRecord(claudeSdk.step_permission_overrides)).toEqual({
        ai_review: "readonly",
        build: "full",
      });
    });

    it("authors provider_options as a top-level table and preserves existing entries", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: codex",
          "provider_options:",
          "  claude:",
          "    reasoning_effort: high",
          "  codex:",
          "    base_url: http://127.0.0.1:8080",
        ].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { bash: { "*": "allow" } },
          takt: { provider_options: { codex: { network_access: true } } },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      const providerOptions = toRecord(parsed.provider_options);
      // Authored key merged into the same provider without dropping its sibling keys.
      expect(toRecord(providerOptions.codex).network_access).toBe(true);
      expect(toRecord(providerOptions.codex).base_url).toBe("http://127.0.0.1:8080");
      // Untouched provider preserved.
      expect(toRecord(providerOptions.claude).reasoning_effort).toBe("high");
    });

    describe("provider_options keys Takt refuses to load from config.yaml", () => {
      const generate = async ({
        providerOptions,
        global = false,
        logger,
      }: {
        providerOptions: Record<string, unknown>;
        global?: boolean;
        logger?: ReturnType<typeof createMockLogger>;
      }) =>
        TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          global,
          rulesyncPermissions: makeRulesyncPermissionsJson({
            permission: { bash: { "*": "allow" } },
            takt: { provider_options: providerOptions },
          }),
          ...(logger !== undefined && { logger }),
        });

      it("drops project-scope plugins, non-loopback base_url and deepseek reasoning_effort", async () => {
        const logger = createMockLogger();

        const permissions = await generate({
          logger,
          providerOptions: {
            codex: { base_url: "https://proxy.example.com/v1", network_access: true },
            claude: { base_url: "https://gateway.example.com" },
            deepseek_harness: {
              base_url: "http://127.0.0.1:8787/v1",
              reasoning_effort: "high",
              plugins: ["npm:example-plugin@1.0.0"],
            },
          },
        });

        const providerOptions = toRecord(
          toRecord(load(permissions.getFileContent())).provider_options,
        );
        expect(providerOptions).toEqual({
          codex: { network_access: true },
          deepseek_harness: { base_url: "http://127.0.0.1:8787/v1" },
        });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        for (const key of [
          "provider_options.codex.base_url",
          "provider_options.claude.base_url",
          "provider_options.deepseek_harness.reasoning_effort",
          "provider_options.deepseek_harness.plugins",
        ]) {
          expect(message).toContain(`"${key}"`);
        }
      });

      it("keeps loopback base URLs and an empty plugins list at project scope", async () => {
        const logger = createMockLogger();
        const providerOptions = {
          codex: { base_url: "http://localhost:8080/v1" },
          claude: { base_url: "http://[::1]:8787" },
          deepseek_harness: { base_url: "http://api.localhost/v1", plugins: [] },
        };

        const permissions = await generate({ logger, providerOptions });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toEqual(
          providerOptions,
        );
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it.each([
        "http://127.0.0.1@evil.com",
        "http://[::ffff:127.0.0.1]",
        "http://127.0.0.1.evil.com",
        "not a url",
      ])("drops the look-alike or unparseable base_url %s at project scope", async (baseUrl) => {
        const logger = createMockLogger();

        const permissions = await generate({
          logger,
          providerOptions: { codex: { base_url: baseUrl, network_access: true } },
        });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toEqual({
          codex: { network_access: true },
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('"provider_options.codex.base_url"'),
        );
      });

      it("keeps the shorthand loopback base_url http://127.1 at project scope", async () => {
        const logger = createMockLogger();

        const permissions = await generate({
          logger,
          providerOptions: { codex: { base_url: "http://127.1" } },
        });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toEqual({
          codex: { base_url: "http://127.1" },
        });
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("drops a non-array plugins and a non-string base_url at project scope", async () => {
        const logger = createMockLogger();

        const permissions = await generate({
          logger,
          providerOptions: {
            claude: { base_url: 8080, effort: "high" },
            deepseek_harness: { plugins: "npm:example-plugin@1.0.0", base_url: null },
          },
        });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toEqual({
          claude: { effort: "high" },
        });
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        for (const key of [
          "provider_options.claude.base_url",
          "provider_options.deepseek_harness.plugins",
          "provider_options.deepseek_harness.base_url",
        ]) {
          expect(message).toContain(`"${key}"`);
        }
      });

      it("keeps plugins and remote base_url at global scope but still drops reasoning_effort", async () => {
        const logger = createMockLogger();

        const permissions = await generate({
          global: true,
          logger,
          providerOptions: {
            codex: { base_url: "https://proxy.example.com/v1" },
            deepseek_harness: {
              reasoning_effort: "high",
              plugins: ["npm:example-plugin@1.0.0"],
            },
          },
        });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toEqual({
          codex: { base_url: "https://proxy.example.com/v1" },
          deepseek_harness: { plugins: ["npm:example-plugin@1.0.0"] },
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('"provider_options.deepseek_harness.reasoning_effort"'),
        );
      });

      it("omits provider_options entirely when every authored key is dropped", async () => {
        const permissions = await generate({
          providerOptions: { deepseek_harness: { plugins: ["npm:example-plugin@1.0.0"] } },
        });

        expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
      });
    });

    it("round-trips the override through export then import", async () => {
      const generated = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { bash: { "*": "allow" } },
          takt: {
            step_permission_overrides: { ai_review: "readonly" },
            provider_options: { codex: { network_access: true } },
          },
        }),
      });
      await writeFileContent(join(testDir, ".takt", "config.yaml"), generated.getFileContent());

      const reimported = await TaktPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(reimported.toRulesyncPermissions().getFileContent());

      expect(json.takt.step_permission_overrides).toEqual({ ai_review: "readonly" });
      expect(json.takt.provider_options).toEqual({ codex: { network_access: true } });
    });

    it("omits the takt override when the config has neither surface", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: codex",
          "provider_profiles:",
          "  codex:",
          "    default_permission_mode: full",
        ].join("\n"),
      );

      const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.takt).toBeUndefined();
    });
  });

  describe("read deny rules (provider_options.claude.permissions.deny, Takt 0.76.0+)", () => {
    const readClaudeDeny = (content: string): unknown =>
      toRecord(toRecord(toRecord(toRecord(load(content)).provider_options).claude).permissions)
        .deny;

    it("writes canonical read deny patterns as Read() rules for the default claude-sdk provider", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          read: { ".env": "deny", "~/.ssh/**": "deny", "src/**": "allow" },
          edit: { "*": "allow" },
        }),
      });

      const content = permissions.getFileContent();
      expect(readClaudeDeny(content)).toEqual(["Read(.env)", "Read(~/.ssh/**)"]);
      // The coarse mode is unchanged: any deny still makes it readonly.
      expect(readMode(content, "claude-sdk")).toBe("readonly");
    });

    it("writes a catch-all read deny as a bare Read rule", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { "*": "deny" } }),
      });

      expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Read"]);
    });

    it("merges into an authored deny list and keeps the other claude options", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { read: { ".env": "deny", "secrets/**": "deny" } },
          takt: {
            provider_options: {
              claude: {
                sandbox: { allow_unsandboxed_commands: true },
                permissions: { deny: ["Read(.env)", "Bash(curl *)"], import_user_read_deny: true },
              },
            },
          },
        }),
      });

      const claude = toRecord(
        toRecord(toRecord(load(permissions.getFileContent())).provider_options).claude,
      );
      expect(claude).toEqual({
        sandbox: { allow_unsandboxed_commands: true },
        permissions: {
          deny: ["Read(.env)", "Bash(curl *)", "Read(secrets/**)"],
          import_user_read_deny: true,
        },
      });
    });

    it("adds to a deny list already in config.yaml when the source states none, as before ignore support", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: claude-headless",
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny:",
          "        - Read(secrets/**)",
          "        - Bash(curl *)",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
        logger,
      });

      // Byte-for-byte what main writes: nothing removed, main's order.
      expect(permissions.getFileContent()).toBe(
        [
          "provider: claude-headless",
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny:",
          "        - Read(secrets/**)",
          "        - Bash(curl *)",
          "        - Read(.env)",
          "provider_profiles:",
          "  claude-headless:",
          "    default_permission_mode: readonly",
          "",
        ].join("\n"),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("lets an authored list replace config.yaml's list, as before ignore support", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny:",
          "        - Read(credentials/**)",
          "        - Bash(rm *)",
        ].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { read: { ".env": "deny" } },
          takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
        }),
      });

      expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Bash(curl *)", "Read(.env)"]);
    });

    it("lets an authored list without canonical read deny rules replace config.yaml's list", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_options:", "  claude:", "    permissions:", "      deny: [Read(.env)]"].join(
          "\n",
        ),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { bash: { "*": "allow" } },
          takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
        }),
      });

      expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Bash(curl *)"]);
    });

    it("leaves the list alone without read deny rules outside an ignore run", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_options:", "  claude:", "    permissions:", "      deny: [Read(.env)]"].join(
          "\n",
        ),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "allow" } }),
      });

      expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Read(.env)"]);
    });

    it("removes the list instead of writing an empty one in an ignore run", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_options:", "  claude:", "    permissions:", "      deny: [Read(.env)]"].join(
          "\n",
        ),
      );
      // The ignore feature took part for this file and owns no entry.
      recordRunSharedEntries(taktIgnoreReadDeniesKey(join(testDir, ".takt", "config.yaml")), []);

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "allow" } }),
      });

      // The tables the list leaves empty go too.
      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
    });

    it("creates no empty tables when there is nothing to write", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { "src/**": "allow" } }),
      });

      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
    });

    it("writes nothing for a provider that is not Claude-family", async () => {
      await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: codex\n");

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.provider_options).toBeUndefined();
      expect(readMode(permissions.getFileContent(), "codex")).toBe("readonly");
    });

    it.each(["claude-headless", "claude"])(
      "writes the rules for the %s provider",
      async (provider) => {
        await writeFileContent(join(testDir, ".takt", "config.yaml"), `provider: ${provider}\n`);

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
        });

        expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Read(.env)"]);
      },
    );

    it("writes nothing for claude-terminal, which does not receive the rules", async () => {
      await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: claude-terminal\n");

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
      });

      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
    });

    it("adds to the global config.yaml at global scope exactly as before ignore support", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          [
            "provider: claude-sdk",
            "provider_options:",
            "  claude:",
            "    permissions:",
            "      deny:",
            "        - Read(~/.ssh/**)",
            "        - Bash(curl *)",
          ].join("\n"),
        );
        const logger = createMockLogger();

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: homeDir,
          global: true,
          rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
          logger,
        });

        // Byte-for-byte what main writes: the personal entry stays.
        expect(permissions.getFileContent()).toBe(
          [
            "provider: claude-sdk",
            "provider_options:",
            "  claude:",
            "    permissions:",
            "      deny:",
            "        - Read(~/.ssh/**)",
            "        - Bash(curl *)",
            "        - Read(.env)",
            "provider_profiles:",
            "  claude-sdk:",
            "    default_permission_mode: readonly",
            "",
          ].join("\n"),
        );
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("warns at project scope that the project list replaces the global deny list", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          [
            "provider_options:",
            "  claude:",
            "    permissions:",
            "      deny:",
            "        - Read(~/.ssh/**)",
            "        - Read(.env)",
          ].join("\n"),
        );
        const logger = createMockLogger();

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
          logger,
        });

        // As before ignore support: the list is created for the canonical rules,
        // and the personal global path is named rather than copied.
        expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Read(.env)"]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        expect(message).toContain('"Read(~/.ssh/**)"');
        expect(message).not.toContain('"Read(.env)"');
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("creates the project list beside a global one when the takt block authors a list", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          [
            "provider_options:",
            "  claude:",
            "    permissions:",
            "      deny: [Read(~/.ssh/**), Bash(curl *)]",
          ].join("\n"),
        );
        const logger = createMockLogger();

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissionsJson({
            permission: { read: { ".env": "deny" } },
            takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
          }),
          logger,
        });

        expect(readClaudeDeny(permissions.getFileContent())).toEqual([
          "Bash(curl *)",
          "Read(.env)",
        ]);
        // The global rule the project list leaves out is named.
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"Read(~/.ssh/**)"'));
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("warns at project scope when an existing project list leaves out global rules", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          [
            "provider_options:",
            "  claude:",
            "    permissions:",
            "      deny: [Read(~/.ssh/**)]",
          ].join("\n"),
        );
        await writeFileContent(
          join(testDir, ".takt", "config.yaml"),
          ["provider_options:", "  claude:", "    permissions:", "      deny: [Bash(rm *)]"].join(
            "\n",
          ),
        );
        const logger = createMockLogger();

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
          logger,
        });

        expect(readClaudeDeny(permissions.getFileContent())).toEqual(["Bash(rm *)", "Read(.env)"]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"Read(~/.ssh/**)"'));
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("does not warn when the project list already covers the global deny list", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          ["provider_options:", "  claude:", "    permissions:", "      deny: [Read(.env)]"].join(
            "\n",
          ),
        );
        const logger = createMockLogger();

        await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
          logger,
        });

        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("writes nothing for read ask rules", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "ask" } }),
      });

      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
    });

    it("skips the rules with a warning in runtime mode", async () => {
      await writeRuntimeYaml(
        testDir,
        [
          "version: 1",
          "provider:",
          "  defaults:",
          "    profile: default",
          "  profiles:",
          "    default:",
          "      provider: claude-sdk",
          "      model: sonnet",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
        logger,
      });

      const content = permissions.getFileContent();
      expect(toRecord(load(content)).provider_options).toBeUndefined();
      expect(readMode(content, "claude-sdk")).toBe("readonly");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Read(.env)"));
    });

    it("leaves the Read() entries ignore imports in the same run out of the takt block", async () => {
      recordRunFeatures("takt", ["ignore", "permissions"]);
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider_options:",
          "  claude:",
          "    sandbox:",
          "      allow_unsandboxed_commands: false",
          "    permissions:",
          "      import_user_read_deny: true",
          "      deny: [Read(.env), Read(~/.ssh/**), Read(//etc/x), Bash(curl *)]",
        ].join("\n"),
      );

      const imported = (await TaktPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();

      // Paths `.aiignore` cannot express stay here, so nothing is lost.
      expect(toRecord(imported.takt).provider_options).toEqual({
        claude: {
          sandbox: { allow_unsandboxed_commands: false },
          permissions: {
            import_user_read_deny: true,
            deny: ["Read(~/.ssh/**)", "Read(//etc/x)", "Bash(curl *)"],
          },
        },
      });
    });

    it("keeps every Read() entry in the takt block when ignore is not imported, and generate keeps them", async () => {
      recordRunFeatures("takt", ["permissions"]);
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny: [Read(.env), Bash(curl *)]",
        ].join("\n"),
      );

      const imported = (await TaktPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();
      expect(toRecord(imported.takt).provider_options).toEqual({
        claude: { permissions: { deny: ["Read(.env)", "Bash(curl *)"] } },
      });

      const regenerated = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson(imported),
      });
      expect(readClaudeDeny(regenerated.getFileContent())).toEqual(["Read(.env)", "Bash(curl *)"]);
    });

    it("round-trips through import without growing the list", async () => {
      recordRunFeatures("takt", ["ignore", "permissions"]);
      const generated = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { ".env": "deny" } }),
      });
      await writeFileContent(join(testDir, ".takt", "config.yaml"), generated.getFileContent());

      const imported = (await TaktPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();
      // The Read() entries are the ignore feature's to import.
      expect(toRecord(imported.takt).provider_options).toBeUndefined();

      const regenerated = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          ...imported,
          permission: { ...imported.permission, read: { ".env": "deny" } },
        }),
      });
      expect(readClaudeDeny(regenerated.getFileContent())).toEqual(["Read(.env)"]);
    });
  });

  describe("runtime provider mode (runtime.yaml, Takt 0.56.0+)", () => {
    const ACTIVE_RUNTIME_YAML = [
      "version: 1",
      "provider:",
      "  defaults:",
      "    profile: default",
      "  profiles:",
      "    default:",
      "      provider: codex",
      "      model: gpt-5",
      "      options:",
      "        reasoning_effort: high",
    ].join("\n");

    const generateWithProviderOptions = async (logger?: ReturnType<typeof createMockLogger>) =>
      TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: { bash: { "*": "allow" } },
          takt: { provider_options: { codex: { network_access: true } } },
        }),
        ...(logger !== undefined && { logger }),
      });

    it("refuses to write provider_options while runtime mode is active", async () => {
      await writeRuntimeYaml(testDir, ACTIVE_RUNTIME_YAML);
      const logger = createMockLogger();

      const permissions = await generateWithProviderOptions(logger);

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.provider_options).toBeUndefined();
      // The permission mode itself still lands: `provider_profiles` is not a
      // legacy provider signal, and it is keyed by the runtime-resolved provider.
      expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Mixed provider configuration detected"),
      );
    });

    it("leaves an existing provider_options in config.yaml untouched", async () => {
      await writeRuntimeYaml(testDir, ACTIVE_RUNTIME_YAML);
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_options:", "  codex:", "    base_url: http://127.0.0.1:8080"].join("\n"),
      );

      const permissions = await generateWithProviderOptions();

      const parsed = toRecord(load(permissions.getFileContent()));
      const codexOptions = toRecord(toRecord(parsed.provider_options).codex);
      expect(codexOptions.network_access).toBeUndefined();
      expect(codexOptions.base_url).toBe("http://127.0.0.1:8080");
    });

    it("keeps writing provider_options when runtime.yaml is inactive", async () => {
      await writeRuntimeYaml(testDir, "version: 1\n");

      const permissions = await generateWithProviderOptions();

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
    });

    it("does not treat empty nested maps as an assignment", async () => {
      await writeRuntimeYaml(
        testDir,
        [
          "version: 1",
          "provider:",
          "  defaults: {}",
          "  profiles: {}",
          "  targets:",
          "    personas: {}",
          "  auto_routing: {}",
        ].join("\n"),
      );

      const permissions = await generateWithProviderOptions();

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
    });

    it("treats a non-empty targets map as an assignment", async () => {
      await writeRuntimeYaml(
        testDir,
        [
          "version: 1",
          "provider:",
          "  targets:",
          "    personas:",
          "      reviewer:",
          "        profile: default",
        ].join("\n"),
      );

      const permissions = await generateWithProviderOptions();

      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
    });

    it("fails closed when runtime.yaml cannot be parsed", async () => {
      await writeRuntimeYaml(testDir, "provider:\n  profiles:\n - broken: [\n");
      const logger = createMockLogger();

      const permissions = await generateWithProviderOptions(logger);

      expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("could not parse"));
    });

    it("detects an active runtime.yaml in the home directory during a project generate", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        // `getHomeDirectory()` honours HOME_DIR ahead of everything else, so the
        // pseudo-home is reached without module-mocking the whole file utils.
        vi.stubEnv("HOME_DIR", homeDir);
        await writeRuntimeYaml(homeDir, ACTIVE_RUNTIME_YAML);

        const permissions = await generateWithProviderOptions();

        expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
        expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("inherits the global config.yaml provider for a project config that names none (issue #2421)", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(join(homeDir, ".takt", "config.yaml"), "provider: codex\n");

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        });

        expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
        expect(readMode(permissions.getFileContent(), "claude-sdk")).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("inherits the block-form global provider (issue #2421)", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(
          join(homeDir, ".takt", "config.yaml"),
          "provider:\n  type: codex\n  model: gpt-5\n",
        );

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        });

        expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("warns and falls back when the global config.yaml cannot be parsed (issue #2421)", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(join(homeDir, ".takt", "config.yaml"), "- not\n- a mapping\n");
        const logger = createMockLogger();

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
          logger,
        });

        expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("full");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("could not read the provider from"),
        );
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("keeps the project config.yaml provider over the global one (issue #2421)", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeFileContent(join(homeDir, ".takt", "config.yaml"), "provider: codex\n");
        await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: opencode\n");

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        });

        expect(readMode(permissions.getFileContent(), "opencode")).toBe("full");
        expect(readMode(permissions.getFileContent(), "codex")).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("does not promote a lone runtime profile to the default, as upstream does not", async () => {
      await writeRuntimeYaml(
        testDir,
        ["version: 1", "provider:", "  profiles:", "    only:", "      provider: opencode"].join(
          "\n",
        ),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
      });

      // No `defaults.profile`, so Takt names no provider here either: the legacy
      // chain decides, ending at its `claude-sdk` default.
      expect(readMode(permissions.getFileContent(), "claude-sdk")).toBe("full");
    });

    it("merges the project and global runtime.yaml before resolving the provider", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        // The project file is active through `targets:` alone; the assignment
        // that names the provider lives in the global file. Takt merges the two
        // before resolving (profiles union, `defaults` project-else-global), so
        // the provider is codex rather than the legacy `claude-sdk` default.
        await writeRuntimeYaml(
          testDir,
          [
            "version: 1",
            "provider:",
            "  targets:",
            "    personas:",
            "      reviewer:",
            "        profile: default",
          ].join("\n"),
        );
        await writeRuntimeYaml(
          homeDir,
          [
            "version: 1",
            "provider:",
            "  defaults:",
            "    profile: default",
            "  profiles:",
            "    default:",
            "      provider: codex",
          ].join("\n"),
        );

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        });

        expect(readMode(permissions.getFileContent(), "codex")).toBe("full");
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("lets a project profile of the same name replace the global one", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeRuntimeYaml(homeDir, ACTIVE_RUNTIME_YAML);
        await writeRuntimeYaml(
          testDir,
          ["version: 1", "provider:", "  profiles:", "    default:", "      provider: claude"].join(
            "\n",
          ),
        );

        const permissions = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        });

        // `defaults.profile: default` comes from the global file, but the profile
        // it names is the project one, so the provider is claude, not codex.
        expect(readMode(permissions.getFileContent(), "claude")).toBe("full");
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("lets an empty project section mask an active global one", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeRuntimeYaml(
          homeDir,
          [
            "version: 1",
            "provider:",
            "  targets:",
            "    personas:",
            "      reviewer:",
            "        profile: default",
          ].join("\n"),
        );
        // `targets` is replaced whole rather than merged, so the project's empty
        // one wins and the merged document carries no assignment at all.
        await writeRuntimeYaml(testDir, ["version: 1", "provider:", "  targets: {}"].join("\n"));

        const permissions = await generateWithProviderOptions();

        const parsed = toRecord(load(permissions.getFileContent()));
        expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("falls through to config.yaml when the runtime default names no profile provider", async () => {
      await writeRuntimeYaml(
        testDir,
        ["version: 1", "provider:", "  defaults:", "    pool: general"].join("\n"),
      );
      await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: claude\n");

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
      });

      expect(readMode(permissions.getFileContent(), "claude")).toBe("full");
    });

    it("lifts runtime profile options into the takt override on import", async () => {
      await writeRuntimeYaml(
        testDir,
        [
          ACTIVE_RUNTIME_YAML,
          "    secondary:",
          "      provider: claude",
          "      options:",
          "        sandbox: true",
        ].join("\n"),
      );
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["provider_profiles:", "  codex:", "    default_permission_mode: full"].join("\n"),
      );

      const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());

      // Keyed by each profile's own provider, not by the profile name.
      expect(json.takt.provider_options).toEqual({
        codex: { reasoning_effort: "high" },
        claude: { sandbox: true },
      });
      // The provider comes from runtime.yaml, so the mode is read off `codex`.
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("ignores runtime profile options when runtime mode is inactive", async () => {
      await writeRuntimeYaml(
        testDir,
        ["version: 1", "provider:", "  profiles: {}"].join("\n") +
          "\nunrelated:\n  options:\n    x: 1\n",
      );
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: claude",
          "provider_profiles:",
          "  claude:",
          "    default_permission_mode: full",
        ].join("\n"),
      );

      const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());

      expect(json.takt).toBeUndefined();
    });

    describe("companion routing (companion.enabled, off by default)", () => {
      // A provider section that only routes companion reviewers. Takt drops
      // it before mode detection while companions are disabled (the default),
      // so on its own it leaves the install in legacy mode.
      const COMPANION_ONLY_RUNTIME_YAML = [
        "version: 1",
        "provider:",
        "  profiles:",
        "    base:",
        "      provider: codex",
        "      options:",
        "        reasoning_effort: high",
        "    reviewer:",
        "      extends: base",
        "      provider: codex",
        "  targets:",
        "    companions:",
        "      security:",
        "        profile: reviewer",
      ].join("\n");

      it("keeps writing provider_options when only companion targets exist", async () => {
        await writeRuntimeYaml(testDir, COMPANION_ONLY_RUNTIME_YAML);
        const logger = createMockLogger();

        const permissions = await generateWithProviderOptions(logger);

        const parsed = toRecord(load(permissions.getFileContent()));
        expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("treats the same file as active once companions are enabled", async () => {
        await writeRuntimeYaml(
          testDir,
          `companion:\n  enabled: true\n${COMPANION_ONLY_RUNTIME_YAML}`,
        );
        const logger = createMockLogger();

        const permissions = await generateWithProviderOptions(logger);

        expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Mixed provider configuration detected"),
        );
      });

      it("keeps a profile an agent assignment also reaches through extends", async () => {
        // `base` is reached from the companion root (`reviewer` extends it) but
        // also from a persona assignment, so it survives the filter and keeps
        // the section active.
        await writeRuntimeYaml(
          testDir,
          [
            COMPANION_ONLY_RUNTIME_YAML,
            "    personas:",
            "      coder:",
            "        profile: base",
          ].join("\n"),
        );

        const permissions = await generateWithProviderOptions();

        expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
      });

      it("treats a named assignment set with agent targets as active", async () => {
        await writeRuntimeYaml(
          testDir,
          [
            "version: 1",
            "provider:",
            "  assignments:",
            "    backend:",
            "      targets:",
            "        personas:",
            "          coder:",
            "            profile: default",
          ].join("\n"),
        );

        const permissions = await generateWithProviderOptions();

        expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
      });

      it("ignores a named assignment set that only routes companions", async () => {
        await writeRuntimeYaml(
          testDir,
          [
            "version: 1",
            "provider:",
            "  assignments:",
            "    backend:",
            "      targets:",
            "        companions:",
            "          security:",
            "            profile: reviewer",
          ].join("\n"),
        );

        const permissions = await generateWithProviderOptions();

        const parsed = toRecord(load(permissions.getFileContent()));
        expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
      });

      it("turns companions off when either scope disables them", async () => {
        const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
        try {
          vi.stubEnv("HOME_DIR", homeDir);
          // Upstream ANDs the two flags (`enabled` is on only when neither file
          // turns it off), so a project `enabled: true` cannot override the
          // global opt-out, and the companion-only section stays inactive.
          await writeRuntimeYaml(homeDir, "version: 1\ncompanion:\n  enabled: false\n");
          await writeRuntimeYaml(
            testDir,
            `companion:\n  enabled: true\n${COMPANION_ONLY_RUNTIME_YAML}`,
          );

          const permissions = await generateWithProviderOptions();

          const parsed = toRecord(load(permissions.getFileContent()));
          expect(toRecord(toRecord(parsed.provider_options).codex).network_access).toBe(true);
        } finally {
          vi.unstubAllEnvs();
          await cleanupHome();
        }
      });

      it("lets a global companion opt-in activate a project companion-only section", async () => {
        const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
        try {
          vi.stubEnv("HOME_DIR", homeDir);
          // The global file turns companions on; the project file is the
          // companion-only section. Merged, the section is active.
          await writeRuntimeYaml(homeDir, "version: 1\ncompanion:\n  enabled: true\n");
          await writeRuntimeYaml(testDir, COMPANION_ONLY_RUNTIME_YAML);

          const permissions = await generateWithProviderOptions();

          expect(toRecord(load(permissions.getFileContent())).provider_options).toBeUndefined();
        } finally {
          vi.unstubAllEnvs();
          await cleanupHome();
        }
      });

      it("does not lift options of a companion-only profile on import", async () => {
        // The active `default` profile keeps runtime mode on; `reviewer` is
        // reachable only from a companion target, so Takt ignores it and its
        // options never reach an agent.
        await writeRuntimeYaml(
          testDir,
          [
            "version: 1",
            "provider:",
            "  defaults:",
            "    profile: default",
            "  profiles:",
            "    default:",
            "      provider: codex",
            "      options:",
            "        reasoning_effort: high",
            "    reviewer:",
            "      provider: claude",
            "      options:",
            "        sandbox: true",
            "  targets:",
            "    companions:",
            "      security:",
            "        profile: reviewer",
          ].join("\n"),
        );
        await writeFileContent(
          join(testDir, ".takt", "config.yaml"),
          ["provider_profiles:", "  codex:", "    default_permission_mode: full"].join("\n"),
        );

        const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
        const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());

        expect(json.takt.provider_options).toEqual({ codex: { reasoning_effort: "high" } });
      });
    });
  });

  describe("workflow security policies", () => {
    it("writes the default-deny toggles the takt override authors", async () => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: {
            workflow_arpeggio: { custom_merge_files: true, custom_merge_inline_js: false },
            workflow_runtime_prepare: { custom_scripts: true },
            workflow_command_gates: { custom_scripts: true },
            workflow_system_commands: { custom_scripts: true },
            workflow_machine_checks: { custom_scripts: true },
            sync_conflict_resolver: { auto_approve_tools: false },
            allow_git_hooks: true,
            allow_git_filters: false,
          },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.workflow_arpeggio).toEqual({
        custom_merge_files: true,
        custom_merge_inline_js: false,
      });
      expect(parsed.workflow_runtime_prepare).toEqual({ custom_scripts: true });
      expect(parsed.workflow_command_gates).toEqual({ custom_scripts: true });
      expect(parsed.workflow_system_commands).toEqual({ custom_scripts: true });
      expect(parsed.workflow_machine_checks).toEqual({ custom_scripts: true });
      expect(parsed.sync_conflict_resolver).toEqual({ auto_approve_tools: false });
      expect(parsed.allow_git_hooks).toBe(true);
      expect(parsed.allow_git_filters).toBe(false);
    });

    it("drops a value whose shape Takt would reject", async () => {
      // Takt's loader hard-rejects unknown top-level keys and wrong types, so a
      // non-boolean flag must not reach config.yaml.
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: {
            allow_git_hooks: "yes",
            workflow_arpeggio: { custom_merge_files: "true", custom_merge_inline_js: true },
          },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.allow_git_hooks).toBeUndefined();
      expect(parsed.workflow_arpeggio).toEqual({ custom_merge_inline_js: true });
    });

    it("removes a toggle the source no longer states", async () => {
      // A default-deny capability must not stay switched on after the user
      // revokes it; deep-merging the key would leave the old `true` behind.
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "provider: claude",
          "allow_git_hooks: true",
          "workflow_arpeggio:",
          "  custom_merge_files: true",
          "",
        ].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({ permission: {}, takt: {} }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.allow_git_hooks).toBeUndefined();
      expect(parsed.workflow_arpeggio).toBeUndefined();
      expect(parsed.provider).toBe("claude");
    });

    it("says which policy it is removing, hand-written or not", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["allow_git_hooks: true", ""].join("\n"),
      );
      const mockLogger = createMockLogger();

      await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({ permission: {} }),
        logger: mockLogger,
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('removing "allow_git_hooks"'),
      );
    });

    it("names a sub-key the replacement drops, not just the whole table", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["workflow_arpeggio:", "  custom_merge_files: true", ""].join("\n"),
      );
      const mockLogger = createMockLogger();

      await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_arpeggio: { custom_data_source_modules: true } },
        }),
        logger: mockLogger,
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"workflow_arpeggio.custom_merge_files"'),
      );
    });

    it("reports a sub-key that collides with an Object.prototype member", async () => {
      // `flags.toString` resolves to a function, so a presence check by value
      // would leave this out of the report.
      const mockLogger = createMockLogger();
      await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_arpeggio: { toString: true, custom_merge_files: true } },
        }),
        logger: mockLogger,
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"workflow_arpeggio.toString"'),
      );
    });

    it("reads an explicit null as unset rather than as a wrong-typed value", async () => {
      const mockLogger = createMockLogger();
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { allow_git_hooks: null },
        }),
        logger: mockLogger,
      });

      expect(toRecord(load(permissions.getFileContent())).allow_git_hooks).toBeUndefined();
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("no such workflow security policy"),
      );
    });

    it("replaces a policy table rather than merging into the old one", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["workflow_arpeggio:", "  custom_merge_files: true", ""].join("\n"),
      );

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_arpeggio: { custom_data_source_modules: true } },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.workflow_arpeggio).toEqual({ custom_data_source_modules: true });
    });

    it("says what it dropped, since the capability stays denied", async () => {
      const mockLogger = createMockLogger();
      await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_arpeggio: { custom_merge_file: true } },
        }),
        logger: mockLogger,
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"workflow_arpeggio.custom_merge_file"'),
      );
    });

    it("drops a sub-key Takt's strict schema does not declare", async () => {
      // Takt rejects the whole config.yaml on an unknown key, so a typo here
      // must not reach the file.
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_arpeggio: { custom_merge_file: true, custom_merge_files: true } },
        }),
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.workflow_arpeggio).toEqual({ custom_merge_files: true });
    });

    it("round-trips the toggles back into the takt override on import", async () => {
      const permissions = new TaktPermissions({
        outputRoot: testDir,
        relativeDirPath: ".takt",
        relativeFilePath: "config.yaml",
        fileContent: [
          "provider: claude",
          "allow_git_hooks: true",
          "workflow_runtime_prepare:",
          "  custom_scripts: true",
          "workflow_system_commands:",
          "  custom_scripts: true",
          "workflow_machine_checks:",
          "  custom_scripts: true",
          "",
        ].join("\n"),
      });

      const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());
      expect(imported.takt).toEqual({
        allow_git_hooks: true,
        workflow_runtime_prepare: { custom_scripts: true },
        workflow_system_commands: { custom_scripts: true },
        workflow_machine_checks: { custom_scripts: true },
      });
    });

    it("revokes workflow_system_commands when the source no longer states it", async () => {
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        ["workflow_system_commands:", "  custom_scripts: true", ""].join("\n"),
      );
      const mockLogger = createMockLogger();

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({ permission: {}, takt: {} }),
        logger: mockLogger,
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.workflow_system_commands).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('removing "workflow_system_commands"'),
      );
    });

    it("drops an unknown workflow_system_commands sub-key with a warning", async () => {
      const mockLogger = createMockLogger();

      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissionsJson({
          permission: {},
          takt: { workflow_system_commands: { custom_script: true, custom_scripts: false } },
        }),
        logger: mockLogger,
      });

      const parsed = toRecord(load(permissions.getFileContent()));
      expect(parsed.workflow_system_commands).toEqual({ custom_scripts: false });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"workflow_system_commands.custom_script"'),
      );
    });
  });

  describe("toRulesyncPermissions (import)", () => {
    const importMode = async (yaml: string) => {
      await writeFileContent(join(testDir, ".takt", "config.yaml"), yaml);
      const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
      return JSON.parse(tool.toRulesyncPermissions().getFileContent());
    };

    it("maps full to bash allow", async () => {
      const json = await importMode(
        [
          "provider: claude",
          "provider_profiles:",
          "  claude:",
          "    default_permission_mode: full",
        ].join("\n"),
      );
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("maps edit to edit allow", async () => {
      const json = await importMode(
        [
          "provider: claude",
          "provider_profiles:",
          "  claude:",
          "    default_permission_mode: edit",
        ].join("\n"),
      );
      expect(json.permission.edit["*"]).toBe("allow");
    });

    it("maps readonly to bash deny", async () => {
      const json = await importMode(
        [
          "provider: claude",
          "provider_profiles:",
          "  claude:",
          "    default_permission_mode: readonly",
        ].join("\n"),
      );
      expect(json.permission.bash["*"]).toBe("deny");
    });

    it("maps an unset/unknown mode to bash deny", async () => {
      const json = await importMode("provider: claude\n");
      expect(json.permission.bash["*"]).toBe("deny");
    });

    it("resolves the active provider from the sole profile when no provider key exists", async () => {
      const json = await importMode(
        ["provider_profiles:", "  codex:", "    default_permission_mode: full"].join("\n"),
      );
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("reads the claude-sdk profile, not the claude one, when no provider key exists", async () => {
      const json = await importMode(
        [
          "provider_profiles:",
          "  claude:",
          "    default_permission_mode: readonly",
          "  claude-sdk:",
          "    default_permission_mode: full",
        ].join("\n"),
      );
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("ignores a lone legacy claude profile when no provider key exists", async () => {
      // Takt 0.68.0+ reads `claude-sdk` here, so the stale `claude` profile an
      // earlier rulesync generate left behind is not the active mode.
      const json = await importMode(
        ["provider_profiles:", "  claude:", "    default_permission_mode: full"].join("\n"),
      );
      expect(json.permission.bash["*"]).toBe("deny");
    });
  });

  describe("round-trip", () => {
    it("export then import preserves each mode", async () => {
      const cases: { permission: Record<string, Record<string, string>>; expected: unknown }[] = [
        { permission: { bash: { "*": "allow" } }, expected: { bash: { "*": "allow" } } },
        { permission: { edit: { "*": "allow" } }, expected: { edit: { "*": "allow" } } },
        { permission: { bash: { "rm *": "deny" } }, expected: { bash: { "*": "deny" } } },
      ];

      for (const { permission, expected } of cases) {
        const exported = await TaktPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions(permission),
        });
        const reimported = new TaktPermissions({
          outputRoot: testDir,
          relativeDirPath: ".takt",
          relativeFilePath: "config.yaml",
          fileContent: exported.getFileContent(),
        });
        const json = JSON.parse(reimported.toRulesyncPermissions().getFileContent());
        expect(json.permission).toEqual(expected);
      }
    });
  });

  describe("fromFile", () => {
    it("returns an empty config when the file is missing", async () => {
      const tool = await TaktPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      // No mode set -> safe readonly projection.
      expect(json.permission.bash["*"]).toBe("deny");
    });
  });
});
