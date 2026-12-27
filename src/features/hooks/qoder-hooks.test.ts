import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { QODER_HOOK_EVENTS } from "../../types/hooks.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { QoderHooks } from "./qoder-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (testDir: string, config: Record<string, unknown>): RulesyncHooks =>
  new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });

describe("QoderHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return .qoder/settings.json for both scopes", () => {
      const expected = { relativeDirPath: ".qoder", relativeFilePath: "settings.json" };
      expect(QoderHooks.getSettablePaths({ global: false })).toEqual(expected);
      expect(QoderHooks.getSettablePaths({ global: true })).toEqual(expected);
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should emit every documented Qoder event in PascalCase", async () => {
      const hooks = Object.fromEntries(
        QODER_HOOK_EVENTS.map((event) => [event, [{ type: "command", command: `${event}.sh` }]]),
      );
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          ...hooks,
          // Not a Qoder event.
          preModelInvocation: [{ type: "command", command: "model.sh" }],
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      expect(qoderHooks.getRelativeDirPath()).toBe(".qoder");
      expect(qoderHooks.getRelativeFilePath()).toBe("settings.json");
      const parsed = JSON.parse(qoderHooks.getFileContent());
      // The 29 documented events plus `Setup`, which the shipped CLI still reads.
      expect(Object.keys(parsed.hooks)).toHaveLength(30);
      expect(parsed.hooks.UserPromptSubmit[0].hooks[0].command).toBe("beforeSubmitPrompt.sh");
      expect(parsed.hooks.PostToolUseFailure[0].hooks[0].command).toBe("postToolUseFailure.sh");
      expect(parsed.hooks.TeammateIdle[0].hooks[0].command).toBe("teammateIdle.sh");
      expect(parsed.hooks.Setup[0].hooks[0].command).toBe("setup.sh");
      expect(parsed.hooks.PreModelSwitch[0].hooks[0].command).toBe("preModelSwitch.sh");
      expect(parsed.hooks.PostModelSwitch[0].hooks[0].command).toBe("postModelSwitch.sh");
      expect(parsed.hooks.QueryEnd[0].hooks[0].command).toBe("queryEnd.sh");
      expect(JSON.stringify(parsed.hooks)).not.toContain("model.sh");
    });

    it("should write queryEnd as QueryEnd with its reason matcher", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          queryEnd: [{ type: "command", command: "log-outcome.sh", matcher: "error|abort" }],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(JSON.parse(qoderHooks.getFileContent()).hooks).toEqual({
        QueryEnd: [
          { matcher: "error|abort", hooks: [{ type: "command", command: "log-outcome.sh" }] },
        ],
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      { timeout: 15, warns: false },
      { timeout: 16, warns: true },
    ])(
      "should warn about a queryEnd timeout over 15 seconds only (timeout $timeout)",
      async ({ timeout, warns }) => {
        const rulesyncHooks = buildRulesyncHooks(testDir, {
          version: 1,
          hooks: {
            queryEnd: [
              { type: "command", command: "a.sh", timeout: 3 },
              { type: "command", command: "b.sh", timeout },
            ],
          },
        });

        const logger = createMockLogger();
        const warnSpy = vi.spyOn(logger, "warn");
        const qoderHooks = await QoderHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
          logger,
        });

        // The value is written as authored; Qoder caps it.
        expect(JSON.parse(qoderHooks.getFileContent()).hooks.QueryEnd[0].hooks[1].timeout).toBe(
          timeout,
        );
        if (warns) {
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(`a timeout of ${timeout} seconds is cut to 15`),
          );
        } else {
          expect(warnSpy).not.toHaveBeenCalled();
        }
      },
    );

    it("should check the qoder override's QueryEnd timeout instead of the shared one", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: { queryEnd: [{ type: "command", command: "shared.sh", timeout: 60 }] },
        qoder: { hooks: { QueryEnd: [{ type: "command", command: "own.sh", timeout: 20 }] } },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("a timeout of 20 seconds"));
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("60 seconds"));
    });

    it("should write sequential on a matcher group when any of its hooks asks for it", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "a.sh", matcher: "Bash", sequential: true },
            { type: "command", command: "b.sh", matcher: "Bash" },
            { type: "command", command: "c.sh", matcher: "Edit", sequential: false },
          ],
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      expect(JSON.parse(qoderHooks.getFileContent()).hooks.PreToolUse).toEqual([
        {
          sequential: true,
          matcher: "Bash",
          hooks: [
            { type: "command", command: "a.sh" },
            { type: "command", command: "b.sh" },
          ],
        },
        { matcher: "Edit", hooks: [{ type: "command", command: "c.sh" }] },
      ]);
    });

    it("should keep command-hook async on the hook and give async non-command hooks a group of their own", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          postToolUse: [
            { type: "command", command: "bg.sh", matcher: "Bash", async: true },
            { type: "http", url: "https://example.com/a", matcher: "Bash", async: true },
            { type: "http", url: "https://example.com/b", matcher: "Bash" },
          ],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(JSON.parse(qoderHooks.getFileContent()).hooks.PostToolUse).toEqual([
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: "bg.sh", async: true },
            { type: "http", url: "https://example.com/b" },
          ],
        },
        {
          async: true,
          matcher: "Bash",
          hooks: [{ type: "http", url: "https://example.com/a" }],
        },
      ]);
      // The group carries the http hook's `async`, so nothing is dropped.
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should keep the destination-model matcher on model-switch hooks and warn which CLI version PreModelSwitch needs to block", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          preModelSwitch: [{ type: "command", command: "pre.sh", matcher: "opus" }],
          postModelSwitch: [{ type: "command", command: "post.sh", matcher: "opus" }],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(parsed.hooks.PreModelSwitch).toEqual([
        { matcher: "opus", hooks: [{ type: "command", command: "pre.sh" }] },
      ]);
      expect(parsed.hooks.PostModelSwitch).toEqual([
        { matcher: "opus", hooks: [{ type: "command", command: "post.sh" }] },
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("needs CLI 1.2.5 or later for a preModelSwitch hook to block"),
      );
    });

    it("should not warn about blocking when the qoder override block sets preModelSwitch", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: { preModelSwitch: [{ type: "command", command: "shared.sh" }] },
        qoder: { hooks: { preModelSwitch: [{ type: "command", command: "qoder-only.sh" }] } },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(JSON.stringify(parsed.hooks.PreModelSwitch)).toContain("qoder-only.sh");
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should not warn about blocking when only postModelSwitch is authored", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: { postModelSwitch: [{ type: "command", command: "post.sh" }] },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should emit the four documented handler types and skip mcp_tool", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "check.sh", matcher: "Bash", timeout: 30 },
            { type: "http", url: "https://example.com/hook", headers: { "X-Key": "v" } },
            { type: "prompt", prompt: "Is this safe?", model: "fast" },
            { type: "agent", prompt: "Review the change", model: "smart" },
            { type: "mcp_tool", server: "s", tool: "t" },
          ],
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      const entries = parsed.hooks.PreToolUse.flatMap(
        (g: { hooks: Array<{ type: string }> }) => g.hooks,
      );
      expect(entries.map((e: { type: string }) => e.type)).toEqual([
        "command",
        "http",
        "prompt",
        "agent",
      ]);
      expect(entries[0]).toMatchObject({ command: "check.sh", timeout: 30 });
      expect(entries[1]).toMatchObject({
        url: "https://example.com/hook",
        headers: { "X-Key": "v" },
      });
      expect(entries[2]).toMatchObject({ prompt: "Is this safe?", model: "fast" });
      expect(entries[3]).toMatchObject({ prompt: "Review the change", model: "smart" });
      expect(parsed.hooks.PreToolUse[0].matcher).toBe("Bash");
    });

    it("should carry the documented command-hook fields", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          postToolUse: [
            {
              type: "command",
              command: "lint.sh",
              if: "Edit(*.ts)",
              statusMessage: "Linting",
              shell: "bash",
              once: true,
              async: true,
              asyncRewake: true,
              rewakeMessage: "Lint failed:",
              rewakeSummary: "Lint errors found",
              args: ["--fix"],
              env: { FOO: "bar" },
            },
          ],
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(parsed.hooks.PostToolUse[0].hooks[0]).toEqual({
        type: "command",
        command: "lint.sh",
        if: "Edit(*.ts)",
        statusMessage: "Linting",
        shell: "bash",
        once: true,
        async: true,
        asyncRewake: true,
        rewakeMessage: "Lint failed:",
        rewakeSummary: "Lint errors found",
        args: ["--fix"],
        env: { FOO: "bar" },
      });
    });

    it("should warn when rewakeSummary exceeds Qoder's 300-character cap but still emit it", async () => {
      const summary = "x".repeat(301);
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          stop: [
            { type: "command", command: "check.sh", asyncRewake: true, rewakeSummary: summary },
          ],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(parsed.hooks.Stop[0].hooks[0].rewakeSummary).toBe(summary);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('caps "rewakeSummary" at 300 characters'),
      );
    });

    it("should not warn when rewakeSummary is exactly 300 characters", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          stop: [
            {
              type: "command",
              command: "check.sh",
              asyncRewake: true,
              rewakeSummary: "x".repeat(300),
            },
          ],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([299, 300, 301])(
      "should measure rewakeSummary after collapsing whitespace (%i characters)",
      async (length) => {
        const summary = `  ${"x".repeat(length - 2)}${" \t".repeat(200)}y   `;
        const rulesyncHooks = buildRulesyncHooks(testDir, {
          version: 1,
          hooks: {
            stop: [
              { type: "command", command: "check.sh", asyncRewake: true, rewakeSummary: summary },
            ],
          },
        });
        const logger = createMockLogger();
        const qoderHooks = await QoderHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
          logger,
        });

        expect(JSON.parse(qoderHooks.getFileContent()).hooks.Stop[0].hooks[0].rewakeSummary).toBe(
          summary,
        );
        if (length > 300) {
          expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
              `is ${length} characters long after collapsing whitespace; ` +
                'this tool caps "rewakeSummary" at 300 characters',
            ),
          );
        } else {
          expect(logger.warn).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      { asyncRewake: undefined, warns: true },
      { asyncRewake: false, warns: true },
      { asyncRewake: true, warns: false },
    ])(
      "should warn about rewakeMessage and rewakeSummary without asyncRewake but still emit them (asyncRewake: $asyncRewake)",
      async ({ asyncRewake, warns }) => {
        const rulesyncHooks = buildRulesyncHooks(testDir, {
          version: 1,
          hooks: {
            stop: [
              {
                type: "command",
                command: "check.sh",
                ...(asyncRewake === undefined ? {} : { asyncRewake }),
                rewakeMessage: "Check failed:",
                rewakeSummary: "Checks found issues",
              },
            ],
          },
        });
        const logger = createMockLogger();
        const qoderHooks = await QoderHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
          logger,
        });

        const hook = JSON.parse(qoderHooks.getFileContent()).hooks.Stop[0].hooks[0];
        expect(hook.rewakeMessage).toBe("Check failed:");
        expect(hook.rewakeSummary).toBe("Checks found issues");
        if (warns) {
          expect(logger.warn).toHaveBeenCalledTimes(2);
          for (const field of ["rewakeMessage", "rewakeSummary"]) {
            expect(logger.warn).toHaveBeenCalledWith(
              expect.stringContaining(
                `"${field}" on a "command" hook on "stop" has no effect without "asyncRewake": true`,
              ),
            );
          }
        } else {
          expect(logger.warn).not.toHaveBeenCalled();
        }
      },
    );

    it("should drop rewakeMessage and rewakeSummary from non-command hooks", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          stop: [
            {
              type: "prompt",
              prompt: "Done?",
              rewakeMessage: "Prefix:",
              rewakeSummary: "Summary",
            },
          ],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const hook = JSON.parse(qoderHooks.getFileContent()).hooks.Stop[0].hooks[0];
      expect(hook).not.toHaveProperty("rewakeMessage");
      expect(hook).not.toHaveProperty("rewakeSummary");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping "rewakeMessage"'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping "rewakeSummary"'));
    });

    it("should emit tools and maxTurns on agent hooks", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          stop: [
            {
              type: "agent",
              prompt: "Verify: $ARGUMENTS",
              model: "fast",
              tools: ["Read", "Grep"],
              maxTurns: 10,
              timeout: 60,
            },
          ],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const hook = JSON.parse(qoderHooks.getFileContent()).hooks.Stop[0].hooks[0];
      expect(hook).toEqual({
        type: "agent",
        prompt: "Verify: $ARGUMENTS",
        model: "fast",
        tools: ["Read", "Grep"],
        maxTurns: 10,
        timeout: 60,
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should drop tools and maxTurns from non-agent hooks with a warning", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          stop: [{ type: "prompt", prompt: "Done?", tools: ["Read"], maxTurns: 5 }],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const hook = JSON.parse(qoderHooks.getFileContent()).hooks.Stop[0].hooks[0];
      expect(hook).not.toHaveProperty("tools");
      expect(hook).not.toHaveProperty("maxTurns");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"tools" on "agent" hooks only'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"maxTurns" on "agent" hooks only'),
      );
    });

    it("should anchor dot-relative commands to $QODER_PROJECT_DIR", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          sessionStart: [
            { command: ".rulesync/hooks/start.sh" },
            { command: "npx prettier --write ." },
          ],
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      const commands = parsed.hooks.SessionStart.flatMap((g: { hooks: { command: string }[] }) =>
        g.hooks.map((h) => h.command),
      );
      expect(commands).toEqual([
        '"$QODER_PROJECT_DIR"/.rulesync/hooks/start.sh',
        "npx prettier --write .",
      ]);
    });

    it("should drop matchers on events Qoder documents without one", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: "prompt.sh", matcher: "*.js" }],
          cwdChanged: [{ command: "cwd.sh", matcher: "src" }],
          fileChanged: [{ command: "file.sh", matcher: ".env" }],
        },
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(parsed.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
      expect(parsed.hooks.CwdChanged[0].matcher).toBeUndefined();
      expect(parsed.hooks.FileChanged[0].matcher).toBe(".env");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "*.js" on "beforeSubmitPrompt" hook will be ignored'),
      );
    });

    it("should merge into an existing settings.json and keep unrelated keys", async () => {
      await ensureDir(join(testDir, ".qoder"));
      await writeFileContent(
        join(testDir, ".qoder", "settings.json"),
        JSON.stringify({
          model: "auto",
          permissions: { allow: ["Read"] },
          hooks: { Stop: [{ hooks: [{ type: "command", command: "stale.sh" }] }] },
        }),
      );
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: { sessionStart: [{ command: "start.sh" }] },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(parsed.model).toBe("auto");
      expect(parsed.permissions).toEqual({ allow: ["Read"] });
      expect(parsed.hooks.SessionStart).toHaveLength(1);
      // The stale event is replaced because rulesync owns the whole `hooks` key.
      expect(parsed.hooks.Stop).toBeUndefined();
    });

    it("should emit events from the qoder override block", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: {},
        qoder: {
          hooks: {
            sessionStart: [{ command: "qoder-only.sh" }],
          },
        },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(qoderHooks.getFileContent());
      expect(JSON.stringify(parsed.hooks.SessionStart)).toContain("qoder-only.sh");
    });

    it("should write to .qoder/settings.json in global mode", async () => {
      const rulesyncHooks = buildRulesyncHooks(testDir, {
        version: 1,
        hooks: { stop: [{ command: "stop.sh" }] },
      });

      const qoderHooks = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        global: true,
      });

      expect(qoderHooks.getRelativeDirPath()).toBe(".qoder");
      expect(qoderHooks.getRelativeFilePath()).toBe("settings.json");
      expect(JSON.parse(qoderHooks.getFileContent())).toEqual({
        hooks: { Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }] },
      });
    });

    it("should throw when the existing settings.json is not parseable", async () => {
      await ensureDir(join(testDir, ".qoder"));
      await writeFileContent(join(testDir, ".qoder", "settings.json"), "invalid json {");
      const rulesyncHooks = buildRulesyncHooks(testDir, { version: 1, hooks: {} });

      await expect(
        QoderHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, validate: false }),
      ).rejects.toThrow(/Failed to parse shared config/);
    });
  });

  describe("fromFile", () => {
    it("should load .qoder/settings.json when it exists", async () => {
      await ensureDir(join(testDir, ".qoder"));
      const content = JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }] },
      });
      await writeFileContent(join(testDir, ".qoder", "settings.json"), content);

      const qoderHooks = await QoderHooks.fromFile({ outputRoot: testDir, validate: false });

      expect(qoderHooks.getFileContent()).toBe(content);
    });

    it("should initialize an empty hooks block when the file does not exist", async () => {
      const qoderHooks = await QoderHooks.fromFile({ outputRoot: testDir, validate: false });

      expect(JSON.parse(qoderHooks.getFileContent())).toEqual({ hooks: {} });
    });
  });

  describe("toRulesyncHooks", () => {
    it("should convert PascalCase events and handler fields to the canonical model", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          model: "auto",
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: "command", command: "prompt.sh" }] }],
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: "pre.sh",
                    timeout: 10,
                    shell: "powershell",
                    env: { A: "1" },
                  },
                ],
              },
            ],
            PermissionRequest: [{ hooks: [{ type: "agent", prompt: "Allow?", model: "m" }] }],
          },
        }),
        validate: false,
      });

      const json = qoderHooks.toRulesyncHooks().getJson();

      expect(json.hooks.beforeSubmitPrompt?.[0]?.command).toBe("prompt.sh");
      expect(json.hooks.preToolUse?.[0]).toMatchObject({
        command: "pre.sh",
        matcher: "Bash",
        timeout: 10,
        shell: "powershell",
        env: { A: "1" },
      });
      expect(json.hooks.permissionRequest?.[0]).toMatchObject({
        type: "agent",
        prompt: "Allow?",
        model: "m",
      });
      // Sibling settings keys must not leak into the canonical model.
      expect((json as Record<string, unknown>).model).toBeUndefined();
    });

    it("should import tools and maxTurns on agent hooks only", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: "agent", prompt: "Verify", tools: ["Read"], maxTurns: 20 },
                  { type: "prompt", prompt: "Done?", tools: ["Read"], maxTurns: 20 },
                  { type: "agent", prompt: "Bad", maxTurns: 0 },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const json = qoderHooks.toRulesyncHooks().getJson();

      expect(json.hooks.stop?.[0]).toMatchObject({
        type: "agent",
        tools: ["Read"],
        maxTurns: 20,
      });
      expect(json.hooks.stop?.[1]).not.toHaveProperty("tools");
      expect(json.hooks.stop?.[1]).not.toHaveProperty("maxTurns");
      // A turn count must be a positive integer, so 0 is not imported.
      expect(json.hooks.stop?.[2]).not.toHaveProperty("maxTurns");
    });

    it("should import QueryEnd as the canonical queryEnd event", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            QueryEnd: [
              {
                matcher: "error",
                hooks: [{ type: "command", command: "on-error.sh", timeout: 10 }],
              },
            ],
          },
        }),
        validate: false,
      });

      const json = qoderHooks.toRulesyncHooks().getJson();

      expect(json.hooks.queryEnd).toEqual([
        { type: "command", command: "on-error.sh", timeout: 10, matcher: "error" },
      ]);
      expect((json as Record<string, unknown>).qoder).toBeUndefined();
    });

    it("should read group sequential onto every hook and group async onto hooks without their own", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                sequential: true,
                async: true,
                hooks: [
                  { type: "command", command: "a.sh" },
                  { type: "command", command: "b.sh", async: false },
                  { type: "prompt", prompt: "Log it" },
                ],
              },
              { matcher: "Edit", hooks: [{ type: "command", command: "c.sh" }] },
            ],
          },
        }),
        validate: false,
      });

      const json = qoderHooks.toRulesyncHooks().getJson();

      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "a.sh", sequential: true, async: true, matcher: "Bash" },
        { type: "command", command: "b.sh", async: false, sequential: true, matcher: "Bash" },
        { type: "prompt", prompt: "Log it", sequential: true, async: true, matcher: "Bash" },
        { type: "command", command: "c.sh", matcher: "Edit" },
      ]);
    });

    it("should drop a non-boolean group sequential or async with a warning", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            Stop: [{ sequential: "yes", async: 1, hooks: [{ type: "command", command: "s.sh" }] }],
          },
        }),
        validate: false,
      });

      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const json = qoderHooks.toRulesyncHooks({ logger }).getJson();

      expect(json.hooks.stop).toEqual([{ type: "command", command: "s.sh" }]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unusable "sequential"'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unusable "async"'));
    });

    it("should round-trip group sequential and async through generate", async () => {
      const original = {
        PreToolUse: [
          {
            sequential: true,
            matcher: "Bash",
            hooks: [{ type: "command", command: "a.sh", async: false }],
          },
          {
            sequential: true,
            async: true,
            matcher: "Bash",
            hooks: [{ type: "prompt", prompt: "Log it" }],
          },
        ],
      };
      const imported = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ hooks: original }),
        validate: false,
      }).toRulesyncHooks();

      const regenerated = await QoderHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: imported,
        validate: false,
      });

      expect(JSON.parse(regenerated.getFileContent()).hooks).toEqual(original);
    });

    it("should round-trip rewakeMessage and rewakeSummary on command hooks", () => {
      const qoderHooks = new QoderHooks({
        outputRoot: testDir,
        relativeDirPath: ".qoder",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "check.sh",
                    asyncRewake: true,
                    rewakeMessage: "Check failed:",
                    rewakeSummary: "Checks found issues",
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const json = qoderHooks.toRulesyncHooks().getJson();

      expect(json.hooks.stop?.[0]).toMatchObject({
        command: "check.sh",
        asyncRewake: true,
        rewakeMessage: "Check failed:",
        rewakeSummary: "Checks found issues",
      });
    });
  });
});
