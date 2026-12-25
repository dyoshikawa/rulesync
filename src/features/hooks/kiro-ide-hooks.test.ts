import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { HooksConfigSchema } from "../../types/hooks.js";
import * as v from "../../utils/valibot.js";
import { KiroIdeHooks } from "./kiro-ide-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("KiroIdeHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("emits a v1 envelope with one entry per canonical definition", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          sessionStart: [{ command: ".rulesync/hooks/session-start.sh" }],
          preToolUse: [
            { command: ".rulesync/hooks/audit.sh", matcher: "Bash", timeout: 30, name: "audit" },
          ],
          stop: [{ type: "prompt", prompt: "Summarize the changes" }],
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.version).toBe("v1");
    expect(Array.isArray(parsed.hooks)).toBe(true);

    type KiroIdeEntry = {
      trigger: string;
      name?: string;
      matcher?: string;
      timeout?: number;
      enabled?: boolean;
      action?: { type: string; command?: string; prompt?: string };
    };
    const entries = parsed.hooks as KiroIdeEntry[];
    const byTrigger = (trigger: string): KiroIdeEntry => {
      const found = entries.find((h) => h.trigger === trigger);
      expect(found).toBeDefined();
      return found as KiroIdeEntry;
    };

    // Canonical → PascalCase trigger mapping.
    expect(byTrigger("SessionStart").action).toEqual({
      type: "command",
      command: ".rulesync/hooks/session-start.sh",
    });
    expect(byTrigger("SessionStart").enabled).toBe(true);

    // matcher (in Kiro's tool IDs) + timeout (seconds) + explicit name preserved.
    expect(byTrigger("PreToolUse").matcher).toBe(
      "^(?:execute_bash|execute_pwsh|control_bash_process|control_pwsh_process)$",
    );
    expect(byTrigger("PreToolUse").timeout).toBe(30);
    expect(byTrigger("PreToolUse").name).toBe("audit");

    // `prompt`-type definition becomes an `agent` action.
    expect(byTrigger("Stop").action).toEqual({ type: "agent", prompt: "Summarize the changes" });
  });

  it("maps permissionRequest to PermissionRequest, keeps its matcher and round-trips it", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          permissionRequest: [{ command: ".rulesync/hooks/approve.sh", matcher: "read" }],
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks).toEqual([
      {
        name: "PermissionRequest",
        trigger: "PermissionRequest",
        matcher: "read",
        action: { type: "command", command: ".rulesync/hooks/approve.sh" },
        enabled: true,
      },
    ]);

    const canonical = hooks.toRulesyncHooks().getJson();
    expect(canonical.hooks.permissionRequest?.[0]).toMatchObject({
      command: ".rulesync/hooks/approve.sh",
      matcher: "read",
    });
  });

  it("maps preCompact and postCompact to PreCompact and PostCompact and round-trips them", async () => {
    const logger = createMockLogger();
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          preCompact: [{ command: ".rulesync/hooks/snapshot.sh" }],
          postCompact: [{ type: "prompt", prompt: "Restore the task list." }],
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks).toEqual([
      {
        name: "PreCompact",
        trigger: "PreCompact",
        action: { type: "command", command: ".rulesync/hooks/snapshot.sh" },
        enabled: true,
      },
      {
        name: "PostCompact",
        trigger: "PostCompact",
        action: { type: "agent", prompt: "Restore the task list." },
        enabled: true,
      },
    ]);
    // Both products run the compaction triggers, so kiro-ide has nothing to warn about.
    expect(logger.warn).not.toHaveBeenCalled();

    const canonical = hooks.toRulesyncHooks().getJson();
    expect(canonical.hooks.preCompact?.[0]).toMatchObject({
      command: ".rulesync/hooks/snapshot.sh",
    });
    expect(canonical.hooks.postCompact?.[0]).toMatchObject({
      type: "prompt",
      prompt: "Restore the task list.",
    });
  });

  it("keeps a matcher on PreCompact / PostCompact and warns that the IDE docs do not cover it", async () => {
    const logger = createMockLogger();
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          preCompact: [{ command: "./snapshot.sh", matcher: "auto" }],
          postCompact: [{ command: "./restore.sh", matcher: "^manual$" }],
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks).toEqual([
      expect.objectContaining({ trigger: "PreCompact", matcher: "auto" }),
      expect.objectContaining({ trigger: "PostCompact", matcher: "^manual$" }),
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Kiro IDE\'s docs do not say whether it filters "PreCompact", "PostCompact" hooks by `matcher`',
      ),
    );
  });

  it("does not warn about compaction hooks without a matcher", async () => {
    const logger = createMockLogger();
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: { preCompact: [{ command: "./snapshot.sh" }] },
      }),
    });

    await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("imports a matcher on PreCompact back into the canonical hook", () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "snapshot",
            trigger: "PreCompact",
            matcher: "^manual$",
            action: { type: "command", command: "./snapshot.sh" },
          },
        ],
      }),
    });

    const canonical = hooks.toRulesyncHooks().getJson();
    expect(canonical.hooks.preCompact?.[0]).toMatchObject({
      command: "./snapshot.sh",
      matcher: "^manual$",
    });
  });

  it("skips a prompt hook on PermissionRequest with a warning", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          permissionRequest: [
            { type: "prompt", prompt: "Decide" },
            { command: ".rulesync/hooks/approve.sh" },
          ],
        },
      }),
    });
    const logger = createMockLogger();

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks).toHaveLength(1);
    expect(parsed.hooks[0].action).toEqual({
      type: "command",
      command: ".rulesync/hooks/approve.sh",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('prompt hook on Kiro\'s "PermissionRequest" trigger'),
    );
  });

  it("drops an agent action on PermissionRequest on import with a warning", () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          { trigger: "PermissionRequest", action: { type: "agent", prompt: "Decide" } },
          { trigger: "permissionRequest", action: { type: "agent", prompt: "Decide too" } },
          {
            trigger: "PermissionRequest",
            action: { type: "command", command: ".rulesync/hooks/approve.sh" },
          },
        ],
      }),
    });
    const logger = createMockLogger();

    const canonical = hooks.toRulesyncHooks({ logger }).getJson();

    expect(canonical.hooks.permissionRequest).toEqual([
      { type: "command", command: ".rulesync/hooks/approve.sh" },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('agent hook on Kiro\'s "PermissionRequest" trigger'),
    );
  });

  it("imports the other hooks of a file when it holds one Rulesync cannot", () => {
    const action = { type: "command", command: "./ok.sh" };
    const hooks = new KiroIdeHooks({
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          { name: "lines", trigger: "Stop", action: { type: "command", command: "SECRET\nb" } },
          { trigger: "Stop", action: { type: "agent", prompt: "a\nb" } },
          { name: "slow", trigger: "Stop", action, timeout: "30" },
          "not a hook",
          { name: "ok", trigger: "Stop", action, timeout: 30 },
        ],
      }),
    });
    const logger = createMockLogger();

    const canonical = hooks.toRulesyncHooks({ logger }).getJson();

    expect(canonical.hooks.stop).toEqual([
      { type: "command", command: "./ok.sh", name: "ok", timeout: 30 },
    ]);
    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toEqual([
      expect.stringMatching(
        /^Skipped the hook "lines" in \.kiro.hooks.rulesync\.json, .*action\.command: must not contain newline/,
      ),
      expect.stringMatching(/^Skipped hook 2 in .*action\.prompt: must not contain newline/),
      expect.stringMatching(
        /^Skipped the hook "slow" in .*timeout: expected number, received string/,
      ),
      expect.stringMatching(/^Skipped hook 4 in .*expected object, received string/),
    ]);
    expect(warnings[0]).toContain("The next generate for this target writes the file without it");
    expect(warnings.join()).not.toContain("SECRET");
  });

  it("passes IDE-only triggers through the shared kiro override block verbatim", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {},
        kiro: {
          hooks: {
            PostFileSave: [{ type: "prompt", prompt: "Run the formatter" }],
          },
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
    });

    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks[0].trigger).toBe("PostFileSave");
    expect(parsed.hooks[0].action).toEqual({ type: "agent", prompt: "Run the formatter" });
  });

  it("ignores a per-target override block and warns about it", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: { sessionStart: [{ command: "echo shared" }] },
        // Both Kiro targets write the same file and read one shared `kiro`
        // block, so a per-target block is read by neither.
        "kiro-cli": { hooks: { stop: [{ command: "echo kiro-cli" }] } },
      }),
    });

    const logger = createMockLogger();
    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      logger,
    });

    expect(hooks).toBeInstanceOf(KiroIdeHooks);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"kiro-cli.hooks" block'));
    const triggers = (JSON.parse(hooks.getFileContent()).hooks as Array<{ trigger: string }>).map(
      (entry) => entry.trigger,
    );
    expect(triggers).toEqual(["SessionStart"]);
  });

  it("warns about every per-target override block that is authored", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: { sessionStart: [{ command: "echo shared" }] },
        "kiro-ide": { hooks: { stop: [{ command: "echo kiro-ide" }] } },
        "kiro-cli": { hooks: { stop: [{ command: "echo kiro-cli" }] } },
      }),
    });

    const logger = createMockLogger();
    const hooks = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      logger,
    });

    // Neither block is read, so nothing but the shared event is emitted...
    const triggers = (JSON.parse(hooks.getFileContent()).hooks as Array<{ trigger: string }>).map(
      (entry) => entry.trigger,
    );
    expect(triggers).toEqual(["SessionStart"]);
    // ...and both are reported by name.
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"kiro-ide.hooks" block'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"kiro-cli.hooks" block'));
  });

  it("translates deprecated agent-config spellings in the shared block to v1 triggers", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {},
        // The `kiro` block is shared with the deprecated alias, whose format
        // spells these events differently. Emitting them verbatim would write
        // triggers the standalone v1 format does not define.
        kiro: {
          hooks: {
            fileEdited: [{ command: "echo edited" }],
            agentSpawn: [{ command: "echo spawn" }],
            PreTaskExec: [{ command: "echo task" }],
          },
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });

    const triggers = (JSON.parse(hooks.getFileContent()).hooks as Array<{ trigger: string }>).map(
      (entry) => entry.trigger,
    );
    // Unknown-to-rulesync v1 triggers still pass through unchanged.
    expect(triggers).toEqual(["PostFileSave", "SessionStart", "PreTaskExec"]);
  });

  it("writes to .kiro/hooks/rulesync.json", () => {
    const paths = KiroIdeHooks.getSettablePaths();
    expect(join(paths.relativeDirPath, paths.relativeFilePath)).toBe(
      join(".kiro", "hooks", "rulesync.json"),
    );
    // The same relative path is used in global mode (rooted at the home dir).
    expect(KiroIdeHooks.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".kiro", "hooks"),
    );
  });

  it("round-trips Kiro IDE hooks back to canonical events", async () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "lint-on-save",
            trigger: "PreToolUse",
            matcher: "Bash",
            action: { type: "command", command: "echo lint" },
            timeout: 30,
            enabled: true,
          },
          {
            name: "agent-summary",
            trigger: "Stop",
            action: { type: "agent", prompt: "Summarize" },
          },
        ],
      }),
    });

    const rulesyncHooks = hooks.toRulesyncHooks();
    const canonical = JSON.parse(rulesyncHooks.getFileContent());
    expect(canonical.hooks.preToolUse[0].command).toBe("echo lint");
    expect(canonical.hooks.preToolUse[0].matcher).toBe("Bash");
    expect(canonical.hooks.preToolUse[0].timeout).toBe(30);
    expect(canonical.hooks.stop[0].type).toBe("prompt");
    expect(canonical.hooks.stop[0].prompt).toBe("Summarize");
  });

  it("forwards the Kiro confirm prompt with its nested confirmCommand verbatim (issue #2408)", async () => {
    const rulesyncHooks = new RulesyncHooks({
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.jsonc",
      fileContent: JSON.stringify({
        version: 1,
        hooks: {
          stop: [
            {
              command: "npm test",
              confirm: {
                question: "Run the test suite?",
                // Kiro reads `confirmCommand` inside the `confirm` block, not
                // as a sibling of `action`.
                confirmCommand: "node scripts/should-test.js",
                options: [
                  { id: "yes", label: "Run tests", run: true },
                  { id: "no", label: "Skip", run: false },
                ],
              },
            },
          ],
          preToolUse: [{ matcher: "Write", command: "echo lint" }],
        },
      }),
    });

    const hooks = await KiroIdeHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });
    const entries = JSON.parse(hooks.getFileContent()).hooks as Record<string, unknown>[];
    const stop = entries.find((entry) => entry.trigger === "Stop");
    expect(stop?.confirm).toEqual({
      question: "Run the test suite?",
      confirmCommand: "node scripts/should-test.js",
      options: [
        { id: "yes", label: "Run tests", run: true },
        { id: "no", label: "Skip", run: false },
      ],
    });
    expect(stop).not.toHaveProperty("confirmCommand");
    // Hooks without a prompt do not grow empty keys.
    const pre = entries.find((entry) => entry.trigger === "PreToolUse");
    expect(pre).not.toHaveProperty("confirm");
  });

  it("round-trips a confirm prompt on import and strips prototype-pollution keys at every depth", async () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      // the schema already refuses a literal `__proto__` own key; `constructor` and
      // `prototype` pass through `v.looseObject`, so they are what the deep
      // sanitizer must catch. Raw JSON keeps them as own properties.
      fileContent: `{
        "version": "v1",
        "hooks": [
          {
            "name": "gated-test",
            "trigger": "Stop",
            "action": { "type": "command", "command": "npm test" },
            "confirm": {
              "question": "Run the\\ntest suite?",
              "constructor": { "polluted": true },
              "confirmCommand": "node scripts/should-test.js",
              "options": [{ "id": "yes", "label": "Run", "run": true, "prototype": { "x": 1 } }]
            }
          }
        ]
      }`,
    });

    const rulesyncHooks = hooks.toRulesyncHooks();
    const canonical = JSON.parse(rulesyncHooks.getFileContent());
    expect(v.safeParse(HooksConfigSchema, canonical).success).toBe(true);
    // Prompt text is plain JSON, so a multi-line question survives intact.
    expect(canonical.hooks.stop[0].confirm).toEqual({
      question: "Run the\ntest suite?",
      confirmCommand: "node scripts/should-test.js",
      options: [{ id: "yes", label: "Run", run: true }],
    });
    expect(canonical.hooks.stop[0].confirm).not.toHaveProperty("constructor");
    expect(canonical.hooks.stop[0].confirm.options[0]).not.toHaveProperty("prototype");

    const regenerated = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
    });
    const entry = JSON.parse(regenerated.getFileContent()).hooks[0];
    expect(entry.confirm.options).toHaveLength(1);
    expect(entry.confirm.confirmCommand).toBe("node scripts/should-test.js");
  });

  it("round-trips a disabled hook instead of silently reactivating it", async () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "paused-lint",
            trigger: "PreToolUse",
            action: { type: "command", command: "echo lint" },
            enabled: false,
          },
          {
            name: "active-lint",
            trigger: "Stop",
            action: { type: "command", command: "echo done" },
            enabled: true,
          },
        ],
      }),
    });

    const rulesyncHooks = hooks.toRulesyncHooks();
    const canonical = JSON.parse(rulesyncHooks.getFileContent());
    expect(canonical.hooks.preToolUse[0].enabled).toBe(false);
    // `true` is Kiro's default, so it is not written back into the canonical file.
    expect(canonical.hooks.stop[0].enabled).toBeUndefined();
    expect(v.safeParse(HooksConfigSchema, canonical).success).toBe(true);

    const regenerated = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
    });
    const entries = JSON.parse(regenerated.getFileContent()).hooks as {
      name: string;
      enabled: boolean;
    }[];
    expect(entries.find((entry) => entry.name === "paused-lint")?.enabled).toBe(false);
    expect(entries.find((entry) => entry.name === "active-lint")?.enabled).toBe(true);
  });

  it("routes IDE-only triggers into the shared kiro override block on import", async () => {
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "format-on-save",
            trigger: "PostFileSave",
            action: { type: "command", command: "pnpm fmt" },
            enabled: true,
          },
          {
            name: "lint",
            trigger: "PreToolUse",
            action: { type: "command", command: "echo lint" },
            enabled: true,
          },
        ],
      }),
    });

    const rulesyncHooks = hooks.toRulesyncHooks();
    const canonical = JSON.parse(rulesyncHooks.getFileContent());
    // The IDE-only trigger must not land in the top-level hooks record (whose
    // keys are restricted to canonical event names) but under the shared `kiro`
    // override block, which passes tool-native keys through verbatim.
    expect(canonical.hooks.PostFileSave).toBeUndefined();
    expect(canonical.hooks.preToolUse[0].command).toBe("echo lint");
    expect(canonical.kiro.hooks.PostFileSave[0].command).toBe("pnpm fmt");
    expect(canonical["kiro-ide"]).toBeUndefined();
    // The imported content must survive canonical re-validation, so the next
    // generate run does not fail on it.
    expect(v.safeParse(HooksConfigSchema, canonical).success).toBe(true);
  });

  it("carries a trigger named toString through as a plain string key (#2757)", () => {
    // `toString` is not a prototype-pollution key, so it reaches the event
    // name lookup; the lookup must not resolve Object.prototype.toString.
    const hooks = new KiroIdeHooks({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "lint",
            trigger: "PreToolUse",
            action: { type: "command", command: "echo lint" },
            enabled: true,
          },
          {
            name: "crafted",
            trigger: "toString",
            action: { type: "command", command: "echo crafted" },
            enabled: true,
          },
        ],
      }),
    });

    const canonical = JSON.parse(hooks.toRulesyncHooks().getFileContent());
    expect(canonical.hooks.preToolUse[0].command).toBe("echo lint");
    expect(Object.keys(canonical.hooks)).toEqual(["preToolUse"]);
    // The unmapped trigger must fall through verbatim rather than resolving to
    // Object.prototype.toString and landing under its stringified source.
    expect(Object.keys(canonical.kiro.hooks)).toEqual(["toString"]);
    expect(canonical.kiro.hooks["toString"][0].command).toBe("echo crafted");
  });

  describe("session types (issue #2408)", () => {
    const generate = async (config: Record<string, unknown>) => {
      const logger = createMockLogger();
      const hooks = await KiroIdeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks({
          outputRoot: "/mock",
          relativeDirPath: ".rulesync",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ version: 1, ...config }),
        }),
        validate: true,
        logger,
      });
      return {
        hooks,
        entries: JSON.parse(hooks.getFileContent()).hooks as Record<string, unknown>[],
        warnings: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };
    const importEntries = (entries: Record<string, unknown>[]) => {
      const logger = createMockLogger();
      const hooks = new KiroIdeHooks({
        outputRoot: testDir,
        relativeDirPath: ".kiro/hooks",
        relativeFilePath: "rulesync.json",
        fileContent: JSON.stringify({
          version: "v1",
          hooks: entries.map((entry, index) => ({
            action: { type: "command", command: `hook-${index}.sh` },
            ...entry,
          })),
        }),
      });
      return {
        config: hooks.toRulesyncHooks({ logger }).getJson(),
        warnings: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };

    it("writes sessionTypes as a session_type matcher and imports it back unchanged", async () => {
      const kiro = {
        hooks: {
          sessionStart: [
            { type: "command", command: "a.sh", name: "a" },
            { type: "command", command: "b.sh", name: "b", sessionTypes: ["main", "subagent"] },
            { type: "command", command: "c.sh", name: "c", sessionTypes: ["workflow_step"] },
          ],
        },
      };
      const { hooks, entries, warnings } = await generate({ hooks: {}, kiro });

      expect(entries.map(({ matcher }) => matcher)).toEqual([
        undefined,
        { session_type: ["main", "subagent"] },
        { session_type: ["workflow_step"] },
      ]);
      expect(warnings).toEqual([]);

      const imported = hooks.toRulesyncHooks().getJson();
      expect(imported.kiro).toEqual(kiro);
      // Other tools run session hooks in main sessions, so they get only those.
      expect(imported.hooks).toEqual({
        sessionStart: [
          { type: "command", command: "a.sh", name: "a" },
          { type: "command", command: "b.sh", name: "b" },
        ],
      });
      expect(v.safeParse(HooksConfigSchema, imported).success).toBe(true);
    });

    it("leaves session hooks without session types in the shared block", () => {
      const { config } = importEntries([{ trigger: "SessionEnd" }]);

      expect(config.hooks.sessionEnd).toEqual([{ type: "command", command: "hook-0.sh" }]);
      expect(config.kiro).toBeUndefined();
    });

    it("reads a single session type", () => {
      const { config } = importEntries([
        { trigger: "SessionEnd", matcher: { session_type: "subagent" } },
      ]);

      expect(config.kiro?.hooks?.sessionEnd?.[0]?.sessionTypes).toEqual(["subagent"]);
      expect(config.hooks).toEqual({});
    });

    it("skips only the entries whose matcher it cannot read, with a warning", () => {
      const { config, warnings } = importEntries([
        { trigger: "SessionStart", matcher: { session_type: ["main", "typo"] } },
        { trigger: "SessionStart", matcher: { session_type: [] } },
        { trigger: "SessionStart", matcher: { session_type: ["main"], other: 1 } },
        { trigger: "PreToolUse", matcher: { session_type: ["main"] } },
        { trigger: "PreToolUse", matcher: 5 },
        { trigger: "PreToolUse", matcher: "shell" },
      ]);

      expect(config.hooks).toEqual({
        preToolUse: [{ type: "command", command: "hook-5.sh", matcher: "shell" }],
      });
      expect(config.kiro).toBeUndefined();
      expect(warnings).toHaveLength(5);
    });

    it.each([[["typo"]], [[]], ["main"]])("refuses the sessionTypes %j", (sessionTypes) => {
      const config = {
        version: 1,
        hooks: {},
        kiro: { hooks: { sessionStart: [{ command: "a.sh", sessionTypes }] } },
      };

      expect(v.safeParse(HooksConfigSchema, config).success).toBe(false);
    });

    it("warns about a string matcher on a session trigger, which Kiro ignores", async () => {
      const { entries, warnings } = await generate({
        hooks: {
          sessionStart: [
            { command: "a.sh", matcher: "startup" },
            { command: "b.sh", matcher: "*" },
          ],
        },
      });

      expect(entries.map(({ matcher }) => matcher)).toEqual(["startup", "*"]);
      expect(warnings).toEqual([
        expect.stringContaining('ignores the string matcher "startup" on its "SessionStart"'),
      ]);
    });

    it("warns that sessionTypes takes the place of a string matcher", async () => {
      const { entries, warnings } = await generate({
        hooks: {},
        kiro: {
          hooks: {
            sessionStart: [{ command: "a.sh", matcher: "startup", sessionTypes: ["main"] }],
          },
        },
      });

      expect(entries[0]?.matcher).toEqual({ session_type: ["main"] });
      expect(warnings).toEqual([expect.stringContaining('Dropped the string matcher "startup"')]);
    });

    it.each(["AgentSpawn", "agentSpawn"])(
      "round-trips a session_type matcher on the %s alias of SessionStart",
      async (trigger) => {
        const { config, warnings } = importEntries([
          { trigger, matcher: { session_type: ["subagent"] } },
        ]);

        expect(warnings).toEqual([]);
        expect(config).toEqual({
          version: 1,
          hooks: {},
          kiro: {
            hooks: {
              [trigger]: [{ type: "command", command: "hook-0.sh", sessionTypes: ["subagent"] }],
            },
          },
        });
        const { entries } = await generate(config);
        expect(entries[0]?.matcher).toEqual({ session_type: ["subagent"] });
      },
    );

    it("drops sessionTypes on another trigger with a warning", async () => {
      const { entries, warnings } = await generate({
        hooks: {},
        kiro: {
          hooks: { preToolUse: [{ command: "a.sh", matcher: "shell", sessionTypes: ["main"] }] },
        },
      });

      expect(entries[0]?.matcher).toBe("shell");
      expect(warnings).toEqual([expect.stringContaining('Dropped "sessionTypes"')]);
    });

    it.each(["preToolUse", "postToolUse", "permissionRequest"])(
      "writes a list on %s as one entry per name and imports it back",
      async (event) => {
        const hook = { type: "command", command: "guard.sh", timeout: 5, name: "guard" };
        const { hooks, entries, warnings } = await generate({
          hooks: { [event]: [{ ...hook, matcher: "Edit, Write, @git" }] },
        });

        const ids = "^(?:str_replace|edit_code|semantic_rename|fs_write|fs_append)$";
        expect(entries.map(({ matcher }) => matcher)).toEqual([ids, "@git"]);
        for (const entry of entries) {
          expect(entry).toMatchObject({
            name: "guard",
            timeout: 5,
            enabled: true,
            action: { type: "command", command: "guard.sh" },
          });
        }
        expect(warnings).toEqual([]);

        const imported = hooks.toRulesyncHooks().getJson();
        expect(imported.hooks[event]).toEqual([
          { ...hook, matcher: "Edit|Write" },
          { ...hook, matcher: "@git" },
        ]);
        expect((await generate(imported)).entries).toEqual(entries);
      },
    );

    it("translates a matcher under a native trigger of the kiro block too", async () => {
      const { entries } = await generate({
        hooks: {},
        kiro: { hooks: { PreToolUse: [{ command: "a.sh", matcher: "Read" }] } },
      });
      expect(entries[0]?.matcher).toBe("^(?:read_file|read_code)$");
    });

    it("warns when a translated hook doubles one that already ran", async () => {
      const { entries, warnings } = await generate({
        hooks: {
          preToolUse: [
            { command: "a.sh", matcher: "Bash" },
            { command: "a.sh", matcher: "shell" },
          ],
        },
      });
      expect(entries).toHaveLength(2);
      expect(warnings).toEqual([expect.stringContaining("the action runs twice there")]);
    });
  });
});
