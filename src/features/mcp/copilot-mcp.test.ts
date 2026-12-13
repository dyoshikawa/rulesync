import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContent, writeFileContent } from "../../utils/file.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import { CopilotMcp } from "./copilot-mcp.js";
import { CopilotcliMcp } from "./copilotcli-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("CopilotMcp", () => {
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

  const projectRulesyncMcpOf = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  describe("project scope (.mcp.json)", () => {
    it("uses the workspace-root .mcp.json shared with claudecode", () => {
      expect(CopilotMcp.getSettablePaths()).toEqual({
        relativeDirPath: ".",
        relativeFilePath: ".mcp.json",
      });
    });

    it("is deletable at project scope", () => {
      const copilotMcp = CopilotMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: ".mcp.json",
      });
      expect(copilotMcp.isDeletable()).toBe(true);
    });

    it("writes the servers under mcpServers with canonical env var references as-is", async () => {
      const mcpServers = {
        local: {
          command: "node",
          args: ["server.js"],
          env: { API_KEY: "${API_KEY}", REGION: "${REGION:-us}" },
        },
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${TOKEN}" },
        },
      };

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: projectRulesyncMcpOf(mcpServers),
      });

      expect(copilotMcp.getFilePath()).toBe(join(testDir, ".mcp.json"));
      expect(copilotMcp.getJson()).toEqual({ mcpServers });
    });

    it("writes the same content as claudecode", async () => {
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ extra: true, mcpServers: { old: { command: "old" } } }),
      );
      const rulesyncMcp = projectRulesyncMcpOf({ fresh: { command: "node", args: ["a.js"] } });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const claudecodeMcp = await ClaudecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(copilotMcp.getFileContent()).toBe(claudecodeMcp.getFileContent());
      expect(copilotMcp.getJson()).toEqual({
        extra: true,
        mcpServers: { fresh: { command: "node", args: ["a.js"] } },
      });
    });

    it("refuses to overwrite a .mcp.json it could not parse", async () => {
      await writeFileContent(join(testDir, ".mcp.json"), "{ not json");

      await expect(
        CopilotMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: projectRulesyncMcpOf({ a: { command: "a" } }),
        }),
      ).rejects.toThrow(/Failed to parse GitHub Copilot MCP config at \.mcp\.json/);
    });

    it("refuses a .mcp.json whose root is not an object", async () => {
      await writeFileContent(join(testDir, ".mcp.json"), "[]");

      await expect(
        CopilotMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: projectRulesyncMcpOf({ a: { command: "a" } }),
        }),
      ).rejects.toThrow(/expected a JSON object at the root/);
    });

    it("warns about servers still declared in the deprecated .vscode/mcp.json and leaves it untouched", async () => {
      const legacyContent = [
        "// For more info, visit https://aka.ms/vscode-add-mcp",
        "{",
        '  "inputs": [{ "id": "api-key", "type": "promptString" }],',
        '  "servers": { "stale": { "command": "old" } }',
        "}",
      ].join("\n");
      await writeFileContent(join(testDir, ".vscode", "mcp.json"), legacyContent);
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: projectRulesyncMcpOf({ fresh: { command: "node" } }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"stale"'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("run twice"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(".vscode", "mcp.json")),
      );
      expect(await readFileContent(join(testDir, ".vscode", "mcp.json"))).toBe(legacyContent);
    });

    it("names the legacy servers that .mcp.json now defines too", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { fresh: { command: "old" }, stale: { command: "old" } } }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: projectRulesyncMcpOf({ fresh: { command: "node" } }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/so they would run twice: "fresh"\./),
      );
    });

    it("does not warn when the deprecated .vscode/mcp.json holds no servers", async () => {
      await writeFileContent(join(testDir, ".vscode", "mcp.json"), JSON.stringify({ inputs: [] }));
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: projectRulesyncMcpOf({ fresh: { command: "node" } }),
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("imports the servers from .mcp.json", async () => {
      const mcpServers = {
        filesystem: { command: "npx", args: ["-y", "server-filesystem"], env: { A: "${A}" } },
      };
      await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ mcpServers }));

      const copilotMcp = await CopilotMcp.fromFile({ outputRoot: testDir });

      expect(copilotMcp.getFilePath()).toBe(join(testDir, ".mcp.json"));
      expect(copilotMcp.toRulesyncMcp().getMcpServers()).toEqual(mcpServers);
    });

    it("prefers .mcp.json over the deprecated .vscode/mcp.json on import", async () => {
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { current: { command: "current" } } }),
      );
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { legacy: { command: "legacy" } } }),
      );
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromFile({ outputRoot: testDir, logger });

      expect(copilotMcp.toRulesyncMcp().getMcpServers()).toEqual({
        current: { command: "current" },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("falls back to the deprecated .vscode/mcp.json on import, mapping ${env:VAR} back", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        [
          "// scaffold comment",
          "{",
          '  "inputs": [],',
          '  "servers": {',
          '    "legacy": {',
          '      "command": "node",',
          '      "env": { "TOKEN": "${env:TOKEN}", "KEY": "${input:api-key}", "PORT": 8080 }',
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromFile({ outputRoot: testDir, logger });

      expect(copilotMcp.getFilePath()).toBe(join(testDir, ".vscode", "mcp.json"));
      expect(copilotMcp.toRulesyncMcp().getMcpServers()).toEqual({
        legacy: {
          command: "node",
          env: { TOKEN: "${TOKEN}", KEY: "${input:api-key}", PORT: 8080 },
        },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("deprecated"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/\$\{input:\.\.\.\} prompts.*"legacy"/),
      );
    });

    it("does not warn about ${input:} prompts when the legacy file has none", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { plain: { command: "node", env: { A: "${env:A}" } } } }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromFile({ outputRoot: testDir, logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("${input:"));
    });

    it("throws when neither .mcp.json nor .vscode/mcp.json exists on import", async () => {
      await expect(CopilotMcp.fromFile({ outputRoot: testDir })).rejects.toThrow();
    });

    it("round-trips fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const mcpServers = {
        a: { command: "node", args: ["a.js"], env: { X: "${X}" } },
        b: { type: "sse", url: "https://example.com/sse" },
      };
      await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ mcpServers }));

      const imported = await CopilotMcp.fromFile({ outputRoot: testDir });
      const regenerated = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported.toRulesyncMcp(),
      });

      expect(regenerated.getJson()).toEqual({ mcpServers });
    });
  });

  describe("global scope (~/.copilot/mcp-config.json)", () => {
    const rulesyncMcpOf = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });

    it("uses the portable user file shared with copilotcli", () => {
      expect(CopilotMcp.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
      });
      expect(CopilotMcp.getSettablePaths({ global: true })).toEqual(
        CopilotcliMcp.getSettablePaths({ global: true }),
      );
      expect(CopilotMcp.getSettablePaths()).toEqual({
        relativeDirPath: ".",
        relativeFilePath: ".mcp.json",
      });
    });

    it("writes the same mcpServers content as copilotcli, keeping ${VAR} and enabledTools", async () => {
      const mcpServers = {
        github: {
          command: "gh-mcp",
          env: { TOKEN: "${GH_TOKEN}", MODE: "${MODE:-ro}" },
          enabledTools: ["create_issue"],
        },
        remote: { url: "https://mcp.example.com/mcp" },
      };
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf(mcpServers),
        global: true,
        logger,
      });
      const copilotcliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf(mcpServers),
        global: true,
      });

      expect(copilotMcp.getFileContent()).toBe(copilotcliMcp.getFileContent());
      expect(JSON.parse(copilotMcp.getFileContent())).toEqual({
        mcpServers: {
          github: {
            type: "stdio",
            command: "gh-mcp",
            env: { TOKEN: "${GH_TOKEN}", MODE: "${MODE:-ro}" },
            tools: ["create_issue"],
          },
          remote: { type: "http", url: "https://mcp.example.com/mcp" },
        },
      });
      expect(copilotMcp.getRelativeDirPath()).toBe(".copilot");
      expect(copilotMcp.getRelativeFilePath()).toBe("mcp-config.json");
      // The portable file supports `${VAR:-default}`, so nothing to warn about.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps the other top-level keys of an existing mcp-config.json", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { old: { command: "old" } }, custom: { keep: true } }),
      );

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ fresh: { command: "fresh" } }),
        global: true,
      });

      expect(JSON.parse(copilotMcp.getFileContent())).toEqual({
        mcpServers: { fresh: { type: "stdio", command: "fresh" } },
        custom: { keep: true },
      });
    });

    it("warns about servers in the existing file that the canonical config does not declare", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: { handAdded: { command: "hand" }, kept: { command: "old" } },
        }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('the sources do not declare: "handAdded".'),
      );
    });

    it("keeps undeclared servers, without a warning, under preserveUnownedMcpServers", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: { handAdded: { command: "hand" }, kept: { command: "old" } },
        }),
      );
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
        preserveUnowned: true,
      });

      // The declared server wins over the file's copy; the undeclared one stays.
      expect(JSON.parse(copilotMcp.getFileContent()).mcpServers).toEqual({
        handAdded: { command: "hand" },
        kept: { type: "stdio", command: "new" },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("never keeps the file's copy of a declared server it skips under preserveUnownedMcpServers", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { off: { type: "stdio", command: "off" } } }),
      );
      // An unparsable settings file blocks the off switch, so the disabled
      // server is skipped; its runnable copy on disk must not survive.
      await writeFileContent(join(testDir, ".copilot", "settings.json"), "{ not json");

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
        global: true,
        logger: createMockLogger(),
        preserveUnowned: true,
      });

      expect(JSON.parse(copilotMcp.getFileContent()).mcpServers).toEqual({});
    });

    it("does not warn when every existing server is still declared", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { kept: { command: "old" } } }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("is never deletable at global scope", () => {
      const global = CopilotMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        global: true,
      });
      const project = CopilotMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
      });

      expect(global.isDeletable()).toBe(false);
      expect(project.isDeletable()).toBe(true);
    });

    it("switches a disabled server off through ~/.copilot/settings.json", async () => {
      const files = await CopilotMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]?.getRelativeDirPath()).toBe(".copilot");
      expect(files[0]?.getRelativeFilePath()).toBe("settings.json");
      expect(JSON.parse(files[0]!.getFileContent())).toEqual({ disabledMcpServers: ["off"] });
      expect(files[0]?.isDeletable()).toBe(false);
    });

    it("writes no auxiliary file at project scope", async () => {
      const files = await CopilotMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
      });

      expect(files).toEqual([]);
    });

    it("declares the settings file as an extra shared write path at global scope only", () => {
      expect(CopilotMcp.getExtraSharedWritePaths({ global: true })).toEqual([
        { relativeDirPath: ".copilot", relativeFilePath: "settings.json" },
      ]);
      expect(CopilotMcp.getExtraSharedWritePaths()).toEqual([]);
    });

    it("imports the file, overlaying the disabled toggle and mapping tools back", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: {
            github: { type: "stdio", command: "gh-mcp", tools: ["create_issue"] },
            off: { type: "stdio", command: "off" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: ["off"] }),
      );

      const copilotMcp = await CopilotMcp.fromFile({ outputRoot: testDir, global: true });
      const imported = JSON.parse(copilotMcp.toRulesyncMcp().getFileContent());

      expect(copilotMcp.getRelativeDirPath()).toBe(".copilot");
      expect(imported.mcpServers).toEqual({
        github: { command: "gh-mcp", enabledTools: ["create_issue"] },
        off: { command: "off", disabled: true },
      });
    });
  });
});
