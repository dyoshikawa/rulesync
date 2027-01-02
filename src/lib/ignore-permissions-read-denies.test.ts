import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import { fallbackLogger } from "../utils/logger.js";
import { generate } from "./generate.js";

type PermissionsBlock = { permissions: { allow?: string[]; ask?: string[]; deny?: string[] } };

function makeConfig(
  testDir: string,
  targets: ConfigParams["targets"],
  overrides: Partial<ConfigParams> = {},
): Config {
  return new Config({
    outputRoots: [testDir],
    inputRoots: [join(testDir, ".rulesync")],
    targets,
    ...(Array.isArray(targets) ? { features: ["ignore", "permissions"] } : {}),
    verbose: false,
    delete: false,
    global: false,
    simulateCommands: false,
    simulateSubagents: false,
    simulateSkills: false,
    ...overrides,
  });
}

function totalChanges(result: Awaited<ReturnType<typeof generate>>): number {
  return (
    result.ignoreCount +
    result.permissionsCount +
    result.rulesCount +
    result.mcpCount +
    result.commandsCount +
    result.subagentsCount +
    result.skillsCount +
    result.hooksCount +
    result.modelsCount +
    result.checksCount +
    result.workflowsCount
  );
}

describe("ignore + permissions Read denies converge under --check", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  const writeSources = async (permissions: Record<string, unknown>, aiignore: string) => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(permissions),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), aiignore);
  };

  const readClaude = async (fileName = "settings.json"): Promise<PermissionsBlock> =>
    JSON.parse(await readFileContent(join(testDir, ".claude", fileName))) as PermissionsBlock;

  const readReasonix = async (relativePath = "reasonix.toml"): Promise<PermissionsBlock> =>
    smolToml.parse(await readFileContent(join(testDir, relativePath))) as PermissionsBlock;

  const expectCheckClean = async (
    targets: ConfigParams["targets"],
    overrides: Partial<ConfigParams> = {},
  ) => {
    const checkLogger = createMockLogger();
    const check = await generate({
      config: makeConfig(testDir, targets, { check: true, ...overrides }),
      logger: checkLogger,
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
    return checkLogger;
  };

  it("settles for reasonix when both sources are empty", async () => {
    await writeSources({ permission: { read: {} } }, "");
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: createMockLogger() });

    await expectCheckClean(["reasonix"]);
  });

  it.each([
    { target: "claudecode", file: ".claude/settings.json", tool: "Read" },
    { target: "reasonix", file: "reasonix.toml", tool: "read_file" },
  ] as const)(
    "replaces a deny on disk with the allow and the ask of $target, and names them",
    async ({ target, file, tool }) => {
      await writeSources({ permission: { read: { "*": "allow", ".env": "ask" } } }, "*\n.env\n");
      const permissions = { deny: [`${tool}(*)`, `${tool}(.env)`] };
      await writeFileContent(
        join(testDir, file),
        target === "reasonix"
          ? smolToml.stringify({ permissions })
          : JSON.stringify({ permissions }),
      );
      const logger = createMockLogger();
      await generate({ config: makeConfig(testDir, [target]), logger });

      const written = target === "reasonix" ? await readReasonix() : await readClaude();
      expect(written.permissions).toEqual({ allow: [tool], ask: [`${tool}(.env)`] });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`"${tool}(.env)"`));
      await expectCheckClean([target]);
    },
  );

  it("keeps unnamed ignore Read denies for claudecode and settles under --check", async () => {
    await writeSources(
      { permission: { read: { ".env": "deny", "src/**": "allow" }, bash: { "rm *": "deny" } } },
      ".env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    const { permissions } = await readClaude();
    expect(permissions.allow).toEqual(["Read(src/**)"]);
    expect(permissions.deny).toEqual(["Bash(rm *)", "Read(*.pem)", "Read(.env)"]);
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["claudecode"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps unnamed ignore read_file denies for reasonix and settles under --check", async () => {
    await writeSources(
      { permission: { read: { ".env": "deny", "src/**": "allow" }, bash: { "rm *": "deny" } } },
      ".env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    const { permissions } = await readReasonix();
    expect(permissions.allow).toEqual(["read_file(src/**)"]);
    expect(permissions.deny).toEqual(["Bash(rm *)", "read_file(*.pem)", "read_file(.env)"]);
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["reasonix"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("lets permissions allow win on overlapping pattern, warns once per duplicate, and settles under --check", async () => {
    await writeSources(
      { permission: { read: { ".env": "allow", "src/**": "allow" }, bash: { "rm *": "deny" } } },
      ".env\n.env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode", "reasonix"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({
      allow: ["Read(.env)", "Read(src/**)"],
      deny: ["Bash(rm *)", "Read(*.pem)"],
    });
    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file(.env)", "read_file(src/**)"],
      deny: ["Bash(rm *)", "read_file(*.pem)"],
    });
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(.env)" because permissions rules for this file take precedence.`,
    );
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Reasonix ignore: skipping "read_file(.env)" because permissions rules for this file take precedence.`,
    );
    await expectCheckClean(["claudecode", "reasonix"]);
  });

  it("removes stale Read entries when deleted from .aiignore and settles under --check", async () => {
    await writeSources(
      { permission: { read: { ".env": "deny", "src/**": "allow" }, bash: { "rm *": "deny" } } },
      ".env\n*.pem\n",
    );
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n");
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    expect((await readClaude()).permissions.deny).toEqual(["Bash(rm *)", "Read(.env)"]);
    expect((await readReasonix()).permissions.deny).toEqual(["Bash(rm *)", "read_file(.env)"]);
    await expectCheckClean(["claudecode", "reasonix"]);
  });

  it("handles claudecode glob aliases rewritten to Read(...) and settles under --check", async () => {
    await writeSources({ permission: { glob: { "*.pem": "allow" } } }, ".env\n*.pem\n");
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({
      allow: ["Read(*.pem)"],
      deny: ["Read(.env)"],
    });
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(*.pem)" because permissions rules for this file take precedence.`,
    );
    await expectCheckClean(["claudecode"]);
  });

  it("handles reasonix rawAllow overrides and settles under --check", async () => {
    await writeSources(
      { permission: { read: { "src/**": "allow" } }, reasonix: { rawAllow: ["read_file(.env)"] } },
      ".env\n*.pem\n",
    );
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: createMockLogger() });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file(.env)", "read_file(src/**)"],
      deny: ["read_file(*.pem)"],
    });
    await expectCheckClean(["reasonix"]);
  });

  it("keeps unnamed ignore denies when permissions has a catch-all read allow", async () => {
    await writeSources({ permission: { read: { "*": "allow" } } }, ".env\n*.pem\n");
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    expect((await readClaude()).permissions).toEqual({
      allow: ["Read"],
      deny: ["Read(*.pem)", "Read(.env)"],
    });
    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file"],
      deny: ["read_file(*.pem)", "read_file(.env)"],
    });
    await expectCheckClean(["claudecode", "reasonix"]);
  });

  it("keeps claudecode fileMode local ignore separate from shared settings.json", async () => {
    await writeSources({ permission: { read: { ".env": "allow" } } }, ".env\n*.pem\n");
    const targets = { claudecode: { ignore: { fileMode: "local" as const }, permissions: true } };
    await generate({ config: makeConfig(testDir, targets), logger: createMockLogger() });

    expect((await readClaude()).permissions).toEqual({ allow: ["Read(.env)"] });
    expect((await readClaude("settings.local.json")).permissions.deny).toEqual([
      "Read(*.pem)",
      "Read(.env)",
    ]);
    await expectCheckClean(targets);
  });

  it("keeps unnamed ignore read_file denies for reasonix in global scope and settles under --check", async () => {
    await writeSources(
      { permission: { read: { ".env": "deny", "src/**": "allow" }, bash: { "rm *": "deny" } } },
      ".env\n*.pem\n",
    );
    await generate({
      config: makeConfig(testDir, ["reasonix"], { global: true }),
      logger: createMockLogger(),
    });

    expect((await readReasonix(join(".reasonix", "config.toml"))).permissions).toEqual({
      allow: ["read_file(src/**)"],
      deny: ["Bash(rm *)", "read_file(*.pem)", "read_file(.env)"],
    });
    await expectCheckClean(["reasonix"], { global: true });
  });

  it("uses claudecode tool-scoped permission block when it overrides shared allow with deny", async () => {
    await writeSources(
      {
        permission: { read: { ".env": "allow" } },
        claudecode: { permission: { read: { ".env": "deny" } } },
      },
      ".env\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({ deny: ["Read(.env)"] });
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["claudecode"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("uses claudecode tool-scoped permission block when only it names the ignored pattern", async () => {
    await writeSources(
      {
        permission: { bash: { "rm *": "deny" } },
        claudecode: { permission: { read: { ".env": "allow" } } },
      },
      ".env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({
      allow: ["Read(.env)"],
      deny: ["Bash(rm *)", "Read(*.pem)"],
    });
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(.env)" because permissions rules for this file take precedence.`,
    );
    await expectCheckClean(["claudecode"]);
  });

  it("uses reasonix tool-scoped permission block when it overrides shared allow with deny", async () => {
    await writeSources(
      {
        permission: { read: { ".env": "allow" } },
        reasonix: { permission: { read: { ".env": "deny" } } },
      },
      ".env\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    expect((await readReasonix()).permissions).toEqual({ deny: ["read_file(.env)"] });
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["reasonix"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("uses reasonix tool-scoped permission block when only it names the ignored pattern", async () => {
    await writeSources(
      {
        permission: { bash: { "rm *": "deny" } },
        reasonix: { permission: { read: { ".env": "allow" } } },
      },
      ".env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file(.env)"],
      deny: ["Bash(rm *)", "read_file(*.pem)"],
    });
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Reasonix ignore: skipping "read_file(.env)" because permissions rules for this file take precedence.`,
    );
    await expectCheckClean(["reasonix"]);
  });

  it("matches ignore catch-all '*' against bare Read/read_file allow and settles under --check", async () => {
    await writeSources({ permission: { read: { "*": "allow" } } }, "*\n");
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode", "reasonix"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({ allow: ["Read"] });
    expect((await readReasonix()).permissions).toEqual({ allow: ["read_file"] });
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(*)" because permissions rules for this file take precedence.`,
    );
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Reasonix ignore: skipping "read_file(*)" because permissions rules for this file take precedence.`,
    );
    await expectCheckClean(["claudecode", "reasonix"]);
  });

  it("matches ignore catch-all '*' against bare Read/read_file deny and settles under --check", async () => {
    await writeSources({ permission: { read: { "*": "deny" } } }, "*\n");
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    expect((await readClaude()).permissions).toEqual({ deny: ["Read"] });
    expect((await readReasonix()).permissions).toEqual({ deny: ["read_file"] });

    const checkLogger = await expectCheckClean(["claudecode", "reasonix"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("does not emit duplicate conversion warnings via fallback logger for reasonix", async () => {
    await writeSources(
      { permission: { "*": { ".env": "deny" }, read: { ".env": "allow" } } },
      ".env\n",
    );
    const fallbackWarnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    expect(fallbackWarnSpy).not.toHaveBeenCalled();
    expect(genLogger.warn).toHaveBeenCalled();
  });

  it("keeps ignore denies when reasonix rawAllow/rawAsk are used without a read category", async () => {
    await writeSources(
      {
        permission: { bash: { ls: "allow" } },
        reasonix: {
          rawAllow: ["read_file(.env)"],
          rawAsk: ["read_file(*.pem)"],
        },
      },
      ".env\n*.pem\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["Bash(ls)", "read_file(.env)"],
      ask: ["read_file(*.pem)"],
      deny: ["read_file(*.pem)", "read_file(.env)"],
    });
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["reasonix"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps catch-all ignore deny when reasonix rawAllow has bare read_file without a read category", async () => {
    await writeSources(
      {
        permission: { bash: { ls: "allow" } },
        reasonix: { rawAllow: ["read_file"] },
      },
      "*\n",
    );
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["Bash(ls)", "read_file"],
      deny: ["read_file(*)"],
    });
    expect(genLogger.warn).not.toHaveBeenCalled();

    await expectCheckClean(["reasonix"]);
  });

  it("settles after the first run for '*' in .aiignore with reasonix rawDeny: ['read_file'] and no read category", async () => {
    await writeSources(
      {
        permission: { bash: { ls: "allow" } },
        reasonix: { rawDeny: ["read_file"] },
      },
      "*\n",
    );
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: createMockLogger() });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["Bash(ls)"],
      deny: ["read_file"],
    });
    await expectCheckClean(["reasonix"]);
  });

  it("settles under --check for '*.pem' in .aiignore with reasonix rawDeny: ['read_file(*)']", async () => {
    await writeSources(
      {
        permission: { read: { "src/**": "allow" } },
        reasonix: { rawDeny: ["read_file(*)"] },
      },
      "*.pem\n",
    );
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: createMockLogger() });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file(src/**)"],
      deny: ["read_file(*)", "read_file(*.pem)"],
    });
    await expectCheckClean(["reasonix"]);
  });

  it("settles under --check for reasonix rawDeny: ['Read(.env)']", async () => {
    await writeSources(
      {
        permission: { read: { "src/**": "allow" } },
        reasonix: { rawDeny: ["Read(.env)"] },
      },
      "*.pem\n",
    );
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: createMockLogger() });

    expect((await readReasonix()).permissions).toEqual({
      allow: ["read_file(src/**)"],
      deny: ["Read(.env)", "read_file(*.pem)"],
    });
    await expectCheckClean(["reasonix"]);
  });

  it("does not emit a false overwrite warning on first run for '*' in .aiignore with read '*': 'deny'", async () => {
    await writeSources({ permission: { read: { "*": "deny" } } }, "*\n");
    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode", "reasonix"]), logger: genLogger });

    expect((await readClaude()).permissions).toEqual({ deny: ["Read"] });
    expect((await readReasonix()).permissions).toEqual({ deny: ["read_file"] });
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = await expectCheckClean(["claudecode", "reasonix"]);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps ignore deny for ask patterns if a step between ignore and permissions fails, then settles", async () => {
    await writeSources({ permission: { read: { ".env": "ask" } } }, ".env\n");
    await writeFileContent(
      join(testDir, ".rulesync", "mcp.jsonc"),
      JSON.stringify({ mcpServers: { demo: { command: "echo" } } }),
    );
    // Malformed .mcp.json throws during the mcp step (after ignore, before permissions).
    await writeFileContent(join(testDir, ".mcp.json"), "{ invalid json");

    await expect(
      generate({
        config: makeConfig(testDir, ["claudecode", "reasonix"], {
          features: ["ignore", "mcp", "permissions"],
        }),
        logger: createMockLogger(),
      }),
    ).rejects.toThrow();

    expect((await readClaude()).permissions.deny).toEqual(["Read(.env)"]);
    expect((await readReasonix()).permissions.deny).toEqual(["read_file(.env)"]);

    await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"], {
        features: ["ignore", "mcp", "permissions"],
      }),
      logger: createMockLogger(),
    });

    expect((await readClaude()).permissions).toEqual({ ask: ["Read(.env)"] });
    expect((await readReasonix()).permissions).toEqual({ ask: ["read_file(.env)"] });

    const checkLogger = await expectCheckClean(["claudecode", "reasonix"], {
      features: ["ignore", "mcp", "permissions"],
    });
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("truncates the skipping warning when many ignore entries are overridden by permissions", async () => {
    const patterns = Array.from({ length: 12 }, (_, i) => `secret-${i}.env`);
    const readRules = Object.fromEntries(patterns.map((p) => [p, "allow"]));
    await writeSources({ permission: { read: readRules } }, `${patterns.join("\n")}\n`);

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode", "reasonix"]), logger: genLogger });

    const warnings = genLogger.warn.mock.calls.map(([msg]) => String(msg));
    const claudeWarning = warnings.find((w) => w.startsWith("Claude Code ignore: skipping"));
    const reasonixWarning = warnings.find((w) => w.startsWith("Reasonix ignore: skipping"));
    expect(claudeWarning).toContain("and 7 more");
    expect(claudeWarning).not.toContain("secret-11.env");
    expect(reasonixWarning).toContain("and 7 more");
    expect(reasonixWarning).not.toContain("secret-11.env");
  });
});
