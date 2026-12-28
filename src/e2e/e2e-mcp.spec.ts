import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { load } from "js-yaml";
import * as smolToml from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../constants/maki-paths.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { warpcliConfigDir } from "../constants/warp-paths.js";
import { getZedGlobalDir } from "../constants/zed-paths.js";
import { zeroGlobalConfigDir } from "../constants/zero-paths.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { ALLOW_UNLOCKED_WRITES_ENV, withAdvisoryLock } from "../utils/advisory-lock.js";
import {
  fileExists,
  readFileContent,
  removeFile,
  writeFileContent,
  writeFileContentAtomic,
} from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import { parseJson5 } from "../utils/json5.js";
import {
  assertGenerateMatrixCoversTargets,
  execFileAsync,
  runGenerate,
  runImport,
  rulesyncArgs,
  rulesyncCmd,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

// Native MCP tools that emit "test-server" (takt writes a transport allowlist instead).
const mcpGenerateTargets = [
  { target: "aiassistant", outputPath: join(".ai", "mcp", "mcp.json") },
  { target: "augmentcode", outputPath: join(".augment", "settings.json") },
  { target: "bob", outputPath: join(".bob", "mcp.json") },
  { target: "continue", outputPath: join(".continue", "mcpServers", "mcp.json") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "settings.json") },
  { target: "amp", outputPath: join(".amp", "settings.json") },
  { target: "claudecode", outputPath: ".mcp.json" },
  { target: "claudecode-plugin", outputPath: ".mcp.json" },
  { target: "augmentcode-plugin", outputPath: ".mcp.json" },
  { target: "zcode-plugin", outputPath: ".mcp.json" },
  { target: "vibe-plugin", outputPath: "mcp.json" },
  { target: "copilotcli-plugin", outputPath: "mcp.json" },
  { target: "commandcode-plugin", outputPath: "mcp.json" },
  { target: "codexcli-plugin", outputPath: "mcp.json" },
  { target: "gitlabduo-plugin", outputPath: "mcp.json" },
  { target: "devin-plugin", outputPath: ".mcp.json" },
  { target: "kimi-code-plugin", outputPath: "kimi.plugin.json" },
  { target: "codebuff", outputPath: join(".agents", "mcp.json") },
  { target: "cursor", outputPath: join(".cursor", "mcp.json") },
  { target: "trae", outputPath: join(".trae", "mcp.json") },
  { target: "theia", outputPath: join(".theia", "settings.json") },
  { target: "qwencode", outputPath: join(".qwen", "settings.json") },
  { target: "codexcli", outputPath: join(".codex", "config.toml") },
  { target: "codewhale", outputPath: join(".codewhale", "mcp.json") },
  { target: "codebuddy", outputPath: ".mcp.json" },
  { target: "commandcode", outputPath: ".mcp.json" },
  { target: "qoder", outputPath: ".mcp.json" },
  { target: "qodercn", outputPath: ".mcp.json" },
  { target: "bb", outputPath: ".mcp.json" },
  { target: "xum", outputPath: join(".xum", "mcp.jsonc") },
  { target: "jcode", outputPath: join(".jcode", "mcp.json") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "mcp.json") },
  { target: "grokbuild", outputPath: join(".grok", "config.toml") },
  { target: "copilot", outputPath: ".mcp.json" },
  { target: "copilotcli", outputPath: join(".github", "mcp.json") },
  { target: "crush", outputPath: "crush.json" },
  { target: "mimocode", outputPath: join(".mimocode", "mimocode.jsonc") },
  { target: "omp", outputPath: join(".omp", "mcp.json") },
  { target: "gajaecode", outputPath: join(".gjc", "mcp.json") },
  { target: "opencode", outputPath: "opencode.jsonc" },
  { target: "opencodev1", outputPath: "opencode.jsonc" },
  { target: "pi", outputPath: join(".pi", "mcp.json") },
  { target: "pool", outputPath: join(".poolside", "settings.yaml") },
  { target: "deepagents", outputPath: join(".deepagents", ".mcp.json") },
  { target: "factorydroid", outputPath: join(".factory", "mcp.json") },
  { target: "goose", outputPath: join(".agents", "plugins", "rulesync", ".mcp.json") },
  { target: "kilo", outputPath: "kilo.jsonc" },
  { target: "kimchi", outputPath: join(".kimchi", "mcp.json") },
  { target: "kimi-code", outputPath: join(".kimi-code", "mcp.json") },
  { target: "roo", outputPath: join(".roo", "mcp.json") },
  { target: "zoocode", outputPath: join(".roo", "mcp.json") },
  { target: "kiro", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "kiro-cli", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "kiro-ide", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "junie", outputPath: join(".junie", "mcp", "mcp.json") },
  { target: "antigravity-ide", outputPath: join(".agents", "mcp_config.json") },
  { target: "antigravity-plugin", outputPath: "mcp_config.json" },
  { target: "antigravity-cli", outputPath: join(".agents", "mcp_config.json") },
  { target: "warp", outputPath: join(".warp", ".mcp.json") },
  { target: "zed", outputPath: join(".zed", "settings.json") },
  { target: "devin", outputPath: join(".devin", "mcp_config.json") },
  { target: "vibe", outputPath: join(".vibe", "config.toml") },
  { target: "reasonix", outputPath: "reasonix.toml" },
  { target: "rovodev", outputPath: join(".rovodev", "mcp.json") },
  { target: "zcode", outputPath: join(".zcode", "config.json") },
  { target: "zero", outputPath: join(".zero", "config.json") },
  { target: "deepcode", outputPath: "deepcode_config.json" },
  { target: "maki", outputPath: join(".maki", "mcp.toml") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "mcp-servers.json") },
] as const;

describe("E2E: mcp", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native mcp tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: McpProcessor,
      testedTargets: mcpGenerateTargets.map((e) => e.target),
      // takt only writes a transport allowlist to .takt/config.yaml (no
      // "test-server" entry), so it is covered by its own dedicated test
      // "should generate Takt MCP transport allowlist into .takt/config.yaml".
      // warpfactory never creates factory/factory.yaml (a valid one needs
      // fields rulesync cannot know), so it has its own tests in
      // "E2E: mcp (warpfactory)".
      untested: ["takt", "warpfactory"],
    });
  });

  it.each(mcpGenerateTargets)("should generate $target mcp", async ({ target, outputPath }) => {
    const testDir = getTestDir();

    const mcpContent = JSON.stringify(
      {
        mcpServers: {
          "test-server": {
            description: "Test MCP server",
            type: "stdio",
            command: "echo",
            args: ["hello"],
            env: {},
          },
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH), mcpContent);

    await runGenerate({ target, features: "mcp" });

    const generatedContent = await readFileContent(join(testDir, outputPath));
    expect(generatedContent).toContain("test-server");
  });

  it("should point rovodev config.yml at the generated project mcp.json", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { "test-server": { command: "echo", args: ["hello"] } } }),
    );

    await runGenerate({ target: "rovodev", features: "mcp" });

    // `.rovodev/mcp.json` alone is inert: Rovo Dev's `mcpConfigPath` defaults
    // to the global MCP file, so the sibling `config.yml` has to name it.
    const parsed = load(await readFileContent(join(testDir, ".rovodev", "config.yml"))) as Record<
      string,
      Record<string, unknown>
    >;
    expect(parsed.mcp?.mcpConfigPath).toBe(".rovodev/mcp.json");
  });

  it.each(["kiro", "kiro-cli", "kiro-ide"] as const)(
    "should preserve disabledTools for $target mcp",
    async (target) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({
          mcpServers: {
            restricted: {
              command: "echo",
              disabledTools: ["delete", "write"],
            },
          },
        }),
      );

      await runGenerate({ target, features: "mcp" });

      const generated = JSON.parse(
        await readFileContent(join(testDir, ".kiro", "settings", "mcp.json")),
      );
      expect(generated.mcpServers.restricted.disabledTools).toEqual(["delete", "write"]);
    },
  );

  it("should map Kimi Code MCP transports and skip unsupported WebSocket servers", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          local: {
            type: "local",
            command: ["node", "server.js"],
            enabledTools: ["read"],
          },
          remote: {
            type: "streamable-http",
            url: "https://example.com/mcp",
            bearerTokenEnvVar: "MCP_TOKEN",
          },
          events: {
            type: "sse",
            url: "https://example.com/events",
          },
          socket: {
            type: "ws",
            url: "wss://example.com/mcp",
          },
        },
      }),
    );

    await runGenerate({ target: "kimi-code", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".kimi-code", "mcp.json")));
    expect(generated.mcpServers).toEqual({
      local: {
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        enabledTools: ["read"],
      },
      remote: {
        transport: "http",
        url: "https://example.com/mcp",
        bearerTokenEnvVar: "MCP_TOKEN",
      },
      events: {
        transport: "sse",
        url: "https://example.com/events",
      },
    });
  });

  it("should generate and import the Qwen Code server allow/deny lists", async () => {
    const testDir = getTestDir();

    // Hand-written keys in `mcp` that rulesync does not manage must survive.
    await writeFileContent(
      join(testDir, ".qwen", "settings.json"),
      JSON.stringify({ mcp: { serverCommand: "keep-me" } }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { local: { type: "stdio", command: "node", args: ["server.js"] } },
        qwencode: { allowed: ["local"], excluded: ["legacy-*"] },
      }),
    );

    await runGenerate({ target: "qwencode", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".qwen", "settings.json")));
    expect(generated.mcp).toEqual({
      serverCommand: "keep-me",
      allowed: ["local"],
      excluded: ["legacy-*"],
    });
    expect(generated.mcpServers.local.command).toBe("node");

    await runImport({ target: "qwencode", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.qwencode).toEqual({ allowed: ["local"], excluded: ["legacy-*"] });
  });

  it("should carry a remote server's transport through Qwen Code to another target", async () => {
    const testDir = getTestDir();
    const url = "https://example.com/mcp";

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          tracker: { type: "http", url, versionNegotiation: "auto" },
          events: { type: "sse", url },
        },
      }),
    );

    await runGenerate({ target: "qwencode", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".qwen", "settings.json")));
    expect(generated.mcpServers).toEqual({
      tracker: { httpUrl: url, versionNegotiation: "auto" },
      events: { url },
    });

    await runImport({ target: "qwencode", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers).toEqual({
      tracker: { type: "http", url, versionNegotiation: "auto" },
      events: { type: "sse", url },
    });

    await runGenerate({ target: "cursor", features: "mcp" });

    const cursor = JSON.parse(await readFileContent(join(testDir, ".cursor", "mcp.json")));
    expect(cursor.mcpServers.tracker).toMatchObject({ url });
    expect(cursor.mcpServers.tracker).not.toHaveProperty("httpUrl");
    expect(cursor.mcpServers.events).toMatchObject({ url });
  });

  it("should translate copilotcli enabledTools into the tools allowlist in both directions", async () => {
    const testDir = getTestDir();

    // Covers the processor-level `supportsEnabledTools` flag, not just the
    // adapter: with it off the field is stripped before the adapter sees it and
    // the server silently keeps exposing every tool (issue #2402).
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          github: { command: "gh-mcp", enabledTools: ["create_issue", "list_issues"] },
        },
      }),
    );

    await runGenerate({ target: "copilotcli", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".github", "mcp.json")));
    expect(generated.mcpServers.github).toEqual({
      type: "stdio",
      command: "gh-mcp",
      tools: ["create_issue", "list_issues"],
    });

    await runImport({ target: "copilotcli", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.github.enabledTools).toEqual(["create_issue", "list_issues"]);
    expect(imported.mcpServers.github.tools).toBeUndefined();
  });

  it("should warn when a project-root .mcp.json hides the copilotcli .github/mcp.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { fresh: { command: "fresh-mcp" } } }),
    );
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { stale: { command: "stale-mcp" } } }),
    );

    // NODE_ENV=test silences the logger, so the child runs as "e2e" to print warnings.
    const { stdout, stderr } = await runGenerate({
      target: "copilotcli",
      features: "mcp",
      env: { NODE_ENV: "e2e" },
    });

    expect(`${stdout}\n${stderr}`).toContain(".mcp.json takes precedence over");
    expect(`${stdout}\n${stderr}`).toContain('"fresh"');
  });

  it("should not warn about .mcp.json when claudecode rewrites it later in the same run", async () => {
    const testDir = getTestDir();

    // copilotcli runs before claudecode here, so the check has to wait until
    // every target has written its MCP file to see the rewritten .mcp.json.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { fresh: { command: "fresh-mcp" } } }),
    );
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { stale: { command: "stale-mcp" } } }),
    );

    const { stdout, stderr } = await runGenerate({
      target: "copilotcli,claudecode",
      features: "mcp",
      env: { NODE_ENV: "e2e" },
    });

    expect(`${stdout}\n${stderr}`).not.toContain(".mcp.json takes precedence over");
    // claudecode really rewrote .mcp.json before the check compared it.
    const workspace = JSON.parse(await readFileContent(join(testDir, ".mcp.json")));
    expect(Object.keys(workspace.mcpServers)).toEqual(["fresh"]);
  });

  it("should write the same project .mcp.json for copilot and claudecode", async () => {
    const testDir = getTestDir();
    const legacyContent = JSON.stringify({ servers: { legacy: { command: "legacy-mcp" } } });

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { shared: { command: "shared-mcp", env: { TOKEN: "${TOKEN:-none}" } } },
        // The targets share the file, so a tool-scoped block applies to both;
        // otherwise the last writer would win and `--check` would never pass.
        copilot: { mcpServers: { vscodeOnly: { command: "vscode-mcp" } } },
      }),
    );
    // The file earlier rulesync versions wrote for copilot.
    await writeFileContent(join(testDir, ".vscode", "mcp.json"), legacyContent);

    const { stdout, stderr } = await runGenerate({
      target: "copilot,claudecode",
      features: "mcp",
      env: { NODE_ENV: "e2e" },
    });

    expect(JSON.parse(await readFileContent(join(testDir, ".mcp.json")))).toEqual({
      mcpServers: {
        shared: { command: "shared-mcp", env: { TOKEN: "${TOKEN:-none}" } },
        vscodeOnly: { command: "vscode-mcp" },
      },
    });
    // The deprecated file is named in a warning but never rewritten.
    expect(`${stdout}\n${stderr}`).toContain('"legacy"');
    expect(await readFileContent(join(testDir, ".vscode", "mcp.json"))).toBe(legacyContent);

    await expect(
      runGenerate({
        target: "copilot,claudecode",
        features: "mcp",
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
  });

  it("should keep factorydroid enabledTools and disabledTools in both directions", async () => {
    const testDir = getTestDir();

    // Droid reads both per-server filters (https://docs.factory.com/harness/mcp);
    // the processor used to strip `enabledTools`, so the server loaded every tool.
    const server = { command: "srv", enabledTools: ["t1"], disabledTools: ["t2"] };
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { filtered: server } }),
    );

    await runGenerate({ target: "factorydroid", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".factory", "mcp.json")));
    expect(generated.mcpServers.filtered.enabledTools).toEqual(["t1"]);
    expect(generated.mcpServers.filtered.disabledTools).toEqual(["t2"]);

    await runImport({ target: "factorydroid", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.filtered.enabledTools).toEqual(["t1"]);
    expect(imported.mcpServers.filtered.disabledTools).toEqual(["t2"]);
  });

  it("should keep antigravity-cli tool filters and convert timeout to timeoutSeconds in both directions", async () => {
    const testDir = getTestDir();

    // Antigravity documents `enabledTools`, `disabledTools` and `timeoutSeconds`
    // (https://antigravity.google/docs/mcp); the canonical `timeout` is in ms.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          filtered: {
            url: "https://example.com/mcp",
            enabledTools: ["t1"],
            disabledTools: ["t2"],
            timeout: 600000,
          },
        },
      }),
    );

    await runGenerate({ target: "antigravity-cli", features: "mcp" });

    const generated = JSON.parse(
      await readFileContent(join(testDir, ".agents", "mcp_config.json")),
    );
    expect(generated.mcpServers.filtered).toEqual({
      serverUrl: "https://example.com/mcp",
      enabledTools: ["t1"],
      disabledTools: ["t2"],
      timeoutSeconds: 600,
    });

    await runImport({ target: "antigravity-cli", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.filtered).toEqual({
      url: "https://example.com/mcp",
      enabledTools: ["t1"],
      disabledTools: ["t2"],
      timeout: 600000,
    });
  });

  it("should translate deepagents MCP transports and tool filters in both directions", async () => {
    const testDir = getTestDir();

    // dcode drops an individual server it cannot validate and keeps loading the
    // rest, so an untranslated `local` transport or an `enabledTools` key fails
    // silently at run time rather than at generate time.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          local: { type: "local", command: "npx", args: ["server"], enabledTools: ["read_*"] },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
          denied: { command: "npx", disabledTools: ["delete"] },
          socket: { type: "ws", url: "wss://example.com/mcp" },
        },
      }),
    );

    await runGenerate({ target: "deepagents", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".deepagents", ".mcp.json")));
    expect(generated.mcpServers).toEqual({
      local: { type: "stdio", command: "npx", args: ["server"], allowedTools: ["read_*"] },
      remote: { type: "http", url: "https://example.com/mcp" },
      denied: { command: "npx", disabledTools: ["delete"] },
    });

    await runImport({ target: "deepagents", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.local.enabledTools).toEqual(["read_*"]);
    expect(imported.mcpServers.denied.disabledTools).toEqual(["delete"]);
    expect(imported.mcpServers.remote.type).toBe("http");
  });

  it("should apply tool-scoped {toolname}.mcpServers blocks and the deprecated targets filter", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            shared: { type: "stdio", command: "echo", args: ["shared"] },
            // DEPRECATED per-server targets: still honored as a filter.
            cursorOnly: { type: "stdio", command: "echo", args: ["cursor"], targets: ["cursor"] },
          },
          claudecode: {
            mcpServers: {
              claudeExtra: { type: "stdio", command: "echo", args: ["claude"] },
              // null removes the shared server for Claude Code only.
              shared: null,
            },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "claudecode", features: "mcp" });
    await runGenerate({ target: "cursor", features: "mcp" });

    const claude = JSON.parse(await readFileContent(join(testDir, ".mcp.json")));
    expect(Object.keys(claude.mcpServers)).toEqual(["claudeExtra"]);

    const cursor = JSON.parse(await readFileContent(join(testDir, ".cursor", "mcp.json")));
    expect(Object.keys(cursor.mcpServers).toSorted()).toEqual(["cursorOnly", "shared"]);
  });

  it("should generate mcp from mcp.jsonc (preferred over mcp.json)", async () => {
    const testDir = getTestDir();

    // The stale .json variant must lose to the .jsonc variant.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { staleServer: { type: "stdio", command: "echo" } } }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      `{
        "mcpServers": {
          // JSONC source with comments and trailing commas
          "jsoncServer": { "type": "stdio", "command": "echo", },
        },
      }`,
    );

    await runGenerate({ target: "claudecode", features: "mcp" });

    const content = JSON.parse(await readFileContent(join(testDir, ".mcp.json")));
    expect(Object.keys(content.mcpServers)).toEqual(["jsoncServer"]);
  });

  it("should co-locate amp mcp and permissions in a single settings.json on a clean repo", async () => {
    const testDir = getTestDir();

    // Setup: both an MCP source and a permissions source, no pre-existing Amp settings file.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            "test-server": { type: "stdio", command: "echo", args: ["hello"], env: {} },
          },
        },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { edit_file: { "*": "deny" } } }, null, 2),
    );

    // Execute: generate both features together for Amp.
    await runGenerate({ target: "amp", features: "mcp,permissions" });

    // Both adapters default to settings.json, so the keys must co-locate there and
    // no stray settings.jsonc should be created.
    expect(await fileExists(join(testDir, ".amp", "settings.jsonc"))).toBe(false);
    const content = JSON.parse(await readFileContent(join(testDir, ".amp", "settings.json")));
    expect(content["amp.mcpServers"]).toHaveProperty("test-server");
    expect(content["amp.tools.disable"]).toEqual(["edit_file"]);
  });

  it("should write devin mcp to mcp_config.json and permissions to config.json", async () => {
    const testDir = getTestDir();

    // Setup: both an MCP source and a permissions source, no pre-existing Devin config.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            "test-server": { type: "stdio", command: "echo", args: ["hello"], env: {} },
          },
        },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "rm *": "deny" } } }, null, 2),
    );

    // Execute: generate both features together for Devin. Since v3000.3 MCP
    // servers live in the dedicated mcp_config.json, while permissions keep
    // the shared config.json; the deprecated mcpServers key must not be
    // re-seeded there (Devin auto-migrates it away on startup).
    await runGenerate({ target: "devin", features: "mcp,permissions" });

    const mcpContent = JSON.parse(
      await readFileContent(join(testDir, ".devin", "mcp_config.json")),
    );
    expect(mcpContent.mcpServers).toHaveProperty("test-server");

    const configContent = JSON.parse(await readFileContent(join(testDir, ".devin", "config.json")));
    expect(configContent.permissions.deny).toContain("Exec(rm *)");
    expect(configContent.mcpServers).toBeUndefined();
  });

  it.each([
    // amp, codexcli, grokbuild, opencode, kilo use merged config files
    // (isDeletable=false) — excluded
    { target: "claudecode", orphanPath: ".mcp.json" },
    { target: "codebuff", orphanPath: join(".agents", "mcp.json") },
    { target: "codebuddy", orphanPath: ".mcp.json" },
    { target: "commandcode", orphanPath: ".mcp.json" },
    { target: "qoder", orphanPath: ".mcp.json" },
    { target: "bb", orphanPath: ".mcp.json" },
    { target: "xum", orphanPath: join(".xum", "mcp.jsonc") },
    { target: "continue", orphanPath: join(".continue", "mcpServers", "mcp.json") },
    { target: "cursor", orphanPath: join(".cursor", "mcp.json") },
    { target: "trae", orphanPath: join(".trae", "mcp.json") },
    { target: "copilot", orphanPath: ".mcp.json" },
    { target: "copilotcli", orphanPath: join(".github", "mcp.json") },
    { target: "deepagents", orphanPath: join(".deepagents", ".mcp.json") },
    { target: "gitlabduo", orphanPath: join(".gitlab", "duo", "mcp.json") },
    { target: "factorydroid", orphanPath: join(".factory", "mcp.json") },
    { target: "roo", orphanPath: join(".roo", "mcp.json") },
    { target: "kiro", orphanPath: join(".kiro", "settings", "mcp.json") },
    { target: "junie", orphanPath: join(".junie", "mcp", "mcp.json") },
    { target: "goose", orphanPath: join(".agents", "plugins", "rulesync", ".mcp.json") },
    { target: "devin", orphanPath: join(".devin", "mcp_config.json") },
    { target: "bob", orphanPath: join(".bob", "mcp.json") },
  ])(
    "should fail in check mode when delete would remove an orphan $target mcp file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(
        join(testDir, ".rulesync", "mcp.json"),
        JSON.stringify({ mcpServers: {} }),
      );
      const orphanContent = JSON.stringify(
        { mcpServers: { "orphan-server": { command: "echo", args: ["orphan"] } } },
        null,
        2,
      );
      await writeFileContent(join(testDir, orphanPath), orphanContent);

      await expect(
        runGenerate({
          target,
          features: "mcp",
          deleteFiles: true,
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "Files are not up to date. Run 'rulesync generate' to update.",
        ),
      });

      expect(await readFileContent(join(testDir, orphanPath))).toBe(orphanContent);
    },
  );

  it.each([
    {
      target: "amp",
      outputPath: join(".amp", "settings.json"),
      content: JSON.stringify({ "amp.dangerouslyAllowAll": false, "amp.mcpServers": {} }, null, 2),
    },
    {
      target: "codexcli",
      outputPath: join(".codex", "config.toml"),
      content: '[ui]\ntheme = "dark"\n',
    },
    {
      target: "grokbuild",
      outputPath: join(".grok", "config.toml"),
      content: '[ui]\ntheme = "dark"\n',
    },
    {
      target: "mimocode",
      outputPath: join(".mimocode", "mimocode.jsonc"),
      content: JSON.stringify({ theme: "dark", mcp: {} }, null, 2),
    },
    {
      target: "opencode",
      outputPath: "opencode.jsonc",
      content: JSON.stringify({ theme: "dark", mcp: {} }, null, 2),
    },
    {
      target: "opencodev1",
      outputPath: "opencode.jsonc",
      content: JSON.stringify({ theme: "dark", mcp: {} }, null, 2),
    },
    {
      target: "kilo",
      outputPath: "kilo.jsonc",
      content: JSON.stringify({ theme: "dark", mcp: {} }, null, 2),
    },
    {
      target: "vibe",
      outputPath: join(".vibe", "config.toml"),
      content: 'theme = "dark"\n',
    },
    {
      target: "reasonix",
      outputPath: "reasonix.toml",
      content: 'default_model = "deepseek"\n',
    },
    {
      target: "takt",
      outputPath: join(".takt", "config.yaml"),
      content: "provider: claude\n",
    },
    {
      target: "pool",
      outputPath: join(".poolside", "settings.yaml"),
      content: "pool:\n  worktree_prefix: feat-\n",
    },
    {
      target: "theia",
      outputPath: join(".theia", "settings.json"),
      content: JSON.stringify({ "editor.fontSize": 14 }, null, 2),
    },
    {
      // `gjc mcp add --project` writes here too, so the file is never deleted.
      target: "gajaecode",
      outputPath: join(".gjc", "mcp.json"),
      content: JSON.stringify({ mcpServers: { added: { command: "echo" } } }, null, 2),
    },
  ])(
    "should succeed in check mode when a $target mcp file is non-deletable",
    async ({ target, outputPath, content }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(join(testDir, outputPath), content);

      const { stdout } = await runGenerate({
        target,
        features: "mcp",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      });

      expect(stdout).toContain("All files are up to date.");
    },
  );

  it("should merge theia MCP servers into .theia/settings.json and import them back", async () => {
    const testDir = getTestDir();
    const settingsPath = join(testDir, ".theia", "settings.json");

    await writeFileContent(
      settingsPath,
      [
        "{",
        "  // Hand-written workspace preference",
        '  "editor.fontSize": 14,',
        '  "ai-features.mcp.mcpServers": {',
        '    "remote": {',
        '      "serverUrl": "https://old.example.com/mcp",',
        '      "autostart": false,',
        '      "registryMetadata": { "serverId": "example" }',
        "    },",
        '    "stale": { "command": "stale" }',
        "  }",
        "}",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          local: { type: "stdio", command: "npx", args: ["-y", "server"], env: { KEY: "v" } },
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { "X-Team": "a" },
            deferLoading: true,
          },
        },
      }),
    );

    await runGenerate({ target: "theia", features: "mcp" });

    const content = await readFileContent(settingsPath);
    expect(content).toContain("// Hand-written workspace preference");
    const generated = parseJson5(content) as Record<string, unknown>;
    expect(generated["editor.fontSize"]).toBe(14);
    expect(generated["ai-features.mcp.mcpServers"]).toEqual({
      local: { command: "npx", args: ["-y", "server"], env: { KEY: "v" } },
      remote: {
        // Theia-managed keys of an existing server survive; the documented
        // configuration keys (`autostart` here) follow the rulesync source.
        registryMetadata: { serverId: "example" },
        deferLoading: true,
        serverUrl: "https://example.com/mcp",
        headers: { "X-Team": "a" },
      },
    });

    await removeFile(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    await runImport({ target: "theia", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    ) as {
      mcpServers: Record<string, Record<string, unknown>>;
      theia?: { mcpServers: Record<string, Record<string, unknown>> };
    };
    // `deferLoading` is Theia-specific, so the server goes to the tool-scoped
    // block; generating from the imported source yields the same file.
    expect(imported.theia?.mcpServers.remote).toEqual({
      deferLoading: true,
      url: "https://example.com/mcp",
      headers: { "X-Team": "a" },
    });
    expect(imported.mcpServers.remote).toBeUndefined();
    expect(imported.mcpServers.local?.command).toBe("npx");

    await runGenerate({ target: "theia", features: "mcp" });
    expect(parseJson5(await readFileContent(settingsPath))).toEqual(generated);
  });

  it("should keep gajaecode servers added outside rulesync and their credentials", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".rulesync", "mcp.json"),
      JSON.stringify({ mcpServers: { managed: { command: "managed-server" } } }),
    );
    await writeFileContent(
      join(testDir, ".gjc", "mcp.json"),
      JSON.stringify({
        disabledServers: ["other"],
        mcpServers: {
          managed: {
            command: "managed-server",
            autoload: false,
            auth: { type: "oauth", credentialId: "cred" },
          },
          added: { type: "http", url: "https://example.com/mcp" },
        },
      }),
    );

    await runGenerate({ target: "gajaecode", features: "mcp", deleteFiles: true });

    expect(JSON.parse(await readFileContent(join(testDir, ".gjc", "mcp.json")))).toEqual({
      disabledServers: ["other"],
      mcpServers: {
        // `autoload` follows the source; the credential binding stays
        // because the server still runs the same command.
        managed: {
          type: "stdio",
          command: "managed-server",
          auth: { type: "oauth", credentialId: "cred" },
        },
        added: { type: "http", url: "https://example.com/mcp" },
      },
    });

    // Importing and generating again rewrites each server in place.
    await runImport({ target: "gajaecode", features: "mcp" });
    await runGenerate({ target: "gajaecode", features: "mcp" });
    const servers = JSON.parse(await readFileContent(join(testDir, ".gjc", "mcp.json"))).mcpServers;
    expect(Object.keys(servers).toSorted()).toEqual(["added", "managed"]);
    expect(servers.managed.auth).toEqual({ type: "oauth", credentialId: "cred" });
    // The credential binding is never copied into the rulesync source.
    expect(await readFileContent(join(testDir, ".rulesync", "mcp.json"))).not.toContain("cred");
  });

  it("should run mcp command as daemon without errors", async () => {
    const testDir = getTestDir();

    // Spawn the MCP server process in the background
    const mcpProcess = spawn(rulesyncCmd, [...rulesyncArgs, "mcp"], {
      cwd: testDir,
      stdio: "pipe",
    });

    let hasError = false;
    let stderrOutput = "";

    // Collect stderr output and check for actual errors
    mcpProcess.stderr?.on("data", (data) => {
      const output = data.toString();
      stderrOutput += output;
      // Check if the output contains actual error messages (not just warnings)
      if (output.toLowerCase().includes("error") && !output.includes("warning")) {
        hasError = true;
      }
    });

    // Wait for 3 seconds to let the server run
    await setTimeout(3000);

    // Kill the process
    mcpProcess.kill("SIGTERM");

    // Wait for the process to exit
    await new Promise((resolve) => {
      mcpProcess.on("exit", resolve);
    });

    // Verify that there were no actual errors (warnings are acceptable)
    expect(hasError, `MCP daemon produced errors: ${stderrOutput}`).toBe(false);
  });

  it("should carry disabledTools through the Vibe processor in both directions", async () => {
    const testDir = getTestDir();

    // Through the processor, not the adapter: the factory's
    // `supportsDisabledTools` flag strips the field before the adapter sees it,
    // so a unit test on the adapter alone cannot catch a regression here.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { srv: { command: "node", args: ["server.js"], disabledTools: ["rm"] } },
      }),
    );

    await runGenerate({ target: "vibe", features: "mcp" });

    const generated = toTable(
      smolToml.parse(await readFileContent(join(testDir, ".vibe", "config.toml"))),
    );
    expect(toTableArray(generated.mcp_servers)[0]).toMatchObject({
      name: "srv",
      disabled_tools: ["rm"],
    });

    await runImport({ target: "vibe", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.srv.disabledTools).toEqual(["rm"]);
  });

  it("should carry disabledTools through the Zoo Code processor in both directions", async () => {
    const testDir = getTestDir();

    // Zoo Code's per-server MCP schema is denylist-only: `disabledTools` clears
    // each named tool's `enabledForPrompt`, and there is no `enabledTools`.
    // `RooMcp` spreads the server verbatim, so only the processor's
    // `supportsDisabledTools` flag decides whether the field survives.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { srv: { command: "node", args: ["server.js"], disabledTools: ["rm"] } },
      }),
    );

    await runGenerate({ target: "zoocode", features: "mcp" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".roo", "mcp.json")));
    expect(generated.mcpServers.srv.disabledTools).toEqual(["rm"]);

    await runImport({ target: "zoocode", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.srv.disabledTools).toEqual(["rm"]);
  });

  it("should carry disabledTools and disabled through the Reasonix processor in both directions", async () => {
    const testDir = getTestDir();

    // Through the processor, not the adapter: the factory's
    // `supportsDisabledTools` flag strips the field before the adapter sees it.
    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          srv: { command: "node", args: ["server.js"], disabledTools: ["rm"], disabled: true },
        },
      }),
    );

    await runGenerate({ target: "reasonix", features: "mcp" });

    const generated = toTable(
      smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))),
    );
    expect(toTableArray(generated.plugins)[0]).toMatchObject({
      name: "srv",
      disabled_tools: ["rm"],
      auto_start: false,
    });

    await runImport({ target: "reasonix", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.srv.disabledTools).toEqual(["rm"]);
    expect(imported.mcpServers.srv.disabled).toBe(true);
  });

  it("should generate Vibe MCP and permissions into shared config.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            "test-server": {
              type: "stdio",
              command: "echo",
              args: ["hello"],
            },
          },
        },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "permissions.json"),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            edit: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "vibe", features: "mcp,permissions" });

    const parsed = toTable(
      smolToml.parse(await readFileContent(join(testDir, ".vibe", "config.toml"))),
    );
    const tools = toTable(parsed.tools);
    const bash = toTable(tools.bash);
    expect(toTableArray(parsed.mcp_servers)).toMatchObject([
      { name: "test-server", command: "echo" },
    ]);
    expect(bash.permission).toBe("ask");
    expect(bash.allowlist).toEqual(["git *"]);
    // The canonical `edit` category targets Vibe's `edit` tool; `write_file` is
    // a separate, create-only tool.
    expect(parsed.disabled_tools).toContain("edit");
  });

  it("should generate Takt MCP transport allowlist into .takt/config.yaml", async () => {
    const testDir = getTestDir();

    // Pre-seed an unrelated key so the in-place merge can be asserted.
    await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: claude\n");

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            "test-server": { type: "stdio", command: "echo", args: ["hello"] },
            "remote-server": { type: "http", url: "https://example.com/mcp" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "takt", features: "mcp" });

    const parsed = toTable(
      load(await readFileContent(join(testDir, ".takt", "config.yaml"))) as Record<string, unknown>,
    );
    // The default-deny transport allowlist reflects the servers' transports.
    expect(toTable(parsed.workflow_mcp_servers)).toEqual({ stdio: true, sse: false, http: true });
    // The unrelated key is preserved by the in-place merge.
    expect(parsed.provider).toBe("claude");
    // Server definitions are NOT representable in config.yaml and are not written.
    const raw = await readFileContent(join(testDir, ".takt", "config.yaml"));
    expect(raw).not.toContain("test-server");
    expect(raw).not.toContain("remote-server");
  });

  it("should generate Reasonix MCP into reasonix.toml as [[plugins]] entries", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          mcpServers: {
            "test-server": {
              type: "stdio",
              command: "echo",
              args: ["hello"],
            },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "reasonix", features: "mcp" });

    const parsed = toTable(smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))));
    expect(toTableArray(parsed.plugins)).toMatchObject([
      { name: "test-server", type: "stdio", command: "echo", args: ["hello"] },
    ]);
  });
});

describe("E2E: mcp (import)", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    { target: "augmentcode", sourcePath: join(".augment", "settings.json") },
    { target: "bob", sourcePath: join(".bob", "mcp.json") },
    { target: "continue", sourcePath: join(".continue", "mcpServers", "mcp.json") },
    { target: "tabnine", sourcePath: join(".tabnine", "agent", "settings.json") },
    { target: "claudecode", sourcePath: ".mcp.json" },
    { target: "codebuff", sourcePath: join(".agents", "mcp.json") },
    { target: "codebuddy", sourcePath: ".mcp.json" },
    { target: "commandcode", sourcePath: ".mcp.json" },
    { target: "qoder", sourcePath: ".mcp.json" },
    { target: "bb", sourcePath: ".mcp.json" },
    { target: "cursor", sourcePath: join(".cursor", "mcp.json") },
    { target: "trae", sourcePath: join(".trae", "mcp.json") },
    { target: "codewhale", sourcePath: join(".codewhale", "mcp.json") },
    { target: "omp", sourcePath: join(".omp", "mcp.json") },
    { target: "gajaecode", sourcePath: join(".gjc", "mcp.json") },
    { target: "pi", sourcePath: join(".pi", "mcp.json") },
    { target: "copilot", sourcePath: ".mcp.json" },
    { target: "copilotcli", sourcePath: join(".github", "mcp.json") },
    { target: "deepagents", sourcePath: join(".deepagents", ".mcp.json") },
    { target: "gitlabduo", sourcePath: join(".gitlab", "duo", "mcp.json") },
    { target: "factorydroid", sourcePath: join(".factory", "mcp.json") },
    { target: "kimchi", sourcePath: join(".kimchi", "mcp.json") },
    { target: "kimi-code", sourcePath: join(".kimi-code", "mcp.json") },
    { target: "roo", sourcePath: join(".roo", "mcp.json") },
    { target: "kiro", sourcePath: join(".kiro", "settings", "mcp.json") },
    { target: "junie", sourcePath: join(".junie", "mcp", "mcp.json") },
    // Pool stores servers under the `mcp_servers` key of its YAML settings
    // file, so the source content shape differs from the other targets.
    {
      target: "pool",
      sourcePath: join(".poolside", "settings.yaml"),
      sourceContent: "mcp_servers:\n  test-server:\n    command: echo\n    args:\n      - hello\n",
    },
    // Amp stores servers under the `amp.mcpServers` key inside the shared
    // settings file, so the source content shape differs from the other targets.
    {
      target: "amp",
      sourcePath: join(".amp", "settings.jsonc"),
      sourceContent: JSON.stringify(
        {
          "amp.mcpServers": {
            "test-server": {
              command: "echo",
              args: ["hello"],
            },
          },
        },
        null,
        2,
      ),
    },
    { target: "antigravity-ide", sourcePath: join(".agents", "mcp_config.json") },
    { target: "antigravity-cli", sourcePath: join(".agents", "mcp_config.json") },
    { target: "warp", sourcePath: join(".warp", ".mcp.json") },
    { target: "jcode", sourcePath: join(".jcode", "mcp.json") },
    // Xum keys its servers by `servers` and writes a stdio server as one shell
    // command string.
    {
      target: "xum",
      sourcePath: join(".xum", "mcp.jsonc"),
      sourceContent: '{\n  // Xum MCP servers\n  "servers": { "test-server": "echo hello" },\n}\n',
    },
    // Crush keys its servers by the top-level `mcp` object (with a required
    // `type`) instead of `mcpServers`.
    {
      target: "crush",
      sourcePath: "crush.json",
      sourceContent: JSON.stringify(
        {
          mcp: {
            "test-server": { type: "stdio", command: "echo", args: ["hello"] },
          },
        },
        null,
        2,
      ),
    },
    // Zero keeps its servers under `mcp.servers` of `.zero/config.json`,
    // beside provider settings that must not be imported.
    {
      target: "zero",
      sourcePath: join(".zero", "config.json"),
      sourceContent: JSON.stringify(
        {
          defaultModel: "example-model",
          mcp: { servers: { "test-server": { type: "stdio", command: "echo", args: ["hello"] } } },
        },
        null,
        2,
      ),
    },
    // Legacy pre-v3000.3 location: import must fall back to config.json's
    // mcpServers key when no mcp_config.json exists.
    { target: "devin", sourcePath: join(".devin", "config.json") },
    // DeepCode requires an explicit `type` on every server.
    {
      target: "deepcode",
      sourcePath: "deepcode_config.json",
      sourceContent: JSON.stringify(
        {
          security: { accessPreset: "ask" },
          mcpServers: {
            "test-server": { type: "stdio", command: "echo", args: ["hello"] },
          },
        },
        null,
        2,
      ),
    },
    // Maki keeps servers in `[mcp.<name>]` TOML tables with a single
    // `command` array.
    {
      target: "maki",
      sourcePath: join(".maki", "mcp.toml"),
      sourceContent: ["[mcp.test-server]", 'command = ["echo", "hello"]'].join("\n"),
    },
    { target: "aiderdesk", sourcePath: join(".aider-desk", "mcp-servers.json") },
  ])("should import $target mcp", async ({ target, sourcePath, sourceContent }) => {
    const testDir = getTestDir();

    const mcpContent =
      sourceContent ??
      JSON.stringify(
        {
          mcpServers: {
            "test-server": {
              command: "echo",
              args: ["hello"],
            },
          },
        },
        null,
        2,
      );
    await writeFileContent(join(testDir, sourcePath), mcpContent);

    await runImport({ target, features: "mcp" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("test-server");
  });

  it("should import vibe mcp from config.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        'theme = "dark"',
        "",
        "[[mcp_servers]]",
        'name = "test-server"',
        'transport = "stdio"',
        'command = "echo"',
        'args = ["hello"]',
      ].join("\n"),
    );

    await runImport({ target: "vibe", features: "mcp" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("test-server");
    expect(importedContent).toContain("hello");
  });

  it("should import reasonix mcp from reasonix.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "reasonix.toml"),
      [
        'default_model = "deepseek"',
        "",
        "[[plugins]]",
        'name = "test-server"',
        'type = "stdio"',
        'command = "echo"',
        'args = ["hello"]',
      ].join("\n"),
    );

    await runImport({ target: "reasonix", features: "mcp" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("test-server");
    expect(importedContent).toContain("hello");
  });

  it("should import Kiro MCP disabledTools", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          restricted: {
            command: "echo",
            disabledTools: ["delete", "write"],
          },
        },
      }),
    );

    await runImport({ target: "kiro-cli", features: "mcp" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.restricted.disabledTools).toEqual(["delete", "write"]);
  });

  // Zed stores MCP servers under `context_servers` (not `mcpServers`) inside a
  // shared settings.json, so it needs a bespoke source rather than the generic
  // `mcpServers`-seeded import case above.
  it("should import zed mcp from context_servers", async () => {
    const testDir = getTestDir();

    const settingsContent = JSON.stringify(
      {
        private_files: ["**/.env"],
        context_servers: {
          "test-server": { command: "echo", args: ["hello"] },
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, ".zed", "settings.json"), settingsContent);

    await runImport({ target: "zed", features: "mcp" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("test-server");
  });
});

// Native global-scope MCP tools that emit "test-server" (takt writes a transport allowlist instead).
const mcpGlobalTargets = [
  { target: "aiassistant", outputPath: join(".ai", "mcp", "mcp.json") },
  { target: "augmentcode", outputPath: join(".augment", "settings.json") },
  { target: "bob", outputPath: join(".bob", "settings", "mcp.json") },
  { target: "continue", outputPath: join(".continue", "mcpServers", "mcp.json") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "settings.json") },
  { target: "claudecode", outputPath: ".claude.json" },
  { target: "cursor", outputPath: join(".cursor", "mcp.json") },
  { target: "qwencode", outputPath: join(".qwen", "settings.json") },
  { target: "goose", outputPath: join(".config", "goose", "config.yaml") },
  { target: "hermesagent", outputPath: join(getHermesagentGlobalDir(), "config.yaml") },
  { target: "mimocode", outputPath: join(".config", "mimocode", "mimocode.jsonc") },
  { target: "omp", outputPath: join(".omp", "agent", "mcp.json") },
  { target: "gajaecode", outputPath: join(".gjc", "agent", "mcp.json") },
  { target: "openclaw", outputPath: join(".openclaw", "openclaw.json") },
  { target: "openhands", outputPath: join(".openhands", "mcp.json") },
  { target: "opencode", outputPath: join(".config", "opencode", "opencode.jsonc") },
  { target: "opencodev1", outputPath: join(".config", "opencode", "opencode.jsonc") },
  { target: "pi", outputPath: join(".pi", "agent", "mcp.json") },
  { target: "pool", outputPath: join(".config", "poolside", "settings.yaml") },
  { target: "codexcli", outputPath: join(".codex", "config.toml") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "mcp.json") },
  { target: "grokbuild", outputPath: join(".grok", "config.toml") },
  { target: "copilotcli", outputPath: join(".copilot", "mcp-config.json") },
  { target: "copilot", outputPath: join(".copilot", "mcp-config.json") },
  { target: "factorydroid", outputPath: join(".factory", "mcp.json") },
  { target: "rovodev", outputPath: join(".rovodev", "mcp.json") },
  {
    target: "cline",
    outputPath: join(".cline", "data", "settings", "cline_mcp_settings.json"),
  },
  { target: "cortexcode", outputPath: join(".snowflake", "cortex", "mcp.json") },
  { target: "codebuff", outputPath: join(".agents", "mcp.json") },
  { target: "codewhale", outputPath: join(".codewhale", "mcp.json") },
  { target: "codebuddy", outputPath: join(".codebuddy", ".mcp.json") },
  { target: "freehand", outputPath: join(".freehand", "config.json") },
  { target: "fx", outputPath: join(".fx", "mcp.json") },
  { target: "commandcode", outputPath: join(".commandcode", "mcp.json") },
  { target: "qoder", outputPath: join(".qoder", "settings.json") },
  { target: "qodercn", outputPath: join(".qoder-cn", "settings.json") },
  { target: "rovo", outputPath: join(".rovo", "mcp.json") },
  { target: "xum", outputPath: join(".xum", "mcp.jsonc") },
  { target: "jcode", outputPath: join(".jcode", "mcp.json") },
  { target: "musecode", outputPath: join(".config", "muse", "settings.json") },
  { target: "kilo", outputPath: join(".config", "kilo", "kilo.jsonc") },
  { target: "kimchi", outputPath: join(".config", "kimchi", "harness", "mcp.json") },
  { target: "kimi-code", outputPath: join(".kimi-code", "mcp.json") },
  { target: "junie", outputPath: join(".junie", "mcp", "mcp.json") },
  { target: "amp", outputPath: join(".config", "amp", "settings.json") },
  { target: "crush", outputPath: join(".config", "crush", "crush.json") },
  {
    target: "antigravity-ide",
    outputPath: join(".gemini", "config", "mcp_config.json"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".gemini", "config", "mcp_config.json"),
  },
  { target: "warp", outputPath: join(".warp", ".mcp.json") },
  { target: "warpcli", outputPath: join(warpcliConfigDir(), ".mcp.json") },
  { target: "zed", outputPath: join(getZedGlobalDir(), "settings.json") },
  {
    target: "devin",
    outputPath: join(".config", "devin", "mcp_config.json"),
  },
  { target: "vibe", outputPath: join(".vibe", "config.toml") },
  { target: "reasonix", outputPath: join(".reasonix", "config.toml") },
  { target: "kiro", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "kiro-cli", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "kiro-ide", outputPath: join(".kiro", "settings", "mcp.json") },
  { target: "zcode", outputPath: join(".zcode", "cli", "config.json") },
  { target: "zero", outputPath: join(zeroGlobalConfigDir(), "config.json") },
  { target: "dsh", outputPath: join(".dsh", "cordis.patch.yml") },
  { target: "deepcode", outputPath: join(".deepcode", "deepcode_config.json") },
  { target: "maki", outputPath: join(makiGlobalConfigDir(), "mcp.toml") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "mcp-servers.json") },
] as const;

describe("E2E: mcp (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("generate matrix must cover every native mcp tool target in global mode", () => {
    assertGenerateMatrixCoversTargets({
      processor: McpProcessor,
      testedTargets: mcpGlobalTargets.map((e) => e.target),
      global: true,
      // takt only writes a transport allowlist to ~/.takt/config.yaml (no
      // "test-server" entry), so it is covered by its own dedicated global test
      // "should generate Takt MCP transport allowlist into ~/.takt/config.yaml (global)".
      //
      // deepagents skips a server that sets both tool filters — which the shared
      // fixture below deliberately does — because dcode rejects that combination
      // outright. It has its own dedicated global test
      // "should generate deepagents MCP into ~/.deepagents/.mcp.json (global)".
      untested: ["takt", "deepagents"],
    });
  });

  it("should keep Codex CLI MCP servers written by the host app with preserveUnownedMcpServers (global)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const configTomlPath = join(homeDir, ".codex", "config.toml");

    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedMcpServers: true }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["context7"] } } }),
    );
    await writeFileContent(
      configTomlPath,
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.app_managed]",
        'command = "/path/to/app-managed-server"',
        "args = []",
        "",
      ].join("\n"),
    );

    const run = (options: { deleteFiles?: boolean; check?: boolean } = {}) =>
      runGenerate({
        target: "codexcli",
        features: "mcp",
        global: true,
        ...options,
        // Overrides the runner's `NODE_ENV=test`, which silences the CLI output.
        env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
      });

    await run();
    const first = await readFileContent(configTomlPath);
    expect(smolToml.parse(first)).toEqual({
      model: "gpt-5",
      mcp_servers: {
        app_managed: { command: "/path/to/app-managed-server", args: [] },
        context7: { command: "npx", args: ["context7"] },
      },
    });

    // The preserved server does not make `--check` report drift.
    const { stdout } = await run({ check: true });
    expect(stdout).toContain("All files are up to date.");

    // Generating again, and with `--delete`, keeps the file byte for byte.
    await run();
    expect(await readFileContent(configTomlPath)).toBe(first);
    await run({ deleteFiles: true });
    await run({ deleteFiles: true });
    expect(await readFileContent(configTomlPath)).toBe(first);
  });

  it("should keep Codebuff MCP servers added by Freebuff's /import with preserveUnownedMcpServers (global)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const mcpJsonPath = join(homeDir, ".agents", "mcp.json");
    const importedServer = {
      type: "stdio",
      command: "npx",
      env: { TOKEN: "freebuff-keychain:0b5c7c1e-1111-4222-8333-944455556666" },
    };

    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedMcpServers: true }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["context7"] } } }),
    );
    await writeFileContent(
      mcpJsonPath,
      JSON.stringify({ mcpServers: { "imported-x": importedServer } }),
    );

    const run = (options: { deleteFiles?: boolean; check?: boolean } = {}) =>
      runGenerate({
        target: "codebuff",
        features: "mcp",
        global: true,
        ...options,
        // Overrides the runner's `NODE_ENV=test`, which silences the CLI output.
        env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
      });

    await run();
    const first = await readFileContent(mcpJsonPath);
    expect(JSON.parse(first)).toEqual({
      mcpServers: {
        "imported-x": importedServer,
        context7: { type: "stdio", command: "npx", args: ["context7"] },
      },
    });

    const { stdout } = await run({ check: true });
    expect(stdout).toContain("All files are up to date.");

    await run();
    expect(await readFileContent(mcpJsonPath)).toBe(first);
    await run({ deleteFiles: true });
    await run({ deleteFiles: true });
    expect(await readFileContent(mcpJsonPath)).toBe(first);
  });

  it("should write the same ~/.copilot/mcp-config.json for copilot and copilotcli (global)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: {
          github: { command: "gh-mcp", env: { TOKEN: "${GH_TOKEN}" }, enabledTools: ["a"] },
          off: { command: "off", disabled: true },
        },
        // A tool-scoped block applies to both targets at global scope, since
        // they share the file; otherwise the last writer would win and
        // `--check` would never pass.
        copilot: { mcpServers: { vscodeOnly: { command: "vscode-mcp" } } },
      }),
    );

    // Both targets write the one portable user file the VS Code Copilot
    // harness and Copilot CLI share, so generating them together must leave
    // it in a state a follow-up `--check` agrees with.
    await runGenerate({
      target: "copilot,copilotcli",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".copilot", "mcp-config.json")),
    );
    expect(generated.mcpServers).toEqual({
      github: { type: "stdio", command: "gh-mcp", env: { TOKEN: "${GH_TOKEN}" }, tools: ["a"] },
      off: { type: "stdio", command: "off" },
      vscodeOnly: { type: "stdio", command: "vscode-mcp" },
    });
    expect(JSON.parse(await readFileContent(join(homeDir, ".copilot", "settings.json")))).toEqual({
      disabledMcpServers: ["off"],
    });

    await expect(
      runGenerate({
        target: "copilot,copilotcli",
        features: "mcp",
        global: true,
        check: true,
        env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });

    await runImport({
      target: "copilot",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers).toEqual({
      github: { command: "gh-mcp", env: { TOKEN: "${GH_TOKEN}" }, enabledTools: ["a"] },
      off: { command: "off", disabled: true },
      vscodeOnly: { command: "vscode-mcp" },
    });
  });

  it("should generate and import the Kimi Code global MCP [mcp] defaults", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // `[mcp]` in the shared user config sets the default for every server,
    // including ones rulesync did not write; per-server values still win.
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { remote: { type: "http", url: "https://example.com/mcp" } },
        "kimi-code": {
          startupTimeoutMs: 45000,
          toolTimeoutMs: 90000,
          maxStdioMessageBytes: 67108864,
          defaultDeferred: true,
          reconnectInitialDelayMs: 2000,
          reconnectMaxDelayMs: 60000,
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(generated.mcp).toEqual({
      startup_timeout_ms: 45000,
      tool_timeout_ms: 90000,
      max_stdio_message_bytes: 67108864,
      default_deferred: true,
      reconnect_initial_delay_ms: 2000,
      reconnect_max_delay_ms: 60000,
    });
    // The servers themselves stay in mcp.json.
    expect(
      JSON.parse(await readFileContent(join(homeDir, ".kimi-code", "mcp.json"))).mcpServers.remote
        .url,
    ).toBe("https://example.com/mcp");

    await runImport({
      target: "kimi-code",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported["kimi-code"]).toEqual({
      startupTimeoutMs: 45000,
      toolTimeoutMs: 90000,
      maxStdioMessageBytes: 67108864,
      defaultDeferred: true,
      reconnectInitialDelayMs: 2000,
      reconnectMaxDelayMs: 60000,
    });
  });

  it.each(["kiro-cli", "kiro-ide"] as const)(
    "should keep the identityProvider block in ~/.kiro/settings/mcp.json and never delete it ($target, global)",
    async (target) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const kiroMcpPath = join(homeDir, ".kiro", "settings", "mcp.json");
      const identityProvider = { issuer: "https://idp.example.com", clientId: "kiro" };

      await writeFileContent(
        kiroMcpPath,
        JSON.stringify({ identityProvider, mcpServers: { stale: { command: "old" } } }),
      );
      await writeFileContent(
        join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({ mcpServers: { api: { command: "node" } } }),
      );

      await runGenerate({ target, features: "mcp", global: true, env: { HOME_DIR: homeDir } });

      expect(JSON.parse(await readFileContent(kiroMcpPath))).toEqual({
        identityProvider,
        mcpServers: { api: { command: "node" } },
      });

      // With no MCP config left, `--delete` must not remove the user-level file.
      await removeFile(join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
      await runGenerate({
        target,
        features: "mcp",
        global: true,
        deleteFiles: true,
        env: { HOME_DIR: homeDir },
      });

      expect(JSON.parse(await readFileContent(kiroMcpPath)).identityProvider).toEqual(
        identityProvider,
      );

      // An empty source retracts the generated servers and keeps the other keys.
      await writeFileContent(
        join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({ mcpServers: {} }),
      );
      await runGenerate({ target, features: "mcp", global: true, env: { HOME_DIR: homeDir } });

      expect(JSON.parse(await readFileContent(kiroMcpPath))).toEqual({
        identityProvider,
        mcpServers: {},
      });
    },
  );

  it("should merge dsh MCP rows into ~/.dsh/cordis.patch.yml and import them back", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const patchPath = join(homeDir, ".dsh", "cordis.patch.yml");
    await writeFileContent(
      patchPath,
      [
        "- insert:",
        "    - id: memory-mcp-reference",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: remote",
        "        transport: stdio",
        "        command: old-server",
        "- id: web-settings",
        "  config:",
        "    port: !!js ctx.webStartup.port ?? 3080",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        mcpServers: { remote: { type: "http", url: "https://example.com/mcp" } },
        // A tool-scoped entry replaces the shared one for dsh only.
        dsh: {
          mcpServers: {
            remote: { type: "http", url: "https://example.com/mcp", toolCallTimeoutMs: 90000 },
          },
        },
      }),
    );

    await runGenerate({ target: "dsh", features: "mcp", global: true, env: { HOME_DIR: homeDir } });

    const generated = await readFileContent(patchPath);
    // The user's other patch entries and `!!js` expressions survive, and the
    // existing row id is reused so id-targeted patches keep applying.
    expect(generated).toContain("port: !!js ctx.webStartup.port ?? 3080");
    expect(generated).toContain("id: memory-mcp-reference");
    expect(generated).toContain("transport: streamable-http");
    expect(generated).toContain("toolCallTimeoutMs: 90000");
    expect(generated).not.toContain("old-server");

    await runImport({ target: "dsh", features: "mcp", global: true, env: { HOME_DIR: homeDir } });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.remote).toEqual({ type: "http", url: "https://example.com/mcp" });
    expect(imported.dsh.mcpServers.remote).toMatchObject({ toolCallTimeoutMs: 90000 });
  });

  it("should write dsh MCP servers as the rows that targets.dsh.mcp.rowKind names", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const patchPath = join(homeDir, ".dsh", "cordis.patch.yml");
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { local: { command: "run" } } }),
    );
    // `--targets` would drop the options, so the target comes from the config.
    const generateWith = async (mcp: unknown) => {
      await writeFileContent(
        join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ global: true, targets: { dsh: { mcp } } }),
      );
      await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"], {
        env: { ...process.env, HOME_DIR: homeDir },
      });
      return readFileContent(patchPath);
    };

    const serverRows = await generateWith({ rowKind: "server" });
    expect(serverRows).toContain("name: '@deepseek-ai/dsh-mcp-manager/server'");
    expect(serverRows).not.toContain("dsh-mcp-client");

    const clientRows = await generateWith(true);
    expect(clientRows).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(clientRows).not.toContain("dsh-mcp-manager");
  });

  it("should not create ~/.dsh/cordis.patch.yml when there are no dsh MCP servers", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: {} }),
    );

    await runGenerate({ target: "dsh", features: "mcp", global: true, env: { HOME_DIR: homeDir } });

    expect(await fileExists(join(homeDir, ".dsh", "cordis.patch.yml"))).toBe(false);
  });

  it("should import Hermes OAuth and lifecycle settings into a target override", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      [
        "mcp_servers:",
        "  remote:",
        "    url: https://example.com/mcp",
        "    idle_timeout_seconds: 300",
        "    max_lifetime_seconds: 3600",
        "    tools:",
        "      include: [read]",
        "      exclude: [delete]",
        "    oauth:",
        "      redirect_uri: http://localhost:8080/callback",
        "      redirect_port: 8080",
        "      client_id: rulesync-e2e",
        "      scopes: [read, write]",
      ].join("\n"),
    );

    await runImport({
      target: "hermesagent",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH)),
    );
    expect(imported.mcpServers.remote).toEqual({
      url: "https://example.com/mcp",
      enabledTools: ["read"],
      disabledTools: ["delete"],
    });
    expect(imported.hermesagent.mcpServers.remote).toMatchObject({
      idle_timeout_seconds: 300,
      max_lifetime_seconds: 3600,
      oauth: {
        redirect_uri: "http://localhost:8080/callback",
        redirect_port: 8080,
        client_id: "rulesync-e2e",
        // Hermes reads `scope`; a legacy `scopes` list is folded into it.
        scope: "read write",
      },
    });
  });

  it.each(mcpGlobalTargets)(
    "should generate $target mcp in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const mcpContent = JSON.stringify(
        {
          root: true,
          mcpServers: {
            "test-server": {
              description: "Test MCP server",
              type: "stdio",
              command: "echo",
              args: ["hello"],
              env: {},
              enabledTools: ["read"],
              disabledTools: ["delete"],
            },
          },
        },
        null,
        2,
      );
      await writeFileContent(join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH), mcpContent);

      await runGenerate({
        target,
        features: "mcp",
        global: true,
        env: {
          HOME_DIR: homeDir,
          // Global musecode MCP fails closed on Windows without explicit opt-out.
          ...(target === "musecode" && process.platform === "win32"
            ? { [ALLOW_UNLOCKED_WRITES_ENV]: "1" }
            : {}),
        },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("test-server");
      if (target === "hermesagent") {
        const parsed = toTable(load(generatedContent) as Record<string, unknown>);
        const mcpServers = toTable(parsed.mcp_servers);
        const server = toTable(mcpServers["test-server"]);
        expect(toTable(server.tools)).toEqual({
          include: ["read"],
          exclude: ["delete"],
        });
      }
      if (target === "openclaw") {
        const server = toTable(toTable(toTable(parseJson5(generatedContent)).mcp).servers)[
          "test-server"
        ];
        expect(toTable(server).toolFilter).toEqual({ include: ["read"], exclude: ["delete"] });
        expect(toTable(server)).not.toHaveProperty("type");
      }
    },
  );

  it("should generate deepagents MCP into ~/.deepagents/.mcp.json (global)", async () => {
    // Not part of the shared global matrix: that fixture sets both tool filters
    // on one server, and dcode rejects a server that does, so deepagents skips
    // it. This covers the same ground with one filter per server, and pins the
    // skip end to end.
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({
        root: true,
        mcpServers: {
          "test-server": {
            type: "stdio",
            command: "echo",
            args: ["hello"],
            enabledTools: ["read"],
          },
          denied: { command: "echo", disabledTools: ["delete"] },
          both: { command: "echo", enabledTools: ["read"], disabledTools: ["delete"] },
        },
      }),
    );

    await runGenerate({
      target: "deepagents",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".deepagents", ".mcp.json")));
    expect(generated.mcpServers).toEqual({
      "test-server": { type: "stdio", command: "echo", args: ["hello"], allowedTools: ["read"] },
      denied: { command: "echo", disabledTools: ["delete"] },
    });
  });

  it("should generate Takt MCP transport allowlist into ~/.takt/config.yaml (global)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          mcpServers: {
            "test-server": { type: "sse", url: "https://example.com/sse" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "takt",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = toTable(
      load(await readFileContent(join(homeDir, ".takt", "config.yaml"))) as Record<string, unknown>,
    );
    expect(toTable(parsed.workflow_mcp_servers)).toEqual({ stdio: false, sse: true, http: false });
  });

  it("should preserve legacy ~/.claude/.claude.json when writing to recommended path (global)", async () => {
    // Pins both behaviors end-to-end: (a) canonical ~/.claude.json receives
    // fresh mcpServers AND preserves Claude Code's own user-config keys via
    // RMW; (b) legacy ~/.claude/.claude.json is byte-identical after
    // generate (matches the no-destructive-action invariant from PR #333).
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Pre-seed the canonical ~/.claude.json with Claude Code's own keys.
    await writeFileContent(
      join(homeDir, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: { "previously-managed": { command: "node" } },
          projects: { "/home/user/proj-a": { allowedTools: ["*"] } },
          feedbackSurveyState: { lastShownAt: 1234567890 },
        },
        null,
        2,
      ),
    );

    // Pre-seed a legacy orphan with specific content for byte-identical check.
    const legacyPath = join(homeDir, ".claude", ".claude.json");
    const legacyContent = JSON.stringify(
      { mcpServers: { "stale-server": { command: "node", args: ["stale.js"] } } },
      null,
      2,
    );
    await writeFileContent(legacyPath, legacyContent);

    // Source: a fresh server in .rulesync/mcp.jsonc.
    const mcpContent = JSON.stringify(
      {
        root: true,
        mcpServers: {
          "test-server": {
            description: "Test MCP server",
            type: "stdio",
            command: "echo",
            args: ["hello"],
            env: {},
          },
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH), mcpContent);

    await runGenerate({
      target: "claudecode",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Canonical ~/.claude.json has fresh mcpServers from rulesync and
    // retains Claude Code's own user-config keys via RMW spread.
    const newContent = await readFileContent(join(homeDir, ".claude.json"));
    expect(newContent).toContain("test-server");
    expect(newContent).not.toContain("previously-managed");
    expect(newContent).toContain("projects");
    expect(newContent).toContain("/home/user/proj-a");
    expect(newContent).toContain("feedbackSurveyState");
    expect(newContent).toContain("1234567890");

    // Legacy file is preserved byte-for-byte. rulesync never modifies it.
    expect(await fileExists(legacyPath)).toBe(true);
    expect(await readFileContent(legacyPath)).toBe(legacyContent);
  });

  it("should ignore non-root mcp in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Setup: Create a root mcp config and a non-root mcp config (legacy path)
    const rootMcpContent = JSON.stringify(
      {
        root: true,
        mcpServers: {
          "root-server": {
            description: "Root MCP server",
            type: "stdio",
            command: "echo",
            args: ["root"],
            env: {},
          },
        },
      },
      null,
      2,
    );
    const nonRootMcpContent = JSON.stringify(
      {
        mcpServers: {
          "non-root-server": {
            description: "Non-root MCP server",
            type: "stdio",
            command: "echo",
            args: ["non-root"],
            env: {},
          },
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH), rootMcpContent);
    await writeFileContent(join(projectDir, ".rulesync", ".mcp.json"), nonRootMcpContent);

    // Execute: Generate mcp in global mode
    await runGenerate({
      target: "claudecode",
      features: "mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Verify: root mcp content is present, non-root mcp content is absent
    const generatedContent = await readFileContent(join(homeDir, ".claude.json"));
    expect(generatedContent).toContain("root-server");
    expect(generatedContent).not.toContain("non-root-server");
  });

  it.skipIf(process.platform === "win32")(
    "should wait for Muse Code's .settings.json.lock and preserve concurrent updates (global)",
    async () => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const settingsPath = join(homeDir, ".config", "muse", "settings.json");
      const lockPath = join(homeDir, ".config", "muse", ".settings.json.lock");
      const claudeReadyPath = join(homeDir, ".claude.json");
      await writeFileContent(
        settingsPath,
        JSON.stringify({ schema_version: 1, contributor_mode_enabled: false }),
      );
      await writeFileContent(
        join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({
          root: true,
          mcpServers: { example: { type: "stdio", command: "echo", args: ["hi"] } },
        }),
      );

      let generateFinished = false;
      let generatePromise: Promise<unknown> | undefined;
      try {
        await withAdvisoryLock({
          lockPath,
          action: async () => {
            // Pair `claudecode` with `musecode` in one run: once `~/.claude.json`
            // lands we know CLI startup is finished and the same process is now
            // executing MCP generation and waiting on `.settings.json.lock`,
            // rather than relying on a fixed sleep guessing cold `tsx` startup.
            generatePromise = runGenerate({
              target: "claudecode,musecode",
              features: "mcp",
              global: true,
              env: { HOME_DIR: homeDir },
            }).then((result) => {
              generateFinished = true;
              return result;
            });
            generatePromise.catch(() => {});

            const deadline = Date.now() + 15_000;
            while (!(await fileExists(claudeReadyPath))) {
              if (generateFinished) {
                throw new Error("rulesync exited before writing ~/.claude.json");
              }
              if (Date.now() >= deadline) {
                throw new Error("Timed out waiting for rulesync to reach MCP generation");
              }
              await setTimeout(25);
            }
            // Give the in-process musecode target time to block on `.settings.json.lock`.
            await setTimeout(300);
            expect(generateFinished).toBe(false);
            expect(JSON.parse(await readFileContent(settingsPath))).toEqual({
              schema_version: 1,
              contributor_mode_enabled: false,
            });
            await writeFileContentAtomic(
              settingsPath,
              JSON.stringify({ schema_version: 1, contributor_mode_enabled: true }),
            );
          },
        });
        await generatePromise;
        expect(generateFinished).toBe(true);
        expect(JSON.parse(await readFileContent(settingsPath))).toEqual({
          schema_version: 1,
          contributor_mode_enabled: true,
          mcp_servers: { example: { transport: "stdio", command: "echo", args: ["hi"] } },
        });
      } finally {
        await generatePromise?.catch(() => {});
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "should create musecode's global settings on Windows, but not replace them unless RULESYNC_ALLOW_UNLOCKED_WRITES=1 is set, and still finish the run",
    async () => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const settingsPath = join(homeDir, ".config", "muse", "settings.json");
      await writeFileContent(
        join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({
          root: true,
          mcpServers: { example: { type: "stdio", command: "echo", args: ["hi"] } },
        }),
      );

      const generateAll = () =>
        runGenerate({
          target: "claudecode,musecode",
          features: "mcp",
          global: true,
          env: { HOME_DIR: homeDir, [ALLOW_UNLOCKED_WRITES_ENV]: "" },
        });
      await generateAll();
      expect(await readFileContent(settingsPath)).toContain("example");

      const settings = JSON.stringify({ schema_version: 1 });
      await writeFileContent(settingsPath, settings);
      await removeFile(join(homeDir, ".claude.json"));
      await expect(generateAll()).rejects.toMatchObject({ code: 1 });
      expect(await readFileContent(settingsPath)).toBe(settings);
      // The other target of the run is still written.
      expect(await fileExists(join(homeDir, ".claude.json"))).toBe(true);
    },
  );
});

function toTable(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...value };
  }
  return {};
}

function toTableArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(toTable);
}

describe("E2E: mcp (warpfactory)", () => {
  const { getTestDir } = useTestDirectory();

  const writeMcpSource = async (testDir: string) =>
    writeFileContent(
      join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { "test-server": { command: "echo", args: ["hello"] } } }),
    );

  it("should merge mcpServers into factory.yaml, keep the team's keys, and import it back", async () => {
    const testDir = getTestDir();
    await writeMcpSource(testDir);
    const factoryYaml = join(testDir, "factory", "factory.yaml");
    await writeFileContent(
      factoryYaml,
      [
        "schemaVersion: v1alpha1",
        "name: payments",
        "repositories:",
        "  - owner: acme",
        "    name: payments-service",
        "mcpServers:",
        "  linear:",
        "    warpId: linear",
        "",
      ].join("\n"),
    );

    await runGenerate({ target: "warpfactory", features: "mcp", deleteFiles: true });

    const parsed = load(await readFileContent(factoryYaml)) as Record<string, unknown>;
    expect(parsed).toEqual({
      schemaVersion: "v1alpha1",
      name: "payments",
      repositories: [{ owner: "acme", name: "payments-service" }],
      mcpServers: {
        linear: { warpId: "linear" },
        "test-server": { command: "echo", args: ["hello"] },
      },
    });

    await removeFile(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    await runImport({ target: "warpfactory", features: "mcp" });

    const imported = await readFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH));
    expect(imported).toContain("test-server");
    expect(imported).not.toContain("linear");
  });

  it("should not create factory.yaml when the factory definition does not exist", async () => {
    const testDir = getTestDir();
    await writeMcpSource(testDir);

    await runGenerate({ target: "warpfactory", features: "mcp" });

    expect(await fileExists(join(testDir, "factory", "factory.yaml"))).toBe(false);
  });
});
