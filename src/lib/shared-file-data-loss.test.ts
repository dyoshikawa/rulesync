import { join } from "node:path";

import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ClaudecodeIgnore } from "../features/ignore/claudecode-ignore.js";
import { ReasonixIgnore } from "../features/ignore/reasonix-ignore.js";
import { RulesyncIgnore } from "../features/ignore/rulesync-ignore.js";
import { KiloMcp } from "../features/mcp/kilo-mcp.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { PiModels } from "../features/models/pi-models.js";
import { ClaudecodePermissions } from "../features/permissions/claudecode-permissions.js";
import { KiloPermissions } from "../features/permissions/kilo-permissions.js";
import { PiPermissions } from "../features/permissions/pi-permissions.js";
import { ReasonixPermissions } from "../features/permissions/reasonix-permissions.js";
import { RulesyncPermissions } from "../features/permissions/rulesync-permissions.js";
import { rulesyncModelsFixture } from "../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../utils/file.js";

/**
 * Integration regression tests for the execution-order constraints documented in
 * `generate.ts`. Unlike the orchestration-order tests in `generate.test.ts` —
 * which mock the processors and only assert `invocationCallOrder` — these tests
 * exercise the *real* tool-file read-modify-write logic against a temp dir, so
 * they actually fail if a writer drops the other feature's data from the shared
 * file. They are the genuine data-loss guards the order tests stand in for.
 */
describe("shared output file data-loss regressions", () => {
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

  describe(".claude/settings.json (ignore before permissions)", () => {
    it("preserves ignore-written Read deny entries when permissions writes afterward", async () => {
      // 1. ignore feature writes its Read(...) deny entries to settings.json.
      const rulesyncIgnore = new RulesyncIgnore({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
        fileContent: ".env\nsecrets/**",
      });
      const ignore = await ClaudecodeIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore,
        options: {},
      });
      await writeFileContent(ignore.getFilePath(), ignore.getFileContent());

      // 2. permissions feature reads that same settings.json and merges in its
      //    own (Bash) entries. "Read" is NOT managed by this config, so the
      //    ignore-written Read deny entries must survive.
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "rm *": "deny" },
          },
        }),
      });
      const permissions = await ClaudecodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      await writeFileContent(permissions.getFilePath(), permissions.getFileContent());

      // 3. The on-disk file must contain BOTH features' data.
      const finalContent = await readFileContent(join(testDir, ".claude", "settings.json"));
      const settings = JSON.parse(finalContent);
      expect(settings.permissions.deny).toContain("Read(.env)");
      expect(settings.permissions.deny).toContain("Read(secrets/**)");
      expect(settings.permissions.deny).toContain("Bash(rm *)");
    });
  });

  describe("reasonix.toml (ignore before permissions)", () => {
    const writeIgnore = async (): Promise<void> => {
      const rulesyncIgnore = new RulesyncIgnore({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
        fileContent: ".env\nsecrets/**",
      });
      const ignore = await ReasonixIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore,
      });
      await writeFileContent(ignore.getFilePath(), ignore.getFileContent());
    };

    const writePermissions = async (permission: Record<string, unknown>): Promise<void> => {
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission }),
      });
      const permissions = await ReasonixPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      await writeFileContent(permissions.getFilePath(), permissions.getFileContent());
    };

    const readConfig = async (): Promise<{ permissions?: { deny?: string[] } }> =>
      parseToml(await readFileContent(join(testDir, "reasonix.toml"))) as {
        permissions?: { deny?: string[] };
      };

    it("preserves ignore-written read deny entries when permissions writes afterward", async () => {
      await writeIgnore();
      // "read" is NOT managed by this permissions config, so the ignore-written
      // read_file deny entries must survive alongside the Bash entry.
      await writePermissions({ bash: { "rm *": "deny" } });

      const config = await readConfig();
      expect(config.permissions?.deny).toContain("read_file(.env)");
      expect(config.permissions?.deny).toContain("read_file(secrets/**)");
      expect(config.permissions?.deny).toContain("Bash(rm *)");
    });

    it("lets permissions' explicit read rules win over ignore-derived denies", async () => {
      await writeIgnore();
      // Documented cross-feature rule (same as .claude/settings.json): once the
      // permissions config manages the `read` category, its rules are
      // authoritative and the ignore-derived read_file denies are replaced.
      await writePermissions({ read: { "**/*.pem": "deny" } });

      const config = await readConfig();
      expect(config.permissions?.deny).toEqual(["read_file(**/*.pem)"]);
    });

    it("preserves the mcp plugins block written before either feature", async () => {
      await writeFileContent(
        join(testDir, "reasonix.toml"),
        '[[plugins]]\nname = "example"\ncommand = "node"\n',
      );
      await writeIgnore();
      await writePermissions({ bash: { "rm *": "deny" } });

      const config = (await readConfig()) as Awaited<ReturnType<typeof readConfig>> & {
        plugins?: unknown[];
      };
      expect(config.plugins).toEqual([{ name: "example", command: "node" }]);
      expect(config.permissions?.deny).toContain("read_file(.env)");
    });
  });

  describe("kilo.jsonc (mcp before rules)", () => {
    it("preserves the mcp/permission block when rules registers instructions afterward", async () => {
      // 1. mcp feature writes the `mcp` (and `permission`) block to kilo.jsonc.
      //    `enabledTools` produces a `permission` key so we can assert it is
      //    preserved too, not just the `mcp` block.
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "test-server": {
              command: "node",
              args: ["server.js"],
              enabledTools: ["search"],
            },
          },
        }),
      });
      const mcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      await writeFileContent(mcp.getFilePath(), mcp.getFileContent());

      // 2. rules feature registers non-root rules in the `instructions` key of the
      //    same kilo.jsonc. This read-modify-write must preserve the mcp block.
      const rules = await KiloMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [join(".kilo", "rules", "coding.md")],
      });
      if (rules === null) throw new Error("expected a registrar result");
      await writeFileContent(rules.getFilePath(), rules.getFileContent());

      // 3. The on-disk file must contain BOTH the mcp/permission block and the
      //    instructions.
      const finalContent = await readFileContent(join(testDir, "kilo.jsonc"));
      const kilo = JSON.parse(finalContent);
      expect(kilo.mcp["test-server"]).toBeDefined();
      expect(kilo.mcp["test-server"].type).toBe("local");
      expect(kilo.permission["test-server_search"]).toBe("allow");
      expect(kilo.instructions).toContain(join(".kilo", "rules", "coding.md"));
    });
  });
  describe("kilo.jsonc (mcp before permissions)", () => {
    const writeMcp = async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            github: { command: "gh-mcp", disabledTools: ["delete_repo"] },
          },
        }),
      });
      const mcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      await writeFileContent(mcp.getFilePath(), mcp.getFileContent());
    };
    const writePermissions = async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "rm *": "deny" }, "*": { "*": "allow" } },
        }),
      });
      const permissions = await KiloPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      await writeFileContent(permissions.getFilePath(), permissions.getFileContent());
    };

    it("keeps an MCP disabledTools deny after the permissions catch-all", async () => {
      // Kilo evaluates `permission` last-match-wins in key order, so the
      // catch-all the permissions feature appends must not end up after the deny.
      await writeMcp();
      await writePermissions();
      // A regenerate must keep the order too.
      await writeMcp();
      await writePermissions();

      const kilo = JSON.parse(await readFileContent(join(testDir, "kilo.jsonc")));
      expect(kilo.permission).toEqual({
        "*": { "*": "allow" },
        github_delete_repo: "deny",
        bash: { "rm *": "deny" },
      });
      expect(Object.keys(kilo.permission).at(-1)).toBe("github_delete_repo");
    });
  });

  describe("~/.pi/agent/settings.json (models before permissions)", () => {
    it("keeps the models default when permissions writes defaultTools afterward", async () => {
      const [settings] = await PiModels.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncModels: rulesyncModelsFixture(testDir),
      });
      await writeFileContent(settings!.getFilePath(), settings!.getFileContent());

      const permissions = await PiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: true,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission: {}, pi: { defaultTools: ["read"] } }),
        }),
      });
      await writeFileContent(permissions.getFilePath(), permissions.getFileContent());

      const written = JSON.parse(
        await readFileContent(join(testDir, ".pi", "agent", "settings.json")),
      );
      expect(written).toMatchObject({
        defaultProvider: "local",
        defaultModel: "ollama/qwen3-coder:30b",
        defaultTools: ["read"],
      });
    });
  });
});
