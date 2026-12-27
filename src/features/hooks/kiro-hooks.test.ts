import { join } from "node:path";

import { describe, expect, it, beforeEach, afterEach } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { HooksProcessor } from "./hooks-processor.js";
import { KiroHooks } from "./kiro-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

function createMockAiFileParams(
  override: Partial<ConstructorParameters<typeof RulesyncHooks>[0]> = {},
) {
  return {
    outputRoot: "/mock",
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: "{}",
    ...override,
  };
}

describe("KiroHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("fromRulesyncHooks", () => {
    it("should filter unsupported events and convert to Kiro CLI format", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
              unsupportedEvent: [{ command: "echo ignored" }],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks).toBeDefined();
      expect(parsed.hooks.agentSpawn).toBeDefined();
      expect(parsed.hooks.agentSpawn[0].command).toBe("echo start");
      expect(parsed.hooks.UnsupportedEvent).toBeUndefined();
    });

    it("should drop standalone-format triggers from the shared kiro override block", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: { sessionStart: [{ command: "echo start" }] },
            // The `kiro` block is shared with the standalone-format targets
            // (kiro-cli / kiro-ide). `PostFileSave` belongs to that format's
            // trigger vocabulary and is not an event this agent config defines,
            // while `userPromptSubmit` is one of its own native spellings.
            kiro: {
              hooks: {
                PostFileSave: [{ command: "echo saved" }],
                userPromptSubmit: [{ command: "echo prompt" }],
              },
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.agentSpawn[0].command).toBe("echo start");
      expect(parsed.hooks.userPromptSubmit[0].command).toBe("echo prompt");
      expect(parsed.hooks.PostFileSave).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("PostFileSave"));
    });

    it("should keep agent-config-native event keys that have no canonical equivalent", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {},
            // `fileEdited` / `fileCreated` exist only in this format's own
            // vocabulary, so the shared-block filter must not drop them.
            kiro: {
              hooks: {
                fileEdited: [{ command: "echo edited" }],
                fileCreated: [{ command: "echo created" }],
              },
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.fileEdited[0].command).toBe("echo edited");
      expect(parsed.hooks.fileCreated[0].command).toBe("echo created");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should map canonical event names to Kiro CLI event names", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
              sessionEnd: [{ command: "echo end" }],
              beforeSubmitPrompt: [{ command: "echo prompt" }],
              preToolUse: [{ command: "echo pre", matcher: "Bash" }],
              postToolUse: [{ command: "echo post" }],
              stop: [{ command: "echo stop" }],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.agentSpawn).toBeDefined();
      expect(parsed.hooks.userPromptSubmit).toBeDefined();
      expect(parsed.hooks.preToolUse).toBeDefined();
      expect(parsed.hooks.postToolUse).toBeDefined();
      // Both sessionEnd and stop map to kiro's stop and are merged.
      expect(parsed.hooks.stop).toBeDefined();
      expect(parsed.hooks.stop).toHaveLength(2);
      expect(parsed.hooks.stop[0].command).toBe("echo end");
      expect(parsed.hooks.stop[1].command).toBe("echo stop");
    });

    it("should include matcher and timeout_ms in output", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [{ command: "echo check", matcher: "Bash", timeout: 5000 }],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.preToolUse[0].command).toBe("echo check");
      expect(parsed.hooks.preToolUse[0].matcher).toBe("shell");
      expect(parsed.hooks.preToolUse[0].timeout_ms).toBe(5000);
    });

    it("should write one entry per name of a list and import the names back", async () => {
      const generate = (preToolUse: unknown) =>
        KiroHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: new RulesyncHooks({
            outputRoot: testDir,
            relativeDirPath: ".rulesync",
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({ hooks: { preToolUse } }),
            validate: false,
          }),
          validate: false,
        });
      const kiroHooks = await generate([
        { command: "guard.sh", matcher: "Bash|Read" },
        { command: "format.sh", matcher: "Edit" },
        { command: "format.sh", matcher: "Write" },
      ]);

      const written = JSON.parse(kiroHooks.getFileContent()).hooks.preToolUse;
      // Edit and Write are one CLI 2.x tool, so `format.sh` is written once.
      expect(written).toEqual([
        { command: "guard.sh", matcher: "shell" },
        { command: "guard.sh", matcher: "fs_read" },
        { command: "format.sh", matcher: "fs_write" },
      ]);

      const imported = kiroHooks.toRulesyncHooks().getJson().hooks.preToolUse;
      expect(imported?.map(({ matcher }) => matcher)).toEqual(["Bash", "Read", "Edit|Write"]);
      const again = await generate(imported);
      expect(JSON.parse(again.getFileContent()).hooks.preToolUse).toEqual(written);
    });

    it("should emit cacheTtl as cache_ttl_seconds", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              beforeSubmitPrompt: [{ command: "echo context", cacheTtl: 60 }],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.userPromptSubmit[0].cache_ttl_seconds).toBe(60);
    });

    it("should skip prompt-type hooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { type: "prompt", prompt: "hello" },
                { type: "command", command: "echo start" },
              ],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.agentSpawn).toHaveLength(1);
      expect(parsed.hooks.agentSpawn[0].command).toBe("echo start");
    });

    it("should merge with existing default.json", async () => {
      const mockConfig = {
        allowedTools: ["web_fetch", "web_search"],
        hooks: {
          oldEvent: [{ command: "old" }],
        },
      };

      const configPath = join(testDir, ".kiro", "agents", "default.json");
      await ensureDir(join(testDir, ".kiro", "agents"));
      await writeFileContent(configPath, JSON.stringify(mockConfig));

      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.allowedTools).toEqual(["web_fetch", "web_search"]);
      expect(parsed.hooks.agentSpawn).toBeDefined();
      // Existing hooks are overwritten by Rulesync
      expect(parsed.hooks.oldEvent).toBeUndefined();
    });

    it("should process overrides from config.kiro.hooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
            },
            kiro: {
              hooks: {
                sessionStart: [{ command: "echo override" }],
                stop: [{ command: "echo stop" }],
              },
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.agentSpawn[0].command).toBe("echo override");
      expect(parsed.hooks.stop[0].command).toBe("echo stop");
    });

    it("should include name and description fields", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { command: "echo start", name: "Start Hook", description: "Runs on start" },
              ],
            },
          }),
        }),
      );

      const kiroHooks = await KiroHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(kiroHooks.getFileContent());
      expect(parsed.hooks.agentSpawn[0].name).toBe("Start Hook");
      expect(parsed.hooks.agentSpawn[0].description).toBe("Runs on start");
    });
  });

  describe("toRulesyncHooks", () => {
    it("should convert Kiro CLI format to canonical format", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              agentSpawn: [
                {
                  command: "echo start",
                  matcher: "",
                  timeout_ms: 1000,
                  name: "Start Hook",
                  description: "Runs on start",
                },
              ],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.sessionStart).toBeDefined();
      expect(parsed.hooks.sessionStart?.[0]).toEqual({
        type: "command",
        command: "echo start",
        timeout: 1000,
        name: "Start Hook",
        description: "Runs on start",
      });
    });

    it("should convert preToolUse with matcher", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                {
                  command: "echo check",
                  matcher: "Bash",
                },
              ],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.preToolUse).toBeDefined();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "command",
        command: "echo check",
        matcher: "Bash",
      });
    });

    it("should import cache_ttl_seconds as cacheTtl", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              userPromptSubmit: [{ command: "echo context", cache_ttl_seconds: 60 }],
            },
          }),
        }),
      );

      const parsed = kiroHooks.toRulesyncHooks().getJson();

      expect(parsed.hooks.beforeSubmitPrompt?.[0]).toMatchObject({
        command: "echo context",
        cacheTtl: 60,
      });
    });

    it("should map Kiro CLI stop event to canonical stop", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stop: [{ command: "echo done" }],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.stop).toBeDefined();
      expect(parsed.hooks.stop?.[0]?.command).toBe("echo done");
    });

    it("should skip entries without a command", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stop: [{ matcher: "test" }, { command: "echo good" }],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.stop).toHaveLength(1);
      expect(parsed.hooks.stop?.[0]?.command).toBe("echo good");
    });

    it("should ignore invalid entries", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              agentSpawn: "invalid",
              stop: ["invalid", { hooks: "invalid" }, 123],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.sessionStart).toBeUndefined();
      expect(parsed.hooks.stop).toBeUndefined();
    });

    it("should route unknown event names into the kiro override block", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              someUnknownEvent: [{ command: "echo unknown" }],
            },
          }),
        }),
      );

      const rulesyncHooks = kiroHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      // Unknown native keys must not land in the top-level hooks record (whose
      // keys are restricted to canonical event names) but under the kiro
      // override block, so the imported file passes canonical validation.
      expect(parsed.hooks.someUnknownEvent).toBeUndefined();
      const overrideHooks = (parsed as { kiro?: { hooks?: Record<string, unknown[]> } }).kiro
        ?.hooks;
      expect(overrideHooks?.someUnknownEvent?.[0]).toMatchObject({ command: "echo unknown" });
    });

    it("should carry an event named toString through as a plain string key (#2757)", () => {
      const kiroHooks = new KiroHooks(
        createMockAiFileParams({
          // JSON.parse yields an own enumerable `toString` key, unlike an
          // object literal whose `toString` the lookup map would inherit from
          // Object.prototype.
          fileContent: JSON.stringify({
            hooks: {
              agentSpawn: [{ command: "echo start" }],
              toString: [{ command: "echo crafted" }],
            },
          }),
        }),
      );

      const parsed = kiroHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.sessionStart?.[0]).toMatchObject({ command: "echo start" });
      expect(Object.keys(parsed.hooks)).toEqual(["sessionStart"]);
      // The unmapped name must fall through verbatim rather than resolving to
      // Object.prototype.toString and landing under its stringified source.
      const overrideHooks = (parsed as { kiro?: { hooks?: Record<string, unknown[]> } }).kiro
        ?.hooks;
      expect(Object.keys(overrideHooks ?? {})).toEqual(["toString"]);
      expect(overrideHooks?.["toString"]?.[0]).toMatchObject({ command: "echo crafted" });
    });
  });

  describe("fromFile", () => {
    it("should load from .kiro/agents/default.json when it exists", async () => {
      await ensureDir(join(testDir, ".kiro", "agents"));
      await writeFileContent(
        join(testDir, ".kiro", "agents", "default.json"),
        JSON.stringify({
          hooks: {
            agentSpawn: [{ command: "echo start" }],
          },
        }),
      );

      const kiroHooks = await KiroHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(kiroHooks).toBeInstanceOf(KiroHooks);
      const content = kiroHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.agentSpawn).toHaveLength(1);
    });

    it("should initialize empty config when default.json does not exist", async () => {
      const kiroHooks = await KiroHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(kiroHooks).toBeInstanceOf(KiroHooks);
      const content = kiroHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed).toEqual({});
    });
  });

  describe("sessionTypes, which the agent config cannot express", () => {
    it.each(["shared", "kiro"])(
      "should skip hooks outside main sessions and report the others (%s block)",
      async (block) => {
        const logger = createMockLogger();
        const hooks = {
          sessionStart: [
            { command: "plain.sh" },
            { command: "both.sh", sessionTypes: ["main", "subagent"] },
            { command: "subagent.sh", sessionTypes: ["subagent"] },
          ],
          agentSpawn: [{ command: "step.sh", sessionTypes: ["workflow_step"] }],
        };
        const { agentSpawn: _agentSpawn, ...sharedHooks } = hooks;
        const [file] = await new HooksProcessor({
          outputRoot: testDir,
          toolTarget: "kiro",
          logger,
        }).convertRulesyncFilesToToolFiles([
          new RulesyncHooks(
            createMockAiFileParams({
              fileContent: JSON.stringify({
                version: 1,
                ...(block === "shared" ? { hooks: sharedHooks } : { hooks: {}, kiro: { hooks } }),
              }),
            }),
          ),
        ]);

        expect(JSON.parse(file?.getFileContent() ?? "{}").hooks).toEqual({
          agentSpawn: [{ command: "plain.sh" }, { command: "both.sh" }],
        });
        const warnings = logger.warn.mock.calls.map(([message]) => String(message));
        expect(warnings).toEqual([
          expect.stringContaining('Skipped 1 "sessionStart" hook(s)'),
          expect.stringContaining('Writing 1 "sessionStart" hook(s) without their "sessionTypes"'),
          ...(block === "shared"
            ? []
            : [expect.stringContaining('Skipped 1 "agentSpawn" hook(s)')]),
        ]);
      },
    );
  });

  describe("isDeletable", () => {
    it("should return false", () => {
      const hooks = new KiroHooks(createMockAiFileParams());
      expect(hooks.isDeletable()).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should create instance with empty config", () => {
      const hooks = KiroHooks.forDeletion({
        relativeDirPath: join(".kiro", "agents"),
        relativeFilePath: "default.json",
      });
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed).toEqual({ hooks: {} });
    });
  });
});
