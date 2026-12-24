import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { GrokbuildHooks } from "./grokbuild-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("GrokbuildHooks", () => {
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

  const makeRulesyncHooks = (config: unknown): RulesyncHooks =>
    new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify(config),
      validate: false,
    });

  describe("getSettablePaths", () => {
    it("should return .grok/hooks and rulesync.json for project mode", () => {
      const paths = GrokbuildHooks.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: join(".grok", "hooks"),
        relativeFilePath: "rulesync.json",
      });
    });

    it("should use the same relative layout for global mode", () => {
      const paths = GrokbuildHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: join(".grok", "hooks"),
        relativeFilePath: "rulesync.json",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should emit a Claude-compatible nested map under the top-level hooks key", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ matcher: "exec", command: "./scripts/check.sh", timeout: 10 }],
          postToolUse: [{ command: "./scripts/after.sh" }],
          beforeSubmitPrompt: [{ command: "./scripts/prompt.sh" }],
          stop: [{ command: "./scripts/stop.sh" }],
          sessionStart: [{ command: "./scripts/start.sh" }],
        },
      };
      const rulesyncHooks = makeRulesyncHooks(config);

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      // Everything nests under the top-level `hooks` key.
      expect(parsed.hooks).toBeDefined();
      // PreToolUse keeps its matcher, tested against the tool name.
      expect(parsed.hooks.PreToolUse).toEqual([
        {
          matcher: "exec",
          hooks: [{ type: "command", command: "./scripts/check.sh", timeout: 10 }],
        },
      ]);
      // A hook authored without a matcher carries no matcher key.
      expect(parsed.hooks.PostToolUse).toEqual([
        { hooks: [{ type: "command", command: "./scripts/after.sh" }] },
      ]);
      expect(parsed.hooks.UserPromptSubmit).toEqual([
        { hooks: [{ type: "command", command: "./scripts/prompt.sh" }] },
      ]);
      expect(parsed.hooks.Stop).toEqual([
        { hooks: [{ type: "command", command: "./scripts/stop.sh" }] },
      ]);
      expect(parsed.hooks.SessionStart).toEqual([
        { hooks: [{ type: "command", command: "./scripts/start.sh" }] },
      ]);
    });

    it("should drop a matcher on a matcher-less event", async () => {
      const config = {
        version: 1,
        hooks: {
          // `stop` is matcher-less; the matcher must be dropped from the output.
          stop: [{ matcher: "exec", command: "./scripts/stop.sh" }],
        },
      };
      const rulesyncHooks = makeRulesyncHooks(config);

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(parsed.hooks.Stop).toEqual([
        { hooks: [{ type: "command", command: "./scripts/stop.sh" }] },
      ]);
    });

    it("should keep matchers on the non-tool events Grok documents them for", async () => {
      // Grok's per-event matcher table: the notification type on Notification,
      // the subagent type on SubagentStart/SubagentStop, the start source on
      // SessionStart, the end reason on SessionEnd, the compaction trigger on
      // PreCompact/PostCompact, and the error type on StopFailure. Only Stop and
      // UserPromptSubmit ignore one.
      const logger = createMockLogger();
      const config = {
        version: 1,
        hooks: {
          notification: [{ matcher: "idle_prompt", command: "./scripts/chime.sh" }],
          subagentStart: [{ matcher: "explore", command: "./scripts/sub.sh" }],
          stopFailure: [{ matcher: "rate_limit", command: "./scripts/backoff.sh" }],
          preCompact: [{ matcher: "auto", command: "./scripts/compact.sh" }],
          sessionStart: [{ matcher: "resume", command: "./scripts/resume.sh" }],
        },
      };

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: makeRulesyncHooks(config),
        validate: false,
        logger,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(parsed.hooks.Notification[0].matcher).toBe("idle_prompt");
      expect(parsed.hooks.SubagentStart[0].matcher).toBe("explore");
      expect(parsed.hooks.StopFailure[0].matcher).toBe("rate_limit");
      expect(parsed.hooks.PreCompact[0].matcher).toBe("auto");
      expect(parsed.hooks.SessionStart[0].matcher).toBe("resume");
      expect(logger.warn).not.toHaveBeenCalled();

      // And they survive the trip back into canonical hooks.
      const json = grokHooks.toRulesyncHooks().getJson();
      expect(json.hooks.notification?.[0]?.matcher).toBe("idle_prompt");
      expect(json.hooks.stopFailure?.[0]?.matcher).toBe("rate_limit");
    });

    it("should map stopCancelled onto StopCancelled and keep its reason matcher (issue #2498)", async () => {
      const logger = createMockLogger();
      const config = {
        version: 1,
        hooks: {
          stopCancelled: [{ matcher: "user_interrupt", command: "./scripts/cancelled.sh" }],
        },
      };

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: makeRulesyncHooks(config),
        validate: false,
        logger,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(parsed.hooks.StopCancelled[0].command).toBeUndefined();
      expect(parsed.hooks.StopCancelled[0].hooks[0].command).toBe("./scripts/cancelled.sh");
      // Upstream tests the cancellation reason on this event, so unlike `Stop`
      // the matcher must survive rather than be dropped with a warning.
      expect(parsed.hooks.StopCancelled[0].matcher).toBe("user_interrupt");
      expect(logger.warn).not.toHaveBeenCalled();

      const json = grokHooks.toRulesyncHooks().getJson();
      expect(json.hooks.stopCancelled?.[0]?.matcher).toBe("user_interrupt");
      expect(json.hooks.stopCancelled?.[0]?.command).toBe("./scripts/cancelled.sh");
    });

    it("should drop canonical events without a Grok equivalent", async () => {
      const config = {
        version: 1,
        hooks: {
          // Not in the Grok native event set.
          beforeReadFile: [{ command: "read.sh" }],
          afterFileEdit: [{ command: "edit.sh" }],
          preToolUse: [{ command: "tool.sh" }],
        },
      };
      const rulesyncHooks = makeRulesyncHooks(config);

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(Object.keys(parsed.hooks)).toEqual(["PreToolUse"]);
    });

    it("should merge config.grokbuild.hooks on top of shared hooks", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ command: "shared.sh" }],
        },
        grokbuild: {
          hooks: {
            preToolUse: [{ command: "override.sh" }],
            stop: [{ command: "override-stop.sh" }],
          },
        },
      };
      const rulesyncHooks = makeRulesyncHooks(config);

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(parsed.hooks.PreToolUse).toEqual([
        { hooks: [{ type: "command", command: "override.sh" }] },
      ]);
      expect(parsed.hooks.Stop).toEqual([
        { hooks: [{ type: "command", command: "override-stop.sh" }] },
      ]);
    });
  });

  describe("fromFile", () => {
    it("should parse an existing project rulesync.json", async () => {
      const dir = join(testDir, ".grok", "hooks");
      await ensureDir(dir);
      await writeFileContent(
        join(dir, "rulesync.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "s.sh" }] }],
          },
        }),
      );

      const grokHooks = await GrokbuildHooks.fromFile({ outputRoot: testDir });
      const parsed = JSON.parse(grokHooks.getFileContent());
      expect(parsed.hooks.PreToolUse).toBeDefined();
    });

    it("should fall back to an empty hooks object when the file is missing", async () => {
      const grokHooks = await GrokbuildHooks.fromFile({ outputRoot: testDir });
      expect(JSON.parse(grokHooks.getFileContent())).toEqual({ hooks: {} });
    });
  });

  describe("toRulesyncHooks", () => {
    it("should map Grok events back to canonical names", () => {
      const fileContent = JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "tool.sh" }] }],
          Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }],
        },
      });
      const grokHooks = new GrokbuildHooks({
        outputRoot: testDir,
        relativeDirPath: join(".grok", "hooks"),
        relativeFilePath: "rulesync.json",
        fileContent,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.toRulesyncHooks().getFileContent());
      expect(parsed.version).toBe(1);
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", command: "tool.sh", matcher: "exec" },
      ]);
      expect(parsed.hooks.stop).toEqual([{ type: "command", command: "stop.sh" }]);
    });

    it("should round-trip every mappable event through fromRulesyncHooks and back", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "start.sh" }],
          sessionEnd: [{ type: "command", command: "end.sh" }],
          beforeSubmitPrompt: [{ type: "command", command: "prompt.sh" }],
          preToolUse: [{ type: "command", command: "tool.sh", matcher: "exec" }],
          // matcher must survive the round-trip on the tool-name events too.
          postToolUse: [{ type: "command", command: "after.sh", matcher: "Write" }],
          postToolUseFailure: [{ type: "command", command: "fail.sh", matcher: "Bash" }],
          permissionDenied: [{ type: "command", command: "denied.sh", matcher: "Edit" }],
          stop: [{ type: "command", command: "stop.sh" }],
          stopFailure: [{ type: "command", command: "stop-failure.sh" }],
          notification: [{ type: "command", command: "notify.sh" }],
          subagentStart: [{ type: "command", command: "sub-start.sh" }],
          subagentStop: [{ type: "command", command: "sub-stop.sh" }],
          preCompact: [{ type: "command", command: "pre-compact.sh" }],
          postCompact: [{ type: "command", command: "post-compact.sh" }],
        },
      };
      const rulesyncHooks = makeRulesyncHooks(config);

      const grokHooks = await GrokbuildHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(grokHooks.toRulesyncHooks().getFileContent());
      expect(parsed.hooks).toEqual(config.hooks);
    });

    it("should throw on invalid JSON content", () => {
      const grokHooks = new GrokbuildHooks({
        outputRoot: testDir,
        relativeDirPath: join(".grok", "hooks"),
        relativeFilePath: "rulesync.json",
        fileContent: "{ not json",
        validate: false,
      });

      expect(() => grokHooks.toRulesyncHooks()).toThrow(/Failed to parse Grok hooks/);
    });
  });

  describe("forDeletion", () => {
    it("should produce an empty hooks object", () => {
      const grokHooks = GrokbuildHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".grok", "hooks"),
        relativeFilePath: "rulesync.json",
      });
      expect(JSON.parse(grokHooks.getFileContent())).toEqual({ hooks: {} });
    });
  });
});

describe("GrokbuildHooks handler types", () => {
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

  it("writes http and prompt hooks alongside a command one, and drops a type Grok has no handler for", async () => {
    // Grok runs `command`, `http` and (2.0.25+) `prompt` handlers; the adapter
    // used to declare only `command` on the stale premise that the converter
    // could not do more.
    const hooks = await GrokbuildHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.jsonc",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            stop: [
              { type: "command", command: "./notify.sh" },
              { type: "http", url: "https://example.com/hook", timeout: 5 },
              { type: "prompt", prompt: "Summarize" },
              { type: "agent", prompt: "Review the diff" },
            ],
          },
        }),
      }),
    });

    const written = JSON.parse(hooks.getFileContent()).hooks.Stop[0].hooks;
    expect(written).toEqual([
      { type: "command", command: "./notify.sh" },
      { type: "http", url: "https://example.com/hook", timeout: 5 },
      { type: "prompt", prompt: "Summarize" },
    ]);
  });
});

describe("GrokbuildHooks per-handler env", () => {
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

  const fromCanonical = (config: unknown) =>
    GrokbuildHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      }),
    });

  const fromToolFile = (config: unknown) =>
    new GrokbuildHooks({
      outputRoot: testDir,
      relativeDirPath: join(".grok", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify(config),
    });

  it("emits env on a command hook only", async () => {
    // Upstream `HookConfig.env: HashMap<String, String>` is merged into
    // `HookSpec::extra_env` for the spawned command, so an http handler has no
    // process to merge it into.
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        stop: [
          { type: "command", command: "./notify.sh", env: { CI: "1", LEVEL: "debug" } },
          { type: "http", url: "https://example.com/hook", env: { CI: "1" } },
        ],
      },
    });

    const written = JSON.parse(hooks.getFileContent()).hooks.Stop[0].hooks;
    expect(written[0]).toEqual({
      type: "command",
      command: "./notify.sh",
      env: { CI: "1", LEVEL: "debug" },
    });
    expect(written[1]).not.toHaveProperty("env");
  });

  // The canonical schema already rejects most of these, so this guard is what
  // protects the looser paths into a definition: the `grokbuild.hooks` override
  // block and a hook read out of an existing tool file.
  it("refuses an env entry that is not a clean string pair", async () => {
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        stop: [
          { type: "command", command: "./a.sh", env: { PORT: 8080 } },
          { type: "command", command: "./b.sh", env: { INJECTED: "a\nb" } },
          { type: "command", command: "./c.sh", env: ["CI=1"] },
          // A key rebuilt into `KEY=VALUE` would name `PATH`, not this key.
          { type: "command", command: "./d.sh", env: { "PATH=/tmp/evil": "1" } },
          { type: "command", command: "./e.sh", env: { "BAD\nKEY": "1" } },
          { type: "command", command: "./f.sh", env: { "": "1" } },
        ],
      },
    });

    for (const hook of JSON.parse(hooks.getFileContent()).hooks.Stop[0].hooks) {
      expect(hook).not.toHaveProperty("env");
    }
  });

  it("refuses an unusable env while importing", () => {
    const imported = fromToolFile({
      hooks: {
        Stop: [
          {
            hooks: [
              { type: "command", command: "./a.sh", env: { PORT: 8080 } },
              { type: "command", command: "./b.sh", env: "CI=1" },
              { type: "command", command: "./c.sh", env: { "PATH=/tmp/evil": "1" } },
              { type: "command", command: "./d.sh", env: {} },
            ],
          },
        ],
      },
    })
      .toRulesyncHooks()
      .getJson().hooks.stop;

    expect(imported?.[0]).not.toHaveProperty("env");
    expect(imported?.[1]).not.toHaveProperty("env");
    expect(imported?.[2]).not.toHaveProperty("env");
    // An empty map is a legitimate value and survives.
    expect(imported?.[3]).toEqual({ type: "command", command: "./d.sh", env: {} });
  });

  it("drops a __proto__ key before the generated file", async () => {
    // The stripping is the JSONC parser rebuilding the object, not the env
    // guard — a `__proto__` own key is non-empty, has no "=" and no control
    // characters, so the guard accepts it. Asserted here so a future parser
    // change does not put it back silently.
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        stop: [
          {
            type: "command",
            command: "./notify.sh",
            env: JSON.parse('{"__proto__":"polluted","CI":"1"}'),
          },
        ],
      },
    });

    const written = JSON.parse(hooks.getFileContent()).hooks.Stop[0].hooks[0];
    expect(written.env).toEqual({ CI: "1" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("imports env from a command hook and ignores it on an http hook", () => {
    const imported = fromToolFile({
      hooks: {
        Stop: [
          {
            hooks: [
              { type: "command", command: "./notify.sh", env: { CI: "1" } },
              { type: "http", url: "https://example.com/hook", env: { CI: "1" } },
            ],
          },
        ],
      },
    })
      .toRulesyncHooks()
      .getJson().hooks.stop;

    expect(imported?.[0]).toEqual({ type: "command", command: "./notify.sh", env: { CI: "1" } });
    expect(imported?.[1]).toEqual({ type: "http", url: "https://example.com/hook" });
  });

  it("round-trips env through generate and import", async () => {
    const hooks = await fromCanonical({
      version: 1,
      hooks: { stop: [{ type: "command", command: "./notify.sh", env: { CI: "1" } }] },
    });

    expect(
      fromToolFile(JSON.parse(hooks.getFileContent())).toRulesyncHooks().getJson().hooks.stop,
    ).toEqual([{ type: "command", command: "./notify.sh", env: { CI: "1" } }]);
  });
});

describe("GrokbuildHooks args and if (issue #2498)", () => {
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

  const fromCanonical = (config: unknown, logger = createMockLogger()) =>
    GrokbuildHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      }),
      logger,
    });

  const fromToolFile = (config: unknown) =>
    new GrokbuildHooks({
      outputRoot: testDir,
      relativeDirPath: join(".grok", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify(config),
    });

  it("emits args on a command hook only", async () => {
    // Grok 1.0.63+: a present `args` array makes `command` one program run
    // without a shell; an http handler ignores `args`.
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        preToolUse: [
          { type: "command", matcher: "Bash", command: "node", args: ["guard.js", "--strict"] },
          { type: "command", matcher: "Bash", command: "./exec.sh", args: [] },
          { type: "http", matcher: "Bash", url: "https://example.com/hook", args: ["x"] },
        ],
      },
    });

    const written = JSON.parse(hooks.getFileContent()).hooks.PreToolUse[0].hooks;
    expect(written).toEqual([
      { type: "command", command: "node", args: ["guard.js", "--strict"] },
      { type: "command", command: "./exec.sh", args: [] },
      { type: "http", url: "https://example.com/hook" },
    ]);
  });

  it("round-trips args through generate and import", async () => {
    const hooks = await fromCanonical({
      version: 1,
      hooks: { stop: [{ type: "command", command: "node", args: ["notify.js"] }] },
    });

    expect(
      fromToolFile(JSON.parse(hooks.getFileContent())).toRulesyncHooks().getJson().hooks.stop,
    ).toEqual([{ type: "command", command: "node", args: ["notify.js"] }]);
  });

  it("skips a hook carrying if with a warning instead of widening it", async () => {
    const logger = createMockLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: "command",
              matcher: "Bash",
              command: "./guard-push.sh",
              if: "Bash(git push *)",
            },
            { type: "command", matcher: "Bash", command: "./audit.sh" },
          ],
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks.PreToolUse[0].hooks;
    expect(written).toEqual([{ type: "command", command: "./audit.sh" }]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"if" condition'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("./guard-push.sh"));
  });

  it("drops the whole event when its only hook carries if", async () => {
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        preToolUse: [{ type: "command", matcher: "Bash", command: "./x.sh", if: "Bash(rm *)" }],
      },
    });

    expect(JSON.parse(hooks.getFileContent()).hooks).toEqual({});
  });

  it("keeps if on a hook imported from a Grok hook file", () => {
    const imported = fromToolFile({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "./guard-push.sh", if: "Bash(git push *)" }],
          },
        ],
      },
    })
      .toRulesyncHooks()
      .getJson().hooks.preToolUse;

    expect(imported).toEqual([
      {
        type: "command",
        command: "./guard-push.sh",
        if: "Bash(git push *)",
        matcher: "Bash",
      },
    ]);
  });
});

describe("GrokbuildHooks failClosed (issue #2498)", () => {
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

  const fromCanonical = (config: unknown, logger = createMockLogger()) =>
    GrokbuildHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      }),
      logger,
    });

  const fromToolFile = (config: unknown) =>
    new GrokbuildHooks({
      outputRoot: testDir,
      relativeDirPath: join(".grok", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify(config),
    });

  it("emits failClosed as a boolean on PreToolUse and UserPromptSubmit handlers", async () => {
    // Grok 1.0.71+: only PreToolUse and UserPromptSubmit honour `failClosed`.
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", matcher: "Bash", command: "./guard.sh", failClosed: true },
            { type: "http", matcher: "Bash", url: "https://example.com/hook", failClosed: true },
            { type: "command", matcher: "Bash", command: "./audit.sh", failClosed: false },
          ],
          beforeSubmitPrompt: [{ type: "command", command: "./prompt.sh", failClosed: true }],
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.PreToolUse[0].hooks).toEqual([
      { type: "command", command: "./guard.sh", failClosed: true },
      { type: "http", url: "https://example.com/hook", failClosed: true },
      { type: "command", command: "./audit.sh", failClosed: false },
    ]);
    expect(written.UserPromptSubmit[0].hooks).toEqual([
      { type: "command", command: "./prompt.sh", failClosed: true },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops failClosed with a warning on events Grok ignores it on", async () => {
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", command: "./post.sh", failClosed: true }],
          stop: [{ type: "command", command: "./stop.sh", failClosed: false }],
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.PostToolUse[0].hooks).toEqual([{ type: "command", command: "./post.sh" }]);
    expect(written.Stop[0].hooks).toEqual([{ type: "command", command: "./stop.sh" }]);
    // A `false` is Grok's default, so only the `true` is worth a warning.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Dropping "failClosed" from a "command" hook on "postToolUse"'),
    );
  });

  it("round-trips failClosed through generate and import", async () => {
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        preToolUse: [{ type: "command", matcher: "Bash", command: "./guard.sh", failClosed: true }],
        beforeSubmitPrompt: [{ type: "command", command: "./prompt.sh", failClosed: false }],
      },
    });

    const imported = fromToolFile(JSON.parse(hooks.getFileContent()))
      .toRulesyncHooks()
      .getJson().hooks;
    expect(imported.preToolUse).toEqual([
      { type: "command", matcher: "Bash", command: "./guard.sh", failClosed: true },
    ]);
    expect(imported.beforeSubmitPrompt).toEqual([
      { type: "command", command: "./prompt.sh", failClosed: false },
    ]);
  });

  it("imports the other spellings Grok reads failClosed in", () => {
    const guard = (fields: Record<string, unknown>) => ({
      hooks: [{ type: "command", command: "./guard.sh", ...fields }],
    });
    const imported = fromToolFile({
      hooks: {
        PreToolUse: [
          guard({ fail_closed: true }),
          guard({ fail_closed: false }),
          guard({ onFailure: "block" }),
          guard({ onFailure: "continue" }),
          guard({ onFailure: "typo" }),
          // The one that blocks wins, and a malformed value stays to be refused.
          guard({ failClosed: false, fail_closed: true }),
          guard({ fail_closed: "yes", onFailure: "block" }),
        ],
        PostToolUse: [guard({ fail_closed: true })],
      },
    })
      .toRulesyncHooks()
      .getJson().hooks;

    expect(imported.preToolUse?.map(({ failClosed }) => failClosed)).toEqual([
      true,
      false,
      true,
      false,
      undefined,
      true,
      "yes",
    ]);
    expect(imported.postToolUse).toEqual([{ type: "command", command: "./guard.sh" }]);
  });

  it("drops an off-event failClosed: false on import without a warning", () => {
    const logger = createMockLogger();
    const imported = fromToolFile({
      hooks: {
        PostToolUse: [{ hooks: [{ type: "command", command: "./post.sh", failClosed: false }] }],
      },
    })
      .toRulesyncHooks({ logger })
      .getJson().hooks;

    expect(imported.postToolUse).toEqual([{ type: "command", command: "./post.sh" }]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops failClosed on import from events Grok ignores it on, and keeps a non-boolean one as written", () => {
    const logger = createMockLogger();
    const rulesyncHooks = fromToolFile({
      hooks: {
        PostToolUse: [{ hooks: [{ type: "command", command: "./post.sh", failClosed: true }] }],
        PreToolUse: [
          { hooks: [{ type: "command", command: "./guard.sh", failClosed: "yes" }] },
          { hooks: [{ type: "command", command: "./unset.sh", failClosed: null }] },
        ],
      },
    }).toRulesyncHooks({ logger });
    const imported = rulesyncHooks.getJson().hooks;

    expect(imported.postToolUse).toEqual([{ type: "command", command: "./post.sh" }]);
    // Kept for the schema (import) and convert to refuse, not dropped to fail
    // open; `null` reads as unset.
    expect(imported.preToolUse).toEqual([
      { type: "command", command: "./guard.sh", failClosed: "yes" },
      { type: "command", command: "./unset.sh" },
    ]);
    expect(rulesyncHooks.validate().success).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Dropping "failClosed" from an imported "command" hook on "postToolUse"',
      ),
    );
  });
});

describe("GrokbuildHooks prompt hooks", () => {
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

  const fromCanonical = (config: unknown, logger = createMockLogger()) =>
    GrokbuildHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      }),
      logger,
    });

  const fromToolFile = (config: unknown) =>
    new GrokbuildHooks({
      outputRoot: testDir,
      relativeDirPath: join(".grok", "hooks"),
      relativeFilePath: "rulesync.json",
      fileContent: JSON.stringify(config),
    });

  it("emits prompt, model, timeout and failClosed on a prompt handler", async () => {
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: "prompt",
              matcher: "Bash",
              prompt: "Block any command that deletes files: $ARGUMENTS",
              model: "grok-code-fast-1",
              timeout: 30,
              failClosed: true,
            },
          ],
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.PreToolUse).toEqual([
      {
        matcher: "Bash",
        hooks: [
          {
            type: "prompt",
            prompt: "Block any command that deletes files: $ARGUMENTS",
            model: "grok-code-fast-1",
            timeout: 30,
            failClosed: true,
          },
        ],
      },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("need Grok Build 2.0.25 or later"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Back a security check with a command or http hook"),
    );
  });

  it("writes prompt hooks on all six events Grok runs them on", async () => {
    const prompt = { type: "prompt", prompt: "Is this fine? $ARGUMENTS" };
    const hooks = await fromCanonical({
      version: 1,
      hooks: {
        preToolUse: [prompt],
        postToolUse: [prompt],
        postToolUseFailure: [prompt],
        beforeSubmitPrompt: [prompt],
        stop: [prompt],
        subagentStop: [prompt],
      },
    });

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(Object.keys(written).toSorted()).toEqual([
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "Stop",
      "SubagentStop",
      "UserPromptSubmit",
    ]);
    for (const groups of Object.values(written)) {
      expect(groups).toEqual([{ hooks: [{ type: "prompt", prompt: "Is this fine? $ARGUMENTS" }] }]);
    }
  });

  it("skips a prompt hook with a warning on events where Grok reports it as a load error", async () => {
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "prompt", prompt: "Greet the user" },
            { type: "command", command: "./start.sh" },
          ],
          notification: [{ type: "prompt", prompt: "Summarize" }],
        },
        grokbuild: {
          hooks: {
            PreCompact: [{ type: "prompt", prompt: "Keep the plan" }],
          },
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.SessionStart).toEqual([{ hooks: [{ type: "command", command: "./start.sh" }] }]);
    expect(written.Notification).toBeUndefined();
    expect(written.PreCompact).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "sessionStart" prompt hook'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "notification" prompt hook'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "preCompact" prompt hook'),
    );
    // Nothing prompt-typed was written, so there is no version warning.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("2.0.25"));
  });

  it("drops an empty model with a warning, since Grok refuses to load it", async () => {
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: { stop: [{ type: "prompt", prompt: "Done?", model: "" }] },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.Stop).toEqual([{ hooks: [{ type: "prompt", prompt: "Done?" }] }]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Dropping the empty "model" of a Grok Build "Stop" prompt hook'),
    );
  });

  it("warns about a prompt over Grok's 16 KiB limit but still writes it", async () => {
    const logger = createMockLogger();
    const prompt = "x".repeat(16 * 1024 + 1);
    const hooks = await fromCanonical(
      { version: 1, hooks: { stop: [{ type: "prompt", prompt }] } },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written.Stop[0].hooks[0].prompt).toBe(prompt);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("16 KiB limit"));
  });

  it("counts the 16 KiB limit in UTF-8 bytes, not characters", async () => {
    const logger = createMockLogger();
    // 6000 characters, 18000 bytes.
    await fromCanonical(
      { version: 1, hooks: { stop: [{ type: "prompt", prompt: "あ".repeat(6000) }] } },
      logger,
    );

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("16 KiB limit"));
  });

  it("skips a prompt hook with a missing or blank prompt, dropping a group left empty", async () => {
    const logger = createMockLogger();
    const hooks = await fromCanonical(
      {
        version: 1,
        hooks: {
          stop: [
            { type: "prompt", prompt: "   " },
            { type: "command", command: "./stop.sh" },
          ],
          subagentStop: [{ type: "prompt" }],
        },
      },
      logger,
    );

    const written = JSON.parse(hooks.getFileContent()).hooks;
    expect(written).toEqual({
      Stop: [{ hooks: [{ type: "command", command: "./stop.sh" }] }],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "stop" prompt hook with no "prompt"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "subagentStop" prompt hook with no "prompt"'),
    );
    // No prompt hook is left, so there is no version warning.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("2.0.25"));
  });

  it("does not warn about prompts at the 16 KiB limit", async () => {
    const logger = createMockLogger();
    await fromCanonical(
      { version: 1, hooks: { stop: [{ type: "prompt", prompt: "x".repeat(16 * 1024) }] } },
      logger,
    );

    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("16 KiB limit"));
  });

  it("does not warn about Grok versions when no prompt hook is written", async () => {
    const logger = createMockLogger();
    await fromCanonical(
      { version: 1, hooks: { stop: [{ type: "command", command: "./stop.sh" }] } },
      logger,
    );

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("imports a prompt handler back with its model, timeout and failClosed", () => {
    const logger = createMockLogger();
    const imported = fromToolFile({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "prompt",
                prompt: "Block deletes: $ARGUMENTS",
                model: "grok-code-fast-1",
                timeout: 20,
                failClosed: true,
              },
            ],
          },
        ],
        Stop: [{ hooks: [{ type: "prompt", prompt: "Is the task done? $ARGUMENTS" }] }],
      },
    })
      .toRulesyncHooks({ logger })
      .getJson().hooks;

    expect(imported.preToolUse).toEqual([
      {
        type: "prompt",
        matcher: "Bash",
        prompt: "Block deletes: $ARGUMENTS",
        model: "grok-code-fast-1",
        timeout: 20,
        failClosed: true,
      },
    ]);
    expect(imported.stop).toEqual([{ type: "prompt", prompt: "Is the task done? $ARGUMENTS" }]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("round-trips a prompt hook through generate and import", async () => {
    const canonical = {
      type: "prompt",
      matcher: "Write|Edit",
      prompt: "Did the edit keep the tests passing? $ARGUMENTS",
      model: "grok-4",
      timeout: 45,
    };
    const hooks = await fromCanonical({ version: 1, hooks: { postToolUse: [canonical] } });

    const imported = fromToolFile(JSON.parse(hooks.getFileContent()))
      .toRulesyncHooks()
      .getJson().hooks;
    expect(imported.postToolUse).toEqual([canonical]);
  });
});
