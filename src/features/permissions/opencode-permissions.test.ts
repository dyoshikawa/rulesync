import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { toOpencodeWildcardRegExp } from "./opencode-family-action-only.js";
import { OpencodePermissions } from "./opencode-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

describe("OpencodePermissions", () => {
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

  it("should write a trailing :* deny or ask with a space too, so OpenCode enforces it", async () => {
    const instance = await OpencodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "*": "allow", "rm:*": "deny", "git push:*": "ask", "ls:*": "allow" },
          },
        }),
      }),
    });

    const rules = instance.getJson().permissions ?? [];
    expect(rules.map(({ resource, effect }) => [resource, effect])).toEqual([
      ["*", "allow"],
      ["rm:*", "deny"],
      ["rm *", "deny"],
      ["git push:*", "ask"],
      ["git push *", "ask"],
      ["ls:*", "allow"],
    ]);
    const effectOf = (command: string) =>
      rules.findLast(({ resource }) => toOpencodeWildcardRegExp(resource).test(command))?.effect;
    expect(effectOf("rm -rf build")).toBe("deny");
    expect(effectOf("git push origin main")).toBe("ask");
  });

  describe("trailing :* outside the shared bash category", () => {
    const generate = async (source: Record<string, unknown>, logger = createMockLogger()) => {
      const instance = await OpencodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify(source),
        }),
      });
      const rules = instance.getJson().permissions ?? [];
      const effectOf = (command: string) =>
        rules.findLast(
          ({ action, resource }) =>
            ["*", "shell"].includes(action) && toOpencodeWildcardRegExp(resource).test(command),
        )?.effect;
      return { rules, effectOf, logger };
    };

    it("enforces an all-tools rule with no bash category", async () => {
      const { effectOf } = await generate({
        permission: { "*": { "*": "allow", "git push:*": "deny" } },
      });
      expect(effectOf("git push origin")).toBe("deny");
      expect(effectOf("git push")).toBe("deny");
      expect(effectOf("git status")).toBe("allow");
    });

    it("restates an all-tools rule in the bash key of the tool block", async () => {
      const { effectOf } = await generate({
        permission: { "*": { "git push:*": "deny" } },
        opencode: { permission: { bash: { "*": "allow" } } },
      });
      expect(effectOf("git push origin")).toBe("deny");
      expect(effectOf("ls")).toBe("allow");
    });

    it("leaves the port of an all-tools URL alone", async () => {
      const { rules } = await generate({
        permission: { "*": { "http://localhost:*": "deny" } },
      });
      expect(rules.map(({ resource }) => resource)).not.toContain("http://localhost *");
    });

    it("reports an allow the added rule overwrites", async () => {
      const { logger } = await generate({
        permission: { bash: { "git push *": "allow", "git push:*": "deny" } },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("OpenCode was not given the allow rule(s) for git push * "),
      );
    });

    it("warns about a rule of the tool block that only matches a literal colon", async () => {
      const { logger } = await generate({
        permission: {},
        opencode: {
          permission: { bash: { "git push:*": "deny", "rm:*": "deny", "rm *": "deny" } },
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /opencode\.permission\.bash .* for git push:\* match .*"git push \*"/,
        ),
      );
    });
  });

  it("should resolve project and global settable paths", () => {
    expect(OpencodePermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
    });
    expect(OpencodePermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "opencode"),
      relativeFilePath: "opencode.json",
    });
  });

  it("should load opencode.jsonc and initialize permission", async () => {
    await writeFileContent(join(testDir, "opencode.jsonc"), JSON.stringify({ model: "x" }));

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });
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

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });

    expect(instance.getRelativeFilePath()).toBe("opencode.json");
    expect(instance.getJson().permission).toEqual({
      bash: { "*": "ask", "git *": "allow" },
      edit: "deny",
      webfetch: "allow",
    });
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

    await OpencodePermissions.fromRulesyncPermissions({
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

    const instance = await OpencodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    const json = JSON.parse(instance.getFileContent());

    expect(instance.getRelativeFilePath()).toBe("opencode.json");
    expect(json.model).toBe("x");
    expect(json.permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git *", effect: "allow" },
    ]);
    expect(json.permission).toBeUndefined();
  });

  it("should import the top-level uniform string permission form (issue #2066)", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ permission: "allow" }));

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });

    expect(instance.getJson().permission).toBe("allow");

    const rulesync = instance.toRulesyncPermissions().getJson();
    expect(rulesync.permission).toEqual({ "*": { "*": "allow" } });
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

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // Shared canonical category stays in the shared block.
    expect(rulesync.permission.bash).toEqual({ "git *": "allow" });
    expect(rulesync.permission.external_directory).toBeUndefined();
    // OpenCode-only categories move under the override, preserving their shape.
    expect(rulesync.opencode?.permission).toEqual({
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

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // OpenCode's `task` key is the subagent-launch permission; it maps to the
    // canonical `agent` category in the shared block (not the override).
    expect(rulesync.permission.agent).toEqual({ "*": "deny" });
    expect(rulesync.permission.task).toBeUndefined();
    expect(rulesync.opencode).toBeUndefined();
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
      await OpencodePermissions.fromFile({ outputRoot: testDir })
    ).toRulesyncPermissions();

    expect(imported.getJson().permission.bash).toEqual({ "git *": "allow" });
    expect(imported.getJson().opencode).toEqual({
      permission: { external_directory: { "/tmp/**": "allow" } },
    });
    expect(imported.validate().success).toBe(true);
  });

  it("should import OpenCode's `edit` key as the canonical `edit` only", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { edit: { "*": "deny" } } }),
    );

    const imported = await OpencodePermissions.fromFile({ outputRoot: testDir });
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

    const generated = await OpencodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });
    await writeFileContent(join(testDir, "opencode.json"), generated.getFileContent());

    const imported = await OpencodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = imported.toRulesyncPermissions().getJson();

    expect(rulesync.permission).toEqual({ agent: { "*": "deny" } });
    expect(rulesync.opencode).toBeUndefined();
  });

  it("should keep the all-tools wildcard category in the shared block on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { "*": "ask" } }),
    );

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    // `"*"` is the all-tools key: it must stay shared (matching the string form
    // `"permission": "ask"`), not be routed into the OpenCode-only override.
    expect(rulesync.permission).toEqual({ "*": { "*": "ask" } });
    expect(rulesync.opencode).toBeUndefined();
  });

  it("should omit the opencode override when there are no OpenCode-only categories", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
    );

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });
    const rulesync = instance.toRulesyncPermissions().getJson();

    expect(rulesync.permission.bash).toEqual({ "git *": "allow" });
    expect(rulesync.opencode).toBeUndefined();
  });

  it("should support global mode file resolution", async () => {
    await ensureDir(join(testDir, ".config", "opencode"));
    await writeFileContent(
      join(testDir, ".config", "opencode", "opencode.jsonc"),
      JSON.stringify({ permission: { bash: "ask" } }),
    );

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir, global: true });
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

    const imported = await OpencodePermissions.fromFile({ outputRoot: testDir });
    expect(imported.toRulesyncPermissions().getJson().permission.bash).toEqual({ "*": "ask" });

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
    });
    const generated = await OpencodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    expect(generated.getFileContent()).toContain("// Which model this project talks to.");
    expect(generated.getJson().permissions).toEqual([
      { action: "shell", resource: "git *", effect: "allow" },
    ]);
    expect(generated.getJson().permission).toBeUndefined();
  });

  it("should treat an explicit null permission as an empty block", async () => {
    await writeFileContent(join(testDir, "opencode.json"), '{ "permission": null }');

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });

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

    const instance = await OpencodePermissions.fromFile({ outputRoot: testDir });

    expect(instance.getJson().permission).toEqual({});
  });
});

describe("OpencodePermissions (OpenCode V2 permissions array)", () => {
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

  const generate = async (config: unknown, logger?: { warn: ReturnType<typeof vi.fn> }) => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify(config),
    });
    return OpencodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger: logger as any,
    });
  };

  it("renames V1 keys to V2 actions in category and pattern order", async () => {
    const instance = await generate({
      permission: {
        "*": { "*": "ask" },
        bash: { "*": "ask", "git push *": "deny" },
        agent: { "*": "deny", reviewer: "allow" },
        read: { "*.env": "deny" },
      },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "*", effect: "ask" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git push *", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "reviewer", effect: "allow" },
      { action: "read", resource: "*.env", effect: "deny" },
    ]);
  });

  it("orders a wildcard key by the V2 actions it matches, so its allow cannot override them", async () => {
    const instance = await generate({
      permission: { bash: { "rm *": "deny" }, "s*": { "*": "allow" } },
    });

    // V2 evaluates `bash` as `shell`, which `s*` matches.
    expect(instance.getJson().permissions).toEqual([
      { action: "s*", resource: "*", effect: "allow" },
      { action: "shell", resource: "rm *", effect: "deny" },
    ]);
  });

  it("orders the all-tools rules allow, ask, deny and warns that a carve-out is overridden", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      { permission: { "*": { "*": "deny", "src/**": "allow", ".env": "ask" } } },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "src/**", effect: "allow" },
      { action: "*", resource: ".env", effect: "ask" },
      { action: "*", resource: "*", effect: "deny" },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('opencode.permission["*"]');
  });

  it('keeps the exact order of an opencode.permission["*"] override', async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: { "*": { "*": "deny", "src/**": "allow" } },
        opencode: { permission: { "*": { "*": "deny", "src/**": "allow" } } },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "*", resource: "src/**", effect: "allow" },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("moves a category's own deny after a later looser rule it overlaps, with a warning", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: {
          bash: { "rm *": "deny", "*": "allow" },
          read: { ".env": "deny", "*": "allow" },
        },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "shell", resource: "*", effect: "allow" },
      { action: "shell", resource: "rm *", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: ".env", effect: "deny" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bash: rm *, read: .env"));
  });

  it("keeps a category's catch-all default and its exceptions in their authored order", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: {
          bash: { "*": "deny", "git *": "allow" },
          edit: { "src/**": "allow", "*": "deny" },
        },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
      { action: "shell", resource: "git *", effect: "allow" },
      { action: "edit", resource: "src/**", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("restates an all-tools restriction at the end of an opencode.permission category", async () => {
    const instance = await generate({
      permission: { "*": { ".env": "deny" }, read: { "*": "ask" } },
      opencode: { permission: { read: { "*": "allow" } } },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: ".env", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: ".env", effect: "deny" },
    ]);
  });

  it("keeps the action of a single-action key no restated restriction can match", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: { "*": { ".env": "deny" }, read: { "*": "allow" } },
        opencode: {
          permission: {
            todowrite: "allow",
            question: "allow",
            webfetch: "allow",
            doom_loop: "allow",
          },
        },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: ".env", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: ".env", effect: "deny" },
      { action: "todowrite", resource: "*", effect: "allow" },
      { action: "question", resource: "*", effect: "allow" },
      // V2 keeps webfetch's pattern rules, where `.env` matches no URL.
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "webfetch", resource: ".env", effect: "deny" },
      { action: "doom_loop", resource: "*", effect: "allow" },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("restates a `*` ask as a deny where the `*` key's own catch-all denies it", async () => {
    const instance = await generate({
      permission: { "*": { "*": "ask" }, read: { "**/*.md": "allow" } },
      opencode: { permission: { "*": { "secrets/**": "ask", "*": "deny" } } },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "secrets/**", effect: "ask" },
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "**/*.md", effect: "allow" },
      { action: "read", resource: "secrets/**", effect: "deny" },
    ]);

    const bareDeny = await generate({
      permission: { "*": { "*.pem": "ask" } },
      opencode: { permission: { "*": "deny", edit: { "src/**": "allow" } } },
    });

    expect(bareDeny.getJson().permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/**", effect: "allow" },
      { action: "edit", resource: "*.pem", effect: "deny" },
    ]);
  });

  it("writes a `*` ask into shell as a deny under its catch-all deny", async () => {
    const instance = await generate({
      permission: { "*": { "*token*": "ask" }, bash: { "*": "deny" } },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "*token*", effect: "ask" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "shell", resource: "*token*", effect: "deny" },
    ]);
  });

  it("writes the `*` action first when it is written after another key", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { "*": "allow" } },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "rm *", effect: "deny" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The all-tools "*" permission key was written after bash.'),
    );

    const sharedLast = await generate({
      permission: { read: { "*": "allow" }, "*": { "*": "ask", ".env": "deny" } },
    });

    expect(sharedLast.getJson().permissions).toEqual([
      { action: "*", resource: "*", effect: "ask" },
      { action: "*", resource: ".env", effect: "deny" },
      // The catch-all ask overrode read where it was written, so it still does.
      { action: "read", resource: "*", effect: "ask" },
      { action: "read", resource: ".env", effect: "deny" },
    ]);
  });

  it("writes an opencode.permission.apply_patch key as the V2 edit action", async () => {
    const instance = await generate({ opencode: { permission: { apply_patch: "deny" } } });

    expect(instance.getJson().permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
    ]);
  });

  it("keeps URL patterns on webfetch instead of collapsing them", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      { permission: { webfetch: { "*": "allow", "https://private.example/*": "deny" } } },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "https://private.example/*", effect: "deny" },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("folds write into edit keeping the stricter action per pattern", async () => {
    const instance = await generate({
      permission: {
        edit: { "*": "allow", "*.env": "deny" },
        write: { "*": "ask" },
      },
    });

    // Merged allow → ask → deny so neither rule set is loosened.
    expect(instance.getJson().permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "edit", resource: "*.env", effect: "deny" },
    ]);
  });

  it("emits the opencode override block after mapping its keys, the override winning per key", async () => {
    const instance = await generate({
      permission: { bash: { "*": "ask" }, webfetch: { "*": "ask" } },
      opencode: {
        permission: { external_directory: "deny", webfetch: "allow", skill: { "*": "ask" } },
      },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "skill", resource: "*", effect: "ask" },
    ]);
  });

  it("skips notebookedit with a warning", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate({ permission: { notebookedit: { "*": "deny" } } }, logger);

    expect(instance.getJson().permissions).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"notebookedit"'));
  });

  it("retracts a V1 permission map and keeps unrelated keys", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ model: "x", permission: { bash: "deny" }, tools: { foo_bar: false } }),
    );
    const instance = await generate({ permission: { bash: { "*": "ask" } } });
    const json = JSON.parse(instance.getFileContent());

    expect(json.permission).toBeUndefined();
    expect(json.model).toBe("x");
    expect(json.tools).toEqual({ foo_bar: false });
    expect(json.permissions).toEqual([{ action: "shell", resource: "*", effect: "ask" }]);
  });

  it("imports a V2 permissions array, mapping actions back to canonical categories", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permissions: [
          { action: "shell", resource: "*", effect: "ask" },
          { action: "shell", resource: "git status *", effect: "allow" },
          { action: "subagent", resource: "reviewer", effect: "deny" },
          { action: "external_directory", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({
      bash: { "git status *": "allow", "*": "deny" },
      agent: { reviewer: "deny" },
    });
    expect(rulesync.opencode?.permission).toEqual({ external_directory: { "*": "deny" } });
  });

  // OpenCode 2.x reads these keys as one action, so its last matching rule
  // would let a later spelling loosen an earlier one.
  it.each([
    { first: "bash", second: "shell", action: "shell" },
    { first: "shell", second: "bash", action: "shell" },
    { first: "edit", second: "patch", action: "edit" },
    { first: "write", second: "patch", action: "edit" },
    { first: "agent", second: "subagent", action: "subagent" },
  ])(
    "keeps the restrictions of $first when $second follows it",
    async ({ first, second, action }) => {
      const denied = await generate({
        permission: { [first]: { "*": "deny" }, [second]: { "*": "allow" } },
      });
      expect(JSON.parse(denied.getFileContent()).permissions.at(-1)).toEqual({
        action,
        resource: "*",
        effect: "deny",
      });

      const narrow = await generate({
        permission: { [first]: { "secret *": "deny" } },
        opencode: { permission: { [second]: "allow" } },
      });
      expect(JSON.parse(narrow.getFileContent()).permissions.at(-1)).toEqual({
        action,
        resource: "secret *",
        effect: "deny",
      });
    },
  );

  it("keeps the restrictions of an MCP server when one of its tools follows it", async () => {
    const instance = await generate({
      permission: { mcp__srv: { "*": "deny" }, mcp__srv__tool: { "*": "allow" } },
    });

    expect(JSON.parse(instance.getFileContent()).permissions).toEqual([
      { action: "srv_*", resource: "*", effect: "deny" },
      { action: "srv_tool", resource: "*", effect: "deny" },
    ]);
  });

  it("raises the rules a repeated all-tools catch-all overrides on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
          { action: "*", resource: "*", effect: "ask" },
          { action: "read", resource: "src/*", effect: "allow" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({
      "*": { "*": "ask" },
      read: { "*": "ask", "src/*": "allow" },
      bash: { "rm *": "deny" },
    });
  });

  it("raises the V1 rules an all-tools catch-all overrides when the V2 array touches their key", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: { read: { "a/*": "allow", ".env": "deny" }, "*": "ask" },
        permissions: [{ action: "read", resource: "b/*", effect: "allow" }],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(Object.entries(rulesync.permission)).toEqual([
      ["*", { "*": "ask" }],
      ["read", { "*": "ask", "a/*": "ask", ".env": "deny", "b/*": "allow" }],
    ]);
  });

  it("applies a V2 permissions array after the V1 map of the same file on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: { bash: { "*": "allow", "rm *": "deny" } },
        permissions: [{ action: "shell", resource: "*", effect: "ask" }],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission.bash).toEqual({ "rm *": "deny", "*": "ask" });
  });

  it("moves a key the V2 array touches after the V1-only keys on import", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        permission: { "*": "ask", edit: "deny" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    );

    const imported = await OpencodePermissions.fromFile({ outputRoot: testDir });

    // OpenCode V2 evaluates [* ask, edit deny, * allow]: the trailing allow
    // must stay after `edit` so edits are still allowed after a regenerate.
    expect(Object.keys(imported.getJson().permission ?? {})).toEqual(["edit", "*"]);
    expect(imported.toRulesyncPermissions().getJson().permission).toEqual({
      edit: { "*": "deny" },
      "*": { "*": "allow" },
    });
  });

  /** What OpenCode 2.x decides: the last matching rule, or `undefined`. */
  const decide = (instance: OpencodePermissions, action: string, resource: string) =>
    (instance.getJson().permissions ?? []).findLast(
      (rule) =>
        toOpencodeWildcardRegExp(rule.action, { ignoreCase: false }).test(action) &&
        toOpencodeWildcardRegExp(rule.resource, { ignoreCase: false }).test(resource),
    )?.effect;

  describe("host-shaped webfetch patterns", () => {
    it.each([
      {
        name: "an all-tools deny beside a webfetch allow",
        config: { permission: { "*": { "evil.com": "deny" }, webfetch: { "*": "allow" } } },
      },
      {
        name: "an all-tools deny with no webfetch category",
        config: { permission: { "*": { "*": "allow", "evil.com": "deny" } } },
      },
      {
        name: "an all-tools deny beside webfetch rules without a catch-all",
        config: {
          permission: {
            "*": { "*": "allow", "evil.com": "deny" },
            webfetch: { "https://good.com/*": "allow" },
          },
        },
      },
      {
        name: "a webfetch deny before a looser rule",
        config: {
          permission: {
            webfetch: { "evil.com": "deny", "*": "allow", "https://evil.com/public/*": "allow" },
          },
        },
      },
      {
        name: "a domain: pattern",
        config: { permission: { webfetch: { "*": "allow", "domain:evil.com": "deny" } } },
      },
      {
        name: "an all-tools deny beside an opencode webfetch rule",
        config: {
          permission: { "*": { "*": "allow", "evil.com": "deny" } },
          opencode: { permission: { webfetch: { "https://good.com/*": "allow" } } },
        },
      },
    ])("denies every URL on the host for $name", async ({ config }) => {
      const instance = await generate(config);

      for (const url of [
        "https://evil.com",
        "https://evil.com/public/x",
        "http://evil.com:8080/x",
        "https://api.evil.com/x",
      ]) {
        expect([url, decide(instance, "webfetch", url)]).toEqual([url, "deny"]);
      }
      expect(decide(instance, "webfetch", "https://good.com/x")).toBe("allow");
      expect(decide(instance, "webfetch", "https://evil.community/x")).toBe("allow");
    });

    it("names a host once when its globs are moved after a looser rule", async () => {
      const logger = { warn: vi.fn() };
      await generate({ permission: { webfetch: { "evil.com": "deny", "*": "allow" } } }, logger);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("the deny/ask pattern(s) webfetch: evil.com were moved"),
      );
    });

    it("keeps the path and port of a host-shaped pattern", async () => {
      const instance = await generate({
        permission: { webfetch: { "*": "allow", "evil.com/admin/*": "ask", "[::1]:80": "deny" } },
      });

      expect(decide(instance, "webfetch", "https://evil.com/admin/x")).toBe("ask");
      expect(decide(instance, "webfetch", "https://evil.com:81/admin/x")).toBe("ask");
      expect(decide(instance, "webfetch", "https://evil.com/x")).toBe("allow");
      expect(decide(instance, "webfetch", "http://[::1]:80/x")).toBe("deny");
      expect(decide(instance, "webfetch", "http://[::1]:81/x")).toBe("allow");
    });

    it("imports the globs of a denied host as that host, into the block too", async () => {
      const webfetch = {
        "*": "allow",
        "evil.com": "deny",
        "*.cdn.net": "deny",
        "one.org/*": "deny",
        "localhost:8080": "deny",
        "https://x.io/*": "ask",
      } as const;
      const configs = [
        { permission: { webfetch } },
        { permission: {}, opencode: { permission: { webfetch } } },
      ];
      for (const config of configs) {
        const instance = await generate(config);
        const imported = instance.toImportedRulesyncPermissions().getJson();

        expect(imported.permission.webfetch).toEqual(webfetch);
        expect(decide(instance, "webfetch", "https://evil.com/x")).toBe("deny");
        expect(decide(instance, "webfetch", "https://a.one.org/x")).toBe("allow");
      }
      // Only a host generate writes these globs for is read back as one.
      for (const site of ["wiki", "EVIL.com", "10.0.*", "*"]) {
        const globs = {
          [`*://${site}`]: "deny",
          [`*://${site}/*`]: "deny",
          [`*://${site}:*`]: "deny",
        };
        const file = await generate({ permission: { webfetch: globs } });
        const imported = file.toImportedRulesyncPermissions();
        const again = await generate(imported.getJson());
        expect(again.getJson()).toEqual(file.getJson());
        expect(decide(again, "webfetch", `https://${site.replaceAll("*", "1")}/x`)).toBe("deny");
      }
      // A site that lacks one of the globs is not the host.
      const partial = { "*://evil.com": "deny", "*://evil.com/*": "deny" } as const;
      const kept = await generate({ permission: { webfetch: partial } });
      expect(kept.toImportedRulesyncPermissions().getJson().permission.webfetch).toEqual(partial);
    });

    it("never loosens a deny, and names the host patterns that match no URL", async () => {
      const logger = { warn: vi.fn() };
      // An ask on the URL would come after the all-tools deny and loosen it.
      const asked = await generate(
        { permission: { "*": { "*": "deny" }, webfetch: { "evil.com": "ask" } } },
        logger,
      );
      expect(decide(asked, "webfetch", "https://evil.com/x")).toBe("deny");

      const allowed = await generate(
        { permission: { webfetch: { "*": "deny", "good.com": "allow" } } },
        logger,
      );
      expect(decide(allowed, "webfetch", "https://good.com/x")).toBe("deny");

      // A host ask of another wildcard key is not written.
      await generate({ permission: { "web*": { "*": "allow", "ask.me": "ask" } } }, logger);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"web*: ask.me" name a host but match no URL there. State them'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Set opencode.permission.webfetch with a URL pattern"),
      );
      for (const pattern of ["evil.com", "good.com"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`"${pattern}" name a host but match no URL`),
        );
      }
    });
  });

  describe("MCP categories with a wildcard server", () => {
    it("writes them as a default right after the all-tools key, leaving the built-in tools alone", async () => {
      const logger = { warn: vi.fn() };
      const instance = await generate(
        {
          permission: {
            "*": { "*": "allow", ".env": "deny" },
            read: { "*": "allow" },
            "mcp__*": { "*": "ask" },
          },
        },
        logger,
      );

      const rules = instance.getJson().permissions ?? [];
      expect(rules.slice(0, 4)).toEqual([
        { action: "*", resource: "*", effect: "allow" },
        { action: "*", resource: ".env", effect: "deny" },
        { action: "*_*", resource: "*", effect: "ask" },
        { action: "*_*", resource: ".env", effect: "deny" },
      ]);
      expect(decide(instance, "unnamed_tool", "*")).toBe("ask");
      for (const builtin of [
        "external_directory",
        "automation_create",
        "machine_list",
        "opencode_session_read",
        "generate_image",
      ]) {
        expect([builtin, decide(instance, builtin, "x")]).toEqual([builtin, "allow"]);
        expect([builtin, decide(instance, builtin, ".env")]).toEqual([builtin, "deny"]);
      }
      // `*` never grants this one: an allow naming it would.
      expect(decide(instance, "artifact_publish", "x")).toBe("ask");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'also written under "*_*" as a default for the MCP servers the config does not name; it also matches custom tools with a "_" in their name.',
        ),
      );
    });

    it.each(["ask", "deny"] as const)(
      "keeps the rules of every key the config names beside a default %s",
      async (action) => {
        const instance = await generate({
          permission: {
            "*": { "*": "allow" },
            "mcp__*": { "*": action },
            mcp__github: { "*": "allow" },
            my_tool: { "*": "allow" },
          },
          opencode: { permission: { slack_post: "allow", external_directory: "ask" } },
        });

        expect(decide(instance, "github_search", "*")).toBe("allow");
        expect(decide(instance, "my_tool", "*")).toBe("allow");
        expect(decide(instance, "slack_post", "*")).toBe("allow");
        expect(decide(instance, "external_directory", "/etc")).toBe("ask");
        expect(decide(instance, "slack_read", "*")).toBe(action);
      },
    );

    it("builds the default from the rules the other keys get, whatever the authored order", async () => {
      const unsorted = await generate({
        permission: { "*": { ".env": "deny", "*": "ask" }, "mcp__*": { "rm *": "deny" } },
      });
      expect(decide(unsorted, "unnamed_tool", ".env")).toBe("deny");
      expect(decide(unsorted, "unnamed_tool", "rm x")).toBe("deny");
      expect(decide(unsorted, "unnamed_tool", "*")).toBe("ask");

      // The shared all-tools deny holds beside the block's own `*` key too.
      const overridden = await generate({
        permission: { "*": { ".env": "deny" }, "mcp__*": { "*": "ask" } },
        opencode: { permission: { "*": "allow" } },
      });
      expect(decide(overridden, "unnamed_tool", ".env")).toBe("deny");
      expect(decide(overridden, "unnamed_tool", "*")).toBe("ask");
    });

    it.each([
      {
        name: "after a key of the file's own",
        file: [
          ["*", "allow"],
          ["gi*_*", "ask"],
          ["git_*_*", "deny"],
          ["mcp__gi*", "deny"],
          ["mcp__git_*", "deny"],
        ],
        kept: { "gi*_*": { "*": "ask" }, "git_*_*": { "*": "deny" } },
      },
      {
        name: "before a wider one",
        file: [
          ["*", "allow"],
          ["git_*_*", "allow"],
          ["gi*_*", "deny"],
          ["mcp__gi*", "deny"],
          ["mcp__git_*", "allow"],
        ],
        kept: { "git_*_*": { "*": "allow" }, "gi*_*": { "*": "deny" } },
      },
      {
        name: "beside a category the file has no default for",
        file: [
          ["*", "allow"],
          ["gi*_*", "deny"],
          ["mcp__gi*", "deny"],
          ["mcp__git_*", "allow"],
        ],
        kept: { "gi*_*": { "*": "deny" } },
      },
    ])("imports a default $name as the author's own", async ({ file, kept }) => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          permissions: file.map(([action, effect]) => ({ action, resource: "*", effect })),
        }),
      );
      const imported = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();

      expect(imported.opencode?.permission).toEqual(kept);
      expect(decide(await generate(imported), "git_hub_search", "*")).toBe("deny");
    });

    it("does not write a category that names a tool of every server, and says so", async () => {
      const logger = { warn: vi.fn() };
      const permission = {
        "*": { "*": "allow" },
        "*_delete*": { "*": "deny" },
        "mcp__*__delete*": { "*": "ask" },
        "mcp__*__drop*": { "*": "deny" },
      } as const;
      const instance = await generate({ permission }, logger);

      // The key the config states itself decides for all of these.
      for (const tool of ["automation_delete", "my_delete_all", "github_delete_repo"]) {
        expect([tool, decide(instance, tool, "*")]).toEqual([tool, "deny"]);
      }
      expect(decide(instance, "github_drop_table", "*")).toBe("allow");
      expect(instance.getJson().permissions?.map(({ action }) => action)).toEqual([
        "*",
        "*_delete*",
        "mcp__*__delete*",
        "mcp__*__drop*",
      ]);
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toEqual([
        expect.stringContaining(
          'Its rules are not enforced: the "*_delete*" key the config states decides there.',
        ),
        expect.stringContaining(
          'the "mcp__*__drop*" category; it was written verbatim and matches no OpenCode tool. Its rules are not enforced. Write them per server ("mcp__<server>__drop*"), or set opencode.permission["*_drop*"]',
        ),
      ]);
      expect(instance.toImportedRulesyncPermissions().getJson().permission).toMatchObject({
        "mcp__*__delete*": { "*": "ask" },
        "mcp__*__drop*": { "*": "deny" },
      });
    });

    it.each(["shared", "tool"])(
      "leaves a *_* key the config states in the %s block as it is",
      async (block) => {
        const own = { "*_*": { "*": "allow" } } as const;
        const instance = await generate({
          permission: {
            "*": { "*": "ask" },
            ...(block === "shared" ? own : {}),
            "mcp__*": { "*": "deny" },
          },
          ...(block === "tool" ? { opencode: { permission: own } } : {}),
        });

        expect(decide(instance, "github_search", "*")).toBe("allow");
        expect(decide(instance, "automation_delete", "*")).toBe("allow");
        expect(
          instance
            .getJson()
            .permissions?.map(({ action }) => action)
            .toSorted(),
        ).toEqual(["*", "*_*", "mcp__*"]);
      },
    );

    it("writes a category that names servers by a prefix as a default after the wider ones", async () => {
      const logger = { warn: vi.fn() };
      const permission = {
        "*": { "*": "allow" },
        "mcp__claude_ai_G*": { "*": "allow" },
        "mcp__claude_ai_*": { "*": "ask" },
        "mcp__*": { "*": "deny" },
      } as const;
      const instance = await generate({ permission }, logger);

      const actions = instance.getJson().permissions?.map(({ action }) => action);
      expect(actions?.slice(0, 4)).toEqual(["*", "*_*", "claude_ai_*_*", "claude_ai_G*_*"]);
      expect(decide(instance, "claude_ai_Gmail_search", "*")).toBe("allow");
      expect(decide(instance, "claude_ai_Drive_search", "*")).toBe("ask");
      expect(decide(instance, "github_search", "*")).toBe("deny");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(instance.toImportedRulesyncPermissions().getJson()).toEqual({ permission });
    });

    it("gives the built-in tools such a default reaches the all-tools rules back", async () => {
      const permission = { "*": { "*": "ask" }, "mcp__auto*": { "*": "deny" } } as const;
      const instance = await generate({ permission });

      expect(decide(instance, "automation_delete", "*")).toBe("ask");
      expect(decide(instance, "autopilot_run", "*")).toBe("deny");
      expect(instance.getJson().permissions?.map(({ action }) => action)).not.toContain(
        "machine_list",
      );
      expect(instance.toImportedRulesyncPermissions().getJson()).toEqual({ permission });
    });

    it.each([
      {
        name: "a server the shared block names",
        config: {
          permission: {
            "*": { "*": "allow" },
            "mcp__claude_ai_*": { "*": "ask" },
            "mcp__claude_ai_Gmail__*": { "*": "allow" },
          },
        },
        tool: "claude_ai_Gmail_send",
        other: "claude_ai_Drive_read",
      },
      {
        name: "a server the tool's block names",
        config: {
          permission: { "*": { "*": "allow" }, "mcp__claude_ai_*": { "*": "ask" } },
          opencode: { permission: { "claude_ai_Gmail_*": "allow" } },
        },
        tool: "claude_ai_Gmail_send",
        other: "claude_ai_Drive_read",
      },
      {
        name: "a custom tool",
        config: {
          permission: { "*": { "*": "allow" }, "mcp__my_*": { "*": "ask" } },
          opencode: { permission: { my_deploy_tool: "allow" } },
        },
        tool: "my_deploy_tool",
        other: "my_server_tool",
      },
    ])("leaves $name out of such a default", async ({ config, tool, other }) => {
      const logger = { warn: vi.fn() };
      const instance = await generate(config, logger);

      expect(decide(instance, tool, "*")).toBe("allow");
      expect(decide(instance, other, "*")).toBe("ask");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      { star: "deny", narrower: "mcp__*__delete*" },
      { star: "deny", narrower: "mcp__claude_ai_*__delete*" },
      { star: "deny", narrower: "mcp__claude_ai_Gmail*__delete*" },
      { star: "ask", narrower: "mcp__claude_ai_?mail" },
    ])("never lets its allow loosen an all-tools $star beside $narrower", async (testCase) => {
      const logger = { warn: vi.fn() };
      const instance = await generate(
        {
          permission: {
            "*": { "*": testCase.star },
            "mcp__claude_ai_*": { "*": "allow" },
            [testCase.narrower]: { "*": "deny" },
          },
        },
        logger,
      );

      expect(decide(instance, "claude_ai_Gmail_delete_message", "*")).toBe(testCase.star);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Its rules looser than the all-tools "*" ${testCase.star} are not enforced, and those servers get the "*" rules. Name the servers ("mcp__<server>").`,
        ),
      );
    });

    it("lifts a default deny with an allow only as far as the all-tools rules go", async () => {
      const instance = await generate({
        permission: {
          "*": { "*": "ask" },
          "mcp__*": { "*": "deny" },
          "mcp__claude_ai_*": { "*": "allow" },
        },
      });

      expect(decide(instance, "claude_ai_Gmail_search", "*")).toBe("ask");
      expect(decide(instance, "github_search", "*")).toBe("deny");
    });

    it.each(["mcp__git", "mcp__git__push"])(
      "does not write it where it matches the tools of %s",
      async (named) => {
        const logger = { warn: vi.fn() };
        const instance = await generate(
          {
            permission: {
              "*": { "*": "allow" },
              [named]: { "*": "allow" },
              "mcp__git_*": { "*": "deny" },
            },
          },
          logger,
        );

        expect(decide(instance, "git_create_branch", "*")).toBe("allow");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Its rules are not enforced, since "git_*_*" would match the tools of "${named}" too. Name the servers ("mcp__<server>").`,
          ),
        );
      },
    );

    it("gives doom_loop the all-tools catch-all only, which its tool names decide by", async () => {
      const instance = await generate({
        permission: {
          "*": { "*": "allow", "*.env": "deny", "evil.com": "deny" },
          "mcp__*": { "*": "ask" },
        },
      });

      expect(decide(instance, "doom_loop", "read")).toBe("allow");
      expect(decide(instance, "external_directory", "/x/.env")).toBe("deny");
      expect(decide(instance, "generate_image", "openai/image")).toBe("allow");
    });

    it("imports them as the category alone, and a rule the file adds as its own", async () => {
      const permission = {
        "*": { "*": "allow", ".env": "deny" },
        "mcp__*": { "*": "ask", ".env": "deny" },
      } as const;
      const instance = await generate({ permission });
      expect(instance.toImportedRulesyncPermissions().getJson()).toEqual({ permission });

      const rules = instance.getJson().permissions ?? [];
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          permissions: [
            ...rules,
            { action: "*_*", resource: "x", effect: "deny" },
            { action: "machine_list", resource: "*", effect: "deny" },
          ],
        }),
      );
      const changed = await OpencodePermissions.fromFile({ outputRoot: testDir });
      const imported = changed.toRulesyncPermissions().getJson();
      // Generate writes no built-in keys beside a `*_*` key the config states,
      // so those of the file are imported with it.
      expect(imported.opencode?.permission).toMatchObject({
        "*_*": { "*": "ask", ".env": "deny", x: "deny" },
        machine_list: { ".env": "deny", "*": "deny" },
        external_directory: { "*": "allow", ".env": "deny" },
      });
      const again = await generate(imported);
      expect(decide(again, "machine_list", "*")).toBe("deny");
      expect(decide(again, "github_search", "x")).toBe("deny");
    });

    it.each([
      {
        name: "an allow",
        permission: { "*": { "*": "ask" }, "mcp__*": { "*": "allow" } },
        expected: "ask",
      },
      {
        name: "an ask under an all-tools deny",
        permission: { "*": { "*": "deny" }, "mcp__*": { "*": "ask" } },
        expected: "deny",
      },
    ])("writes no default for $name", async ({ permission, expected }) => {
      const instance = await generate({ permission });

      expect(instance.getJson().permissions?.map(({ action }) => action)).toEqual(["*", "mcp__*"]);
      expect(decide(instance, "github_x", "*")).toBe(expected);
    });

    it("writes no default, and says so, when there is no all-tools catch-all to give back", async () => {
      const logger = { warn: vi.fn() };
      const instance = await generate({ permission: { "mcp__*": { "*": "deny" } } }, logger);

      expect(instance.getJson().permissions).toEqual([
        { action: "mcp__*", resource: "*", effect: "deny" },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('give opencode.permission["*"] a "*" rule'),
      );
    });
  });

  it("denies an empty webfetch map instead of emitting no rule, with a warning", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate({ permission: { webfetch: {}, read: {} } }, logger);

    expect(instance.getJson().permissions).toEqual([
      { action: "webfetch", resource: "*", effect: "deny" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("default allow"));
  });

  it("collapses action-only keys that match only * to a single action", async () => {
    const instance = await generate({
      permission: { todowrite: { foo: "allow" }, question: { "*": "deny" } },
    });

    expect(instance.getJson().permissions).toEqual([
      { action: "todowrite", resource: "*", effect: "ask" },
      { action: "question", resource: "*", effect: "deny" },
    ]);
  });

  it("round-trips generate → import", async () => {
    const config = {
      permission: { bash: { "*": "ask", "git *": "allow" }, agent: { "*": "deny" } },
      opencode: { permission: { external_directory: { "*": "deny" } } },
    };
    const generated = await generate(config);
    await writeFileContent(join(testDir, "opencode.json"), generated.getFileContent());

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync).toEqual(config);
  });
  it("writes canonical MCP categories as OpenCode's sanitized <server>_<tool> actions", async () => {
    const logger = { warn: vi.fn() };
    const instance = await generate(
      {
        permission: {
          mcp__deepwiki__ask_question: { "*": "deny" },
          "mcp__my.server__get-item": { "*": "ask" },
          "mcp__github__get_*": { "*": "allow" },
          mcp__context7: { "*": "deny" },
          "mcp__*": { "*": "ask" },
        },
      },
      logger,
    );

    expect(instance.getJson().permissions).toEqual([
      { action: "deepwiki_ask_question", resource: "*", effect: "deny" },
      { action: "my_server_get-item", resource: "*", effect: "ask" },
      { action: "github_get_*", resource: "*", effect: "allow" },
      { action: "context7_*", resource: "*", effect: "deny" },
      { action: "mcp__*", resource: "*", effect: "ask" },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"mcp__*"');
  });

  it("imports <server>_<tool> actions of declared MCP servers as canonical MCP categories", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        mcp: { servers: { github: { type: "remote", url: "https://example.com/mcp" } } },
        permissions: [
          { action: "github_get_issue", resource: "*", effect: "deny" },
          { action: "github_*", resource: "*", effect: "ask" },
          { action: "unknown_tool", resource: "*", effect: "deny" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({
      mcp__github__get_issue: { "*": "deny" },
      mcp__github: { "*": "ask" },
    });
    expect(rulesync.opencode?.permission).toEqual({ unknown_tool: { "*": "deny" } });
  });

  it("does not claim an OpenCode built-in key for an MCP server that prefixes it", async () => {
    const server = { type: "remote", url: "https://example.com/mcp" };
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        mcp: { servers: { external: server, opencode: server, apply: server } },
        permissions: [
          { action: "external_directory", resource: "*", effect: "deny" },
          { action: "opencode_read_mcp_resource", resource: "*", effect: "deny" },
          { action: "apply_patch", resource: "*", effect: "deny" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({});
    expect(rulesync.opencode?.permission).toEqual({
      external_directory: { "*": "deny" },
      opencode_read_mcp_resource: { "*": "deny" },
      apply_patch: { "*": "deny" },
    });
  });

  it("claims the sanitized key of a server whose name OpenCode sanitizes, unless names collide", async () => {
    const server = { type: "remote", url: "https://example.com/mcp" };
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        mcp: { servers: { "my.server": server, "a.b": server, a_b: server } },
        permissions: [
          { action: "my_server_get", resource: "*", effect: "deny" },
          { action: "a_b_get", resource: "*", effect: "deny" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({ "mcp__my.server__get": { "*": "deny" } });
    expect(rulesync.opencode?.permission).toEqual({ a_b_get: { "*": "deny" } });
  });

  it("merges a verbatim mcp__ key and its <server>_<tool> key on import, keeping the stricter action", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        mcp: { servers: { github: { type: "remote", url: "https://example.com/mcp" } } },
        permissions: [
          { action: "mcp__github__get_issue", resource: "*", effect: "deny" },
          { action: "github_get_issue", resource: "*", effect: "allow" },
        ],
      }),
    );

    const rulesync = (await OpencodePermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();

    expect(rulesync.permission).toEqual({ mcp__github__get_issue: { "*": "deny" } });
  });

  describe("tool names that match Object.prototype members", () => {
    it("generates a category named like a prototype member verbatim", async () => {
      const instance = await OpencodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission: { toString: { "*": "allow" } } }),
        }),
      });

      expect(instance.getFileContent()).not.toContain("[native code]");
      expect(instance.getFileContent()).toContain('"toString"');
    });
  });
});
