import { join } from "node:path";

import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { MimocodePermissions } from "./mimocode-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

describe("MimocodePermissions", () => {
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

  it("should resolve project and global settable paths to mimocode.json", () => {
    expect(MimocodePermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".mimocode",
      relativeFilePath: "mimocode.json",
    });
    expect(MimocodePermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "mimocode"),
      relativeFilePath: "mimocode.json",
    });
  });

  it("should compare the key order of its permission map when checking for changes", async () => {
    // The last matching rule applies, in key order across keys and within each.
    const permissions = await MimocodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { "rm *": "deny" } } }),
      }),
    });

    expect(permissions.getOrderedKeyPaths()).toEqual([["permission"]]);
  });

  describe("subagent launches", () => {
    const generate = async (config: unknown, logger?: { warn: ReturnType<typeof vi.fn> }) =>
      MimocodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify(config),
        }),
        logger: logger as any,
      });
    const importPermission = async (permission: unknown) => {
      await writeFileContent(
        join(testDir, ".mimocode", "mimocode.json"),
        JSON.stringify({ permission }),
      );
      return (await MimocodePermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();
    };

    it("should write agent rules under the actor key MiMo Code asks for, and task", async () => {
      const agent = { "*": "ask", reviewer: "deny" };
      const instance = await generate({ permission: { agent } });

      expect(instance.getJson().permission).toEqual({ actor: agent, task: agent });
      expect(await importPermission(instance.getJson().permission)).toEqual({
        permission: { agent },
      });
    });

    it("should not lift an all-tools restriction for actor, which nothing did before", async () => {
      const logger = { warn: vi.fn() };
      const config = { permission: { "*": { "*": "ask" }, agent: { "*": "allow", x: "deny" } } };
      const instance = await generate(config, logger);

      expect(instance.getJson().permission).toEqual({
        "*": { "*": "ask" },
        actor: { "*": "ask", x: "deny" },
        task: { "*": "allow", x: "deny" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Set mimocode.permission.actor to loosen it."),
      );

      const overridden = await generate({
        ...config,
        mimocode: { permission: { actor: "allow" } },
      });
      expect(overridden.getJson().permission).toMatchObject({ actor: "allow" });
    });

    it("should import actor as agent, and task only when it is the same or alone", async () => {
      expect(await importPermission({ actor: "ask", task: "allow" })).toEqual({
        permission: { agent: { "*": "ask" } },
        mimocode: { permission: { task: "allow" } },
      });
      // An allow under a stricter `*`, which generate would not write again.
      expect(await importPermission({ "*": "ask", actor: "allow" })).toEqual({
        permission: { "*": { "*": "ask" } },
        mimocode: { permission: { actor: "allow" } },
      });
      expect(await importPermission({ "*": "ask", actor: "allow", task: "allow" })).toEqual({
        permission: { "*": { "*": "ask" }, agent: { "*": "allow" } },
        mimocode: { permission: { actor: "allow" } },
      });
      // What earlier rulesync versions wrote.
      expect(await importPermission({ task: "deny" })).toEqual({
        permission: { agent: { "*": "deny" } },
      });
    });

    it("should name the actor key of the block for the agent category", () => {
      expect(MimocodePermissions.importedCategoryScope("agent")).toEqual({
        overrideKey: "actor",
        foldedKeys: ["task"],
      });
    });
  });

  it("should apply the mimocode override block and ignore the opencode one", async () => {
    await writeFileContent(
      join(testDir, ".mimocode", "mimocode.jsonc"),
      JSON.stringify({ model: "x" }),
    );
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        mimocode: { permission: { doom_loop: "deny" } },
        opencode: { permission: { doom_loop: "ask" } },
      }),
    });

    const instance = await MimocodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(instance).toBeInstanceOf(MimocodePermissions);
    expect(instance.getRelativeFilePath()).toBe("mimocode.jsonc");
    expect(json.model).toBe("x");
    expect(json.permission.bash["git *"]).toBe("allow");
    expect(json.permission.doom_loop).toBe("deny");
  });

  it("should move a category's own deny after a later looser rule it overlaps, with a warning", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "rm *": "deny", "*": "allow" } },
      }),
    });

    const instance = await MimocodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.entries(json.permission.bash)).toEqual([
      ["*", "allow"],
      ["rm *", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("mimocode.permission.<key>"));
  });

  it("should restate an all-tools restriction at the end of a mimocode override category", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { "*": { ".env": "deny" }, read: { "*": "ask" } },
        mimocode: { permission: { read: "allow" } },
      }),
    });

    const instance = await MimocodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.entries(json.permission.read)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
  });

  describe("all-tools key order", () => {
    const generate = async (config: unknown) =>
      JSON.parse(
        (
          await MimocodePermissions.fromRulesyncPermissions({
            outputRoot: testDir,
            rulesyncPermissions: new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
              fileContent: JSON.stringify(config),
            }),
          })
        ).getFileContent(),
      ).permission;

    it("should keep the action of a single-action key no restated restriction can match", async () => {
      const actionOnly = {
        todowrite: "allow",
        question: "allow",
        webfetch: "allow",
        doom_loop: "allow",
      };

      expect(
        await generate({
          permission: { "*": { ".env": "deny" }, read: { "*": "allow" } },
          mimocode: { permission: actionOnly },
        }),
      ).toMatchObject(actionOnly);
    });

    it("should restate a `*` ask as a deny where the `*` key's own catch-all denies it", async () => {
      expect(
        await generate({
          permission: { "*": { "*": "ask" }, read: { "**/*.md": "allow" } },
          mimocode: { permission: { "*": { "secrets/**": "ask", "*": "deny" } } },
        }),
      ).toEqual({
        "*": { "secrets/**": "ask", "*": "deny" },
        read: { "**/*.md": "allow", "secrets/**": "deny" },
      });
      expect(
        await generate({ permission: { "*": { "*.env": "ask" }, bash: { "*": "deny" } } }),
      ).toEqual({ "*": { "*.env": "ask" }, bash: { "*": "deny", "*.env": "deny" } });
    });

    it("should write the stricter order over an existing config an older rulesync wrote", async () => {
      const regenerate = async ({ existing, source }: { existing: string; source: unknown }) => {
        await writeFileContent(join(testDir, ".mimocode", "mimocode.jsonc"), existing);
        return (
          await MimocodePermissions.fromRulesyncPermissions({
            outputRoot: testDir,
            rulesyncPermissions: new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
              fileContent: JSON.stringify(source),
            }),
          })
        ).getFileContent();
      };
      const entries = (text: string) =>
        JSON.stringify(parseJsonc(text), (_key, value: unknown) =>
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? Object.entries(value)
            : value,
        );

      // (a) A key's own deny before its catch-all allow.
      const inKey = await regenerate({
        existing:
          '{\n  // The model.\n  "model": "x",\n  "permission": { "bash": { "rm *": "deny", "*": "allow" } }\n}\n',
        source: { permission: { bash: { "rm *": "deny", "*": "allow" } } },
      });
      expect(entries(inKey)).toBe(
        entries(
          JSON.stringify({ model: "x", permission: { bash: { "*": "allow", "rm *": "deny" } } }),
        ),
      );
      expect(inKey).toContain("// The model.");

      // (b) The `*` key written after another key; (c) the source now writes it first.
      const stale = '{ "permission": { "bash": { "rm *": "deny" }, "*": { "*": "allow" } } }';
      const expected = entries(
        JSON.stringify({ permission: { "*": { "*": "allow" }, bash: { "rm *": "deny" } } }),
      );
      for (const permission of [
        { bash: { "rm *": "deny" }, "*": { "*": "allow" } },
        { "*": { "*": "allow" }, bash: { "rm *": "deny" } },
      ]) {
        expect(entries(await regenerate({ existing: stale, source: { permission } }))).toBe(
          expected,
        );
      }
    });

    it("should write the `*` key first when it is written after another key", async () => {
      const permission = await generate({
        permission: { bash: { "rm *": "deny" } },
        mimocode: { permission: { "*": "allow" } },
      });

      expect(Object.keys(permission)).toEqual(["*", "bash"]);
      expect(permission.bash).toEqual({ "rm *": "deny" });
    });
  });

  it("should import tool-only permission keys under the mimocode block", async () => {
    await writeFileContent(
      join(testDir, ".mimocode", "mimocode.jsonc"),
      JSON.stringify({ permission: { bash: { "git *": "allow" }, doom_loop: "deny" } }),
    );

    const instance = await MimocodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = JSON.parse(instance.toRulesyncPermissions().getFileContent());

    expect(rulesync.permission.bash["git *"]).toBe("allow");
    expect(rulesync.mimocode).toEqual({ permission: { doom_loop: "deny" } });
    expect(rulesync.opencode).toBeUndefined();
  });
});
