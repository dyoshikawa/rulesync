import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import { parseJsonc } from "../utils/jsonc.js";
import { generate } from "./generate.js";
import { importFromTool } from "./import.js";

const BOM = "\uFEFF";

type Targets = NonNullable<ConfigParams["targets"]>;
type Features = NonNullable<ConfigParams["features"]>;

describe("tool files that start with a byte order mark", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    await writeFileContent(
      join(testDir, ".rulesync", "mcp.jsonc"),
      JSON.stringify({ mcpServers: { local: { command: "node" } } }),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "permissions.jsonc"),
      JSON.stringify({ permission: { bash: { "rm *": "deny" } } }),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "hooks.jsonc"),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "echo start" }] } }),
    );
    await writeFileContent(join(testDir, ".rulesync", ".aiignore"), "secrets/**\n");
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const createConfig = (params: Partial<ConfigParams>): Config =>
    new Config({
      outputRoots: [testDir],
      inputRoots: [join(testDir, ".rulesync")],
      targets: ["claudecode"],
      features: ["permissions"],
      verbose: false,
      delete: false,
      ...params,
    });

  it.each<{ path: string; targets: Targets; features: Features; written: string[] }>([
    {
      path: ".claude/settings.json",
      targets: ["claudecode"],
      features: ["permissions", "hooks", "ignore"],
      written: ["rm *", "echo start", "secrets/**"],
    },
    {
      path: ".qwen/settings.json",
      targets: ["qwencode"],
      features: ["mcp", "permissions", "hooks"],
      written: ["node", "rm *", "echo start"],
    },
    { path: ".pi/mcp.json", targets: ["pi"], features: ["mcp"], written: ["node"] },
    { path: ".mcp.json", targets: ["claudecode"], features: ["mcp"], written: ["node"] },
    // The permissions writer writes the whole file.
    {
      path: "kilo.jsonc",
      targets: ["kilo"],
      features: ["mcp", "permissions"],
      written: ["node", "rm *"],
    },
    {
      path: ".cursor/cli.json",
      targets: ["cursor"],
      features: ["permissions"],
      written: ["rm *"],
    },
  ])("writes $path whole, without the mark", async ({ path, targets, features, written }) => {
    const filePath = join(testDir, path);
    await writeFileContent(filePath, `${BOM}{"userKey":"kept"}`);
    const params = { targets, features };

    const first = await generate({ config: createConfig(params), logger: createMockLogger() });
    expect(first.hasDiff).toBe(true);

    const content = await readFileContent(filePath);
    expect(content.startsWith("{")).toBe(true);
    expect(JSON.parse(content)).toMatchObject({ userKey: "kept" });
    for (const text of written) {
      expect(content).toContain(text);
    }

    // A mark that comes back is found by --check and removed again.
    const second = await generate({ config: createConfig(params), logger: createMockLogger() });
    expect(second.hasDiff).toBe(false);
    await writeFileContent(filePath, BOM + content);
    const check = await generate({
      config: createConfig({ ...params, check: true }),
      logger: createMockLogger(),
    });
    expect(check.hasDiff).toBe(true);
    await generate({ config: createConfig(params), logger: createMockLogger() });
    expect(await readFileContent(filePath)).toBe(content);
  });

  it.each<{ path: string; targets: Targets; features: Features; written: string[] }>([
    {
      path: "opencode.jsonc",
      targets: ["opencode"],
      features: ["mcp", "permissions"],
      written: ["node", "rm *"],
    },
    {
      path: ".amp/settings.json",
      targets: ["amp"],
      features: ["mcp", "permissions"],
      written: ["node"],
    },
    {
      path: ".zed/settings.json",
      targets: ["zed"],
      features: ["mcp", "ignore"],
      written: ["node", "secrets/**"],
    },
  ])(
    "edits the JSONC file $path in place, keeping the mark and the comments",
    async ({ path, targets, features, written }) => {
      const filePath = join(testDir, path);
      await writeFileContent(filePath, `${BOM}// Mine.\n{\n  "userKey": "kept", // Too.\n}\n`);
      const params = { targets, features };

      await generate({ config: createConfig(params), logger: createMockLogger() });

      const content = await readFileContent(filePath);
      expect(content.startsWith(`${BOM}// Mine.\n{`)).toBe(true);
      expect(content).toContain("// Too.");
      expect(parseJsonc(content)).toMatchObject({ userKey: "kept" });
      for (const text of written) {
        expect(content).toContain(text);
      }

      const check = await generate({
        config: createConfig({ ...params, check: true }),
        logger: createMockLogger(),
      });
      expect(check.hasDiff).toBe(false);
    },
  );

  it.each([
    ["claudecode", "permissions", ".claude/settings.json"],
    ["qwencode", "permissions", ".qwen/settings.json"],
    ["kilo", "permissions", "kilo.jsonc"],
    ["zed", "mcp", ".zed/settings.json"],
    ["amp", "mcp", ".amp/settings.json"],
    ["pi", "mcp", ".pi/mcp.json"],
  ] as const)("refuses a malformed %s %s file", async (target, feature, path) => {
    const malformed = `${BOM}{"permissions": {"deny": ["Read(.env)"]}`;
    await writeFileContent(join(testDir, path), malformed);

    await expect(
      generate({
        config: createConfig({ targets: [target], features: [feature] }),
        logger: createMockLogger(),
      }),
    ).rejects.toThrow(/pars/);

    expect(await readFileContent(join(testDir, path))).toBe(malformed);
  });

  it("imports the deny rules of a settings file with the mark", async () => {
    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      `${BOM}{"permissions":{"deny":["Bash(curl *)"]}}`,
    );

    await importFromTool({
      config: createConfig({}),
      tool: "claudecode",
      logger: createMockLogger(),
    });

    expect(
      parseJsonc(await readFileContent(join(testDir, ".rulesync", "permissions.jsonc"))),
    ).toMatchObject({ permission: { bash: { "curl *": "deny" } } });
  });
});
