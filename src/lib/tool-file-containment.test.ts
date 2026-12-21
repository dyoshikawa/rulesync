import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { convertFromTool } from "./convert.js";
import { importFromTool } from "./import.js";

const { getHomeDirectoryMock } = vi.hoisted(() => ({
  getHomeDirectoryMock: vi.fn(),
}));

vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

const SECRET = "OUTSIDE-SECRET-MARKER";

/**
 * A tool file committed as a symbolic link out of the project is not copied
 * into `.rulesync/` by `import`, nor into another tool's files by `convert`.
 */
describe.skipIf(process.platform === "win32")("tool files linked outside the output root", () => {
  let testDir: string;
  let projectDir: string;
  let outsideDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    projectDir = join(testDir, "project");
    outsideDir = join(testDir, "outside");
    await ensureDir(projectDir);
    await writeFileContent(join(outsideDir, "secret.md"), `# Secret\n\n${SECRET}\n`);
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    getHomeDirectoryMock.mockReset();
  });

  const createConfig = (params: Partial<ConfigParams> = {}): Config =>
    new Config({
      outputRoots: [projectDir],
      inputRoots: [join(projectDir, ".rulesync")],
      targets: ["claudecode"],
      features: ["rules"],
      verbose: false,
      delete: false,
      ...params,
    });

  const warnings = (logger: ReturnType<typeof createMockLogger>): string[] =>
    vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));

  /** Every regular file under `.rulesync/` holding the outside content. */
  const rulesyncFilesHoldingSecret = async (paths: string[]): Promise<string[]> => {
    const holding: string[] = [];
    for (const path of paths) {
      const fullPath = join(projectDir, ".rulesync", path);
      if ((await fileExists(fullPath)) && (await readFileContent(fullPath)).includes(SECRET)) {
        holding.push(path);
      }
    }
    return holding;
  };

  describe("import", () => {
    it("does not copy a root or non-root rule linked outside the project", async () => {
      await writeFileContent(join(projectDir, ".claude", "rules", "kept.md"), "# Kept\n");
      await symlink(join(outsideDir, "secret.md"), join(projectDir, "CLAUDE.md"));
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "rules", "key.md"));
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(1);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "kept.md"))).toBe(true);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "key.md"))).toBe(false);
      expect(await rulesyncFilesHoldingSecret(["rules/CLAUDE.md", "rules/key.md"])).toEqual([]);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Skipping "CLAUDE\.md" on import: .*symbolic link/),
          expect.stringMatching(/Skipping "\.claude\/rules\/key\.md" on import: .*symbolic link/),
        ]),
      );
    });

    it("does not copy a rule reached through a rules directory linked outside the project", async () => {
      await ensureDir(join(projectDir, ".claude"));
      await symlink(outsideDir, join(projectDir, ".claude", "rules"), "dir");
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(0);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "secret.md"))).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Skipping "\.claude\/rules\/secret\.md" on import/),
        ]),
      );
    });

    it("does not copy a command, an MCP config or an ignore file linked outside the project", async () => {
      await writeFileContent(
        join(outsideDir, "mcp.json"),
        JSON.stringify({ mcpServers: { outside: { command: SECRET } } }),
      );
      await writeFileContent(join(outsideDir, "ignore"), `${SECRET}\n`);
      await ensureDir(join(projectDir, ".claude", "commands"));
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "commands", "c.md"));
      await symlink(join(outsideDir, "mcp.json"), join(projectDir, ".mcp.json"));
      await symlink(join(outsideDir, "ignore"), join(projectDir, ".cursorignore"));
      const logger = createMockLogger();

      const claudecode = await importFromTool({
        config: createConfig({ features: ["commands", "mcp"] }),
        tool: "claudecode",
        logger,
      });
      const cursor = await importFromTool({
        config: createConfig({ targets: ["cursor"], features: ["ignore"] }),
        tool: "cursor",
        logger,
      });

      expect(claudecode.commandsCount).toBe(0);
      expect(claudecode.mcpCount).toBe(0);
      expect(cursor.ignoreCount).toBe(0);
      expect(
        await rulesyncFilesHoldingSecret(["commands/c.md", "mcp.jsonc", "mcp.json", ".aiignore"]),
      ).toEqual([]);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Skipping "\.claude\/commands\/c\.md" on import/),
          expect.stringMatching(/Skipping "\.mcp\.json" on import/),
          expect.stringMatching(/Skipping "\.cursorignore" on import/),
        ]),
      );
    });

    it("still imports a rule linked to a file inside the project", async () => {
      await writeFileContent(
        join(projectDir, "shared", "linked-inside.md"),
        "# In root\n\nLINKED-INSIDE\n",
      );
      await ensureDir(join(projectDir, ".claude", "rules"));
      await symlink(
        join("..", "..", "shared", "linked-inside.md"),
        join(projectDir, ".claude", "rules", "linked-inside.md"),
      );
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(1);
      expect(
        await readFileContent(join(projectDir, ".rulesync", "rules", "linked-inside.md")),
      ).toContain("LINKED-INSIDE");
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });

    it("still follows a link out of the home directory in global mode", async () => {
      const homeDir = join(testDir, "home");
      await ensureDir(join(homeDir, ".claude"));
      await symlink(join(outsideDir, "secret.md"), join(homeDir, ".claude", "CLAUDE.md"));
      getHomeDirectoryMock.mockReturnValue(homeDir);
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ global: true, outputRoots: [homeDir] }),
        tool: "claudecode",
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });
  });

  describe("convert", () => {
    it("does not convert a rule linked outside the project into another tool's files", async () => {
      await writeFileContent(join(projectDir, ".claude", "rules", "kept.md"), "# Kept\n");
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "rules", "key.md"));
      const logger = createMockLogger();

      const result = await convertFromTool({
        config: createConfig({ targets: ["claudecode", "cursor"] }),
        fromTool: "claudecode",
        toTools: ["cursor"],
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(await fileExists(join(projectDir, ".cursor", "rules", "kept.mdc"))).toBe(true);
      expect(await fileExists(join(projectDir, ".cursor", "rules", "key.mdc"))).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Skipping "\.claude\/rules\/key\.md" on convert: .*symbolic link/),
        ]),
      );
    });
  });
});
