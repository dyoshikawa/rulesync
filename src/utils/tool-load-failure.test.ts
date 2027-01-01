import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { convertCommand } from "../cli/commands/convert.js";
import { importCommand, type ImportOptions } from "../cli/commands/import.js";
import { executeConvert } from "../mcp/convert.js";
import { executeImport } from "../mcp/import.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { fileExists, readFileContent, writeFileContent } from "./file.js";
import type { Logger } from "./logger.js";
import { reportToolLoadError } from "./tool-load-failure.js";

const TOOLS = [
  { tool: "opencode", path: "opencode.json" },
  { tool: "mimocode", path: join(".mimocode", "mimocode.json") },
] as const;

describe("tool files that would not load", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    await writeFileContent(join(testDir, "AGENTS.md"), "Overview\n");
    for (const { path } of TOOLS) {
      await writeFileContent(join(testDir, path), '{ "permission": { "bash": "deny" }, "x');
    }
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const features = ["rules", "mcp", "commands", "subagents", "skills", "permissions"] as const;
  const failed = "mcp, commands, subagents, skills, permissions";

  const failureOf = async (run: Promise<void>): Promise<CLIError> => {
    const error: unknown = await run.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    if (!(error instanceof CLIError)) throw new Error("expected a CLIError", { cause: error });
    return error;
  };

  it.each(TOOLS)(
    "logs a malformed $path once, imports the rest and fails",
    async ({ tool, path }) => {
      const logger = createMockLogger();

      const error = await failureOf(
        importCommand(logger, { targets: [tool], features: [...features] }),
      );

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(join(testDir, path)));
      expect(await fileExists(join(testDir, ".rulesync", "rules", "overview.md"))).toBe(true);
      expect(error).toMatchObject({
        message: `Some ${tool} files could not be loaded, so ${failed} could not be fully imported.`,
        code: "IMPORT_FAILED",
        exitCode: 1,
      });
    },
  );

  it("fails with the reason, the counts and the features under --json", async () => {
    const logger: Logger = { ...createMockLogger(), jsonMode: true };

    const error = await failureOf(
      importCommand(logger, { targets: ["opencode"], features: [...features] }),
    );

    // The JSON logger prints its document at the first error, so nothing may
    // be logged before the command fails.
    expect(logger.error).not.toHaveBeenCalled();
    expect(error.message).toContain(join(testDir, "opencode.json"));
    expect(error.details).toMatchObject({
      tool: "opencode",
      totalFiles: 1,
      loadFailures: [{ features: failed.split(", ") }],
    });
  });

  it("makes a conversion fail the same way", async () => {
    const logger = createMockLogger();
    const options = {
      from: "opencode",
      to: ["claudecode"],
      features: ["rules", "mcp", "permissions"] as const,
    };

    const error = await failureOf(
      convertCommand(logger, { ...options, features: [...options.features] }),
    );

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(await fileExists(join(testDir, "CLAUDE.md"))).toBe(true);
    expect(error).toMatchObject({
      message:
        "Some opencode files could not be loaded, so mcp, permissions could not be fully converted.",
      code: "CONVERT_FAILED",
      exitCode: 1,
    });
  });

  it("makes the MCP import and convert report a failure beside the counts", async () => {
    const failure = { success: false, error: expect.stringContaining("opencode.json") };

    expect(await executeImport({ target: "opencode", features: ["rules", "mcp"] })).toMatchObject({
      ...failure,
      result: { rulesCount: 1 },
    });
    expect(
      await executeConvert({ from: "opencode", to: ["claudecode"], features: ["rules", "mcp"] }),
    ).toMatchObject({ ...failure, result: { rulesCount: 1 } });
  });

  it("keeps the failures when a later feature stops the run", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), '{ "x');
    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      '{ "permissions": { "deny": ["Bash(rm *)"] } }',
    );
    // An existing source the imported permissions cannot be merged into stops the run.
    await writeFileContent(join(testDir, ".rulesync", "permissions.jsonc"), '{ "x');
    const chosen = ["mcp", "permissions"] as const;
    const logger: Logger = { ...createMockLogger(), jsonMode: true };

    const error = await failureOf(
      importCommand(logger, { targets: ["claudecode"], features: [...chosen] }),
    );

    expect(error).toMatchObject({ code: "IMPORT_FAILED", exitCode: 1 });
    expect(error.message).toContain("Cannot merge imported permissions");
    expect(error.details).toEqual({
      loadFailures: [{ reason: expect.stringMatching(/^\.mcp\.json: /), features: ["mcp"] }],
    });
    // The MCP file was found, but it would not load.
    expect(logger.warn).not.toHaveBeenCalled();

    // The malformed `opencode.json` the permissions would be merged into.
    const converted = await failureOf(
      convertCommand(logger, { from: "claudecode", to: ["opencode"], features: [...chosen] }),
    );
    expect(converted).toMatchObject({
      code: "CONVERT_FAILED",
      details: { loadFailures: [{ features: ["mcp"] }] },
    });
    expect(converted.details).not.toHaveProperty("totalFiles");
    // The MCP server's result has no details.
    expect(await executeImport({ target: "claudecode", features: [...chosen] })).toMatchObject({
      success: false,
      error: expect.stringContaining("\n.mcp.json: "),
    });
  });

  describe("a file that is only parsed once it is loaded", () => {
    const CHECK = "---\ndescription: A check\n---\nCheck it\n";
    const reasonsOf = (error: CLIError): unknown[] =>
      (error.details as { loadFailures: { features: string[] }[] }).loadFailures.map(
        ({ features: failedFeatures }) => failedFeatures,
      );

    beforeEach(async () => {
      await writeFileContent(
        join(testDir, ".mcp.json"),
        '{ "mcpServers": { "kept": { "command": "npx" } } }',
      );
    });

    it("fails only the hooks and permissions of a malformed settings file", async () => {
      await writeFileContent(join(testDir, ".claude", "settings.json"), '{ "secret": "hunter2", x');
      await writeFileContent(join(testDir, ".claude", "skills", "kept", "SKILL.md"), CHECK);
      const all = ["hooks", "permissions", "mcp", "skills"] as const;
      const logger = createMockLogger();

      const error = await failureOf(
        importCommand(logger, { targets: ["claudecode"], features: [...all] }),
      );

      expect(error).toMatchObject({
        message:
          "Some claudecode files could not be loaded, so hooks, permissions could not be fully imported.",
        code: "IMPORT_FAILED",
        exitCode: 1,
      });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(".claude/settings.json"));
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain("hunter2");
      expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(true);
      for (const source of ["hooks.jsonc", "permissions.jsonc"]) {
        expect(await fileExists(join(testDir, ".rulesync", source))).toBe(false);
      }

      const converted = await failureOf(
        convertCommand(createMockLogger(), {
          from: "claudecode",
          to: ["cursor"],
          features: ["hooks", "permissions", "skills"],
        }),
      );
      expect(converted).toMatchObject({ code: "CONVERT_FAILED", exitCode: 1 });
      expect(reasonsOf(converted)).toEqual([["hooks"], ["permissions"]]);
      expect(await fileExists(join(testDir, ".cursor", "hooks.json"))).toBe(false);
      expect(
        await executeImport({ target: "claudecode", features: ["hooks", "mcp"] }),
      ).toMatchObject({ success: false, error: expect.stringContaining(".claude/settings.json") });
    });

    it("still refuses a fail-closed value it cannot read", async () => {
      await writeFileContent(
        join(testDir, ".cursor", "hooks.json"),
        '{ "version": 1, "hooks": { "stop": [{ "command": "x", "failClosed": "yes" }] } }',
      );
      const logger = createMockLogger();

      const error = await failureOf(
        importCommand(logger, { targets: ["cursor"], features: ["hooks"] }),
      );

      expect(error.exitCode).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('"failClosed"'));
      expect(await fileExists(join(testDir, ".rulesync", "hooks.jsonc"))).toBe(false);
    });

    it("leaves out only the malformed command and subagent files", async () => {
      const bad = "---\ndescription: [a\n---\nBad";
      const agent = (name: string): string =>
        `name = "${name}"\ndescription = "d"\ndeveloper_instructions = "i"\n`;
      await writeFileContent(join(testDir, ".claude", "commands", "bad.md"), bad);
      await writeFileContent(join(testDir, ".claude", "commands", "good.md"), CHECK);
      await writeFileContent(join(testDir, ".codex", "agents", "bad.toml"), "name = ");
      await writeFileContent(join(testDir, ".codex", "agents", "blank.toml"), "");
      await writeFileContent(join(testDir, ".codex", "agents", "good.toml"), agent("good"));

      const logger = createMockLogger();
      await failureOf(
        importCommand(logger, { targets: ["claudecode"], features: ["commands", "mcp"] }),
      );
      expect(vi.mocked(logger.error).mock.calls).toEqual([[expect.stringContaining("bad.md")]]);
      const error = await failureOf(
        importCommand(createMockLogger(), { targets: ["codexcli"], features: ["subagents"] }),
      );
      expect(JSON.stringify(error.details)).toContain(".codex/agents/bad.toml");
      expect(JSON.stringify(error.details)).toContain(".codex/agents/blank.toml");

      const source = (...path: string[]) => fileExists(join(testDir, ".rulesync", ...path));
      expect(await source("commands", "good.md")).toBe(true);
      expect(await source("commands", "bad.md")).toBe(false);
      expect(await source("subagents", "good.md")).toBe(true);
      expect(await source("mcp.jsonc")).toBe(true);
    });
  });

  it.each([
    {
      tool: "amp",
      feature: "mcp",
      blank: ".amp/settings.jsonc",
      other: ".amp/settings.json",
      content: '{ "amp.mcpServers": { "a": { "command": "npx" } } }',
      global: false,
    },
    {
      tool: "amp",
      feature: "permissions",
      blank: ".amp/settings.jsonc",
      other: ".amp/settings.json",
      content: '{ "amp.tools.disable": ["Bash"] }',
      global: false,
    },
    {
      tool: "copilot",
      feature: "mcp",
      blank: ".mcp.json",
      other: ".vscode/mcp.json",
      content: '{ "servers": { "a": { "command": "npx" } } }',
      global: false,
    },
    {
      tool: "claudecode",
      feature: "mcp",
      blank: ".claude.json",
      other: ".claude/.claude.json",
      content: '{ "mcpServers": { "a": { "command": "npx" } } }',
      global: true,
    },
  ] as const)("names the $other that a blank $blank hides", async (config) => {
    vi.stubEnv("HOME_DIR", testDir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { tool, feature, global } = config;
    const warnings = async (): Promise<string> => {
      const logger = createMockLogger();
      await importCommand(logger, { targets: [tool], features: [feature], global });
      expect(logger.error).not.toHaveBeenCalled();
      return vi.mocked(logger.warn).mock.calls.flat().join("\n");
    };
    await writeFileContent(join(testDir, config.blank), "\n");
    expect(await warnings()).not.toContain("not read");
    await writeFileContent(join(testDir, config.other), " ");
    expect(await warnings()).not.toContain("not read");

    await writeFileContent(join(testDir, config.other), config.content);

    expect(await warnings()).toContain(
      `"${config.blank}" is blank. "${config.other}" was not read, because "${config.blank}" takes precedence`,
    );
    vi.unstubAllEnvs();
  });

  it("reports two files that fail for the same reason apart", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), '{ "x');
    await writeFileContent(join(testDir, ".claude", "settings.json"), '{ "x');
    const logger = createMockLogger();

    const error = await failureOf(
      importCommand(logger, { targets: ["claudecode"], features: ["mcp", "ignore"] }),
    );

    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [expect.stringContaining(": .claude/settings.json: SyntaxError")],
      [expect.stringContaining(": .mcp.json: SyntaxError")],
    ]);
    expect(error.details).toMatchObject({
      loadFailures: [{ features: ["ignore"] }, { features: ["mcp"] }],
    });
  });

  it.each(["", " \n\t\n"])("takes nothing from a blank config file (%j)", async (content) => {
    const source = '{ "mcpServers": { "kept": { "command": "npx" } } }';
    await writeFileContent(join(testDir, ".rulesync", "mcp.json"), source);
    for (const path of [".mcp.json", join(".claude", "settings.json"), "opencode.json"]) {
      await writeFileContent(join(testDir, path), content);
    }
    const logger = createMockLogger();

    // The MCP and ignore loaders parse the file, hooks and permissions do so later.
    for (const tool of ["claudecode", "claudecode-legacy", "opencode"] as const) {
      const params = { features: ["mcp", "ignore", "permissions", "hooks"] } satisfies Pick<
        ImportOptions,
        "features"
      >;
      await importCommand(logger, { ...params, targets: [tool] });
      await convertCommand(logger, { ...params, from: tool, to: ["cursor"] });
    }

    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('Nothing to import for mcp: ".mcp.json" is blank.');
    expect(await readFileContent(join(testDir, ".rulesync", "mcp.json"))).toBe(source);
    expect(await fileExists(join(testDir, ".cursor", "mcp.json"))).toBe(false);
  });

  describe("a loader that reads a second file before it parses the first", () => {
    const LOADERS = [
      {
        tool: "pi",
        feature: "models",
        dir: ".pi/agent",
        first: "models.json",
        second: "settings.json",
      },
      {
        tool: "codebuff",
        feature: "mcp",
        dir: ".agents",
        first: "mcp.json",
        second: "mcp-imported-off.json",
      },
    ] as const;

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(LOADERS)("reports the broken file of $tool", async (loader) => {
      vi.stubEnv("HOME_DIR", testDir);
      const first = join(testDir, loader.dir, loader.first);
      const second = join(testDir, loader.dir, loader.second);
      const run = async (): Promise<string> => {
        const error = await failureOf(
          importCommand(createMockLogger(), {
            targets: [loader.tool],
            features: [loader.feature],
            global: true,
          }),
        );
        return JSON.stringify(error.details);
      };
      const firstPath = `${loader.dir}/${loader.first}`;
      const secondPath = `${loader.dir}/${loader.second}`;
      await writeFileContent(first, '{ "x');

      await writeFileContent(second, "");
      const besideBlank = await run();
      expect(besideBlank).toContain(`one of ${firstPath}, ${secondPath} (blank): `);

      // With content in both, the reason does not tell them apart unless it names one.
      await writeFileContent(second, "{}");
      const besideContent = await run();
      expect(besideContent).toContain(firstPath);
      expect(besideContent.includes(secondPath)).toBe(besideContent.includes("one of "));

      // The intact file is not blamed for the blank one.
      await writeFileContent(first, "\n");
      expect(await run()).toContain(`one of ${firstPath} (blank), ${secondPath}: `);

      await writeFileContent(second, "");
      const logger = createMockLogger();
      await importCommand(logger, {
        targets: [loader.tool],
        features: [loader.feature],
        global: true,
      });
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  // Goose and Junie import a config they cannot parse without its default.
  it.each([
    {
      tool: "goose",
      blank: ".config/goose/config.yaml",
      second: ".config/goose/custom_providers/acme.json",
      content: {
        name: "acme",
        engine: "openai",
        base_url: "https://acme.test/v1",
        models: [{ name: "m1" }],
      },
    },
    {
      tool: "junie",
      blank: ".junie/config.json",
      second: ".junie/models/acme.json",
      content: {
        id: "m1",
        baseUrl: "https://acme.test/v1/chat/completions",
        apiType: "OpenAICompletion",
      },
    },
  ] as const)("keeps the $tool providers beside a blank config", async (config) => {
    vi.stubEnv("HOME_DIR", testDir);
    await writeFileContent(join(testDir, config.blank), "");
    await writeFileContent(join(testDir, config.second), JSON.stringify(config.content));
    const logger = createMockLogger();
    await importCommand(logger, { targets: [config.tool], features: ["models"], global: true });
    vi.unstubAllEnvs();

    expect(logger.error).not.toHaveBeenCalled();
    expect(await readFileContent(join(testDir, ".rulesync", "models.jsonc"))).toContain(
      "https://acme.test/v1",
    );
  });

  describe("a blank file beside one with content", () => {
    const DENY = '{ "commandDenylist": ["rm"] }';
    const MODEL = '{ "sessionDefaultSettings": { "model": "opus" } }';
    const STOP = '{ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "x" }] }] } }';
    const settings = ".factory/settings.json";
    const local = ".factory/settings.local.json";

    it.each([
      ["factorydroid", "permissions", { [settings]: DENY, [local]: "" }, "settings.local.json"],
      ["factorydroid", "permissions", { [settings]: "", [local]: DENY }, "factory/settings.json"],
      ["factorydroid", "models", { [settings]: MODEL, [local]: "" }, "settings.local.json"],
      ["factorydroid", "models", { [settings]: '{ "x', [local]: "" }, "settings.local.json"],
      ["factorydroid", "models", { [settings]: "", [local]: MODEL }, "factory/settings.json"],
      ["factorydroid", "hooks", { [settings]: STOP, [local]: "" }, "settings.local.json"],
      ["factorydroid", "hooks", { [settings]: '{ "x', [local]: "" }, "settings.local.json"],
      ["factorydroid", "hooks", { [settings]: "", [local]: STOP }, "factory/settings.json"],
      ["factorydroid", "hooks", { ".factory/hooks.json": "", [settings]: STOP }, "hooks.json"],
      [
        "codexcli",
        "hooks",
        { ".codex/hooks.json": "", ".codex/config.toml": 'model = "x"\n' },
        "hooks.json",
      ],
      [
        "copilotcli",
        "hooks",
        { ".github/hooks/copilotcli-hooks.json": "", ".github/copilot/settings.json": "{}" },
        "copilotcli-hooks.json",
      ],
    ] as const)("fails for %s %s with %j", async (tool, feature, files, named) => {
      const source = join(testDir, ".rulesync", `${feature}.jsonc`);
      await writeFileContent(source, "{} // kept");
      for (const [path, content] of Object.entries(files)) {
        await writeFileContent(join(testDir, path), content);
      }
      const logger = createMockLogger();
      const outcome = async (run: Promise<void>): Promise<string> => {
        const error: unknown = await run.then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        // The command wrapper exits with 1 for any error, a CLIError or not.
        if (!(error instanceof Error)) throw new Error("expected a failure");
        return [error.message, ...vi.mocked(logger.error).mock.calls.flat()].join("\n");
      };

      expect(
        await outcome(importCommand(logger, { targets: [tool], features: [feature] })),
      ).toContain(named);
      vi.mocked(logger.error).mockClear();
      expect(
        await outcome(
          convertCommand(logger, { from: tool, to: ["claudecode"], features: [feature] }),
        ),
      ).toContain(named);

      expect(await readFileContent(source)).toBe("{} // kept");
    });
  });

  it("names malformed Factory Droid settings when importing fallback hooks", async () => {
    await writeFileContent(join(testDir, ".factory", "settings.json"), '{ "hooks":');
    const logger = createMockLogger();

    await failureOf(importCommand(logger, { targets: ["factorydroid"], features: ["hooks"] }));

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to parse Factory Droid hooks content in ".factory/settings.json"',
      ),
    );
  });

  it("names malformed Factory Droid settings when converting under dedicated hook switches", async () => {
    await writeFileContent(join(testDir, ".factory", "hooks.json"), '{"hooksDisabled":true}');
    await writeFileContent(join(testDir, ".factory", "settings.json"), '{ "hooks":');
    await writeFileContent(join(testDir, ".factory", "settings.local.json"), "{}");
    const logger = createMockLogger();

    await failureOf(
      convertCommand(logger, { from: "factorydroid", to: ["claudecode"], features: ["hooks"] }),
    );

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to parse Factory Droid hooks content in ".factory/settings.json"',
      ),
    );
  });

  it("does not fail over a file a symbolic link leads out of the project to", async () => {
    const outside = await setupTestDirectory();
    try {
      await writeFileContent(join(outside.testDir, "mcp.json"), '{ "x');
      await symlink(join(outside.testDir, "mcp.json"), join(testDir, ".mcp.json"));
      const logger = createMockLogger();

      await importCommand(logger, { targets: ["claudecode"], features: ["mcp"] });

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Not reading ".mcp.json" on import'),
      );
    } finally {
      await outside.cleanup();
    }
  });

  it("does not fail when a tool simply has no config", async () => {
    const logger = createMockLogger();
    await importCommand(logger, { targets: ["claudecode"], features: ["mcp", "permissions"] });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs every report outside an import or a conversion", () => {
    const logger: Logger = { ...createMockLogger(), jsonMode: true };
    reportToolLoadError({ logger, message: "Failed to load", reason: "why" });
    reportToolLoadError({ logger, message: "Failed to load", reason: "why" });
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      ["Failed to load: why"],
      ["Failed to load: why"],
    ]);
  });
});
