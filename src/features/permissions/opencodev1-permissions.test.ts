import { join } from "node:path";

import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { Opencodev1Permissions } from "./opencodev1-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

describe("Opencodev1Permissions", () => {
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

  it("should resolve project and global settable paths", () => {
    expect(Opencodev1Permissions.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
    });
    expect(Opencodev1Permissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "opencode"),
      relativeFilePath: "opencode.json",
    });
  });

  it("should load opencode.jsonc and initialize permission", async () => {
    await writeFileContent(join(testDir, "opencode.jsonc"), JSON.stringify({ model: "x" }));

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const json = instance.getJson();

    expect(instance.getRelativeFilePath()).toBe("opencode.jsonc");
    expect(json.permission).toEqual({});
  });

  it("should merge permission rules from .opencode/opencode.json over the root config", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { bash: { "*": "ask" }, edit: "deny" } }),
    );
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ permission: { bash: { "git *": "allow" }, webfetch: "allow" } }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });

    expect(instance.getRelativeFilePath()).toBe("opencode.json");
    expect(instance.getJson().permission).toEqual({
      bash: { "*": "ask", "git *": "allow" },
      edit: "deny",
      webfetch: "allow",
    });
  });

  it("should compare the key order of its permission map when checking for changes", async () => {
    // The last matching rule applies, in key order across keys and within each.
    const permissions = await Opencodev1Permissions.fromRulesyncPermissions({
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

  it("should order the all-tools rules allow, ask, deny with a warning", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { "*": { "*": "ask", "src/**": "allow" } } }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const json = JSON.parse(instance.getFileContent());
    expect(Object.entries(json.permission["*"])).toEqual([
      ["src/**", "allow"],
      ["*", "ask"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('opencodev1.permission["*"]'));
  });

  it("should warn when .opencode/opencode.json overrides a generated permission key", async () => {
    await writeFileContent(
      join(testDir, ".opencode", "opencode.jsonc"),
      JSON.stringify({ permission: { bash: "allow", webfetch: "deny" } }),
    );
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { bash: { "*": "ask" } } }),
    });
    const logger = { warn: vi.fn() } as any;

    await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'OpenCode merges ".opencode/opencode.jsonc" over the generated "opencode.jsonc", so its values for these generated entries take precedence: "permission" > "bash".',
    );
  });

  it("should merge rulesync permission into existing opencode config", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ model: "x" }));
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          bash: { "*": "ask", "git *": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(instance.getRelativeFilePath()).toBe("opencode.json");
    expect(json.model).toBe("x");
    expect(json.permission.bash["git *"]).toBe("allow");
  });

  it("should import the top-level uniform string permission form (issue #2066)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ permission: "allow" }));

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });

    expect(instance.getJson().permission).toBe("allow");

    const rulesync = instance.toRulesyncPermissions().getJson();
    expect(rulesync.permission).toEqual({ "*": { "*": "allow" } });
  });

  it("should merge the opencode override on top of the shared block (override wins per category)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ model: "x" }));
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          bash: { "*": "ask", "git *": "allow" },
          webfetch: { "*": "ask" },
        },
        opencodev1: {
          permission: {
            external_directory: "deny",
            webfetch: "allow",
          },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    // Shared block carried over untouched.
    expect(json.permission.bash).toEqual({ "*": "ask", "git *": "allow" });
    // OpenCode-only category emitted.
    expect(json.permission.external_directory).toBe("deny");
    // Override wins per category over the shared value.
    expect(json.permission.webfetch).toBe("allow");
  });

  it("should move a category's own deny after a later looser rule it overlaps, with a warning", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          bash: { "rm *": "deny", "*": "allow" },
          read: { ".env": "deny", "*": "allow" },
          edit: { "*": "ask", "src/**": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.entries(json.permission.bash)).toEqual([
      ["*", "allow"],
      ["rm *", "deny"],
    ]);
    expect(Object.entries(json.permission.read)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
    // A category's own catch-all default keeps its allow exceptions after it.
    expect(Object.entries(json.permission.edit)).toEqual([
      ["*", "ask"],
      ["src/**", "allow"],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bash: rm *, read: .env"));
  });

  it("should restate an all-tools restriction at the end of an override category", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { "*": { ".env": "deny" }, read: { "*": "ask" } },
        opencodev1: {
          permission: { read: { "*": "allow" }, doom_loop: "allow", external_directory: "deny" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.entries(json.permission.read)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
    // `doom_loop` is checked against a tool name, which `.env` cannot be.
    expect(json.permission.doom_loop).toBe("allow");
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"doom_loop"'));
    expect(json.permission.external_directory).toBe("deny");
  });

  it("should keep the action of a single-action key no restated restriction can match", async () => {
    const generate = async (config: unknown) => {
      const logger = { warn: vi.fn() } as any;
      const instance = await Opencodev1Permissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify(config),
        }),
        logger,
      });
      return { permission: JSON.parse(instance.getFileContent()).permission, logger };
    };
    const actionOnly = {
      todowrite: "allow",
      question: "allow",
      webfetch: "allow",
      doom_loop: "allow",
    };

    const unrelated = await generate({
      permission: { "*": { "src/**": "ask", ".env": "deny" }, read: { "*": "allow" } },
      opencodev1: { permission: actionOnly },
    });
    expect(unrelated.permission).toMatchObject(actionOnly);
    expect(unrelated.logger.warn).not.toHaveBeenCalled();

    // A command restriction is read as one, not as a tool name for `doom_loop`.
    const command = await generate({
      permission: { "*": { "sudo *": "deny" } },
      opencodev1: { permission: { doom_loop: "allow" } },
    });
    expect(command.permission.doom_loop).toBe("allow");

    // A host-shaped pattern names every URL on that host.
    for (const pattern of ["evil.com", "evil.com/*", "169.254.169.254", "localhost:8080"]) {
      const host = await generate({
        permission: { "*": { [pattern]: "deny" }, webfetch: { "*": "allow" } },
      });
      expect(host.permission.webfetch).toBe("deny");
    }

    // The URLs the key's own patterns leave out fall through to the `*`
    // catch-all, and a restriction that overlaps none of them still applies.
    const fallThrough = await generate({
      permission: { "*": { "*": "deny" }, webfetch: { "https://docs.example.com/*": "allow" } },
    });
    expect(fallThrough.permission.webfetch).toBe("deny");
    const disjoint = await generate({
      permission: {
        "*": { "http://internal/*": "deny" },
        webfetch: { "https://docs.example.com/*": "allow", "https://*.example.com/*": "allow" },
      },
    });
    expect(disjoint.permission.webfetch).toBe("deny");

    // A pattern that can name a URL, or match the `*` todowrite is checked
    // against, still restricts those keys, which collapse to one action.
    const related = await generate({
      permission: { "*": { "https://*": "deny", "**": "ask" } },
      opencodev1: { permission: actionOnly },
    });
    expect(related.permission).toMatchObject({
      todowrite: "ask",
      question: "ask",
      webfetch: "deny",
      doom_loop: "ask",
    });
  });

  it("should regenerate an imported config's single-action keys unchanged", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: {
          "*": { ".env": "deny" },
          read: { "*": "allow" },
          question: "allow",
          todowrite: "allow",
          doom_loop: "ask",
          webfetch: "allow",
        },
      }),
    );
    const imported = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const regenerated = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: imported.toRulesyncPermissions().getFileContent(),
      }),
    });

    expect(JSON.parse(regenerated.getFileContent()).permission).toEqual({
      "*": { ".env": "deny" },
      read: { "*": "allow", ".env": "deny" },
      webfetch: "allow",
      question: "allow",
      todowrite: "allow",
      doom_loop: "ask",
    });
  });

  it("should restate a `*` ask as a deny where the `*` key's own catch-all denies it", async () => {
    const generate = async (config: unknown) =>
      JSON.parse(
        (
          await Opencodev1Permissions.fromRulesyncPermissions({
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

    expect(
      await generate({
        permission: { "*": { "*": "ask" }, read: { "**/*.md": "allow" } },
        opencodev1: { permission: { "*": { "secrets/**": "ask", "*": "deny" } } },
      }),
    ).toEqual({
      "*": { "secrets/**": "ask", "*": "deny" },
      read: { "**/*.md": "allow", "secrets/**": "deny" },
    });
    expect(
      await generate({
        permission: { "*": { "*.pem": "ask" } },
        opencodev1: { permission: { "*": "deny", edit: { "src/**": "allow" } } },
      }),
    ).toEqual({ "*": "deny", edit: { "src/**": "allow", "*.pem": "deny" } });
    // `bash` takes the `*` rules before they are restated, under the same rule.
    expect(
      await generate({ permission: { "*": { "*.env": "ask" }, bash: { "*": "deny" } } }),
    ).toEqual({ "*": { "*.env": "ask" }, bash: { "*": "deny", "*.env": "deny" } });
    expect(
      await generate({
        permission: { "*": { "*": "ask" }, bash: { "git *": "allow" } },
        opencodev1: { permission: { "*": "deny" } },
      }),
    ).toEqual({ "*": "deny", bash: { "*": "deny" } });
  });

  it("should write the stricter order over an existing config an older rulesync wrote", async () => {
    const regenerate = async ({ existing, source }: { existing: string; source: unknown }) => {
      await writeFileContent(join(testDir, "opencode.jsonc"), existing);
      const instance = await Opencodev1Permissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify(source),
        }),
      });
      return instance.getFileContent();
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

    // (b) The `*` key written after another key, from the same source.
    const stale = '{ "permission": { "bash": { "rm *": "deny" }, "*": { "*": "allow" } } }';
    const expected = entries(
      JSON.stringify({ permission: { "*": { "*": "allow" }, bash: { "rm *": "deny" } } }),
    );
    expect(
      entries(
        await regenerate({
          existing: stale,
          source: { permission: { bash: { "rm *": "deny" }, "*": { "*": "allow" } } },
        }),
      ),
    ).toBe(expected);
    // (c) The same stale file, with the source now writing `*` first.
    expect(
      entries(
        await regenerate({
          existing: stale,
          source: { permission: { "*": { "*": "allow" }, bash: { "rm *": "deny" } } },
        }),
      ),
    ).toBe(expected);
  });

  it("should write the `*` key first when it is written after another key", async () => {
    const logger = { warn: vi.fn() } as any;
    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "rm *": "deny" }, read: { "*": "allow" } },
          opencodev1: { permission: { "*": { "*": "allow", ".env": "deny" } } },
        }),
      }),
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.keys(json.permission)).toEqual(["*", "bash", "read"]);
    expect(json.permission.bash).toEqual({ "rm *": "deny" });
    expect(Object.entries(json.permission.read)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The all-tools "*" permission key was written after bash, read.'),
    );
    // Only the shared block can place a `*` key that only the override states.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'add a "*" key at the start of the shared permission block: opencodev1.permission["*"] replaces it there.',
      ),
    );
  });

  it("should generate the documented example without reordering it", async () => {
    const logger = { warn: vi.fn() } as any;
    const permission = {
      bash: { "*": "ask", "git *": "allow", "npm run *": "allow", "rm -rf *": "deny" },
      edit: { "src/**": "allow" },
      read: { ".env": "deny", "credentials/**": "deny" },
    };
    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission }),
      }),
      logger,
    });

    expect(JSON.stringify(JSON.parse(instance.getFileContent()).permission)).toBe(
      JSON.stringify(permission),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should restate the restrictions of an overriding all-tools key in later categories", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { "*": { "*": "ask" }, read: { "*": "allow" } },
        opencodev1: { permission: { "*": { "*": "ask", ".env": "deny" } } },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.keys(json.permission)).toEqual(["*", "read"]);
    expect(Object.entries(json.permission["*"])).toEqual([
      ["*", "ask"],
      [".env", "deny"],
    ]);
    expect(Object.entries(json.permission.read)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
  });

  it("should emit action-only OpenCode permissions as strings (issue #2336)", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "*": "allow" },
          websearch: { "*": "ask" },
          todowrite: { "*": "deny" },
          question: { "*": "allow" },
          doom_loop: { "*": "ask" },
          bash: { "*": "ask", "git *": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const permission = JSON.parse(instance.getFileContent()).permission;

    expect(permission).toEqual({
      webfetch: "allow",
      websearch: "ask",
      todowrite: "deny",
      question: "allow",
      doom_loop: "ask",
      bash: { "*": "ask", "git *": "allow" },
    });
  });

  it("should conservatively collapse unsupported patterns for action-only permissions", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "*": "allow", "https://private.example/**": "deny" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const permission = JSON.parse(instance.getFileContent()).permission;

    expect(permission.webfetch).toBe("deny");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("deny > ask > allow"));
  });

  it("should not expand a pattern-only allow into blanket allow", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "https://trusted.example/**": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const permission = JSON.parse(instance.getFileContent()).permission;

    expect(permission.webfetch).toBe("ask");
    expect(logger.warn).toHaveBeenCalled();
  });

  it("should collapse an empty action-only permission map to deny", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { websearch: {} } }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const permission = JSON.parse(instance.getFileContent()).permission;

    expect(permission.websearch).toBe("deny");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("default allow"));
  });

  it("should route OpenCode-only categories into the opencode override on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: {
          bash: { "git *": "allow" },
          external_directory: "deny",
        },
      }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // Shared canonical category stays in the shared block.
    expect(rulesync.permission.bash).toEqual({ "git *": "allow" });
    expect(rulesync.permission.external_directory).toBeUndefined();
    // OpenCode-only categories move under the override, preserving their shape.
    expect(rulesync.opencodev1?.permission).toEqual({
      external_directory: "deny",
    });
  });

  it("should translate OpenCode's `task` key into the canonical `agent` category on import (issue #2230)", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: {
          bash: { "git *": "allow" },
          task: "deny",
        },
      }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // OpenCode's `task` key is the subagent-launch permission; it maps to the
    // canonical `agent` category in the shared block (not the override).
    expect(rulesync.permission.agent).toEqual({ "*": "deny" });
    expect(rulesync.permission.task).toBeUndefined();
    expect(rulesync.opencodev1).toBeUndefined();
  });

  it("should drop blank patterns from the OpenCode-scoped override block on import", async () => {
    // The override block is built from the user's config verbatim, so a blank
    // pattern reaches it. Left there it would write a source file the next
    // `generate` refuses.
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: {
          bash: { "": "allow", "git *": "allow" },
          external_directory: { "  ": "deny", "/tmp/**": "allow" },
        },
      }),
    );

    const imported = (
      await Opencodev1Permissions.fromFile({ outputRoot: testDir })
    ).toRulesyncPermissions();

    expect(imported.getJson().permission.bash).toEqual({ "git *": "allow" });
    expect(imported.getJson().opencodev1).toEqual({
      permission: { external_directory: { "/tmp/**": "allow" } },
    });
    expect(imported.validate().success).toBe(true);
  });

  it("should translate the canonical `agent` category into OpenCode's `task` key on export (issue #2230)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ model: "x" }));
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          agent: { "*": "deny" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    // The canonical `agent` category is written under OpenCode's real `task`
    // key, and never leaks the non-existent `agent` key into opencode.json.
    expect(json.permission.task).toEqual({ "*": "deny" });
    expect(json.permission.agent).toBeUndefined();
  });

  it("should fold the canonical `write` category into OpenCode's `edit` key on export", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { write: { "*": "deny" } } }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    // OpenCode's write tool asks for the `edit` permission; a `write` key is
    // never consulted.
    expect(json.permission.edit).toEqual({ "*": "deny" });
    expect(json.permission.write).toBeUndefined();
  });

  it("should merge `write` into `edit` keeping the stricter action per pattern", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          write: { "*": "ask", "*.env": "deny", "docs/**": "allow" },
          edit: { "*": "allow", "*.env": "ask", "src/**": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    // OpenCode's last matching pattern wins, so the merged map is ordered
    // allow, ask, deny to keep either side's stricter rules in effect.
    expect(Object.entries(json.permission.edit)).toEqual([
      ["docs/**", "allow"],
      ["src/**", "allow"],
      ["*", "ask"],
      ["*.env", "deny"],
    ]);
    expect(json.permission.write).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('OpenCode\'s "edit" key'));
  });

  it("should fail closed on an allow carve-out when merging differing maps", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          edit: { "*": "deny", "src/**": "allow" },
          write: { "*": "deny", "src/**": "allow", "tmp/**": "allow" },
        },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    // The trailing `*` deny shadows both carve-outs: stricter, never looser.
    expect(Object.entries(json.permission.edit)).toEqual([
      ["src/**", "allow"],
      ["tmp/**", "allow"],
      ["*", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("carve-out"));
  });

  it("should place the merged `edit` map at the canonical `edit` key's position", async () => {
    const build = async (permission: Record<string, unknown>) => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission }),
      });
      const instance = await Opencodev1Permissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      return JSON.parse(instance.getFileContent()).permission;
    };

    // Keys are evaluated in order with the last match winning, so a `*` key
    // emitted after `edit` would override the edit deny.
    const editLast = await build({
      write: { "*": "ask" },
      "*": { "*": "allow" },
      edit: { "*": "deny" },
    });
    expect(Object.keys(editLast)).toEqual(["*", "edit"]);
    expect(editLast.edit).toEqual({ "*": "deny" });

    // The `*` key is written first wherever it was authored, so its allow
    // never overrides the edit deny.
    const editFirst = await build({
      edit: { "*": "deny" },
      "*": { "*": "allow" },
      write: { "*": "ask" },
    });
    expect(Object.keys(editFirst)).toEqual(["*", "edit"]);
    expect(editFirst.edit).toEqual({ "*": "deny" });
  });

  it("should keep identical `write` and `edit` maps in their original order", async () => {
    const logger = { warn: vi.fn() } as any;
    const rules = { "*": "deny", "src/**": "allow" };
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { edit: rules, write: rules } }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(Object.entries(json.permission.edit)).toEqual([
      ["*", "deny"],
      ["src/**", "allow"],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should let the `opencode` override's `edit` win over a folded `write`", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { write: { "*": "deny" } },
        opencodev1: { permission: { edit: { "*": "ask" } } },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(json.permission.edit).toEqual({ "*": "ask" });
  });

  it("should skip the canonical `notebookedit` category with a warning", async () => {
    const logger = { warn: vi.fn() } as any;
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { notebookedit: { "*": "deny" }, bash: { "*": "ask" } },
      }),
    });

    const instance = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(json.permission.notebookedit).toBeUndefined();
    expect(json.permission.bash).toEqual({ "*": "ask" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"notebookedit"'));
  });

  it("should import OpenCode's `edit` key as the canonical `edit` only", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { edit: { "*": "deny" } } }),
    );

    const imported = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = imported.toRulesyncPermissions().getJson();

    expect(rulesync.permission).toEqual({ edit: { "*": "deny" } });
  });

  it("should round-trip the canonical `agent`/OpenCode `task` category (issue #2230)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({}));
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { agent: { "*": "deny" } },
      }),
    });

    const generated = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    await writeFileContent(join(testDir, "opencode.json"), generated.getFileContent());

    const imported = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = imported.toRulesyncPermissions().getJson();

    expect(rulesync.permission).toEqual({ agent: { "*": "deny" } });
    expect(rulesync.opencodev1).toBeUndefined();
  });

  it("should keep the all-tools wildcard category in the shared block on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { "*": "ask" } }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // `"*"` is the all-tools key: it must stay shared (matching the string form
    // `"permission": "ask"`), not be routed into the OpenCode-only override.
    expect(rulesync.permission).toEqual({ "*": { "*": "ask" } });
    expect(rulesync.opencodev1).toBeUndefined();
  });

  it("should omit the opencode override when there are no OpenCode-only categories", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    expect(rulesync.permission.bash).toEqual({ "git *": "allow" });
    expect(rulesync.opencodev1).toBeUndefined();
  });

  it("should round-trip an opencode override stably (generate → import)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({}));
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        opencodev1: { permission: { external_directory: "deny" } },
      }),
    });

    const generated = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    await writeFileContent(join(testDir, "opencode.json"), generated.getFileContent());

    const imported = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    const rulesync = imported.toRulesyncPermissions().getJson();

    expect(rulesync.permission).toEqual({ bash: { "git *": "allow" } });
    expect(rulesync.opencodev1?.permission).toEqual({ external_directory: "deny" });
  });

  it("should support global mode file resolution", async () => {
    await ensureDir(join(testDir, ".config", "opencode"));
    await writeFileContent(
      join(testDir, ".config", "opencode", "opencode.jsonc"),
      JSON.stringify({ permission: { bash: "ask" } }),
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir, global: true });
    const rulesync = instance.toRulesyncPermissions().getJson();

    expect(rulesync.permission.bash).toEqual({ "*": "ask" });
  });
  it("should read a commented opencode.jsonc and keep the comments when regenerating", async () => {
    const commented = [
      "{",
      "  // Which model this project talks to.",
      '  "model": "x",',
      '  "permission": { "bash": "ask" }',
      "}",
    ].join("\n");
    await writeFileContent(join(testDir, "opencode.jsonc"), commented);

    const imported = await Opencodev1Permissions.fromFile({ outputRoot: testDir });
    expect(imported.toRulesyncPermissions().getJson().permission.bash).toEqual({ "*": "ask" });

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
    });
    const generated = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    expect(generated.getFileContent()).toContain("// Which model this project talks to.");
    expect(generated.getJson().permission).toEqual({ bash: { "git *": "allow" } });
  });

  it("should treat an explicit null permission as an empty block", async () => {
    await writeFileContent(join(testDir, "opencode.json"), '{ "permission": null }');

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });

    expect(instance.getJson().permission).toEqual({});
  });

  it("should ignore a permission block reachable only through __proto__", async () => {
    // `jsonc-parser` assigns keys with `obj[key] = value`, so a literal
    // `"__proto__"` replaces the parsed object's prototype instead of becoming a
    // key. Reading `permission` off the prototype would import rules the word
    // "permission" never appears next to in the file.
    await writeFileContent(
      join(testDir, "opencode.json"),
      '{ "__proto__": { "permission": { "bash": "allow" } } }',
    );

    const instance = await Opencodev1Permissions.fromFile({ outputRoot: testDir });

    expect(instance.getJson().permission).toEqual({});
  });
  it("writes canonical MCP categories as OpenCode's <server>_<tool> keys and imports them back", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { mcp__deepwiki__ask_question: { "*": "deny" } },
      }),
    });
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ mcp: { deepwiki: { type: "remote", url: "https://example.com/mcp" } } }),
    );

    const generated = await Opencodev1Permissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    expect(generated.getJson().permission).toEqual({ deepwiki_ask_question: { "*": "deny" } });

    await writeFileContent(join(testDir, "opencode.json"), generated.getFileContent());
    const rulesync = (await Opencodev1Permissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();
    expect(rulesync).toEqual({ permission: { mcp__deepwiki__ask_question: { "*": "deny" } } });
  });

  // The project file is merged over the global one key by key.
  it.each([
    { global: false, action: "allow", warned: true },
    { global: false, action: "deny", warned: false },
    { global: true, action: "allow", warned: false },
  ])(
    "names a built-in key it writes for an MCP default (global: $global, $action)",
    async (testCase) => {
      const logger = { warn: vi.fn() };
      await Opencodev1Permissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global: testCase.global,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: {
              "*": { "*": testCase.action, x: "deny" },
              "mcp__*": { "*": "ask", y: "deny" },
            },
            opencodev1: { permission: { doom_loop: "ask" } },
          }),
        }),
        logger: logger as any,
      });

      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      const named = messages.filter((message) => message.includes("over its global configuration"));
      expect(named.length).toBe(testCase.warned ? 1 : 0);
      if (testCase.warned) {
        expect(named[0]).toContain(
          "rules were also written under external_directory, which the defaults for MCP tools",
        );
        expect(named[0]).toContain("state that rule under opencodev1.permission as well");
      }
    },
  );
});
