import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { HERMESAGENT_SHELL_UNSUPPORTED_HOOK_EVENTS } from "../../types/hooks.js";
import { parseSharedConfig } from "../shared/shared-config-gateway.js";
import { HermesagentHooks } from "./hermesagent-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const logger = createMockLogger();

function rulesyncHooksFrom(config: Record<string, unknown>): RulesyncHooks {
  return new RulesyncHooks({
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });
}

describe("HermesagentHooks", () => {
  describe("getSettablePaths", () => {
    it("returns the shared global config.yaml path", () => {
      expect(HermesagentHooks.getSettablePaths()).toEqual({
        relativeDirPath: ".hermes",
        relativeFilePath: "config.yaml",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("maps preToolUse/postToolUse to pre_tool_call/post_tool_call with matcher", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "guard.sh", matcher: "terminal" }],
          postToolUse: [{ type: "command", command: "format.sh" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "guard.sh", matcher: "terminal" }],
        post_tool_call: [{ command: "format.sh" }],
      });
    });

    it("maps sessionStart/sessionEnd to on_session_start/on_session_end", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          sessionStart: [{ command: "init.sh" }],
          sessionEnd: [{ command: "cleanup.sh" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        on_session_start: [{ command: "init.sh" }],
        on_session_end: [{ command: "cleanup.sh" }],
      });
    });

    it("maps preModelInvocation/postModelInvocation to pre_llm_call/post_llm_call", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preModelInvocation: [{ command: "inject-context.sh" }],
          postModelInvocation: [{ command: "sync.sh" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_llm_call: [{ command: "inject-context.sh" }],
        post_llm_call: [{ command: "sync.sh" }],
      });
    });

    it("maps subagentStart/subagentStop to subagent_start/subagent_stop", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          subagentStart: [{ command: "log-start.sh" }],
          subagentStop: [{ command: "log-stop.sh" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        subagent_start: [{ command: "log-start.sh" }],
        subagent_stop: [{ command: "log-stop.sh" }],
      });
    });

    it("passes through timeout", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ command: "guard.sh", timeout: 5 }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "guard.sh", timeout: 5 }],
      });
    });

    it("drops events with no native Hermes equivalent", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ command: "guard.sh" }],
          // Not part of Hermes's VALID_HOOKS mapping table.
          stop: [{ command: "audit.sh" }],
          worktreeCreate: [{ command: "wt.sh" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "guard.sh" }],
      });
    });

    it("drops prompt/http hook types (only type: command is supported)", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "guard.sh" },
            { type: "prompt", prompt: "Should I proceed?" },
            { type: "http", url: "https://example.com/hook" },
          ],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "guard.sh" }],
      });
    });

    it("drops matcher (with a warning) on events other than pre_tool_call/on_tool_start/post_tool_call", async () => {
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          sessionStart: [{ command: "init.sh", matcher: "ignored" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        on_session_start: [{ command: "init.sh" }],
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "ignored" on "sessionStart" hook will be ignored'),
      );
    });

    it("emits failClosed as fail_closed on pre_tool_call", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [
            { command: "guard.sh", failClosed: true },
            { command: "audit.sh", failClosed: false },
          ],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [
          { command: "guard.sh", fail_closed: true },
          { command: "audit.sh", fail_closed: false },
        ],
      });
    });

    it("drops failClosed: true (with a warning) on events other than pre_tool_call", async () => {
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          postToolUse: [{ command: "format.sh", failClosed: true }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        post_tool_call: [{ command: "format.sh" }],
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('failClosed on "postToolUse" hook will be ignored'),
      );
    });

    it("does not warn about failClosed: false on another event (it is the upstream default)", async () => {
      // The mock logger is shared across this file, so drop the calls earlier
      // cases recorded before asserting on absence.
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          sessionStart: [{ command: "init.sh", failClosed: false }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        on_session_start: [{ command: "init.sh" }],
      });
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("failClosed"));
    });

    it("does not warn about the events VALID_HOOKS gained in v0.20.1 through v0.23.4 (issue #2414)", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      // The names `VALID_HOOKS` grew by between v2026.8.3 (23) and v0.23.4
      // (50), minus `transform_api_error_classification`, which shell hooks may
      // not register for (covered by its own case below). v0.23.5 through
      // v1.1.1 added only `on_tool_start` and the Python-plugin-only
      // `pre_background_review` and `llm_http_response`, which have their own
      // cases below, and `on_steer_drained`.
      const addedEvents = [
        "on_steer_drained",
        "agent_loop_stopped",
        "on_room_member_activity",
        "pre_transcription",
        "on_stream_start",
        "on_stream_delta",
        "on_stream_end",
        "on_interim_message",
        "on_skill_lifecycle",
        "gateway_platform_event",
        "pre_command",
        "on_kanban_worker_spawned",
        "on_kanban_worker_exited",
        "on_kanban_worker_stale_claim",
        "on_kanban_task_updated",
        "on_kanban_dispatch_tick",
        "pre_auxiliary_call",
        "post_auxiliary_call",
        "post_gateway_admission",
        "on_human_input_request",
        "on_human_input_resolved",
        "on_session_delete",
        "post_compaction",
        "on_session_open",
        "post_curator_run",
        "on_session_prompt",
        "on_session_prompt_settled",
      ];
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {},
        hermesagent: {
          hooks: Object.fromEntries(
            addedEvents.map((event) => [event, [{ command: `${event}.sh` }]]),
          ),
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(Object.keys(config.hooks as Record<string, unknown>).toSorted()).toEqual(
        addedEvents.toSorted(),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("is not documented"));
    });

    it("emits the v1.0.0 on_tool_start event with its matcher and no warning (#4204)", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {},
        hermesagent: {
          hooks: { on_tool_start: [{ command: "trace.sh", matcher: "terminal" }] },
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        on_tool_start: [{ command: "trace.sh", matcher: "terminal" }],
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      { event: "transform_api_error_classification", command: "classify.sh" },
      // Added to VALID_HOOKS and SHELL_UNSUPPORTED_HOOKS together in v1.0.5 (#4354).
      {
        event: "pre_background_review",
        command: "review.sh",
        since: " (since Hermes Agent v1.0.5)",
      },
      // Likewise in v1.1.0 (#4503).
      {
        event: "llm_http_response",
        command: "headers.sh",
        since: " (since Hermes Agent v1.1.0)",
      },
    ])("warns that $event is Python-plugin-only", async ({ event, command, since = "" }) => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {},
        hermesagent: {
          hooks: { [event]: [{ command }] },
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });

      // It IS in VALID_HOOKS, but `SHELL_UNSUPPORTED_HOOKS` subtracts it from the
      // shell-hook allow-list, so Hermes refuses the registration. The entry is
      // still emitted, as for any other authored event.
      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({ [event]: [{ command }] });
      expect(warnSpy).toHaveBeenCalledWith(
        `Hermes hook event "${event}" is Python-plugin-only${since}; Hermes Agent refuses it for shell hooks, so the generated entry will never run.`,
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("is not documented"));
    });

    it.each([
      ["sessionStart", "on_session_start"],
      ["postToolUse", "post_tool_call"],
      ["postModelInvocation", "post_llm_call"],
      ["sessionEnd", "on_session_end"],
      ["subagentStop", "subagent_stop"],
    ])("emits asyncRewake on %s as async_rewake (#4503)", (event, nativeEvent) => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const hooks = HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({
          version: 1,
          hooks: {
            [event]: [
              { command: "wait.sh", asyncRewake: true, timeout: 43200, maxConsecutiveWakes: 0 },
              { command: "log.sh", asyncRewake: false },
            ],
          },
        }),
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        [nativeEvent]: [
          { command: "wait.sh", timeout: 43200, async_rewake: true, max_consecutive_wakes: 0 },
          { command: "log.sh", async_rewake: false },
        ],
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("keeps an asyncRewake hook running as a normal one where Hermes refuses the flag (#4503)", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const hooks = HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({
          version: 1,
          hooks: { preToolUse: [{ command: "guard.sh", asyncRewake: true, failClosed: true }] },
          hermesagent: {
            hooks: { pre_verify: [{ command: "verify.sh", asyncRewake: false }] },
          },
        }),
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      // Hermes drops the whole entry when the flag is there, and the guard with it.
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "guard.sh", fail_closed: true }],
        pre_verify: [{ command: "verify.sh" }],
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('asyncRewake on "preToolUse" hook will be ignored'),
      );
    });

    it("drops maxConsecutiveWakes with a warning on a hook that is not async_rewake (#4503)", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const hooks = HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({
          version: 1,
          hooks: { postToolUse: [{ command: "lint.sh", maxConsecutiveWakes: 5 }] },
        }),
        logger,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({ post_tool_call: [{ command: "lint.sh" }] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('maxConsecutiveWakes on "postToolUse" hook will be ignored'),
      );
    });

    it("still warns about an event outside VALID_HOOKS", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {},
        hermesagent: { hooks: { on_future_event: [{ command: "future.sh" }] } },
      });

      await HermesagentHooks.fromRulesyncHooks({ outputRoot: ".", rulesyncHooks, logger });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"on_future_event" is not documented by Hermes Agent v1.1.1'),
      );
    });

    it("merges the hermesagent override block on top of shared hooks", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ command: "shared.sh" }],
        },
        hermesagent: {
          hooks: {
            preToolUse: [{ command: "hermes-override.sh" }],
            postToolUse: [{ command: "post.sh" }],
          },
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "hermes-override.sh" }],
        post_tool_call: [{ command: "post.sh" }],
      });
    });

    it("emits native-only events and lets exact native overrides win", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ command: "shared.sh" }],
        },
        hermesagent: {
          hooks: {
            preToolUse: [{ command: "canonical-override.sh" }],
            pre_tool_call: [{ command: "native-override.sh", matcher: "terminal" }],
            pre_verify: [{ command: "verify.sh", matcher: "ignored" }],
            pre_api_request: [{ command: "audit-request.sh" }],
            kanban_task_completed: [{ command: "audit-task.sh" }],
          },
        },
      });
      const warnSpy = vi.spyOn(logger, "warn");

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
        logger,
      });
      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });

      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "native-override.sh", matcher: "terminal" }],
        pre_verify: [{ command: "verify.sh" }],
        pre_api_request: [{ command: "audit-request.sh" }],
        kanban_task_completed: [{ command: "audit-task.sh" }],
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "ignored" on "pre_verify" hook will be ignored'),
      );
    });

    it("preserves existing Hermes config when writing hooks", async () => {
      const rulesyncHooks = rulesyncHooksFrom({
        version: 1,
        hooks: {
          preToolUse: [{ command: "pnpm lint" }],
        },
      });

      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks,
      });

      hooks.setFileContent(`model: hermes-3
mcp_servers:
  docs:
    url: https://example.com/mcp
hooks:
  pre_tool_call:
    - command: stale.sh
`);

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.model).toBe("hermes-3");
      expect(config.mcp_servers).toEqual({
        docs: { url: "https://example.com/mcp" },
      });
      // The freshly computed hooks block replaces the stale on-disk hooks,
      // the same way HermesagentPermissions/HermesagentMcp recompute their
      // managed keys from canonical rulesync state on every generation.
      expect(config.hooks).toEqual({
        pre_tool_call: [{ command: "pnpm lint" }],
      });
    });

    it("writes into a config with an empty document and names one with a wrong root", async () => {
      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({
          version: 1,
          hooks: { preToolUse: [{ command: "pnpm lint" }] },
        }),
      });

      expect(() => hooks.setFileContent("- item\n")).toThrow(
        /config\.yaml: expected a mapping at the root/,
      );
      hooks.setFileContent("---\n# model: x\n");

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toMatchObject({ pre_tool_call: [{ command: "pnpm lint" }] });
    });

    it("preserves the hooks.outbound webhook registry (#2414)", async () => {
      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({
          version: 1,
          hooks: { preToolUse: [{ command: "pnpm lint" }] },
        }),
      });

      hooks.setFileContent(`hooks:
  outbound:
    - name: ci-notify
      url: https://ci.example.com/hermes-events
      events: [on_session_end]
      secret_env: HERMES_OUTBOUND_WEBHOOK_SECRET
      timeout: 10
  post_tool_call:
    - command: stale.sh
`);

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      // `outbound` is a webhook registry, not a hook event: it has no rulesync
      // spelling, so replacing the whole mapping destroyed it silently.
      expect(config.hooks).toEqual({
        outbound: [
          {
            name: "ci-notify",
            url: "https://ci.example.com/hermes-events",
            events: ["on_session_end"],
            secret_env: "HERMES_OUTBOUND_WEBHOOK_SECRET",
            timeout: 10,
          },
        ],
        pre_tool_call: [{ command: "pnpm lint" }],
      });
    });

    it("still retracts a native event key that the rulesync source no longer declares", async () => {
      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({ version: 1, hooks: {} }),
      });

      hooks.setFileContent(`hooks:
  outbound:
    - url: https://ci.example.com/hermes-events
  pre_tool_call:
    - command: stale.sh
`);

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({
        outbound: [{ url: "https://ci.example.com/hermes-events" }],
      });
    });

    it.each(HERMESAGENT_SHELL_UNSUPPORTED_HOOK_EVENTS)(
      "retracts and imports the shell-unsupported event %s",
      async (event) => {
        const fileContent = `hooks:\n  ${event}:\n    - command: stale.sh\n`;
        const imported = new HermesagentHooks({ outputRoot: ".", fileContent }).toRulesyncHooks();
        expect(imported.getJson().hermesagent?.hooks).toEqual({
          [event]: [{ type: "command", command: "stale.sh" }],
        });

        const hooks = await HermesagentHooks.fromRulesyncHooks({
          outputRoot: ".",
          rulesyncHooks: rulesyncHooksFrom({ version: 1, hooks: {} }),
        });
        // An entry of any shape under a documented event name is a hook, not a registry.
        for (const existing of [fileContent, `hooks:\n  ${event}:\n    - matcher: x\n`]) {
          hooks.setFileContent(existing);
          const config = parseSharedConfig({
            format: "yaml",
            fileContent: hooks.getFileContent(),
          });
          expect(config.hooks).toEqual({});
        }
      },
    );

    it("retracts an undocumented event key it wrote through the override block", async () => {
      // Written by an earlier generate from `hermesagent.hooks`, which emits
      // event names Hermes does not document yet. Those are rulesync's, so
      // removing them from the source has to remove them from the file — the
      // sibling-preserving merge must not mistake them for a registry.
      const hooks = await HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: rulesyncHooksFrom({ version: 1, hooks: {} }),
      });

      hooks.setFileContent(`hooks:
  on_context_compact:
    - command: stale.sh
`);

      const config = parseSharedConfig({ format: "yaml", fileContent: hooks.getFileContent() });
      expect(config.hooks).toEqual({});
    });
  });

  describe("toRulesyncHooks", () => {
    it("does not import the outbound webhook registry as a hook (#2414)", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  outbound:
    - name: ci-notify
      url: https://ci.example.com/hermes-events
      events: [on_session_end]
`,
      });

      const imported = JSON.parse(hooks.toRulesyncHooks().getFileContent());
      expect(imported.hooks).toEqual({});
      expect(imported.hermesagent).toBeUndefined();
    });

    it("round-trips native VALID_HOOKS event keys back to canonical event names", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      matcher: terminal
  post_tool_call:
    - command: format.sh
  pre_llm_call:
    - command: inject.sh
  post_llm_call:
    - command: sync.sh
  on_session_start:
    - command: init.sh
  on_session_end:
    - command: cleanup.sh
  subagent_start:
    - command: log-start.sh
  subagent_stop:
    - command: log-stop.sh
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh", matcher: "terminal" },
      ]);
      expect(json.hooks.postToolUse).toEqual([{ type: "command", command: "format.sh" }]);
      expect(json.hooks.preModelInvocation).toEqual([{ type: "command", command: "inject.sh" }]);
      expect(json.hooks.postModelInvocation).toEqual([{ type: "command", command: "sync.sh" }]);
      expect(json.hooks.sessionStart).toEqual([{ type: "command", command: "init.sh" }]);
      expect(json.hooks.sessionEnd).toEqual([{ type: "command", command: "cleanup.sh" }]);
      expect(json.hooks.subagentStart).toEqual([{ type: "command", command: "log-start.sh" }]);
      expect(json.hooks.subagentStop).toEqual([{ type: "command", command: "log-stop.sh" }]);
    });

    it("preserves native events with no canonical equivalent under hermesagent override", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
  pre_verify:
    - command: verify.sh
  transform_tool_result:
    - command: redact.sh
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse).toEqual([{ type: "command", command: "guard.sh" }]);
      expect(Object.keys(json.hooks)).toEqual(["preToolUse"]);
      expect(json.hermesagent?.hooks).toEqual({
        pre_verify: [{ type: "command", command: "verify.sh" }],
        transform_tool_result: [{ type: "command", command: "redact.sh" }],
      });
    });

    it("imports on_tool_start with its matcher under hermesagent override (#4204)", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  on_tool_start:
    - command: trace.sh
      matcher: terminal
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks).toEqual({});
      expect(json.hermesagent?.hooks).toEqual({
        on_tool_start: [{ type: "command", command: "trace.sh", matcher: "terminal" }],
      });
    });

    it("imports the v0.21.5 auxiliary-call events under hermesagent override (#2414)", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_auxiliary_call:
    - command: aux-pre.sh
  post_auxiliary_call:
    - command: aux-post.sh
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks).toEqual({});
      expect(json.hermesagent?.hooks).toEqual({
        pre_auxiliary_call: [{ type: "command", command: "aux-pre.sh" }],
        post_auxiliary_call: [{ type: "command", command: "aux-post.sh" }],
      });
    });

    it("carries an event named toString through as a plain string key (#2757)", () => {
      // `toString` is not a prototype-pollution key, so it reaches the event
      // name lookup; the lookup must not resolve Object.prototype.toString.
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
  toString:
    - command: crafted.sh
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse).toEqual([{ type: "command", command: "guard.sh" }]);
      expect(Object.keys(json.hooks)).toEqual(["preToolUse"]);
      const overrideHooks = json.hermesagent?.hooks ?? {};
      expect(Object.keys(overrideHooks)).toEqual(["toString"]);
      expect(overrideHooks["toString"]).toEqual([{ type: "command", command: "crafted.sh" }]);
    });

    it("imports both fail_closed spellings back into canonical failClosed (#2414)", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      fail_closed: true
    - command: audit.sh
      failClosed: true
    - command: plain.sh
  post_tool_call:
    - command: format.sh
      fail_closed: true
`,
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh", failClosed: true },
        { type: "command", command: "audit.sh", failClosed: true },
        { type: "command", command: "plain.sh" },
      ]);
      // Upstream ignores the key outside pre_tool_call, so importing it there
      // would only produce a value the next generate warns about and drops.
      expect(json.hooks.postToolUse).toEqual([{ type: "command", command: "format.sh" }]);
    });

    it("keeps a fail_closed that is not a boolean as written, for the schema to reject", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      fail_closed: "true"
    - command: audit.sh
      fail_closed: "always"
      failClosed: true
    - command: unset.sh
      fail_closed:
`,
      });

      const rulesyncHooks = hooks.toRulesyncHooks();

      expect(rulesyncHooks.getJson().hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh", failClosed: "true" },
        { type: "command", command: "audit.sh", failClosed: true },
        { type: "command", command: "unset.sh" },
      ]);
      expect(rulesyncHooks.validate().success).toBe(false);
    });

    it.each([
      { spelling: "y", expected: true },
      { spelling: "Y", expected: true },
      { spelling: "yes", expected: true },
      { spelling: "Yes", expected: true },
      { spelling: "YES", expected: true },
      { spelling: "on", expected: true },
      { spelling: "On", expected: true },
      { spelling: "ON", expected: true },
      { spelling: "n", expected: false },
      { spelling: "N", expected: false },
      { spelling: "no", expected: false },
      { spelling: "No", expected: false },
      { spelling: "NO", expected: false },
      { spelling: "off", expected: false },
      { spelling: "Off", expected: false },
      { spelling: "OFF", expected: false },
    ])(
      "reads the YAML 1.1 boolean $spelling, which Hermes' loader reads as $expected, as a boolean",
      ({ spelling, expected }) => {
        const hooks = new HermesagentHooks({
          outputRoot: ".",
          fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      fail_closed: ${spelling}
    - command: audit.sh
      failClosed: ${spelling}
`,
        });

        const rulesyncHooks = hooks.toRulesyncHooks();

        expect(rulesyncHooks.getJson().hooks.preToolUse).toEqual([
          { type: "command", command: "guard.sh", failClosed: expected },
          { type: "command", command: "audit.sh", failClosed: expected },
        ]);
        expect(rulesyncHooks.validate().success).toBe(true);
      },
    );

    it("prefers a YAML 1.1 fail_closed over the other spelling, as it does a boolean", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      fail_closed: no
      failClosed: true
    - command: audit.sh
      fail_closed: "maybe"
      failClosed: yes
`,
      });

      expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh", failClosed: false },
        { type: "command", command: "audit.sh", failClosed: true },
      ]);
    });

    it("reads a null fail-closed flag under either spelling as unset", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: `hooks:
  pre_tool_call:
    - command: guard.sh
      failClosed: null
    - command: audit.sh
      fail_closed: ~
      failClosed: null
    - command: format.sh
      fail_closed: null
      failClosed: true
`,
      });

      const rulesyncHooks = hooks.toRulesyncHooks();

      expect(rulesyncHooks.getJson().hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh" },
        { type: "command", command: "audit.sh" },
        { type: "command", command: "format.sh", failClosed: true },
      ]);
      expect(rulesyncHooks.validate().success).toBe(true);
    });

    it("round-trips async_rewake hooks (#4503)", () => {
      const fileContent = `hooks:
  post_llm_call:
    - command: wait.sh
      async_rewake: true
      timeout: 43200
      max_consecutive_wakes: 5
    - command: camel.sh
      asyncRewake: true
      max_consecutive_wakes: many
    - command: yaml11.sh
      async_rewake: yes
    - command: snake-wins.sh
      async_rewake: false
      asyncRewake: true
      max_consecutive_wakes: 5
    - command: unreadable.sh
      async_rewake: sometimes
      asyncRewake: true
`;
      const imported = new HermesagentHooks({ outputRoot: ".", fileContent }).toRulesyncHooks();

      expect(imported.getJson().hooks.postModelInvocation).toEqual([
        {
          type: "command",
          command: "wait.sh",
          timeout: 43200,
          asyncRewake: true,
          maxConsecutiveWakes: 5,
        },
        { type: "command", command: "camel.sh", asyncRewake: true },
        { type: "command", command: "yaml11.sh", asyncRewake: true },
        { type: "command", command: "snake-wins.sh", asyncRewake: false },
        // Hermes runs a hook with an unreadable flag in the foreground.
        { type: "command", command: "unreadable.sh" },
      ]);
      expect(imported.validate().success).toBe(true);

      const regenerated = HermesagentHooks.fromRulesyncHooks({
        outputRoot: ".",
        rulesyncHooks: imported,
        logger,
      });
      const config = parseSharedConfig({
        format: "yaml",
        fileContent: regenerated.getFileContent(),
      });
      expect(config.hooks).toMatchObject({
        post_llm_call: [
          { command: "wait.sh", timeout: 43200, async_rewake: true, max_consecutive_wakes: 5 },
          { command: "camel.sh", async_rewake: true },
          { command: "yaml11.sh", async_rewake: true },
          { command: "snake-wins.sh", async_rewake: false },
          { command: "unreadable.sh" },
        ],
      });
    });

    it("returns an empty canonical hooks map when no hooks key is present", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: "model: hermes-3\n",
      });

      const json = hooks.toRulesyncHooks().getJson();
      expect(json.hooks).toEqual({});
    });
  });

  describe("isDeletable", () => {
    it("returns false because config.yaml is shared with other Hermes settings", () => {
      const hooks = new HermesagentHooks({
        outputRoot: ".",
        fileContent: "hooks: {}\n",
      });
      expect(hooks.isDeletable()).toBe(false);
    });
  });
});

describe("HermesagentHooks global settable paths", () => {
  // Pinned as literals rather than re-calling getHermesagentGlobalDir(), so the
  // platform branch itself is asserted and not merely restated.
  const expectedGlobalDir =
    process.platform === "win32" ? join("AppData", "Local", "hermes") : ".hermes";

  const originalHermesHome = process.env.HERMES_HOME;

  afterEach(() => {
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = originalHermesHome;
  });

  it("anchors global paths on the platform profile directory when HERMES_HOME is unset", () => {
    delete process.env.HERMES_HOME;

    expect(HermesagentHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: expectedGlobalDir,
      relativeFilePath: "config.yaml",
    });
  });

  it("drops the .hermes prefix when HERMES_HOME names the profile root itself", () => {
    process.env.HERMES_HOME = "/custom-hermes";

    expect(HermesagentHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "config.yaml",
    });
  });
});
