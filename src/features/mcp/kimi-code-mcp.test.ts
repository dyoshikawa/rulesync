import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { KimiCodeMcp, KimiCodeMcpConfigToml, toKimiCodeServers } from "./kimi-code-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const CONFIG_PATH = [".kimi-code", "config.toml"] as const;

function rulesyncMcp(json: Record<string, unknown>): RulesyncMcp {
  return new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify(json),
  });
}

describe("KimiCodeMcp global config defaults", () => {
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

  describe("getAuxiliaryFiles", () => {
    it("should emit the config file when a timeout default is authored", async () => {
      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {},
          "kimi-code": { startupTimeoutMs: 45000, toolTimeoutMs: 90000 },
        }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).toContain("startup_timeout_ms = 45000");
      expect(files[0]!.getFileContent()).toContain("tool_timeout_ms = 90000");
    });

    it("should emit default_deferred when defaultDeferred is authored", async () => {
      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({ mcpServers: {}, "kimi-code": { defaultDeferred: false } }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).toContain("default_deferred = false");
      expect(files[0]!.getFileContent()).not.toContain("timeout_ms");
    });

    it("should emit the reconnect delays when they are authored", async () => {
      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {},
          "kimi-code": { reconnectInitialDelayMs: 2000, reconnectMaxDelayMs: 60000 },
        }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).toContain("reconnect_initial_delay_ms = 2000");
      expect(files[0]!.getFileContent()).toContain("reconnect_max_delay_ms = 60000");
      expect(files[0]!.getFileContent()).not.toContain("timeout_ms");
    });

    it("should emit startup_wait_ms when startupWaitMs is authored", async () => {
      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({ mcpServers: {}, "kimi-code": { startupWaitMs: 0 } }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).toContain("startup_wait_ms = 0");
      expect(files[0]!.getFileContent()).not.toContain("timeout_ms");
    });

    it.each([
      { name: "a negative", value: -1 },
      { name: "a fractional", value: 1.5 },
      { name: "an out-of-range", value: 2147483648 },
    ])("should drop $name startupWaitMs with a warning", async ({ value }) => {
      const logger = createMockLogger();
      // Built directly so the guard is exercised even if schema validation is
      // bypassed.
      const mcp = rulesyncMcp({ mcpServers: {} });
      (mcp.getJson() as Record<string, unknown>)["kimi-code"] = {
        startupWaitMs: value,
        toolTimeoutMs: 90000,
      };

      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: mcp,
        logger,
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).not.toContain("startup_wait_ms");
      expect(logger.warn).toHaveBeenCalledWith(
        "Kimi Code MCP: dropping kimi-code.startupWaitMs because it is not an integer number of milliseconds from 0 to 2147483647.",
      );
    });

    it("should reject an out-of-range startupWaitMs in the rulesync schema", () => {
      expect(
        () =>
          new RulesyncMcp({
            outputRoot: ".",
            relativeDirPath: ".rulesync",
            relativeFilePath: "mcp.json",
            fileContent: JSON.stringify({
              mcpServers: {},
              "kimi-code": { startupWaitMs: 2147483648 },
            }),
            validate: true,
          }),
      ).toThrow();
    });

    it("should emit max_stdio_message_bytes when maxStdioMessageBytes is authored", async () => {
      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {},
          "kimi-code": { maxStdioMessageBytes: 67108864 },
        }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).toContain("max_stdio_message_bytes = 67108864");
      expect(files[0]!.getFileContent()).not.toContain("timeout_ms");
    });

    it.each([
      { name: "a zero", value: 0 },
      { name: "a fractional", value: 1.5 },
      { name: "an out-of-range", value: 536870889 },
      { name: "a string", value: "67108864" },
    ])("should drop $name maxStdioMessageBytes with a warning", async ({ value }) => {
      const logger = createMockLogger();
      // Built directly so the guard is exercised even if schema validation is
      // bypassed.
      const mcp = rulesyncMcp({ mcpServers: {} });
      (mcp.getJson() as Record<string, unknown>)["kimi-code"] = {
        maxStdioMessageBytes: value,
        toolTimeoutMs: 90000,
      };

      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: mcp,
        logger,
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).not.toContain("max_stdio_message_bytes");
      expect(logger.warn).toHaveBeenCalledWith(
        "Kimi Code MCP: dropping kimi-code.maxStdioMessageBytes because it is not an integer number of bytes from 1 to 536870888.",
      );
    });

    it.each([
      { name: "a zero", value: 0 },
      { name: "an out-of-range", value: 536870889 },
    ])("should reject $name maxStdioMessageBytes in the rulesync schema", ({ value }) => {
      expect(
        () =>
          new RulesyncMcp({
            outputRoot: ".",
            relativeDirPath: ".rulesync",
            relativeFilePath: "mcp.json",
            fileContent: JSON.stringify({
              mcpServers: {},
              "kimi-code": { maxStdioMessageBytes: value },
            }),
            validate: true,
          }),
      ).toThrow();
    });

    it.each([
      { name: "a negative", value: -1 },
      { name: "a fractional", value: 1.5 },
      { name: "a NaN", value: Number.NaN },
    ])("should drop $name reconnect delay with a warning", async ({ value }) => {
      const logger = createMockLogger();
      const block = { reconnectInitialDelayMs: value, reconnectMaxDelayMs: 60000 };
      // Built directly so the guard is exercised even if schema validation is
      // bypassed (NaN cannot even survive JSON.stringify).
      const mcp = rulesyncMcp({ mcpServers: {} });
      (mcp.getJson() as Record<string, unknown>)["kimi-code"] = block;

      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: mcp,
        logger,
      });

      expect(files).toHaveLength(1);
      expect(files[0]!.getFileContent()).not.toContain("reconnect_initial_delay_ms");
      expect(files[0]!.getFileContent()).toContain("reconnect_max_delay_ms = 60000");
      expect(logger.warn).toHaveBeenCalledWith(
        "Kimi Code MCP: dropping kimi-code.reconnectInitialDelayMs because it is not a non-negative integer number of milliseconds.",
      );
    });

    it("should emit nothing at project scope, where config.toml has no counterpart", async () => {
      expect(
        await KimiCodeMcp.getAuxiliaryFiles({
          outputRoot: testDir,
          global: false,
          rulesyncMcp: rulesyncMcp({
            mcpServers: {},
            "kimi-code": { startupTimeoutMs: 45000 },
          }),
        }),
      ).toEqual([]);
    });

    it.each([
      { name: "no kimi-code block", json: { mcpServers: {} } },
      { name: "a non-record kimi-code block", json: { mcpServers: {}, "kimi-code": "nope" } },
      { name: "no timeout keys", json: { mcpServers: {}, "kimi-code": { mcpServers: {} } } },
      {
        name: "non-numeric timeouts",
        json: { mcpServers: {}, "kimi-code": { startupTimeoutMs: "45000" } },
      },
      {
        name: "a non-boolean defaultDeferred",
        json: { mcpServers: {}, "kimi-code": { defaultDeferred: "true" } },
      },
      {
        name: "non-numeric reconnect delays",
        json: { mcpServers: {}, "kimi-code": { reconnectMaxDelayMs: "60000" } },
      },
      {
        name: "a non-numeric maxStdioMessageBytes",
        json: { mcpServers: {}, "kimi-code": { maxStdioMessageBytes: "67108864" } },
      },
    ])("should emit nothing for $name", async ({ json }) => {
      expect(
        await KimiCodeMcp.getAuxiliaryFiles({
          outputRoot: testDir,
          global: true,
          rulesyncMcp: rulesyncMcp(json),
        }),
      ).toEqual([]);
    });
  });

  describe("the emitted config file", () => {
    const emit = async ({
      defaults,
      outputRoot,
    }: {
      defaults: Record<string, number | boolean>;
      outputRoot: string;
    }) =>
      (
        await KimiCodeMcp.getAuxiliaryFiles({
          outputRoot,
          global: true,
          rulesyncMcp: rulesyncMcp({ mcpServers: {}, "kimi-code": defaults }),
        })
      )[0];

    it("should never be deletable, because three features and the user share the file", async () => {
      const file = await emit({ defaults: { startupTimeoutMs: 1000 }, outputRoot: testDir });

      expect(file).toBeInstanceOf(KimiCodeMcpConfigToml);
      expect(file!.isDeletable()).toBe(false);
      expect(file!.validate()).toEqual({ success: true, error: null });
    });

    it("should preserve the sibling timeout and unknown keys when only one is authored", async () => {
      // The gateway replaces an owned key wholesale and `mcp` is a table, so a
      // partial override must not delete anything else in the section.
      await writeFileContent(
        join(testDir, ...CONFIG_PATH),
        'my_unmanaged = "keep"\n\n[mcp]\nstartup_timeout_ms = 1000\ntool_timeout_ms = 2000\ndefault_deferred = true\nreconnect_max_delay_ms = 60000\nsome_future_key = "x"\n',
      );

      const file = await emit({ defaults: { startupTimeoutMs: 45000 }, outputRoot: testDir });

      expect(file!.getFileContent()).toContain("startup_timeout_ms = 45000");
      expect(file!.getFileContent()).toContain("tool_timeout_ms = 2000");
      expect(file!.getFileContent()).toContain("default_deferred = true");
      expect(file!.getFileContent()).toContain("reconnect_max_delay_ms = 60000");
      expect(file!.getFileContent()).toContain('some_future_key = "x"');
      expect(file!.getFileContent()).toContain('my_unmanaged = "keep"');
    });

    it("should preserve the hooks and permission sections of the shared file", async () => {
      await writeFileContent(
        join(testDir, ...CONFIG_PATH),
        [
          "[[hooks]]",
          'event = "SessionStart"',
          'command = "echo hi"',
          "",
          "[permission]",
          'rules = [{ decision = "deny", pattern = "Bash(rm *)", scope = "user" }]',
        ].join("\n"),
      );

      const file = await emit({ defaults: { toolTimeoutMs: 90000 }, outputRoot: testDir });

      expect(file!.getFileContent()).toContain('event = "SessionStart"');
      expect(file!.getFileContent()).toContain('pattern = "Bash(rm *)"');
      expect(file!.getFileContent()).toContain("tool_timeout_ms = 90000");
    });

    it("should skip only itself when the shared config is not valid TOML", async () => {
      // The servers in `mcp.json` have nothing to do with `config.toml`, so a
      // hand-broken config must not stop them being written.
      await writeFileContent(join(testDir, ...CONFIG_PATH), "this is not = = toml");
      const logger = createMockLogger();

      const files = await KimiCodeMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcp({ mcpServers: {}, "kimi-code": { startupTimeoutMs: 45000 } }),
        logger,
      });

      expect(files).toEqual([]);
      expect(
        logger.warn.mock.calls.some(([message]) => String(message).includes("not valid TOML")),
      ).toBe(true);
    });
  });

  describe("per-server fields", () => {
    it("should pass deferred through on generate and import", async () => {
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            github: { type: "http", url: "https://mcp.example.com/mcp", deferred: true },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers.github).toEqual({
        transport: "http",
        url: "https://mcp.example.com/mcp",
        deferred: true,
      });

      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: { transport: "http", url: "https://mcp.example.com/mcp", deferred: true },
          },
        }),
      );

      const imported = (await KimiCodeMcp.fromFile({ outputRoot: testDir })).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent()).mcpServers.github).toEqual({
        type: "http",
        url: "https://mcp.example.com/mcp",
        deferred: true,
      });
    });
  });

  describe("partial project overrides", () => {
    it("should write a server without connection fields as a partial override at project scope", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            // Canonical `enabled: false` is rulesync's own generation filter:
            // the server is not emitted at all, not even as an override.
            github: { enabled: false },
            slack: { disabled: true },
            linear: { deferred: false, enabledTools: ["search"], disabledTools: ["delete"] },
            fs: { command: "npx", args: ["fs"] },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
        slack: { enabled: false },
        linear: { deferred: false, enabledTools: ["search"], disabledTools: ["delete"] },
        fs: { transport: "stdio", command: "npx", args: ["fs"] },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should write canonical disabled: false as enabled: true", async () => {
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp({ mcpServers: { github: { disabled: false } } }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
        github: { enabled: true },
      });
    });

    it("should drop keys Kimi rejects on a partial override with a warning", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({
          mcpServers: { github: { disabled: true, env: { TOKEN: "x" }, toolTimeoutMs: 1000 } },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
        github: { enabled: false },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: dropping env, toolTimeoutMs from the partial override "github" because Kimi Code accepts only enabled, deferred, enabledTools, disabledTools on an entry without connection fields.',
      );
    });

    it("should skip an entry with neither connection fields nor override keys", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({ mcpServers: { github: { env: { TOKEN: "x" } } } }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: skipping "github" because it has neither connection fields nor override keys (enabled, deferred, enabledTools, disabledTools).',
      );
    });

    it("should still skip an incomplete server that names a transport", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({ mcpServers: { github: { type: "http", disabled: true } } }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: skipping "github" because its http configuration is incomplete.',
      );
    });

    it("should skip a server without connection fields at global scope with a warning", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        logger,
        rulesyncMcp: rulesyncMcp({ mcpServers: { github: { disabled: true } } }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: skipping "github" because it has no command or url; an entry without connection fields is only accepted as a partial override in a project-level mcp.json.',
      );
    });

    it("should ignore a canonical enabled on a partial override and derive enabled from disabled only", () => {
      const logger = createMockLogger();
      const converted = toKimiCodeServers({
        servers: {
          onlyFilter: { enabled: true },
          both: { enabled: true, disabled: true },
        },
        allowPartialOverrides: true,
        logger,
      });

      expect(converted).toEqual({ both: { enabled: false } });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping "onlyFilter" because it has neither connection fields'),
      );
    });

    it("should import a partial override into the kimi-code block and keep an explicit enabled: true", async () => {
      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: { enabled: false },
            slack: { enabled: true, deferred: false },
            linear: { disabledTools: ["delete"] },
            fs: { transport: "stdio", command: "npx", args: ["fs"] },
          },
        }),
      );

      const imported = (await KimiCodeMcp.fromFile({ outputRoot: testDir })).toRulesyncMcp();
      const importedJson = JSON.parse(imported.getFileContent());

      // Only Kimi reads a connection-less entry, so it stays out of the
      // shared map every other target generates from.
      expect(importedJson.mcpServers).toEqual({
        fs: { type: "stdio", command: "npx", args: ["fs"] },
      });
      expect(importedJson["kimi-code"]).toEqual({
        mcpServers: {
          github: { disabled: true },
          slack: { disabled: false, deferred: false },
          linear: { disabledTools: ["delete"] },
        },
      });

      const regenerated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported.forTarget({ toolTarget: "kimi-code" }),
      });

      expect(JSON.parse(regenerated.getFileContent()).mcpServers).toEqual({
        github: { enabled: false },
        slack: { enabled: true, deferred: false },
        linear: { disabledTools: ["delete"] },
        fs: { transport: "stdio", command: "npx", args: ["fs"] },
      });
    });

    it("should keep the imported partial overrides beside the global [mcp] defaults", async () => {
      await writeFileContent(join(testDir, ...CONFIG_PATH), "[mcp]\nstartup_wait_ms = 500\n");
      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({ mcpServers: { github: { enabled: false } } }),
      );

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: true })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toEqual({
        startupWaitMs: 500,
        mcpServers: { github: { disabled: true } },
      });
    });

    it("should write a partial override authored under kimi-code.mcpServers", async () => {
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {},
          "kimi-code": { mcpServers: { github: { disabled: true } } },
        }).forTarget({ toolTarget: "kimi-code" }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
        github: { enabled: false },
      });
    });
  });

  describe("stdio executor fields", () => {
    it("should pass executor and runtime_id through on generate and import", async () => {
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            sandboxed: {
              type: "stdio",
              command: "npx",
              args: ["-y", "server"],
              executor: "local",
              runtime_id: "runtime-1",
            },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers.sandboxed).toEqual({
        transport: "stdio",
        command: "npx",
        args: ["-y", "server"],
        executor: "local",
        runtime_id: "runtime-1",
      });

      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            sandboxed: {
              transport: "stdio",
              command: "npx",
              executor: "local",
              runtime_id: "runtime-1",
            },
          },
        }),
      );

      const imported = (await KimiCodeMcp.fromFile({ outputRoot: testDir })).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent()).mcpServers.sandboxed).toEqual({
        type: "stdio",
        command: "npx",
        executor: "local",
        runtime_id: "runtime-1",
      });
    });

    it("should drop an executor other than local with a warning on generate", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            sandboxed: {
              type: "stdio",
              command: "npx",
              executor: "kaos",
              runtime_id: "runtime-1",
            },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers.sandboxed).toEqual({
        transport: "stdio",
        command: "npx",
        runtime_id: "runtime-1",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: dropping executor "kaos" from "sandboxed" because Kimi Code 2.2.0 through 2.4.x accept only "local".',
      );
    });

    it("should drop an executor other than local with a warning on import", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            sandboxed: { transport: "stdio", command: "npx", executor: "kaos" },
          },
        }),
      );

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, logger })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent()).mcpServers.sandboxed).toEqual({
        type: "stdio",
        command: "npx",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: dropping executor "kaos" from "sandboxed" because Kimi Code 2.2.0 through 2.4.x accept only "local".',
      );
    });

    it("should pass environment_id through on generate and import", async () => {
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            "remote-fs": { type: "stdio", command: "npx", environment_id: "dev-box" },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers["remote-fs"]).toEqual({
        transport: "stdio",
        command: "npx",
        environment_id: "dev-box",
      });

      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "remote-fs": { command: "npx", environment_id: "dev-box" },
          },
        }),
      );

      const imported = (await KimiCodeMcp.fromFile({ outputRoot: testDir })).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent()).mcpServers["remote-fs"]).toEqual({
        command: "npx",
        environment_id: "dev-box",
      });
    });

    it("should drop an empty environment_id with a warning on generate", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            "remote-fs": { type: "stdio", command: "npx", environment_id: "" },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers["remote-fs"]).toEqual({
        transport: "stdio",
        command: "npx",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: dropping environment_id "" from "remote-fs" because Kimi Code requires a non-empty string.',
      );
    });

    it("should drop environment_id from a non-stdio server with a warning on generate and import", async () => {
      const logger = createMockLogger();
      const generated = await KimiCodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        logger,
        rulesyncMcp: rulesyncMcp({
          mcpServers: {
            linear: { url: "https://mcp.linear.app/mcp", environment_id: "dev-box" },
          },
        }),
      });

      expect(JSON.parse(generated.getFileContent()).mcpServers.linear).toEqual({
        transport: "http",
        url: "https://mcp.linear.app/mcp",
      });

      await writeFileContent(
        join(testDir, ".kimi-code", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            linear: { url: "https://mcp.linear.app/mcp", environment_id: "dev-box" },
          },
        }),
      );

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, logger })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent()).mcpServers.linear).toEqual({
        url: "https://mcp.linear.app/mcp",
      });
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        'Kimi Code MCP: dropping environment_id from "linear" because Kimi Code only accepts it on stdio servers.',
      );
    });
  });

  describe("fromFile", () => {
    it("should read the defaults back for the round trip", async () => {
      await writeFileContent(
        join(testDir, ...CONFIG_PATH),
        "[mcp]\nstartup_timeout_ms = 45000\nstartup_wait_ms = 500\ntool_timeout_ms = 90000\nmax_stdio_message_bytes = 67108864\ndefault_deferred = true\nreconnect_initial_delay_ms = 2000\nreconnect_max_delay_ms = 60000\n",
      );
      await writeFileContent(join(testDir, ".kimi-code", "mcp.json"), '{"mcpServers":{}}');

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: true })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toEqual({
        startupTimeoutMs: 45000,
        startupWaitMs: 500,
        toolTimeoutMs: 90000,
        maxStdioMessageBytes: 67108864,
        defaultDeferred: true,
        reconnectInitialDelayMs: 2000,
        reconnectMaxDelayMs: 60000,
      });
    });

    it.each([
      { name: "an absent config file", content: undefined },
      { name: "unparseable TOML", content: "this is not = = toml" },
      { name: "a non-table mcp key", content: 'mcp = "nope"\n' },
      { name: "a non-boolean default_deferred", content: '[mcp]\ndefault_deferred = "yes"\n' },
      {
        name: "a non-numeric reconnect delay",
        content: '[mcp]\nreconnect_initial_delay_ms = "5000"\n',
      },
      {
        name: "a negative startup_wait_ms",
        content: "[mcp]\nstartup_wait_ms = -1\n",
      },
    ])("should import without defaults for $name", async ({ content }) => {
      if (content !== undefined) {
        await writeFileContent(join(testDir, ...CONFIG_PATH), content);
      }
      await writeFileContent(join(testDir, ".kimi-code", "mcp.json"), '{"mcpServers":{}}');

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: true })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toBeUndefined();
    });

    it("should drop an invalid reconnect delay with a warning on import", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ...CONFIG_PATH),
        "[mcp]\nreconnect_initial_delay_ms = -1\nreconnect_max_delay_ms = 60000\n",
      );
      await writeFileContent(join(testDir, ".kimi-code", "mcp.json"), '{"mcpServers":{}}');

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: true, logger })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toEqual({
        reconnectMaxDelayMs: 60000,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        "Kimi Code MCP: dropping [mcp] reconnect_initial_delay_ms because it is not a non-negative integer number of milliseconds.",
      );
    });

    it("should drop an out-of-range max_stdio_message_bytes with a warning on import", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ...CONFIG_PATH),
        "[mcp]\nstartup_wait_ms = 3000\nmax_stdio_message_bytes = 0\n",
      );
      await writeFileContent(join(testDir, ".kimi-code", "mcp.json"), '{"mcpServers":{}}');

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: true, logger })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toEqual({ startupWaitMs: 3000 });
      expect(logger.warn).toHaveBeenCalledWith(
        "Kimi Code MCP: dropping [mcp] max_stdio_message_bytes because it is not an integer number of bytes from 1 to 536870888.",
      );
    });

    it("should not read the config file at project scope", async () => {
      await writeFileContent(join(testDir, ...CONFIG_PATH), "[mcp]\nstartup_timeout_ms = 45000\n");
      await writeFileContent(join(testDir, ".kimi-code", "mcp.json"), '{"mcpServers":{}}');

      const imported = (
        await KimiCodeMcp.fromFile({ outputRoot: testDir, global: false })
      ).toRulesyncMcp();

      expect(JSON.parse(imported.getFileContent())["kimi-code"]).toBeUndefined();
      // Sanity: the config file itself is untouched.
      expect(await readFileContent(join(testDir, ...CONFIG_PATH))).toContain("startup_timeout_ms");
    });
  });
});
