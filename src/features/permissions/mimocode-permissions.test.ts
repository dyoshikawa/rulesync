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
