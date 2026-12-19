import {
  GROKBUILD_HOOKS_DIR_PATH,
  GROKBUILD_HOOKS_FILE_NAME,
} from "../../constants/grokbuild-paths.js";
import {
  CANONICAL_TO_GROKBUILD_EVENT_NAMES,
  GROKBUILD_HOOK_EVENTS,
  GROKBUILD_TO_CANONICAL_EVENT_NAMES,
  type HookType,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Grok Build hook events that have no `matcher` field.
 *
 * Grok's hooks guide enumerates what `matcher` (a regex) tests per event: the
 * tool name on `PreToolUse` / `PostToolUse` / `PostToolUseFailure` /
 * `PermissionDenied`, the notification type on `Notification`, the subagent
 * type on `SubagentStart` / `SubagentStop`, the start source on `SessionStart`,
 * the end reason on `SessionEnd`, the compaction trigger on `PreCompact` /
 * `PostCompact`, and the error type on `StopFailure` (`rate_limit`,
 * `authentication_failed`, …). Only `Stop` and `UserPromptSubmit` ignore a
 * matcher — verbatim: "A matcher on `Stop` or `UserPromptSubmit` is ignored
 * with a warning (those events always fire)."
 *
 * This set used to hold ten events, inferred from Claude Code compatibility
 * rather than read off that table, so matchers Grok honors — `idle_prompt` on
 * `Notification`, `explore` on `SubagentStart`, `rate_limit` on `StopFailure` —
 * were dropped and the hook fired on everything instead.
 *
 * @see https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md
 * @see https://docs.x.ai/build/features/hooks
 */
const GROKBUILD_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set(["stop", "beforeSubmitPrompt"]);

/**
 * Canonical events Grok Build runs a `prompt` handler on. Grok Build 2.0.25's
 * hooks guide: "A prompt hook runs on `PreToolUse`, `PostToolUse`,
 * `PostToolUseFailure`, `UserPromptSubmit`, `Stop`, and `SubagentStop`; on any
 * other event it is a load error."
 */
const GROKBUILD_PROMPT_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "beforeSubmitPrompt",
  "stop",
  "subagentStop",
]);

/**
 * Every other Grok event runs only `command` and `http` handlers, so a prompt
 * hook authored there is skipped on generate with a warning.
 */
const GROKBUILD_EVENT_HOOK_TYPES: Readonly<Partial<Record<string, ReadonlySet<HookType>>>> =
  Object.fromEntries(
    GROKBUILD_HOOK_EVENTS.filter((event) => !GROKBUILD_PROMPT_HOOK_EVENTS.has(event)).map(
      (event) => [event, new Set<HookType>(["command", "http"])],
    ),
  );

/** Grok Build 2.0.25 caps a prompt hook's `prompt` at 16 KiB. */
const GROKBUILD_MAX_PROMPT_BYTES = 16 * 1024;

export const GROKBUILD_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: GROKBUILD_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_GROKBUILD_EVENT_NAMES,
  toolToCanonicalEventNames: GROKBUILD_TO_CANONICAL_EVENT_NAMES,
  // Grok documents plain shell commands with no project-directory variable, so
  // commands are emitted verbatim.
  projectDirVar: "",
  // Grok runs `command` (a script), `http` (POSTs the event to `url`) and,
  // since Grok Build 2.0.25, `prompt` handlers (asks a model whether a
  // condition holds). Declaring exactly these three keeps the other canonical
  // types from leaking through as entries Grok cannot read. A prompt hook is a
  // load error on events outside GROKBUILD_PROMPT_HOOK_EVENTS, so
  // `eventHookTypes` narrows those events to the other two.
  // https://docs.x.ai/build/features/hooks
  supportedHookTypes: new Set(["command", "http", "prompt"]),
  eventHookTypes: GROKBUILD_EVENT_HOOK_TYPES,
  // A prompt handler's optional `model` picks the model slug that answers it.
  emitsPromptModel: true,
  // `env` supplies extra environment variables for the hook process. Upstream
  // it is `HookConfig.env: HashMap<String, String>` ("Extra env vars, merged
  // into HookSpec::extra_env") in `crates/codegen/xai-grok-hooks/src/config.rs`,
  // and it is merged into the spawned command's environment — so it is emitted
  // on `command` hooks only, matching how Qwen Code gates the same field.
  recordPassthroughFields: [{ canonical: "env", tool: "env", commandOnly: true }],
  // Since Grok 1.0.71 a handler with `"failClosed": true` blocks when its run
  // fails (timeout, crash, spawn failure, unreadable reply) instead of failing
  // open. Grok's hooks guide: "Only `PreToolUse` and `UserPromptSubmit`
  // support it; on any other event the field is ignored with a logged
  // warning", so it is emitted on those two events only. Older Grok versions
  // ignore the unknown key. The field sits on the handler and is not limited
  // to `command` handlers.
  booleanPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "failClosed",
      events: new Set(["preToolUse", "beforeSubmitPrompt"]),
    },
  ],
  // Command hooks: the exec form. Since Grok 1.0.63 a present `args` array
  // (`[]` included) makes `command` one program spawned with these arguments
  // and no shell. Grok 1.0.49–1.0.62 skip a handler carrying `args` with a
  // hook load error, which still beats dropping `args` and running a bare
  // `command` with the wrong arguments. An `http` handler ignores `args`, so
  // it is emitted on command hooks only.
  arrayPassthroughFields: [{ canonical: "args", tool: "args", commandOnly: true }],
  // Grok does not evaluate Claude Code's `if` condition: since 1.0.49 it skips
  // a handler that sets `if` (only an enforced hook still runs). Dropping just
  // the field would widen the hook to every call its matcher selects, so a
  // canonical hook with `if` is skipped with a warning on generate. On import,
  // an `if` found in a Grok hook file is kept, so the hook stays conditional
  // for the tools that honour it.
  skippedWhenFields: ["if"],
  stringPassthroughFields: [{ canonical: "if", tool: "if" }],
  noMatcherEvents: GROKBUILD_NO_MATCHER_EVENTS,
};

/**
 * Check the prompt handlers about to be written, and return the hooks to
 * write: skip a prompt handler with a missing or blank `prompt` (a Grok load
 * error), drop an empty `model` (also a load error, while an absent one lets
 * the session's model answer), warn about a `prompt` over Grok's 16 KiB cap,
 * and warn once that prompt hooks need Grok Build 2.0.25 or later (older
 * versions report each one as a hook load error and still run the other
 * hooks), where `failClosed` cannot help.
 */
function checkPromptHandlers({
  grokHooks,
  logger,
}: {
  grokHooks: Record<string, unknown[]>;
  logger?: Logger;
}): Record<string, unknown[]> {
  const promptEvents: string[] = [];
  const result: Record<string, unknown[]> = {};
  for (const [eventName, groups] of Object.entries(grokHooks)) {
    const keptGroups: unknown[] = [];
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        keptGroups.push(group);
        continue;
      }
      const handlers = group.hooks.filter((handler: unknown) =>
        keepPromptHandler({ handler, eventName, logger }),
      );
      if (handlers.some((handler) => isRecord(handler) && handler.type === "prompt")) {
        if (!promptEvents.includes(eventName)) promptEvents.push(eventName);
      }
      if (handlers.length > 0) {
        keptGroups.push({ ...group, hooks: handlers });
      }
    }
    if (keptGroups.length > 0) {
      result[eventName] = keptGroups;
    }
  }
  if (promptEvents.length > 0) {
    logger?.warn(
      `Grok Build prompt hooks (${promptEvents.join(", ")}) need Grok Build 2.0.25 or later and a session whose client answers them: elsewhere Grok reports each one as a hook load error and runs the other hooks, and "failClosed" cannot block anything for a hook that never loaded. Back a security check with a command or http hook as well.`,
    );
  }
  return result;
}

/**
 * Whether a handler should be written, fixing or warning about a prompt
 * handler on the way. Handlers of other types are always kept.
 */
function keepPromptHandler({
  handler,
  eventName,
  logger,
}: {
  handler: unknown;
  eventName: string;
  logger?: Logger;
}): boolean {
  if (!isRecord(handler) || handler.type !== "prompt") return true;
  if (typeof handler.prompt !== "string" || handler.prompt.trim() === "") {
    logger?.warn(
      `Skipping a Grok Build "${eventName}" prompt hook with no prompt: Grok reports a prompt hook without one as a hook load error.`,
    );
    return false;
  }
  if (handler.model === "") {
    delete handler.model;
    logger?.warn(
      `Dropping the empty "model" of a Grok Build "${eventName}" prompt hook: Grok reports an empty model as a hook load error, and without it the session's model answers.`,
    );
  }
  if (Buffer.byteLength(handler.prompt, "utf8") > GROKBUILD_MAX_PROMPT_BYTES) {
    logger?.warn(
      `A Grok Build "${eventName}" prompt hook's prompt is longer than Grok's 16 KiB limit, so Grok will not load it and its "failClosed" cannot block anything. Shorten the prompt.`,
    );
  }
  return true;
}

/**
 * Hooks generator for Grok Build (xAI).
 *
 * Grok Build adopts a Claude-Code-compatible lifecycle hooks model: each event
 * maps to an array of `{ matcher?, hooks: [{ type, command, timeout? }] }`
 * matcher groups (a `prompt` handler carries `prompt` and an optional `model`
 * instead of `command`) under a top-level `hooks` key. rulesync writes all its hooks
 * into a single standalone `rulesync.json` file discovered from
 * `.grok/hooks/*.json` (project) and `~/.grok/hooks/*.json` (global). The file
 * is dedicated to hooks and owned wholesale by rulesync, so it may be deleted
 * as an orphan.
 *
 * @see https://docs.x.ai/build/features/hooks
 */
export class GrokbuildHooks extends ToolHooks {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Grok resolves project vs global scope by the directory it runs in, so both
    // scopes share the same relative layout (`.grok/hooks/rulesync.json`).
    return {
      relativeDirPath: GROKBUILD_HOOKS_DIR_PATH,
      relativeFilePath: GROKBUILD_HOOKS_FILE_NAME,
    };
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<GrokbuildHooks> {
    const paths = GrokbuildHooks.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();
    const grokHooks = checkPromptHandlers({
      grokHooks: canonicalToToolHooks({
        config,
        toolOverrideHooks: config.grokbuild?.hooks,
        converterConfig: GROKBUILD_CONVERTER_CONFIG,
        logger,
      }),
      logger,
    });
    // The standalone rulesync.json is dedicated to hooks, so any existing
    // content is fully replaced; the write happens later in `writeAiFiles`.
    const fileContent = JSON.stringify({ hooks: grokHooks }, null, 2);
    return new GrokbuildHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: unknown = this.parseFileContentOrThrow({
      displayName: "Grok",
      parse: (fileContent) => JSON.parse(fileContent),
    });
    const events = isRecord(parsed) && isRecord(parsed.hooks) ? parsed.hooks : {};
    const hooks = toolHooksToCanonical({
      hooks: events,
      converterConfig: GROKBUILD_CONVERTER_CONFIG,
      logger,
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey: "grokbuild" }),
        null,
        2,
      ),
    });
  }
}
