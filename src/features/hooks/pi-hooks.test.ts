import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { PiHooks } from "./pi-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

function buildRulesyncHooks({
  testDir,
  config,
}: {
  testDir: string;
  config: Record<string, unknown>;
}): RulesyncHooks {
  return new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });
}

type PiHandler = (event?: unknown, ctx?: unknown) => Promise<unknown>;

/**
 * Write the generated extension out and load it, so the runtime tests below
 * exercise the emitted module itself rather than a re-implementation of it.
 */
async function loadPiExtension({
  testDir,
  config,
}: {
  testDir: string;
  config: Record<string, unknown>;
}): Promise<{ registeredEvents: string[]; handlerFor: (piEvent: string) => PiHandler }> {
  const piHooks = PiHooks.fromRulesyncHooks({
    outputRoot: testDir,
    rulesyncHooks: buildRulesyncHooks({ testDir, config }),
    validate: false,
  });

  const extensionsDir = join(testDir, ".pi", "extensions");
  await ensureDir(extensionsDir);
  const filePath = join(extensionsDir, "rulesync-hooks.ts");
  await writeFileContent(filePath, piHooks.getFileContent());

  const mod = await tsImport(pathToFileURL(filePath).href, import.meta.url);
  const on = vi.fn();
  mod.default({ on });
  return {
    registeredEvents: on.mock.calls.map(([event]) => event),
    handlerFor: (piEvent) => on.mock.calls.find(([event]) => event === piEvent)?.[1],
  };
}

/** Load the `input` handler generated for a single `beforeSubmitPrompt` command. */
async function loadPromptGate({
  testDir,
  command,
}: {
  testDir: string;
  command: string;
}): Promise<PiHandler> {
  const { handlerFor } = await loadPiExtension({
    testDir,
    config: { version: 1, hooks: { beforeSubmitPrompt: [{ type: "command", command }] } },
  });
  return handlerFor("input");
}

function userPrompt({ source = "interactive" }: { source?: string } = {}) {
  return { text: "hi", source };
}

function settleEvent({
  entries = [],
  outcome = "completed",
}: { entries?: unknown[]; outcome?: string } = {}) {
  return {
    type: "agent_before_settle",
    entries,
    continue: false,
    context: { canContinue: false },
    outcome,
  };
}

function piContext() {
  return { cwd: process.cwd(), sessionManager: { getSessionId: () => "session-1" } };
}

function uiContext({
  notify,
  hasUI = true,
}: {
  notify: ReturnType<typeof vi.fn>;
  hasUI?: boolean;
}) {
  return { hasUI, ui: { notify } };
}

describe("PiHooks", () => {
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

  describe("getSettablePaths", () => {
    it("should return .pi/extensions and rulesync-hooks.ts", () => {
      const paths = PiHooks.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: join(".pi", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
      });
    });

    it("should return .pi/agent/extensions for global mode", () => {
      const paths = PiHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: join(".pi", "agent", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should filter shared hooks to Pi-supported events and map to snake_case", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          sessionEnd: [{ command: "teardown.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          beforeSubmitPrompt: [{ command: "pre-prompt.sh" }],
          preModelInvocation: [{ command: "pre-model.sh" }],
          postModelInvocation: [{ command: "post-model.sh" }],
          preCompact: [{ command: "pre-compact.sh" }],
          postCompact: [{ command: "post-compact.sh" }],
          notification: [{ command: "notify.sh" }],
          // afterFileEdit has no Pi extension event equivalent
          afterFileEdit: [{ command: "format.sh" }],
          // subagentStart has no Pi extension event equivalent
          subagentStart: [{ command: "spawn.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain('pi.on("session_start", async () => {');
      expect(content).toContain(".rulesync/hooks/session-start.sh");
      expect(content).toContain('pi.on("session_shutdown", async () => {');
      expect(content).toContain("teardown.sh");
      // `stop` maps to Pi's actionable settle boundary (v0.87.0), so the
      // handler reads the event, and `agent_settled` resets its loop guard.
      expect(content).toContain('pi.on("agent_before_settle", async (event) => {');
      expect(content).toContain('pi.on("agent_settled", async () => {');
      expect(content).not.toContain('"agent_end"');
      expect(content).toContain(
        'import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";',
      );
      expect(content).toContain(".rulesync/hooks/audit.sh");
      // `input` gates prompt submission, so the handler takes `ctx` for the
      // notify channel and returns an explicit `continue` on success.
      expect(content).toContain('pi.on("input", async (event, ctx) => {');
      expect(content).toContain("pre-prompt.sh");
      expect(content).toContain('return { action: "continue" };');
      expect(content).toContain('pi.on("context", async () => {');
      expect(content).toContain("pre-model.sh");
      // `message_end` fires for every message role, so the generated handler
      // must gate on the assistant role to run once per model response.
      expect(content).toContain('pi.on("message_end", async (event) => {');
      expect(content).toContain('if (event.message.role !== "assistant") return;');
      expect(content).toContain("post-model.sh");
      expect(content).toContain('pi.on("session_before_compact", async () => {');
      expect(content).toContain("pre-compact.sh");
      // Distinct from preCompact: Pi documents both, and an unmapped event is
      // dropped without a warning, so this is the only guard against silently
      // losing the subscription again.
      expect(content).toContain('pi.on("session_compact", async () => {');
      expect(content).toContain("post-compact.sh");
      // `ui_prompt_start` is Pi's "waiting for user" signal (v0.84.4); it is
      // notification-only, so the handler observes and takes no payload.
      expect(content).toContain('pi.on("ui_prompt_start", async () => {');
      expect(content).toContain("notify.sh");
      expect(content).not.toContain("ui_prompt_end");

      // Unsupported events should not appear
      expect(content).not.toContain("format.sh");
      expect(content).not.toContain("spawn.sh");
    });

    it("should gate postToolUseFailure handlers on event.isError within tool_result", () => {
      const config = {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", command: "post-tool.sh" }],
          postToolUseFailure: [
            { type: "command", command: "on-failure.sh" },
            { type: "command", command: "on-bash-failure.sh", matcher: "Bash" },
          ],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      // Both canonical events share Pi's `tool_result`, so there is exactly one
      // subscription, and it takes the event because the failure gate reads it.
      expect(content.match(/pi\.on\("tool_result"/g)).toHaveLength(1);
      expect(content).toContain('pi.on("tool_result", async (event, ctx) => {');
      // `postToolUse` is not gated: Pi fires `tool_result` for failed calls
      // too, and that is what the mapping has always meant.
      expect(content).toContain(
        '    await run("post-tool.sh", { input: postToolUseInput(), seconds: 600 });',
      );
      expect(content).toContain("    if (event.isError) {");
      expect(content).toContain(
        '      await run("on-failure.sh", { input: postToolUseFailureInput(), seconds: 600 });',
      );
      expect(content).toContain(
        '    if (event.isError && matchesTool(new RegExp("Bash"), event.toolName)) {',
      );
      expect(content).toContain(
        '      await run("on-bash-failure.sh", { input: postToolUseFailureInput(), seconds: 600 });',
      );
    });

    it("should generate tool event handlers honoring matchers against event.toolName", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write|Edit" }],
          postToolUse: [{ type: "command", command: "post-tool.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain('pi.on("tool_call", async (event, ctx) => {');
      expect(content).toContain('if (matchesTool(new RegExp("Write|Edit"), event.toolName)) {');
      expect(content).toContain("lint.sh");
      // postToolUse has no matcher, but its command still gets the payload.
      expect(content).toContain('pi.on("tool_result", async (event, ctx) => {');
      expect(content).toContain("post-tool.sh");
    });

    it("should block the tool call when a preToolUse hook command fails", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "guard.sh", matcher: "Bash" }],
          postToolUse: [{ type: "command", command: "post-tool.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      // `tool_call` is Pi's only blocking event, so a non-zero exit must deny
      // the call instead of letting it run.
      expect(content).toContain("function toBlockReason(error: unknown): string {");
      expect(content).toContain("      try {");
      expect(content).toContain(
        '        const decision = toolHookDecision((await run("guard.sh", { input: preToolUseInput(), seconds: 600 })).stdout);',
      );
      expect(content).toContain(
        "        if (decision && !(await allowsToolCall(decision, ctx))) return { block: true, reason: decision.reason };",
      );
      expect(content).toContain("      } catch (error) {");
      expect(content).toContain("        return { block: true, reason: toBlockReason(error) };");
      // A denied call hands control back to the model rather than ending the turn.
      expect(content).not.toContain("terminate");
      // `tool_result` cannot block, so it stays observe-only.
      expect(content).toContain(
        '    await run("post-tool.sh", { input: postToolUseInput(), seconds: 600 });',
      );
    });

    it("should cancel the prompt when a beforeSubmitPrompt hook command fails", () => {
      const config = {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ type: "command", command: "gate.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      // Pi's `input` event skips the agent entirely when a handler returns
      // `{ action: "handled" }`, matching how the canonical event blocks on
      // every other hook-capable target.
      expect(content).toContain("function toBlockReason(error: unknown): string {");
      expect(content).toContain('pi.on("input", async (event, ctx) => {');
      expect(content).toContain("    try {");
      expect(content).toContain('      await run("gate.sh", { seconds: 600 });');
      expect(content).toContain("    } catch (error) {");
      // `handled` carries no reason field, so the reason goes through the UI.
      expect(content).toContain("      reportPromptGateFailure(ctx, toBlockReason(error));");
      expect(content).toContain(
        "function reportPromptGateFailure(ctx: ExtensionContext, reason: string): void {",
      );
      expect(content).toContain(
        'import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";',
      );
      expect(content).toContain('      return { action: "handled" };');
      expect(content).toContain('    return { action: "continue" };');
    });

    it("should omit both blocking helpers when no gating hook is configured", () => {
      const config = {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", command: "post-tool.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).not.toContain("toBlockReason");
      expect(content).not.toContain("block: true");
      expect(content).not.toContain("reportPromptGateFailure");
      expect(content).not.toContain("toolDenialReason");
    });

    it("should emit the block-reason helper for a beforeSubmitPrompt-only config", () => {
      const config = {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ type: "command", command: "gate.sh" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      // The helper is shared by both gates; emitting it only for `tool_call`
      // would leave the prompt gate referencing an undefined function.
      expect(content).toContain("function toBlockReason(error: unknown): string {");
      expect(content).toContain("function reportPromptGateFailure(");
    });

    it("should run beforeSubmitPrompt handlers in order and cancel on the first failure", () => {
      const config = {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            { type: "command", command: "gate-one.sh" },
            { type: "command", command: "gate-two.sh" },
          ],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      // Each command gets its own try/catch, so the first failure returns
      // before the next one runs.
      expect(content.indexOf('await run("gate-one.sh"')).toBeLessThan(
        content.indexOf('await run("gate-two.sh"'),
      );
      expect(content.match(/return \{ action: "handled" \};/g)).toHaveLength(2);
    });

    it("should normalize only bare wildcard matcher to regex match-all pattern", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "all-tools.sh", matcher: "*" },
            { type: "command", command: "read-tools.sh", matcher: "Read*" },
          ],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain('new RegExp(".*")');
      expect(content).toContain('new RegExp("Read*")');
      expect(content).toContain("all-tools.sh");
      expect(content).toContain("read-tools.sh");
    });

    it("should skip prompt-type hooks", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: ".rulesync/hooks/session-start.sh" },
            { type: "prompt", prompt: "Remember to use TypeScript" },
          ],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain(".rulesync/hooks/session-start.sh");
      expect(content).not.toContain("Remember to use TypeScript");
    });

    it("should merge config.pi.hooks on top of shared hooks", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        pi: {
          hooks: {
            sessionStart: [{ type: "command", command: "pi-override.sh" }],
            stop: [{ command: "pi-only.sh" }],
          },
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain("pi-override.sh");
      expect(content).not.toContain("shared.sh");
      expect(content).toContain("pi-only.sh");
    });

    it("should generate an inert extension for an empty hooks config", () => {
      const config = {
        version: 1,
        hooks: {},
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      expect(piHooks.getFileContent()).toBe(
        [
          "// Generated by rulesync. Do not edit manually.",
          "export default function () {}",
          "",
        ].join("\n"),
      );
    });

    it("should embed commands as JS string literals with quotes and backslashes escaped", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: 'echo "C:\\temp" `date` ${HOME}' }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      const content = piHooks.getFileContent();
      expect(content).toContain(
        `await run(${JSON.stringify('echo "C:\\temp" `date` ${HOME}')}, { seconds: 600 });`,
      );
    });

    it("should throw on invalid regex in matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "[invalid" }],
        },
      };
      expect(() =>
        PiHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: buildRulesyncHooks({ testDir, config }),
          validate: false,
        }),
      ).toThrow("Invalid regex pattern in hook matcher");
    });

    it("should strip control characters from matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write\n|Edit\r\0" }],
        },
      };
      const piHooks = PiHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ testDir, config }),
        validate: false,
      });

      expect(piHooks.getFileContent()).toContain('new RegExp("Write|Edit")');
    });

    it("should generate a loadable TypeScript module that registers the mapped events", async () => {
      const { registeredEvents, handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            sessionStart: [{ type: "command", command: 'echo "hi" `date` ${HOME}' }],
            preToolUse: [
              { type: "command", command: "lint.sh", matcher: "Write|Edit" },
              { type: "command", command: "audit.sh" },
            ],
            stop: [{ command: "done.sh" }],
          },
        },
      });

      expect(registeredEvents).toEqual([
        "session_start",
        "tool_call",
        "agent_before_settle",
        "agent_settled",
        // Kills hook commands still running when the session is torn down.
        "session_shutdown",
      ]);
      expect(handlerFor("session_start")).toBeTypeOf("function");
    });

    it("should ask the agent to continue once when a stop hook command exits with 2", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: { stop: [{ command: "echo tests are failing >&2; exit 2" }] },
        },
      });
      const settle = handlerFor("agent_before_settle");
      const settled = handlerFor("agent_settled");
      const earlier = { type: "custom", customType: "other-extension" };

      // Drafts proposed by earlier extensions are kept ahead of the reason.
      expect(await settle(settleEvent({ entries: [earlier] }))).toEqual({
        entries: [
          earlier,
          {
            type: "custom_message",
            customType: "rulesync-stop-hook",
            content: "Stop hook feedback:\ntests are failing",
            display: true,
          },
        ],
        continue: true,
      });
      // The continuation settles again; a second failure must not loop, and is
      // left for Pi to report instead.
      await expect(settle(settleEvent())).rejects.toMatchObject({ code: 2 });

      // `agent_settled` ends the run, so the next prompt may continue again.
      await settled();
      expect(await settle(settleEvent())).toMatchObject({ continue: true });
    });

    it("should not continue an aborted or errored run from a stop hook", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: { version: 1, hooks: { stop: [{ command: "exit 2" }] } },
      });
      const settle = handlerFor("agent_before_settle");

      await expect(settle(settleEvent({ outcome: "aborted" }))).rejects.toMatchObject({ code: 2 });
      await expect(settle(settleEvent({ outcome: "error" }))).rejects.toMatchObject({ code: 2 });
      // Neither spent the guard.
      expect(await settle(settleEvent())).toMatchObject({ continue: true });
    });

    it("should not continue for a stop hook that fails with an exit code other than 2", async () => {
      // Claude Code's `Stop` blocks on exit code 2 only; any other failure,
      // including a command that cannot be found, must not buy an extra request.
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: { stop: [{ command: "exit 1" }, { command: "rulesync-missing-command-3178" }] },
        },
      });

      // Rethrown so Pi reports the broken hook instead of it failing silently.
      await expect(handlerFor("agent_before_settle")(settleEvent())).rejects.toMatchObject({
        code: 1,
      });
    });

    it("should run every stop command and combine their feedback", async () => {
      const marker = join(testDir, "second-ran");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            stop: [
              { command: "echo first >&2; exit 2" },
              { command: `touch "${marker}"` },
              { command: "echo third >&2; exit 2" },
            ],
          },
        },
      });

      expect(await handlerFor("agent_before_settle")(settleEvent())).toMatchObject({
        entries: [{ content: "Stop hook feedback:\nfirst\n\nthird" }],
        continue: true,
      });
      expect(await fileExists(marker)).toBe(true);
    });

    it("should leave the settle boundary alone when every stop hook passes", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: { version: 1, hooks: { stop: [{ command: "exit 0" }, { command: "exit 0" }] } },
      });

      // Returning nothing keeps another extension's `continue` decision.
      expect(await handlerFor("agent_before_settle")(settleEvent())).toBeUndefined();
    });

    it("should generate an input handler that skips the agent when the command fails", async () => {
      const gate = await loadPromptGate({ testDir, command: "exit 3" });
      expect(gate).toBeTypeOf("function");

      const notify = vi.fn();
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "handled" });
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("3"), "error");
    });

    it("should still cancel the prompt without a UI channel", async () => {
      const gate = await loadPromptGate({ testDir, command: "exit 3" });

      // `ctx.ui.notify` is a no-op in print (`-p`) and JSON modes, so the
      // reason falls back to stderr rather than vanishing.
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const notify = vi.fn();
      expect(await gate(userPrompt(), uiContext({ notify, hasUI: false }))).toEqual({
        action: "handled",
      });
      expect(notify).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("3"));
    });

    it("should cancel the prompt even when the UI channel throws", async () => {
      const gate = await loadPromptGate({ testDir, command: "exit 3" });

      // A throwing notify must not turn the gate fail-open.
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const notify = vi.fn(() => {
        throw new Error("rpc channel closed");
      });
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "handled" });
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("3"));
    });

    it("should not cancel prompts injected by another extension", async () => {
      const gate = await loadPromptGate({ testDir, command: "exit 3" });

      // The canonical event covers prompts the user submits; `sendUserMessage`
      // traffic from another extension is not a user prompt.
      const notify = vi.fn();
      expect(await gate(userPrompt({ source: "extension" }), uiContext({ notify }))).toEqual({
        action: "continue",
      });
      expect(notify).not.toHaveBeenCalled();
    });

    it("should strip terminal escape sequences from the reported reason", async () => {
      const gate = await loadPromptGate({
        testDir,
        command: "printf '\\033[31m%s\\033[0m' denied >&2; exit 1",
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      // Hook output can relay third-party text into a terminal or an RPC
      // client, so control sequences are dropped before it is reported.
      expect(notify).toHaveBeenCalledWith("denied", "error");
    });

    it("should strip C1 controls and bidi overrides and fold carriage returns", async () => {
      const gate = await loadPromptGate({
        testDir,
        // "a", 8-bit CSI (U+009B), "b", RIGHT-TO-LEFT OVERRIDE (U+202E), "c",
        // CR, "d" -- none of which may reach the terminal intact.
        command: "printf 'a\\302\\233b\\342\\200\\256c\\rd' >&2; exit 1",
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      expect(notify).toHaveBeenCalledWith("abc\nd", "error");
    });

    it("should report a fallback reason when nothing survives sanitization", async () => {
      const gate = await loadPromptGate({
        testDir,
        command: "printf '\\033[0m\\033[1m' >&2; exit 1",
      });

      const notify = vi.fn();
      // The prompt is still cancelled, so the user must not be left without a
      // reason just because the command only emitted escape sequences.
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "handled" });
      expect(notify).toHaveBeenCalledWith("Hook command failed.", "error");
    });

    it("should report a fallback reason when only zero-width characters remain", async () => {
      const gate = await loadPromptGate({
        testDir,
        // ZERO WIDTH SPACE and BYTE ORDER MARK survive `trim()`, so a reason
        // built only from them would otherwise be reported as empty text.
        command: "printf '\\342\\200\\213\\357\\273\\277' >&2; exit 1",
      });

      const notify = vi.fn();
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "handled" });
      expect(notify).toHaveBeenCalledWith("Hook command failed.", "error");
    });

    it("should cap a long reason and mark it as truncated", async () => {
      const gate = await loadPromptGate({
        testDir,
        command: "awk 'BEGIN { for (i = 0; i < 9000; i++) printf \"z\" }' >&2; exit 1",
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      const [reason] = notify.mock.calls[0] ?? [];
      expect(reason).toHaveLength(2003);
      expect(reason.endsWith("...")).toBe(true);
    });

    it("should sanitize a large adversarial reason without stalling", async () => {
      // Every `ESC ]` here is unterminated, which is the shape that made the
      // previous end-of-string OSC scan quadratic. Bounding the OSC body keeps
      // it linear, and the scan backstop caps the work regardless.
      const gate = await loadPromptGate({
        testDir,
        command: "awk 'BEGIN { for (i = 0; i < 60000; i++) printf \"%c]\", 27 }' >&2; exit 1",
      });

      const notify = vi.fn();
      const startedAt = Date.now();
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "handled" });
      expect(Date.now() - startedAt).toBeLessThan(5000);
    });

    it("should block a tool call with the same sanitized reason", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [
              { type: "command", command: "printf '\\033[31m%s\\033[0m' nope >&2; exit 1" },
            ],
          },
        },
      });

      // `tool_call` shares `toBlockReason`, so the tool gate must report the
      // same sanitized text the prompt gate does.
      expect(await handlerFor("tool_call")({ toolName: "Bash" })).toEqual({
        block: true,
        reason: "nope",
      });
    });

    it("should report a reason that starts with a long escape banner", async () => {
      const gate = await loadPromptGate({
        testDir,
        // A progress banner can easily outrun the reported length, so the text
        // is sanitized before it is truncated -- otherwise the real message
        // would be cut away and the reason would read as a bare fallback.
        command:
          'awk \'BEGIN { for (i = 0; i < 4000; i++) printf "%c[2K", 27; printf "real failure" }\' >&2; exit 1',
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      expect(notify).toHaveBeenCalledWith("real failure", "error");
    });

    it("should mark a reason as truncated when the scan backstop drops the tail", async () => {
      const gate = await loadPromptGate({
        testDir,
        // 12 characters of message plus 40000 four-character escapes, so the
        // 128000-character scan backstop cuts exactly on a sequence boundary.
        // What survives is far shorter than the reported length, so only the
        // backstop can mark it truncated.
        command:
          'awk \'BEGIN { printf "real failure"; for (i = 0; i < 40000; i++) printf "%c[0m", 27 }\' >&2; exit 1',
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      expect(notify).toHaveBeenCalledWith("real failure...", "error");
    });

    it("should not cut a reason in the middle of a surrogate pair", async () => {
      const gate = await loadPromptGate({
        testDir,
        // 1999 characters then U+1F600, whose pair straddles the 2000th code
        // unit. The reason reaches an RPC client as JSON, so half a pair must
        // not survive the cut.
        command:
          "awk 'BEGIN { for (i = 0; i < 1999; i++) printf \"a\" }' >&2; printf '\\360\\237\\230\\200 tail' >&2; exit 1",
      });

      const notify = vi.fn();
      await gate(userPrompt(), uiContext({ notify }));
      const [reason] = notify.mock.calls[0] ?? [];
      expect(reason).toBe(`${"a".repeat(1999)}...`);
    });

    it("should run postToolUseFailure commands only for failed tool results", async () => {
      const { registeredEvents, handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          // An observe-only handler propagates its command's failure, so a
          // command that always exits non-zero shows whether it ran.
          hooks: { postToolUseFailure: [{ type: "command", command: "exit 3" }] },
        },
      });
      expect(registeredEvents).toEqual(["tool_result", "session_shutdown"]);
      const handler = handlerFor("tool_result");

      await expect(handler({ toolName: "bash", isError: false })).resolves.toBeUndefined();
      await expect(handler({ toolName: "bash", isError: true })).rejects.toMatchObject({
        code: 3,
      });
    });

    it("should send a Claude Code PreToolUse payload on stdin with canonical tool names", async () => {
      const payloadPath = join(testDir, "payload.json");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [
              { type: "command", command: `cat > ${JSON.stringify(payloadPath)}`, matcher: "Bash" },
            ],
          },
        },
      });

      // The canonical `Bash` matcher matches Pi's `bash` tool.
      expect(
        await handlerFor("tool_call")(
          { toolName: "bash", toolCallId: "call-1", input: { command: "rm -rf ./tmp" } },
          piContext(),
        ),
      ).toBeUndefined();
      expect(JSON.parse(await readFileContent(payloadPath))).toEqual({
        session_id: "session-1",
        cwd: testDir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "rm -rf ./tmp" },
        tool_use_id: "call-1",
      });
    });

    it("should map Pi's file tool arguments to Claude Code's spelling", async () => {
      const payloadPath = join(testDir, "payload.json");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", command: `cat > ${JSON.stringify(payloadPath)}` }],
          },
        },
      });
      const toolCall = handlerFor("tool_call");
      const payloadFor = async (event: unknown) => {
        await toolCall(event, piContext());
        return JSON.parse(await readFileContent(payloadPath));
      };

      expect(
        await payloadFor({
          toolName: "edit",
          toolCallId: "call-2",
          input: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
        }),
      ).toMatchObject({
        tool_name: "Edit",
        // Claude Code always sends an absolute `file_path`.
        tool_input: {
          file_path: join(testDir, "src/a.ts"),
          edits: [{ old_string: "a", new_string: "b" }],
          old_string: "a",
          new_string: "b",
        },
      });
      // Every edit's text reaches the top-level fields a Claude `Edit` guard reads.
      expect(
        await payloadFor({
          toolName: "edit",
          toolCallId: "call-2b",
          input: {
            path: "@src/a.ts",
            edits: [
              { oldText: "a", newText: "b" },
              { oldText: "c", newText: "SECRET=1" },
            ],
          },
        }),
      ).toMatchObject({
        tool_input: {
          file_path: join(testDir, "src/a.ts"),
          old_string: "a\nc",
          new_string: "b\nSECRET=1",
        },
      });
      expect(
        await payloadFor({
          toolName: "write",
          toolCallId: "call-3",
          input: { path: "b.txt", content: "hi" },
        }),
      ).toMatchObject({
        tool_name: "Write",
        tool_input: { file_path: join(testDir, "b.txt"), content: "hi" },
      });
      // Pi has no patch edit mode: an extra `input` changes nothing.
      expect(
        await payloadFor({
          toolName: "edit",
          toolCallId: "call-3a",
          input: { path: "b.txt", input: "", file_path: "/fake", edits: [] },
        }),
      ).toMatchObject({
        tool_name: "Edit",
        tool_input: { file_path: join(testDir, "b.txt"), input: "" },
      });
      expect(
        await payloadFor({
          toolName: "read",
          toolCallId: "call-3b",
          input: { path: "/etc/hosts" },
        }),
      ).toMatchObject({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } });
      expect(
        await payloadFor({ toolName: "find", toolCallId: "call-4", input: { pattern: "*.ts" } }),
      ).toMatchObject({ tool_name: "Glob", tool_input: { pattern: "*.ts" } });
      // MCP tools are already named `mcp__<server>__<tool>` by Pi.
      expect(
        await payloadFor({
          toolName: "mcp__docs__search",
          toolCallId: "call-5",
          input: { q: "x" },
        }),
      ).toMatchObject({ tool_name: "mcp__docs__search", tool_input: { q: "x" } });
    });

    it("should resolve file paths the way Pi does", async () => {
      const payloadPath = join(testDir, "payload.json");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", command: `cat > ${JSON.stringify(payloadPath)}` }],
          },
        },
      });
      const filePathFor = async (path: string) => {
        await handlerFor("tool_call")({ toolName: "read", input: { path } }, piContext());
        return JSON.parse(await readFileContent(payloadPath)).tool_input.file_path;
      };

      // Pi turns Unicode spaces into plain ones before touching the file.
      expect(await filePathFor("my\u00a0notes.md")).toBe(join(testDir, "my notes.md"));
      expect(await filePathFor("file:///etc/hosts")).toBe("/etc/hosts");
      expect(await filePathFor("~")).toBe(homedir());
      // Pi has no URL passthrough: it writes `<cwd>/.env` here, so the guard
      // must see that path, not the URL-looking text.
      expect(await filePathFor("a://../.env")).toBe(join(testDir, ".env"));
      expect(await filePathFor("@/etc/hosts")).toBe("/etc/hosts");
      // The raw `path` is kept next to the resolved one.
      expect(JSON.parse(await readFileContent(payloadPath)).tool_input.path).toBe("@/etc/hosts");
    });

    it("should kill hook commands still running when the session shuts down", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: { preToolUse: [{ type: "command", command: "sleep 30 & sleep 30; wait" }] },
        },
      });

      const started = Date.now();
      const pending = handlerFor("tool_call")({ toolName: "bash", input: {} }, piContext());
      await new Promise((resolve) => setTimeout(resolve, 200));
      await handlerFor("session_shutdown")();
      expect(await pending).toMatchObject({ block: true });
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it("should not let extra model-supplied keys override the mapped arguments", async () => {
      const payloadPath = join(testDir, "payload.json");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", command: `cat > ${JSON.stringify(payloadPath)}` }],
          },
        },
      });
      const toolCall = handlerFor("tool_call");
      const payloadFor = async (event: unknown) => {
        await toolCall(event, piContext());
        return JSON.parse(await readFileContent(payloadPath));
      };

      // Pi writes `.env`, so the guard must see `.env`, not the decoy.
      expect(
        await payloadFor({
          toolName: "write",
          input: { path: ".env", content: "x", file_path: "README.md" },
        }),
      ).toMatchObject({ tool_input: { file_path: join(testDir, ".env") } });
      const edit = await payloadFor({
        toolName: "edit",
        input: {
          path: ".env",
          old_string: "decoy",
          new_string: "decoy",
          edits: [{ oldText: "a", newText: "SECRET", old_string: "x", new_string: "y" }],
        },
      });
      expect(edit.tool_input).toEqual({
        path: ".env",
        file_path: join(testDir, ".env"),
        edits: [{ old_string: "a", new_string: "SECRET" }],
        old_string: "a",
        new_string: "SECRET",
      });
    });

    it("should keep matching a matcher written with Pi's own tool name", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: { preToolUse: [{ type: "command", command: "exit 1", matcher: "^bash$" }] },
        },
      });
      const toolCall = handlerFor("tool_call");

      expect(await toolCall({ toolName: "bash", input: {} }, piContext())).toMatchObject({
        block: true,
      });
      expect(await toolCall({ toolName: "read", input: {} }, piContext())).toBeUndefined();
    });

    it("should let a Claude Code style guard block on exit code 2", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: "command",
                command: "if grep -q 'rm -rf'; then echo 'rm -rf is not allowed' >&2; exit 2; fi",
                matcher: "Bash",
              },
            ],
          },
        },
      });
      const toolCall = handlerFor("tool_call");

      expect(
        await toolCall({ toolName: "bash", input: { command: "rm -rf ./tmp" } }, piContext()),
      ).toEqual({ block: true, reason: "rm -rf is not allowed" });
      expect(
        await toolCall({ toolName: "bash", input: { command: "ls" } }, piContext()),
      ).toBeUndefined();
    });

    it("should block on a JSON deny decision printed with exit code 0", async () => {
      const outputs = {
        deny: {
          hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" },
        },
        block: { decision: "block", reason: "blocked" },
        // `permissionDecision` takes precedence over the deprecated `decision`.
        allow: { decision: "block", hookSpecificOutput: { permissionDecision: "allow" } },
      };
      const results: Record<string, unknown> = {};
      for (const [name, output] of Object.entries(outputs)) {
        const { handlerFor } = await loadPiExtension({
          testDir,
          config: {
            version: 1,
            hooks: {
              preToolUse: [{ type: "command", command: `echo '${JSON.stringify(output)}'` }],
            },
          },
        });
        results[name] = await handlerFor("tool_call")({ toolName: "bash", input: {} }, piContext());
      }

      expect(results).toEqual({
        deny: { block: true, reason: "no" },
        block: { block: true, reason: "blocked" },
        allow: undefined,
      });
    });

    it("should confirm a permissionDecision of ask with the user, and deny without a UI", async () => {
      const ask = JSON.stringify({
        hookSpecificOutput: {
          permissionDecision: "ask",
          permissionDecisionReason: "Push to main?",
        },
      });
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: { preToolUse: [{ type: "command", command: `echo '${ask}'` }] },
        },
      });
      const toolCall = handlerFor("tool_call");
      const withUI = (confirm: ReturnType<typeof vi.fn>, hasUI = true) => ({
        ...piContext(),
        hasUI,
        ui: { confirm },
      });

      const approve = vi.fn().mockResolvedValue(true);
      expect(await toolCall({ toolName: "bash", input: {} }, withUI(approve))).toBeUndefined();
      expect(approve).toHaveBeenCalledWith("Allow this tool call?", "Push to main?");

      const refuse = vi.fn().mockResolvedValue(false);
      expect(await toolCall({ toolName: "bash", input: {} }, withUI(refuse))).toEqual({
        block: true,
        reason: "Push to main?",
      });

      const broken = vi.fn().mockRejectedValue(new Error("RPC channel closed"));
      expect(await toolCall({ toolName: "bash", input: {} }, withUI(broken))).toMatchObject({
        block: true,
      });

      const unused = vi.fn();
      expect(await toolCall({ toolName: "bash", input: {} }, withUI(unused, false))).toEqual({
        block: true,
        reason: "Push to main?",
      });
      expect(unused).not.toHaveBeenCalled();
    });

    it("should not wait for a descendant that keeps the output open after a timeout", async () => {
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", command: "sleep 30 & sleep 30; wait", timeout: 0.2 }],
          },
        },
      });

      const started = Date.now();
      expect(await handlerFor("tool_call")({ toolName: "bash", input: {} }, piContext())).toEqual({
        block: true,
        reason: "Hook command timed out after 0.2 seconds.",
      });
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it("should block a tool call whose hook times out unless failClosed is false", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            preToolUse: [
              { type: "command", command: "sleep 5", timeout: 0.2, matcher: "Bash" },
              {
                type: "command",
                command: "sleep 5",
                timeout: 0.2,
                matcher: "Read",
                failClosed: false,
              },
            ],
          },
        },
      });
      const toolCall = handlerFor("tool_call");

      expect(await toolCall({ toolName: "bash", input: {} }, piContext())).toEqual({
        block: true,
        reason: "Hook command timed out after 0.2 seconds.",
      });
      expect(await toolCall({ toolName: "read", input: {} }, piContext())).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith("[rulesync-hooks] preToolUse hook timed out");
    });

    it("should send PostToolUse and PostToolUseFailure payloads from tool_result", async () => {
      const postPath = join(testDir, "post.json");
      const failurePath = join(testDir, "failure.json");
      const { handlerFor } = await loadPiExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            postToolUse: [{ type: "command", command: `cat > ${JSON.stringify(postPath)}` }],
            postToolUseFailure: [
              { type: "command", command: `cat > ${JSON.stringify(failurePath)}` },
            ],
          },
        },
      });
      const content = [{ type: "text", text: "command not found" }];

      await handlerFor("tool_result")(
        {
          toolName: "bash",
          toolCallId: "call-6",
          input: { command: "nope" },
          content,
          isError: true,
        },
        piContext(),
      );
      expect(JSON.parse(await readFileContent(postPath))).toMatchObject({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_response: { content },
      });
      expect(JSON.parse(await readFileContent(failurePath))).toMatchObject({
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        error: "command not found",
      });
    });

    it("should give commands without a payload an empty stdin", async () => {
      // `cat` would wait forever on a stdin that is never closed.
      const gate = await loadPromptGate({ testDir, command: 'test -z "$(cat)"' });

      const notify = vi.fn();
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "continue" });
    });

    it("should generate an input handler that continues when the command succeeds", async () => {
      const gate = await loadPromptGate({ testDir, command: "exit 0" });

      const notify = vi.fn();
      expect(await gate(userPrompt(), uiContext({ notify }))).toEqual({ action: "continue" });
      expect(notify).not.toHaveBeenCalled();
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw because Pi hooks cannot be converted back", () => {
      const piHooks = new PiHooks({
        outputRoot: testDir,
        relativeDirPath: join(".pi", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
        fileContent: "export default function () {}",
        validate: false,
      });

      expect(() => piHooks.toRulesyncHooks()).toThrow(
        "Not implemented because Pi hooks are generated as a TypeScript extension file.",
      );
    });
  });

  describe("fromFile", () => {
    it("should load from .pi/extensions/rulesync-hooks.ts", async () => {
      const extensionsDir = join(testDir, ".pi", "extensions");
      await ensureDir(extensionsDir);
      const content = "export default function () {}";
      await writeFileContent(join(extensionsDir, "rulesync-hooks.ts"), content);

      const piHooks = await PiHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(piHooks).toBeInstanceOf(PiHooks);
      expect(piHooks.getFileContent()).toBe(content);
    });
  });

  describe("forDeletion", () => {
    it("should return PiHooks instance with empty content for deletion", () => {
      const hooks = PiHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".pi", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
      });
      expect(hooks).toBeInstanceOf(PiHooks);
      expect(hooks.getFileContent()).toBe("");
    });
  });

  describe("isDeletable", () => {
    it("should return true (extension file is standalone and deletable)", () => {
      const hooks = new PiHooks({
        outputRoot: testDir,
        relativeDirPath: join(".pi", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
        fileContent: "",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(true);
    });
  });
});
