import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { parseAugmentcodeSettingsDocument } from "../../utils/augmentcode-settings.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { ConsoleLogger } from "../../utils/logger.js";
import { AugmentcodePermissions } from "./augmentcode-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

describe("AugmentcodePermissions", () => {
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

  it("should resolve settable paths", () => {
    expect(AugmentcodePermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
    });
  });

  it("should not repeat the rows of a passed-through category on every generate", async () => {
    const settingsPath = join(testDir, ".augment", "settings.json");
    await ensureDir(join(testDir, ".augment"));
    // A row the user wrote for the same tool, and one more copy from an
    // earlier version.
    const userRow = {
      toolName: "github_*",
      shellInputRegex: "^x$",
      permission: { type: "ask-user" },
    };
    const copy = { toolName: "github_*", permission: { type: "deny" } };
    await writeFileContent(
      settingsPath,
      JSON.stringify({ toolPermissions: [copy, copy, userRow] }),
    );
    const generate = async () => {
      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { "read*": { "*": "allow" }, "github_*": { "*": "deny" } },
          }),
        }),
      });
      await writeFileContent(settingsPath, instance.getFileContent());
      return instance.getFileContent();
    };

    const first = await generate();
    expect(JSON.parse(first).toolPermissions).toEqual([
      userRow,
      copy,
      { toolName: "read*", permission: { type: "allow" } },
    ]);
    expect(await generate()).toBe(first);
  });

  it("should not repeat the basic rows authored in the override on every generate", async () => {
    const settingsPath = join(testDir, ".augment", "settings.json");
    await ensureDir(join(testDir, ".augment"));
    // Same tool as an authored row, but another action: a row the user wrote.
    const userRow = { toolName: "other-tool", permission: { type: "allow" } };
    const denyView = { toolName: "view", permission: { type: "deny" } };
    const askOther = { toolName: "other-tool", permission: { type: "ask-user" } };
    await writeFileContent(
      settingsPath,
      JSON.stringify({ toolPermissions: [denyView, denyView, askOther, askOther, userRow] }),
    );
    const generate = async () => {
      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: {},
            augmentcode: { toolPermissions: [denyView, askOther] },
          }),
        }),
      });
      await writeFileContent(settingsPath, instance.getFileContent());
      return instance.getFileContent();
    };

    const first = await generate();
    expect(JSON.parse(first).toolPermissions).toEqual([denyView, askOther, userRow]);
    expect(await generate()).toBe(first);
  });

  describe("rows both existing and written", () => {
    type Row = { toolName: string; permission: { type: string }; [key: string]: unknown };

    /** Generate twice over `existing`; the second run must not change the file. */
    const generateRows = async ({
      existing,
      permission = {},
      authored,
    }: {
      existing: Row[];
      permission?: Record<string, Record<string, string>>;
      authored: Row[];
    }): Promise<Row[]> => {
      const settingsPath = join(testDir, ".augment", "settings.json");
      await ensureDir(join(testDir, ".augment"));
      await writeFileContent(settingsPath, JSON.stringify({ toolPermissions: existing }));
      const generate = async () => {
        const instance = await AugmentcodePermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: new RulesyncPermissions({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
            fileContent: JSON.stringify({ permission, augmentcode: { toolPermissions: authored } }),
          }),
        });
        await writeFileContent(settingsPath, instance.getFileContent());
        return instance.getFileContent();
      };
      const first = await generate();
      expect(await generate()).toBe(first);
      return JSON.parse(first).toolPermissions;
    };

    const deny = { type: "deny" };

    it("should not mix up a tool name and a regex that contain the same delimiter", async () => {
      const existing = { toolName: "launch-process", shellInputRegex: "rm|", permission: deny };
      const authored = { toolName: "launch-process|rm", permission: deny };

      expect(await generateRows({ existing: [existing], authored: [authored] })).toEqual([
        existing,
        authored,
      ]);
    });

    it("should keep an unconditional deny next to an authored one with an unknown field", async () => {
      const existing = { toolName: "view", permission: deny };
      const authored = { toolName: "view", pathRegex: "secret", permission: deny };

      expect(await generateRows({ existing: [existing], authored: [authored] })).toEqual([
        existing,
        authored,
      ]);
    });

    it("should treat an explicit default eventType as the same deny", async () => {
      const authored = { toolName: "view", permission: deny };

      expect(
        await generateRows({
          existing: [{ ...authored, eventType: "tool-call" }],
          authored: [authored],
        }),
      ).toEqual([authored]);
    });

    it("should write a row once when a category and the override both state it", async () => {
      const denyRm = { toolName: "launch-process", shellInputRegex: "^rm .*$", permission: deny };
      const askOther = { toolName: "other-tool", permission: { type: "ask-user" } };

      expect(
        await generateRows({
          existing: [],
          permission: { bash: { "rm *": "deny", "git *": "allow" } },
          authored: [denyRm, askOther, askOther],
        }),
      ).toEqual([
        denyRm,
        {
          toolName: "launch-process",
          shellInputRegex: "^git .*$",
          permission: { type: "allow" },
        },
        askOther,
      ]);
    });

    it("should write an authored alias row with a shellInputRegex once, next to category rows", async () => {
      const authored = { toolName: "terminal", shellInputRegex: "^rm .*$", permission: deny };

      expect(
        await generateRows({
          existing: [authored, authored],
          permission: { bash: { "*": "ask" }, read: { "*": "allow" } },
          authored: [authored],
        }),
      ).toEqual([
        authored,
        { toolName: "launch-process", permission: { type: "ask-user" } },
        { toolName: "view", permission: { type: "allow" } },
      ]);
    });

    it("should keep an existing launch-process deny next to an authored bash deny", async () => {
      const existing = { toolName: "launch-process", permission: deny };
      const authored = { toolName: "bash", permission: deny };

      expect(await generateRows({ existing: [existing], authored: [authored] })).toEqual([
        existing,
        authored,
      ]);
    });
  });

  it("should map rulesync permissions to AugmentCode toolPermissions entries", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          bash: { "git *": "allow", "rm *": "deny", "*": "ask" },
          read: { "*": "allow" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const content = JSON.parse(instance.getFileContent());
    const entries = content.toolPermissions;

    const bashAllow = entries.find(
      (e: { toolName: string; permission: { type: string } }) =>
        e.toolName === "launch-process" && e.permission.type === "allow",
    );
    expect(bashAllow.shellInputRegex).toBe("^git .*$");

    const bashAsk = entries.find(
      (e: { toolName: string; permission: { type: string } }) =>
        e.toolName === "launch-process" && e.permission.type === "ask-user",
    );
    expect(bashAsk.shellInputRegex).toBeUndefined();

    const view = entries.find((e: { toolName: string }) => e.toolName === "view");
    expect(view.permission.type).toBe("allow");
  });

  it("should apply all-tools restrictions to launch-process entries", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "rm *": "deny" },
          bash: { "rm *": "allow", "git *": "allow" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    const launchEntries = entries.filter((entry) => entry.toolName === "launch-process");

    expect(launchEntries).toEqual([
      {
        toolName: "launch-process",
        shellInputRegex: "^rm .*$",
        permission: { type: "deny" },
      },
      {
        toolName: "launch-process",
        shellInputRegex: "^git .*$",
        permission: { type: "allow" },
      },
    ]);
    expect(entries).not.toContainEqual(expect.objectContaining({ toolName: "*" }));
  });

  it("should synthesize launch-process restrictions and remove legacy wildcard entries", async () => {
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        toolPermissions: [{ toolName: "*", permission: { type: "deny" } }],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "rm *": "deny", "git push *": "ask", "git status": "allow" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions;
    expect(entries).toEqual([
      {
        toolName: "launch-process",
        shellInputRegex: "^rm .*$",
        permission: { type: "deny" },
      },
      {
        toolName: "launch-process",
        shellInputRegex: "^git push .*$",
        permission: { type: "ask-user" },
      },
      // Every other managed tool has no rules of its own, so the all-tools `deny` (from `rm *`)
      // still fails closed onto them even though AugmentCode has no per-input matcher for them.
      { toolName: "view", permission: { type: "deny" } },
      { toolName: "str-replace-editor", permission: { type: "deny" } },
      { toolName: "save-file", permission: { type: "deny" } },
      { toolName: "web-fetch", permission: { type: "deny" } },
      { toolName: "web-search", permission: { type: "deny" } },
    ]);
  });

  it("should fail-closed onto every managed tool when the all-tools category is deny-only, and honor an explicit category's own rules instead", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "*": "deny" },
          read: { "*": "allow" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      permission: { type: string };
    }>;
    // `read` stated its own rules, so the all-tools deny does not override it.
    expect(entries).toContainEqual({ toolName: "view", permission: { type: "allow" } });
    // Every other managed tool has no rules of its own, so it fails closed to the all-tools deny.
    for (const toolName of [
      "launch-process",
      "str-replace-editor",
      "save-file",
      "web-fetch",
      "web-search",
    ]) {
      expect(entries).toContainEqual({ toolName, permission: { type: "deny" } });
    }
    expect(entries).not.toContainEqual(expect.objectContaining({ toolName: "*" }));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("the all-tools '*' category cannot be emitted"),
    );
  });

  it("should fail-closed to 'ask-user' (not deny) when the all-tools category only asks", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "*": "ask" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      permission: { type: string };
    }>;
    for (const toolName of ["view", "str-replace-editor", "save-file", "web-fetch", "web-search"]) {
      expect(entries).toContainEqual({ toolName, permission: { type: "ask-user" } });
    }
  });

  it("should not synthesize entries for other managed tools when the all-tools category is allow-only", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "*": "allow" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
    }>;
    for (const toolName of [
      "launch-process",
      "view",
      "str-replace-editor",
      "save-file",
      "web-fetch",
      "web-search",
    ]) {
      expect(entries).not.toContainEqual(expect.objectContaining({ toolName }));
    }
  });

  it("should fail-closed onto a managed tool whose own rules are all non-wildcard and get dropped, not just when the category is absent", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "*": "deny" },
          write: { "important-file.txt": "ask" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      permission: { type: string };
    }>;
    // `write` stated a rule, but it is a non-wildcard pattern that produces no entry of its own
    // (AugmentCode has no per-input matcher for save-file), so it must still fail closed to the
    // all-tools deny rather than silently falling back to AugmentCode's permissive default.
    expect(entries).toContainEqual({ toolName: "save-file", permission: { type: "deny" } });
  });

  it("should fail-closed onto a managed tool whose own category is an empty rules object", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          "*": { "*": "deny" },
          read: {},
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      permission: { type: string };
    }>;
    expect(entries).toContainEqual({ toolName: "view", permission: { type: "deny" } });
  });

  it("should preserve unrelated toolPermissions entries, top-level keys, and existing launch-process deny entries (fail-closed)", async () => {
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        userName: "alice",
        toolPermissions: [
          {
            toolName: "custom-tool",
            permission: { type: "allow" },
          },
          {
            toolName: "launch-process",
            shellInputRegex: "^old$",
            permission: { type: "deny" },
          },
          {
            toolName: "launch-process",
            shellInputRegex: "^old-allow$",
            permission: { type: "allow" },
          },
        ],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "git *": "allow" } },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const content = JSON.parse(instance.getFileContent());
    expect(content.userName).toBe("alice");
    const entries = content.toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    expect(entries.find((e) => e.toolName === "custom-tool")).toBeDefined();
    // The existing launch-process *deny* entry (`^old$`) must survive (fail-closed preservation #5).
    expect(
      entries.find(
        (e) =>
          e.toolName === "launch-process" &&
          e.permission.type === "deny" &&
          e.shellInputRegex === "^old$",
      ),
    ).toBeDefined();
    // The existing launch-process *allow* entry should be replaced — rulesync owns the namespace
    // for non-deny entries.
    expect(
      entries.find(
        (e) =>
          e.toolName === "launch-process" &&
          e.permission.type === "allow" &&
          e.shellInputRegex === "^old-allow$",
      ),
    ).toBeUndefined();
    // Newly generated launch-process entry from rulesync should be present.
    expect(
      entries.find(
        (e) =>
          e.toolName === "launch-process" &&
          e.permission.type === "allow" &&
          e.shellInputRegex === "^git .*$",
      ),
    ).toBeDefined();
  });

  it("should preserve custom-policy / eventType / webhookUrl / script entries verbatim and place them first", async () => {
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        toolPermissions: [
          {
            toolName: "github-api",
            permission: {
              type: "webhook-policy",
              webhookUrl: "https://api.company.com/validate-tool",
            },
          },
          {
            toolName: "launch-process",
            permission: { type: "script-policy", script: "/path/to/validate-command.sh" },
          },
          {
            toolName: "view",
            eventType: "tool-response",
            permission: { type: "allow" },
          },
        ],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "git *": "allow" } },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      eventType?: string;
      permission: { type: string; webhookUrl?: string; script?: string };
    }>;

    // All three special entries survive verbatim (including their policy-specific fields).
    const webhook = entries.find((e) => e.permission.type === "webhook-policy");
    expect(webhook).toEqual({
      toolName: "github-api",
      permission: {
        type: "webhook-policy",
        webhookUrl: "https://api.company.com/validate-tool",
      },
    });
    const script = entries.find((e) => e.permission.type === "script-policy");
    expect(script?.permission.script).toBe("/path/to/validate-command.sh");
    const toolResponse = entries.find((e) => e.eventType === "tool-response");
    expect(toolResponse).toEqual({
      toolName: "view",
      eventType: "tool-response",
      permission: { type: "allow" },
    });

    // Special entries are placed ahead of all generated basic rules (first-match-wins safety).
    const firstBasicIndex = entries.findIndex(
      (e) => e.toolName === "launch-process" && e.permission.type === "allow",
    );
    const lastSpecialIndex = Math.max(
      entries.findIndex((e) => e.permission.type === "webhook-policy"),
      entries.findIndex((e) => e.permission.type === "script-policy"),
      entries.findIndex((e) => e.eventType === "tool-response"),
    );
    expect(lastSpecialIndex).toBeLessThan(firstBasicIndex);
  });

  it("should extract special entries into the augmentcode override on import while importing basic entries", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          {
            toolName: "github-api",
            permission: {
              type: "webhook-policy",
              webhookUrl: "https://api.company.com/validate-tool",
            },
          },
          {
            toolName: "view",
            eventType: "tool-response",
            permission: { type: "deny" },
          },
          {
            toolName: "launch-process",
            shellInputRegex: "^git .*$",
            permission: { type: "allow" },
          },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();

    // The basic launch-process allow imports as a bash allow.
    expect(config.permission.bash).toEqual({ "git *": "allow" });
    // The webhook-policy entry (github-api) is not imported into any canonical category.
    expect(config.permission["github-api"]).toBeUndefined();
    // The tool-response view entry is not imported as a canonical `read` category.
    expect(config.permission.read).toBeUndefined();

    // Instead, the two special entries round-trip verbatim through the `augmentcode` override.
    expect(config.augmentcode?.toolPermissions).toEqual([
      {
        toolName: "github-api",
        permission: {
          type: "webhook-policy",
          webhookUrl: "https://api.company.com/validate-tool",
        },
      },
      {
        toolName: "view",
        eventType: "tool-response",
        permission: { type: "deny" },
      },
    ]);
  });

  it("should omit the augmentcode override when there are no special entries", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          {
            toolName: "launch-process",
            shellInputRegex: "^git .*$",
            permission: { type: "allow" },
          },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();
    expect(config.permission.bash).toEqual({ "git *": "allow" });
    expect(config.augmentcode).toBeUndefined();
  });

  it("should author special entries from the augmentcode override, placing them ahead of basic rules", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        augmentcode: {
          toolPermissions: [
            {
              toolName: "github-api",
              permission: {
                type: "webhook-policy",
                webhookUrl: "https://api.example.com/validate",
              },
            },
            {
              toolName: "view",
              eventType: "tool-response",
              permission: { type: "allow" },
            },
          ],
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      eventType?: string;
      permission: { type: string; webhookUrl?: string };
    }>;

    // Authored special entries are present verbatim.
    expect(entries[0]).toEqual({
      toolName: "github-api",
      permission: { type: "webhook-policy", webhookUrl: "https://api.example.com/validate" },
    });
    expect(entries[1]).toEqual({
      toolName: "view",
      eventType: "tool-response",
      permission: { type: "allow" },
    });

    // ...and they precede the generated basic launch-process rule.
    const firstBasicIndex = entries.findIndex((e) => e.toolName === "launch-process");
    expect(firstBasicIndex).toBeGreaterThan(1);
  });

  it("must NOT let a basic entry mis-authored in the override shadow a generated deny (fail-closed)", async () => {
    // A user mistakenly puts a BASIC catch-all `allow` in the augmentcode override (which is meant
    // for special entries only). It must not be prepended verbatim ahead of a generated deny, or
    // first-match-wins would bypass the deny. Instead it joins the basic pool and is fail-closed
    // sorted, so the generated `rm -rf` deny still wins.
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "rm -rf *": "deny" } },
        augmentcode: {
          toolPermissions: [{ toolName: "launch-process", permission: { type: "allow" } }],
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;

    const denyIndex = entries.findIndex((e) => e.permission.type === "deny");
    const catchAllAllowIndex = entries.findIndex(
      (e) =>
        e.toolName === "launch-process" &&
        e.permission.type === "allow" &&
        e.shellInputRegex === undefined,
    );
    // The generated `rm -rf` deny (specific, has shellInputRegex) precedes the mis-authored
    // catch-all allow — the deny is not shadowed.
    expect(denyIndex).toBeGreaterThanOrEqual(0);
    expect(catchAllAllowIndex).toBeGreaterThan(denyIndex);
  });

  it("round-trips special entries: authored override on import survives re-generate without double-emit", async () => {
    // Import a file with a mix of special + basic entries.
    const importInstance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          {
            toolName: "github-api",
            permission: {
              type: "webhook-policy",
              webhookUrl: "https://api.company.com/validate-tool",
            },
          },
          {
            toolName: "launch-process",
            shellInputRegex: "^git .*$",
            permission: { type: "allow" },
          },
        ],
      }),
    });
    const imported = importInstance.toRulesyncPermissions().getJson();

    // Re-generate from the imported canonical config (which carries the augmentcode override).
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify(imported),
    });
    const regenerated = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(regenerated.getFileContent()).toolPermissions as Array<{
      toolName: string;
      permission: { type: string; webhookUrl?: string };
    }>;

    // The webhook-policy special entry survives exactly once (no double-emit).
    const webhooks = entries.filter((e) => e.permission.type === "webhook-policy");
    expect(webhooks).toEqual([
      {
        toolName: "github-api",
        permission: {
          type: "webhook-policy",
          webhookUrl: "https://api.company.com/validate-tool",
        },
      },
    ]);
    // The basic bash allow is regenerated too.
    expect(entries.some((e) => e.toolName === "launch-process")).toBe(true);
  });

  it("preserved launch-process deny must NOT be shadowed by a generated catch-all allow under first-match-wins", async () => {
    // Regression: previously `[...sortedGenerated, ...preservedEntries]` placed preserved entries
    // unsorted at the tail. If the user supplied `bash: { "*": "allow" }` the generated catch-all
    // allow (no regex) ended up FIRST and shadowed the preserved `^rm .*$` deny — making it dead
    // code under AugmentCode's first-match-wins evaluation.
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        toolPermissions: [
          {
            toolName: "launch-process",
            shellInputRegex: "^rm .*$",
            permission: { type: "deny" },
          },
        ],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "*": "allow" } },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    const denyIndex = entries.findIndex(
      (e) =>
        e.toolName === "launch-process" &&
        e.shellInputRegex === "^rm .*$" &&
        e.permission.type === "deny",
    );
    const allowIndex = entries.findIndex(
      (e) =>
        e.toolName === "launch-process" &&
        e.shellInputRegex === undefined &&
        e.permission.type === "allow",
    );
    expect(denyIndex).toBeGreaterThanOrEqual(0);
    expect(allowIndex).toBeGreaterThanOrEqual(0);
    // Deny MUST come before the catch-all allow.
    expect(denyIndex).toBeLessThan(allowIndex);
  });

  it("should preserve existing deny entries for ALL managed tool names, not just launch-process", async () => {
    // Regression: previously preservation only protected `launch-process` denies, so user-added
    // denies on `view`, `str-replace-editor`, `save-file`, `web-fetch`, `web-search` were silently
    // dropped on regenerate — fail-open. They must now survive.
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        toolPermissions: [
          { toolName: "view", permission: { type: "deny" } },
          { toolName: "save-file", permission: { type: "deny" } },
          { toolName: "view", permission: { type: "allow" } },
        ],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        // rulesync emits a generated catch-all `view` allow under fail-closed rules.
        permission: { read: { "*": "allow" } },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    // Preserved denies for non-bash managed tools must survive.
    expect(
      entries.find((e) => e.toolName === "view" && e.permission.type === "deny"),
    ).toBeDefined();
    expect(
      entries.find((e) => e.toolName === "save-file" && e.permission.type === "deny"),
    ).toBeDefined();
    // Existing managed-tool ALLOW entries are still replaced by generated ones.
    const viewAllows = entries.filter(
      (e) => e.toolName === "view" && e.permission.type === "allow",
    );
    expect(viewAllows).toHaveLength(1);
    // First-match-wins: the preserved view deny must come BEFORE the generated view allow.
    const denyIndex = entries.findIndex(
      (e) => e.toolName === "view" && e.permission.type === "deny",
    );
    const allowIndex = entries.findIndex(
      (e) => e.toolName === "view" && e.permission.type === "allow",
    );
    expect(denyIndex).toBeLessThan(allowIndex);
  });

  it("should drop a duplicate existing launch-process deny entry that exactly matches a generated one", async () => {
    const settingsDir = join(testDir, ".augment");
    await ensureDir(settingsDir);
    await writeFileContent(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        toolPermissions: [
          {
            toolName: "launch-process",
            shellInputRegex: "^rm .*$",
            permission: { type: "deny" },
          },
        ],
      }),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: { bash: { "rm *": "deny" } },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    // Exactly one occurrence of the matching entry — no duplication.
    expect(
      entries.filter(
        (e) =>
          e.toolName === "launch-process" &&
          e.shellInputRegex === "^rm .*$" &&
          e.permission.type === "deny",
      ),
    ).toHaveLength(1);
  });

  it("should fail-closed for non-bash categories: a single deny collapses all rules to a catch-all deny entry", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          read: { "src/**": "allow", ".env": "deny" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    const view = entries.filter((e) => e.toolName === "view");
    expect(view).toHaveLength(1);
    expect(view[0]?.permission.type).toBe("deny");
    expect(view[0]?.shellInputRegex).toBeUndefined();
    // Aggregated warn for the collapse
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("contains a 'deny' rule"));
  });

  it("should drop non-wildcard non-bash patterns when no deny exists and aggregate-warn once per category", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          read: { "src/**": "allow", "lib/**": "allow", "*": "ask" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    const view = entries.filter((e) => e.toolName === "view");
    // Only the catch-all `*` ask entry should be emitted; the non-`*` allow patterns are dropped.
    expect(view).toEqual([{ toolName: "view", permission: { type: "ask-user" } }]);
    // Aggregate warn (single call) listing the dropped patterns.
    const dropCalls = logger.warn.mock.calls.filter(
      (c: unknown[]) => typeof c[0] === "string" && c[0].includes("dropping non-wildcard patterns"),
    );
    expect(dropCalls).toHaveLength(1);
    expect(dropCalls[0]?.[0]).toContain("src/**");
    expect(dropCalls[0]?.[0]).toContain("lib/**");
  });

  it("should sort generated entries deny-first then specific-first to make first-match-wins safe", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: JSON.stringify({
        permission: {
          // Deliberately put catch-all first in input to verify we sort by specificity, not by
          // insertion order.
          bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" },
        },
      }),
    });

    const instance = await AugmentcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
      toolName: string;
      shellInputRegex?: string;
      permission: { type: string };
    }>;
    const launchEntries = entries.filter((e) => e.toolName === "launch-process");
    // Expect: deny first, then specific allow, then catch-all ask.
    expect(launchEntries[0]?.permission.type).toBe("deny");
    expect(launchEntries[0]?.shellInputRegex).toBe("^rm -rf .*$");
    expect(launchEntries[1]?.permission.type).toBe("allow");
    expect(launchEntries[1]?.shellInputRegex).toBe("^git .*$");
    expect(launchEntries[2]?.permission.type).toBe("ask-user");
    expect(launchEntries[2]?.shellInputRegex).toBeUndefined();
  });

  it("should round-trip toolPermissions back to rulesync format", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          {
            toolName: "launch-process",
            shellInputRegex: "^git .*$",
            permission: { type: "allow" },
          },
          {
            toolName: "view",
            permission: { type: "deny" },
          },
          {
            toolName: "save-file",
            permission: { type: "ask-user" },
          },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();
    expect(config.permission.bash).toBeDefined();
    expect(config.permission.bash!["git *"]).toBe("allow");
    expect(config.permission.read).toEqual({ "*": "deny" });
    expect(config.permission.write).toEqual({ "*": "ask" });
  });

  it("should resolve fail-closed when an AugmentCode file has both deny and allow for the same managed non-bash tool (deny first)", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          { toolName: "view", permission: { type: "deny" } },
          { toolName: "view", permission: { type: "allow" } },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();
    // Without fail-closed precedence, last-write-wins would silently turn this into `allow`.
    expect(config.permission.read).toEqual({ "*": "deny" });
  });

  it("should resolve fail-closed when an AugmentCode file has both allow and deny for the same managed non-bash tool (allow first)", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          { toolName: "view", permission: { type: "allow" } },
          { toolName: "view", permission: { type: "deny" } },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();
    // Reverse iteration order: precedence still picks `deny`.
    expect(config.permission.read).toEqual({ "*": "deny" });
  });

  it("should resolve precedence as deny > ask > allow when collapsing managed non-bash tool entries", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          { toolName: "view", permission: { type: "allow" } },
          { toolName: "view", permission: { type: "ask-user" } },
        ],
      }),
    });

    const config = instance.toRulesyncPermissions().getJson();
    expect(config.permission.read).toEqual({ "*": "ask" });
  });

  it("should not pollute Object.prototype when a malicious toolName targets a reserved key", () => {
    const instance = new AugmentcodePermissions({
      relativeDirPath: ".augment",
      relativeFilePath: "settings.json",
      fileContent: JSON.stringify({
        toolPermissions: [
          { toolName: "__proto__", permission: { type: "allow" } },
          { toolName: "constructor", permission: { type: "deny" } },
          { toolName: "prototype", permission: { type: "ask-user" } },
        ],
      }),
    });

    try {
      instance.toRulesyncPermissions().getJson();

      // The reserved-key entries are skipped, so a freshly created object must
      // not have inherited any polluted property from Object.prototype.
      const probe: Record<string, unknown> = {};
      expect(probe["*"]).toBeUndefined();
      expect("*" in {}).toBe(false);
    } finally {
      // Defensive cleanup so a future regression cannot leak into other tests.
      Reflect.deleteProperty(Object.prototype, "*");
    }
  });

  describe("non-roundtrippable shellInputRegex import behavior", () => {
    // When a user authors a `shellInputRegex` that is not faithfully
    // roundtrippable through the glob representation (for example unanchored
    // `"rm"` or alternation `"rm|del"`), naive conversion would silently
    // narrow or otherwise change the deny on re-export. Apply asymmetric
    // fallback: deny -> "*" (fail-closed); allow/ask -> lossy with warning.

    // The import path uses the module-level `ConsoleLogger` rather than an
    // injected logger, so to assert on warn message contents we spy on
    // `ConsoleLogger.prototype.warn`. The spy bypasses `isSuppressed()` (which
    // would normally swallow `console.warn` under NODE_ENV=test) because
    // `vi.spyOn` replaces the method itself, not its underlying `console.warn`.
    let warnSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warnSpy = vi.spyOn(ConsoleLogger.prototype, "warn").mockImplementation(() => {});
    });
    // Restore the prototype-level spy locally instead of relying on the outer
    // describe's `vi.restoreAllMocks()`. This keeps the cleanup co-located with
    // the spy so a future refactor (splitting this describe out, or removing
    // the outer cleanup) cannot silently leak the spy across other test files.
    afterEach(() => {
      warnSpy.mockRestore();
    });

    it("should fall back to '*' (fail-closed) for deny with unanchored shellInputRegex", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "rm",
              permission: { type: "deny" },
            },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      // Without the broadening, the deny would import as glob `"rm"` and
      // re-export as `"^rm$"`, narrowing the protection to the literal
      // string `"rm"`. Broadening to `"*"` keeps the protective intent.
      expect(config.permission.bash).toEqual({ "*": "deny" });
      // Assert the user-visible explanation: the warn must explicitly say the
      // import broadened to the catch-all `*` (fail-closed) so users can audit
      // the change.
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnMessage = warnSpy.mock.calls[0]?.[0] as string;
      expect(warnMessage).toContain("'rm'");
      expect(warnMessage).toContain("launch-process");
      expect(warnMessage).toContain("not faithfully roundtrippable");
      expect(warnMessage).toContain("catch-all '*'");
      expect(warnMessage).toContain("fail-closed");
    });

    it("should fall back to '*' (fail-closed) for deny with alternation in shellInputRegex", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^rm|del$",
              permission: { type: "deny" },
            },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission.bash).toEqual({ "*": "deny" });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnMessage = warnSpy.mock.calls[0]?.[0] as string;
      expect(warnMessage).toContain("'^rm|del$'");
      expect(warnMessage).toContain("fail-closed");
    });

    it("should preserve faithful imports for fully roundtrippable deny regex", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .*$",
              permission: { type: "deny" },
            },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      // `^rm .*$` is roundtrippable via shellRegexToGlob → `rm *`.
      expect(config.permission.bash).toEqual({ "rm *": "deny" });
      // Roundtrippable inputs should NOT trigger any warning — silence is the
      // signal that no semantics were lost.
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should still import (with warning) lossy allow patterns rather than dropping or broadening", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "git",
              permission: { type: "allow" },
            },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      // Allow is NOT broadened to `*` (that would weaken security). The lossy
      // glob `git` is preserved; the warn at import time tells the user the
      // re-export will produce `^git$`, which differs from the original
      // unanchored regex.
      expect(config.permission.bash).toEqual({ git: "allow" });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnMessage = warnSpy.mock.calls[0]?.[0] as string;
      expect(warnMessage).toContain("'git'");
      expect(warnMessage).toContain("Importing as glob 'git'");
      expect(warnMessage).toContain("may match a different set of inputs after regenerate");
    });
  });

  describe("settings.local.json import overlay", () => {
    it("should overlay settings.local.json over settings.json on import (local wins)", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^git .*$",
              permission: { type: "allow" },
            },
          ],
        }),
      );
      // toolPermissions is combined across tiers (local-first), so the base
      // entry is preserved rather than replaced.
      await writeFileContent(
        join(settingsDir, "settings.local.json"),
        JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .*$",
              permission: { type: "deny" },
            },
          ],
        }),
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      const config = instance.toRulesyncPermissions().getJson();
      // Combined import: the local `^rm .*$` deny AND the base `^git .*$` allow
      // are both present (a base deny would not be silently dropped).
      expect(config.permission.bash).toEqual({ "rm *": "deny", "git *": "allow" });
    });

    it("should leave import unchanged when settings.local.json is absent", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^git .*$",
              permission: { type: "allow" },
            },
          ],
        }),
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission.bash).toEqual({ "git *": "allow" });
    });

    it("should NOT overlay settings.local.json in global mode (project-only file)", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^git .*$",
              permission: { type: "allow" },
            },
          ],
        }),
      );
      await writeFileContent(
        join(settingsDir, "settings.local.json"),
        JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .*$",
              permission: { type: "deny" },
            },
          ],
        }),
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        validate: false,
        global: true,
      });
      const config = instance.toRulesyncPermissions().getJson();
      // Global mode ignores the project-only settings.local.json overlay.
      expect(config.permission.bash).toEqual({ "git *": "allow" });
    });
  });

  describe("JSON with Comments settings", () => {
    // https://docs.augmentcode.com/cli/config: settings files support JSON
    // with Comments (comments and trailing commas).
    it("should import toolPermissions from a JSONC settings.json", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        `{
  // shell rules
  "toolPermissions": [
    { "toolName": "launch-process", "shellInputRegex": "^git .*$", "permission": { "type": "allow" }, },
  ],
}`,
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        validate: true,
      });
      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission.bash).toEqual({ "git *": "allow" });
    });

    it("should regenerate into a JSONC settings.json while preserving comments and other keys", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        `{
  // MCP servers are owned by the mcp feature.
  "mcpServers": { "fs": { "command": "fs", }, },
  "toolPermissions": [],
}
`,
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          version: 1,
          permission: { bash: { "git *": "allow" } },
        }),
        validate: true,
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        validate: true,
      });

      const content = instance.getFileContent();
      expect(content).toContain("// MCP servers are owned by the mcp feature.");
      const parsed = parseAugmentcodeSettingsDocument({ fileContent: content, configPath: "x" });
      expect(parsed.mcpServers).toEqual({ fs: { command: "fs" } });
      expect(parsed.toolPermissions).toEqual([
        { toolName: "launch-process", shellInputRegex: "^git .*$", permission: { type: "allow" } },
      ]);
    });
  });

  describe("recommendedMarketplaces preservation guard", () => {
    it("should preserve an existing recommendedMarketplaces key verbatim on regenerate", async () => {
      // Auggie CLI 0.20.0 added a `recommendedMarketplaces` key in
      // `.augment/settings.json`. Regenerating permissions must preserve it
      // verbatim via the `{...settings}` spread merge.
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      const recommendedMarketplaces = [
        { name: "official", url: "https://marketplace.augmentcode.com" },
      ];
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({ recommendedMarketplaces, toolPermissions: [] }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const content = JSON.parse(instance.getFileContent());
      expect(content.recommendedMarketplaces).toEqual(recommendedMarketplaces);
    });
  });

  describe("plugin-consumption keys (recommendedMarketplaces / enabledPlugins)", () => {
    const writeSettings = async (settings: Record<string, unknown>) => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(join(settingsDir, "settings.json"), JSON.stringify(settings));
    };

    const permissionsWithOverride = (augmentcode: Record<string, unknown>) =>
      new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } }, augmentcode }),
      });

    it("should write recommendedMarketplaces from the override in project mode, replacing the list", async () => {
      await writeSettings({ recommendedMarketplaces: ["old/market"], theme: "dark" });
      const logger = createMockLogger();

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({
          recommendedMarketplaces: ["acme/team-plugins", "acme/security-tools"],
        }),
        logger,
      });

      const content = JSON.parse(instance.getFileContent());
      expect(content.recommendedMarketplaces).toEqual(["acme/team-plugins", "acme/security-tools"]);
      expect(content.theme).toBe("dark");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('("acme/team-plugins", "acme/security-tools")'),
      );
      // Auggie 1.x (stable since 1.2.0) dropped the key, so the write warning
      // says only users pinned to 0.x see the prompt.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "Auggie 1.x no longer reads this key, so only users pinned to Auggie 0.x see the prompt",
        ),
      );
    });

    it("should skip recommendedMarketplaces with a warning in global mode", async () => {
      await writeSettings({ toolPermissions: [] });
      const logger = createMockLogger();

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({
          recommendedMarketplaces: ["acme/team-plugins"],
        }),
        global: true,
        logger,
      });

      const content = JSON.parse(instance.getFileContent());
      expect(content).not.toHaveProperty("recommendedMarketplaces");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("only in a project's `.augment/settings.json`"),
      );
    });

    it("should replace enabledPlugins with the authored map in project mode", async () => {
      await writeSettings({
        enabledPlugins: { "dropped@acme": true, "flipped@acme": true },
      });
      const logger = createMockLogger();

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({
          enabledPlugins: { "flipped@acme": false, "added@acme": true },
        }),
        logger,
      });

      const content = JSON.parse(instance.getFileContent());
      expect(content.enabledPlugins).toEqual({ "flipped@acme": false, "added@acme": true });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('("added@acme")'));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /Removing AugmentCode `enabledPlugins` entries \("dropped@acme"\).*rulesync import/,
        ),
      );
    });

    it("should warn about recommendedMarketplaces entries the override would remove", async () => {
      await writeSettings({ recommendedMarketplaces: ["acme/team-plugins", "acme/installed"] });
      const logger = createMockLogger();

      await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({
          recommendedMarketplaces: ["acme/team-plugins"],
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Removing AugmentCode `recommendedMarketplaces` entries ("acme/installed")',
        ),
      );
    });

    it("should not repeat the trust warnings when the file already holds the stated values", async () => {
      await writeSettings({
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "tool@acme": true },
      });
      const logger = createMockLogger();

      await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({
          recommendedMarketplaces: ["acme/team-plugins"],
          enabledPlugins: { "tool@acme": true },
        }),
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("recommendedMarketplaces"),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("enabledPlugins"));
    });

    it("should write enabledPlugins in global mode", async () => {
      await writeSettings({ toolPermissions: [] });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({ enabledPlugins: { "tool@acme": true } }),
        global: true,
      });

      expect(JSON.parse(instance.getFileContent()).enabledPlugins).toEqual({ "tool@acme": true });
    });

    it("should not warn when enabledPlugins only disables plugins", async () => {
      await writeSettings({ toolPermissions: [] });
      const logger = createMockLogger();

      await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({ enabledPlugins: { "tool@acme": false } }),
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("enabledPlugins"));
    });

    it("should leave both keys untouched when the override does not state them", async () => {
      await writeSettings({
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "tool@acme": true },
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsWithOverride({}),
      });

      const content = JSON.parse(instance.getFileContent());
      expect(content.recommendedMarketplaces).toEqual(["acme/team-plugins"]);
      expect(content.enabledPlugins).toEqual({ "tool@acme": true });
    });

    it("should lift both keys into the augmentcode override on import", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [],
          recommendedMarketplaces: ["acme/team-plugins"],
          enabledPlugins: { "tool@acme": true, "other@acme": false },
          dismissedMarketplaces: ["acme/skipped"],
        }),
      });

      const json = instance.toRulesyncPermissions().getJson();
      expect(json.augmentcode).toEqual({
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "tool@acme": true, "other@acme": false },
      });
    });

    it("should not lift recommendedMarketplaces on a global import, where Auggie ignores it", async () => {
      await writeSettings({
        toolPermissions: [],
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "tool@acme": true },
      });

      const instance = await AugmentcodePermissions.fromFile({ outputRoot: testDir, global: true });

      expect(instance.toRulesyncPermissions().getJson().augmentcode).toEqual({
        enabledPlugins: { "tool@acme": true },
      });
    });

    it("should import only the base file's plugin keys, ignoring the local file's", async () => {
      await writeSettings({
        toolPermissions: [],
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "shared@acme": true },
      });
      await writeFileContent(
        join(testDir, ".augment", "settings.local.json"),
        JSON.stringify({
          recommendedMarketplaces: ["me/personal"],
          enabledPlugins: { "mine@me": true },
        }),
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        logger: createMockLogger(),
      });

      expect(instance.toRulesyncPermissions().getJson().augmentcode).toEqual({
        recommendedMarketplaces: ["acme/team-plugins"],
        enabledPlugins: { "shared@acme": true },
      });
    });

    it("should not import an enabledPlugins that only the local file states", async () => {
      await writeSettings({ toolPermissions: [] });
      await writeFileContent(
        join(testDir, ".augment", "settings.local.json"),
        JSON.stringify({ enabledPlugins: { "mine@me": true } }),
      );

      const instance = await AugmentcodePermissions.fromFile({
        outputRoot: testDir,
        logger: createMockLogger(),
      });

      expect(instance.toRulesyncPermissions().getJson()).not.toHaveProperty("augmentcode");
    });

    it("should not lift values whose shape Auggie does not document", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [],
          recommendedMarketplaces: [{ name: "official" }],
          enabledPlugins: { "tool@acme": "yes" },
        }),
      });

      expect(instance.toRulesyncPermissions().getJson()).not.toHaveProperty("augmentcode");
    });
  });

  describe("AugmentCode tool-name aliases (0.x terminal / read / edit / write, 1.x bash / shell / str_replace_editor / save_file)", () => {
    // Auggie's docs renamed `launch-process` / `view` / `str-replace-editor` / `save-file` to
    // `terminal` / `read` / `edit` / `write` and alias the legacy names to them. Rulesync keeps
    // emitting the legacy names (the shipped CLI matches exact names), but an existing file
    // authored with the current names must be read as the same managed tools.

    it("should import current tool names, recovering shellInputRegex on terminal", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "terminal",
              shellInputRegex: "^git merge .*$",
              permission: { type: "deny" },
            },
            { toolName: "terminal", permission: { type: "ask-user" } },
            { toolName: "read", permission: { type: "allow" } },
            { toolName: "edit", permission: { type: "ask-user" } },
            { toolName: "write", permission: { type: "deny" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission).toEqual({
        bash: { "git merge *": "deny", "*": "ask" },
        read: { "*": "allow" },
        edit: { "*": "ask" },
        write: { "*": "deny" },
      });
    });

    it("should not resolve inherited property names through the alias tables", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            // Bracket reads on the alias maps must not yield Object.prototype members: the
            // reserved names stay strings so the `forbiddenMapKeys` guard below still fires,
            // and an inherited-but-harmless name passes through verbatim.
            { toolName: "constructor", permission: { type: "allow" } },
            { toolName: "__proto__", permission: { type: "allow" } },
            { toolName: "toString", permission: { type: "allow" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission).toEqual({ toString: { "*": "allow" } });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
    });

    it("should broaden a non-roundtrippable terminal deny regex to the catch-all pattern", () => {
      const warnSpy = vi.spyOn(ConsoleLogger.prototype, "warn").mockImplementation(() => {});
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            { toolName: "terminal", shellInputRegex: "rm|del", permission: { type: "deny" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission.bash).toEqual({ "*": "deny" });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      warnSpy.mockRestore();
    });

    it("should not duplicate a passed-through current-name row across regenerates", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [{ toolName: "terminal", permission: { type: "deny" } }],
        }),
      );

      // An unknown canonical category is passed through verbatim as the toolName, so the
      // generated row carries the current spelling; it must still dedupe against the
      // existing row instead of accumulating one copy per regenerate.
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { terminal: { "*": "deny" } } }),
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      expect(JSON.parse(instance.getFileContent()).toolPermissions).toEqual([
        { toolName: "terminal", permission: { type: "deny" } },
      ]);
    });

    it("should keep an existing legacy-named deny when the generated row uses a passed-through current name", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [
            { toolName: "launch-process", permission: { type: "deny" } },
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .*$",
              permission: { type: "deny" },
            },
          ],
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { terminal: { "*": "deny" } } }),
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      // The generated `terminal` row is not the legacy spelling, so it must not retire the
      // user's `launch-process` catch-all deny (fail-closed): both rows survive.
      expect(JSON.parse(instance.getFileContent()).toolPermissions).toEqual([
        { toolName: "launch-process", shellInputRegex: "^rm .*$", permission: { type: "deny" } },
        { toolName: "terminal", permission: { type: "deny" } },
        { toolName: "launch-process", permission: { type: "deny" } },
      ]);
    });

    it("should fold a current alias and its legacy name into one category, most restrictive wins", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            { toolName: "view", permission: { type: "allow" } },
            { toolName: "read", permission: { type: "deny" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      expect(config.permission).toEqual({ read: { "*": "deny" } });
    });

    it("should import Auggie 1.x tool names, recovering shellInputRegex on bash and shell", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            { toolName: "bash", shellInputRegex: "^npm test$", permission: { type: "allow" } },
            { toolName: "bash", shellInputRegex: "^rm .*$", permission: { type: "deny" } },
            {
              toolName: "shell",
              shellInputRegex: "^git push .*$",
              permission: { type: "ask-user" },
            },
            { toolName: "str_replace_editor", permission: { type: "ask-user" } },
            { toolName: "save_file", permission: { type: "deny" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      // A conditional `bash` allow must never collapse into the catch-all `*`.
      expect(config.permission).toEqual({
        bash: { "npm test": "allow", "rm *": "deny", "git push *": "ask" },
        edit: { "*": "ask" },
        write: { "*": "deny" },
      });
    });

    it("should not widen a 1.x bash allow regex into an unconditional shell allow on regenerate", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      const existing = {
        toolPermissions: [
          { toolName: "bash", shellInputRegex: "^npm test$", permission: { type: "allow" } },
        ],
      };
      await writeFileContent(join(settingsDir, "settings.json"), JSON.stringify(existing));

      const imported = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify(existing),
      }).toRulesyncPermissions();

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: imported,
      });

      // The `bash` row is managed, so it is replaced by its legacy-named twin rather than kept
      // beside a new catch-all `launch-process` allow.
      expect(JSON.parse(instance.getFileContent()).toolPermissions).toEqual([
        {
          toolName: "launch-process",
          shellInputRegex: "^npm test$",
          permission: { type: "allow" },
        },
      ]);
    });

    it("should skip an allow regex matching a literal glob wildcard instead of widening it", () => {
      const warnSpy = vi.spyOn(ConsoleLogger.prototype, "warn").mockImplementation(() => {});
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            { toolName: "bash", shellInputRegex: "^rm \\*$", permission: { type: "allow" } },
            { toolName: "bash", shellInputRegex: "^ls \\?$", permission: { type: "ask-user" } },
            { toolName: "bash", shellInputRegex: "^cat \\*$", permission: { type: "deny" } },
          ],
        }),
      });

      const config = instance.toRulesyncPermissions().getJson();
      // `rm \*` names the literal command `rm *`; importing it as glob `rm *` would allow every
      // `rm`. The allow is dropped, and the ask and deny are broadened (fail-closed); the deny
      // outranks the broadened ask on the shared `*` pattern.
      expect(config.permission).toEqual({ bash: { "*": "deny" } });
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.filter((m) => m.includes("is not imported"))).toHaveLength(1);
      warnSpy.mockRestore();
    });

    it("keeps an asked-about command out of a broader allow when the ask regex has no glob form", () => {
      const warnSpy = vi.spyOn(ConsoleLogger.prototype, "warn").mockImplementation(() => {});
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .+$",
              permission: { type: "ask-user" },
            },
            {
              toolName: "launch-process",
              shellInputRegex: "^git (push|reset)",
              permission: { type: "ask-user" },
            },
            {
              toolName: "launch-process",
              shellInputRegex: "^rm .*$",
              permission: { type: "allow" },
            },
            {
              toolName: "launch-process",
              shellInputRegex: "^git .*$",
              permission: { type: "allow" },
            },
          ],
        }),
      });

      // Canonically deny > ask > allow, so the `*` ask still prompts for `rm -rf x` and
      // `git push --force` although `rm *` and `git *` are allowed.
      expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
        bash: { "*": "ask", "rm *": "allow", "git *": "allow" },
      });
      warnSpy.mockRestore();
    });

    describe.each(["bash", "launch-process"])(
      "should skip a %s allow regex whose quantifier a glob would read as a wildcard",
      (toolName) => {
        it.each([
          ["^rm -rf /tmp/a*$", "allow"],
          ["^rm /tmp/x?$", "allow"],
          ["^git push origin main(-dev)*$", "allow"],
          // Literal brackets would become a glob character class (a one-character range).
          ["^ls \\[a-z\\]$", "allow"],
        ])("%s (%s)", (regex, type) => {
          const warnSpy = vi.spyOn(ConsoleLogger.prototype, "warn").mockImplementation(() => {});
          const instance = new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            fileContent: JSON.stringify({
              toolPermissions: [{ toolName, shellInputRegex: regex, permission: { type } }],
            }),
          });

          const config = instance.toRulesyncPermissions().getJson();
          // Importing `^rm -rf /tmp/a*$` as glob `rm -rf /tmp/a*` would allow `rm -rf /tmp/a /home`.
          expect(config.permission).toEqual({});
          const messages = warnSpy.mock.calls.map((call) => String(call[0]));
          expect(messages.some((m) => m.includes("is not imported"))).toBe(true);
          warnSpy.mockRestore();
        });

        // Skipping an ask would leave a broader allow auto-approving the
        // asked-about commands, so it is broadened like a deny instead: an ask
        // on `*` only adds prompts, and deny still outranks it.
        it.each(["^npm run build+$", "^ls a{2}$", "^cat \\[x\\]$"])(
          "broadens an ask regex %s to the catch-all pattern (fail-closed)",
          (regex) => {
            const instance = new AugmentcodePermissions({
              relativeDirPath: ".augment",
              relativeFilePath: "settings.json",
              fileContent: JSON.stringify({
                toolPermissions: [
                  { toolName, shellInputRegex: regex, permission: { type: "ask-user" } },
                ],
              }),
            });

            expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
              bash: { "*": "ask" },
            });
          },
        );

        it("broadens a deny with literal brackets to the catch-all pattern (fail-closed)", () => {
          const instance = new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            fileContent: JSON.stringify({
              toolPermissions: [
                { toolName, shellInputRegex: "^ls \\[a-z\\]$", permission: { type: "deny" } },
              ],
            }),
          });

          expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
            bash: { "*": "deny" },
          });
        });

        it("still broadens such a deny to the catch-all pattern (fail-closed)", () => {
          const instance = new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            fileContent: JSON.stringify({
              toolPermissions: [
                { toolName, shellInputRegex: "^rm -rf /tmp/a*$", permission: { type: "deny" } },
              ],
            }),
          });

          expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
            bash: { "*": "deny" },
          });
        });
      },
    );

    it("should treat current-name rows as managed on regenerate: replace allows, keep denies, drop exact duplicates", async () => {
      const settingsDir = join(testDir, ".augment");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [
            // Stale permissive rows under current names: rulesync owns this surface.
            { toolName: "terminal", permission: { type: "allow" } },
            { toolName: "read", permission: { type: "allow" } },
            // A user-added deny under a current name survives (fail-closed) ...
            { toolName: "write", permission: { type: "deny" } },
            // ... unless it is re-emitted under the legacy name with the same shape.
            { toolName: "terminal", shellInputRegex: "^rm .*$", permission: { type: "deny" } },
            // Genuinely unmanaged tools are still kept verbatim.
            { toolName: "github-api", permission: { type: "allow" } },
          ],
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "*": "ask", "rm *": "deny" }, read: { "*": "allow" } },
        }),
      });

      const instance = await AugmentcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const entries = JSON.parse(instance.getFileContent()).toolPermissions as Array<{
        toolName: string;
        shellInputRegex?: string;
        permission: { type: string };
      }>;
      expect(entries).toEqual([
        { toolName: "launch-process", shellInputRegex: "^rm .*$", permission: { type: "deny" } },
        { toolName: "write", permission: { type: "deny" } },
        { toolName: "launch-process", permission: { type: "ask-user" } },
        { toolName: "view", permission: { type: "allow" } },
        { toolName: "github-api", permission: { type: "allow" } },
      ]);
      // The current-name rows are gone: no stale `terminal` / `read` allow shadows the output.
      expect(entries.some((e) => e.toolName === "terminal" || e.toolName === "read")).toBe(false);
    });
  });

  describe("validate()", () => {
    it("should succeed for well-formed AugmentCode settings JSON", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [{ toolName: "launch-process", permission: { type: "allow" } }],
        }),
      });
      const result = instance.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should fail when fileContent is not parseable JSON", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: "{ not json",
      });
      const result = instance.validate();
      expect(result.success).toBe(false);
      expect(result.error).not.toBeNull();
    });

    it("should fail when fileContent does not match schema", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        // `toolPermissions[].toolName` is required and must be a string. Note that the
        // `permission.type` is intentionally a loose string now (to accept `webhook-policy` /
        // `script-policy` and any future type), so an unknown type no longer fails the schema.
        fileContent: JSON.stringify({
          toolPermissions: [{ permission: { type: "allow" } }],
        }),
      });
      const result = instance.validate();
      expect(result.success).toBe(false);
      expect(result.error).not.toBeNull();
    });

    it("should accept custom-policy and unknown permission types without failing the schema", () => {
      const instance = new AugmentcodePermissions({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          toolPermissions: [
            {
              toolName: "github-api",
              permission: {
                type: "webhook-policy",
                webhookUrl: "https://api.company.com/validate-tool",
              },
            },
            {
              toolName: "launch-process",
              permission: { type: "script-policy", script: "/path/to/validate.sh" },
            },
            { toolName: "view", eventType: "tool-response", permission: { type: "allow" } },
          ],
        }),
      });
      const result = instance.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should throw when constructed with validate: true and malformed JSON", () => {
      // `fromFile({ validate: true })` flows through the constructor with
      // `validate: true`; the constructor must invoke `validate()` and throw
      // on failure so callers reading `validate: true` see schema violations
      // surface immediately rather than deeper in the pipeline.
      expect(
        () =>
          new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            fileContent: "{ not json",
            validate: true,
          }),
      ).toThrow();
    });

    it("should throw when constructed with validate: true and schema violation", () => {
      expect(
        () =>
          new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            // Missing required `toolName` (string) is a genuine schema violation; an unknown
            // `permission.type` is intentionally tolerated now and would NOT throw.
            fileContent: JSON.stringify({
              toolPermissions: [{ permission: { type: "allow" } }],
            }),
            validate: true,
          }),
      ).toThrow();
    });

    it("should not throw when constructed with validate: false even with malformed JSON", () => {
      // Permissive paths pass `validate: false` and
      // must not be rejected at construction time.
      expect(
        () =>
          new AugmentcodePermissions({
            relativeDirPath: ".augment",
            relativeFilePath: "settings.json",
            fileContent: "{ not json",
            validate: false,
          }),
      ).not.toThrow();
    });
  });
});
