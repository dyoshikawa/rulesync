import { DSH_HOOKS_ROW_ID } from "../../constants/dsh-paths.js";
import { type HooksConfig } from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { buildBlockReasonSanitizerLines } from "./hook-block-reason.js";
import { sanitizeMatcherRegex } from "./hook-matcher-regex.js";
import { capitalizedMatcherNames } from "./hook-matcher-tool-names.js";
import { buildNodeRunHelperLines, buildToBlockReasonLines } from "./hook-node-runner.js";
import { hookTimingOf } from "./opencode-style-generator.js";

/**
 * DeepSeek Harness's built-in tools mapped to their canonical (Claude Code)
 * names. A matcher is tested against both, and hook commands get the canonical
 * one. Only tools whose input has Claude Code's shape, or whose canonical name
 * leaves no doubt, are listed: `apply_patch` and `str_replace_editor` take other
 * inputs than `Edit`, and `pwsh` has no canonical name in Rulesync.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4/packages/fs/tool-fs/src
 * @see https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4/packages/shell/tool-bash/src
 * @see https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4/packages/web/tool-web/src
 */
const DSH_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
};

/** Events whose `matcher` names a tool. */
const TOOL_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
]);

const SUBAGENT_EVENTS: ReadonlySet<string> = new Set(["subagentStart", "subagentStop"]);

/**
 * The `agent_type` hook commands get. dsh's subagent events carry no kind, so
 * this is Claude Code's default one, as in dsh's own hook bridge.
 */
const SUBAGENT_TYPE = "general-purpose";

/** One entry of the `HOOKS` table in the generated plugin. */
type DshHandler = {
  command: string;
  /** Absent when the hook runs for every subject. */
  matcher?: string;
  /** Seconds before the command is killed. */
  seconds: number;
  /** Only `false` lets a timed-out `preToolUse` command allow the call. */
  failClosed?: boolean;
};

/**
 * The part of the generated plugin that does not depend on the hooks: plain
 * JavaScript on Node.js built-ins only, because a module in the harness home
 * cannot import dsh's own packages. It reads what it needs from the event
 * payloads and, for the session's current directory, from the
 * `workingDirectory` service when the profile has one.
 *
 * - `inject` is deliberately not exported: a plugin whose services are missing
 *   stays pending, which would leave the guards off without a word.
 * - The tool and prompt gates are registered with `prepend`, so no listener
 *   that answers without calling `next()` can keep them from running.
 * - A listener on `agent/created` or `agent/turn-stopping` returns nothing: a
 *   returned value would stop the later listeners.
 */
const DSH_PLUGIN_RUNTIME = String.raw`
const PLAIN_NAME_MATCHER = /^[A-Za-z0-9_]+(?:\|[A-Za-z0-9_]+)*$/;

// Like Claude Code, a matcher made only of names joined by "|" is a list of
// exact names, and anything else is an unanchored regular expression.
function matches(matcher, subjects) {
  if (matcher === undefined) return true;
  if (PLAIN_NAME_MATCHER.test(matcher)) {
    return matcher.split("|").some((entry) => subjects.includes(entry));
  }
  const regex = new RegExp(matcher);
  return subjects.some((subject) => regex.test(subject));
}

function canonicalToolName(toolName) {
  return Object.hasOwn(CANONICAL_TOOL_NAMES, toolName) ? CANONICAL_TOOL_NAMES[toolName] : toolName;
}

// The session's current directory, where dsh resolves relative paths.
function directoryOf(ctx, agent) {
  if (!agent) return process.cwd();
  return ctx.get("workingDirectory")?.get(agent.session) ?? agent.session.header.cwd ?? process.cwd();
}

function isSubagent(agent) {
  return (agent.session.header.delegationDepth ?? 0) > 0;
}

// Claude Code always sends an absolute file_path. A call that runs on another
// host keeps the path as written, since it is not resolved on this machine.
function toolInput(exec, cwd) {
  const input = exec.arguments;
  if (exec.host || !["read", "write", "edit"].includes(exec.name)) return input;
  if (typeof input?.file_path !== "string") return input;
  return { ...input, file_path: resolvePath(cwd, input.file_path) };
}

function textOf(content) {
  return (content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function hookInput(event, sessionId, cwd, fields) {
  return JSON.stringify({ session_id: sessionId ?? "", cwd, hook_event_name: event, ...fields });
}

function toolHookInput(event, exec, cwd, fields) {
  return hookInput(event, exec.agent?.session.header.id, cwd, {
    tool_name: canonicalToolName(exec.name),
    tool_input: toolInput(exec, cwd),
    tool_use_id: exec.callId,
    ...fields,
  });
}

// What a command that exited with 0 asked for on stdout, in Claude Code's JSON
// form. Any other output is plain text, which only some events read as context.
function parseHookOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {}
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { text: contextText(stdout), context: "" };
  }
  const specific = parsed.hookSpecificOutput;
  const context = contextText(specific?.additionalContext);
  if (specific?.permissionDecision !== undefined) {
    return {
      decision: specific.permissionDecision,
      reason: reasonText(specific.permissionDecisionReason),
      context,
    };
  }
  return parsed.decision === "block"
    ? { decision: "deny", reason: reasonText(parsed.reason), context }
    : { context };
}

function reasonText(reason) {
  return typeof reason === "string" ? sanitizeBlockReason(reason) : "";
}

// Capped at Claude Code's 10,000 characters.
function contextText(text) {
  return typeof text === "string" ? text.trim().slice(0, 10000) : "";
}

function userMessage(text) {
  const block = Object.freeze({ type: "text", text });
  return Object.freeze({
    id: randomUUID(),
    role: "user",
    content: Object.freeze([block]),
    source: Object.freeze({ kind: name }),
  });
}

// On stderr rather than ctx.logger, which no shipped dsh profile prints.
function warn(message) {
  console.error("[rulesync-hooks] " + message);
}

export function apply(ctx) {
  // Runs the commands of an event that has already happened. A command that
  // exits with 2 or prints a JSON "block" leaves feedback; any other failure is
  // only reported on stderr.
  const observe = async ({ event, subjects, cwd, input, signal }) => {
    const feedback = [];
    const texts = [];
    const contexts = [];
    for (const hook of HOOKS[event] ?? []) {
      if (!matches(hook.matcher, subjects)) continue;
      try {
        const { stdout } = await run(hook.command, { input, seconds: hook.seconds, cwd, signal });
        const output = parseHookOutput(stdout);
        if (output.decision === "deny") feedback.push(output.reason || "Blocked by a " + event + " hook.");
        if (output.context) contexts.push(output.context);
        if (output.text) texts.push(output.text);
      } catch (error) {
        if (signal?.aborted) break;
        if (error?.code === 2) feedback.push(toBlockReason(error));
        else warn(event + " hook failed: " + toBlockReason(error));
      }
    }
    return { feedback, texts, contexts };
  };

  ctx.effect(() => () => {
    for (const kill of [...runningHookCommands]) kill();
  });

  if (HOOKS.sessionStart) {
    ctx.on("agent/created", async ({ agent, source, signal }) => {
      try {
        if (isSubagent(agent)) return;
        const cwd = directoryOf(ctx, agent);
        const { texts, contexts } = await observe({
          event: "sessionStart",
          subjects: [source],
          cwd,
          input: hookInput("SessionStart", agent.session.header.id, cwd, { source }),
          signal,
        });
        const context = [...texts, ...contexts].join("\n\n");
        if (context) agent.inject(userMessage(context));
      } catch (error) {
        // A listener that throws here would fail the creation of the session.
        warn("sessionStart hook failed: " + toBlockReason(error));
      }
    });
  }

  if (HOOKS.beforeSubmitPrompt) {
    ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
      // A step also takes in messages nobody typed, such as job notices, hook
      // feedback and what another agent sent.
      const prompts = messages.filter((message) => ["user", "im"].includes(message.source?.kind));
      if (prompts.length === 0) return next();
      const cwd = directoryOf(ctx, agent);
      const prompt = prompts.map((message) => textOf(message.content)).join("\n\n");
      const input = hookInput("UserPromptSubmit", agent.session.header.id, cwd, { prompt });
      const contexts = [];
      for (const hook of HOOKS.beforeSubmitPrompt) {
        let output;
        try {
          output = parseHookOutput((await run(hook.command, { input, seconds: hook.seconds, cwd, signal })).stdout);
        } catch (error) {
          if (!signal?.aborted) output = { decision: "deny", reason: toBlockReason(error) };
        }
        // dsh has no reason field for a rejected prompt, so it goes to stderr.
        if (output?.decision === "deny") {
          warn("beforeSubmitPrompt hook rejected the prompt: " + (output.reason || "no reason given"));
        }
        if (!output || output.decision === "deny") return { kind: "reject" };
        contexts.push(...[output.text, output.context].filter(Boolean));
      }
      const decision = await next();
      if (contexts.length === 0 || decision.kind !== "enter") return decision;
      return { ...decision, messages: [...decision.messages, userMessage(contexts.join("\n\n"))] };
    }, { prepend: true });
  }

  if (HOOKS.preToolUse) {
    ctx.on("tools/pre-execute", async (exec, next) => {
      const subjects = [exec.name, canonicalToolName(exec.name)];
      const hooks = HOOKS.preToolUse.filter((hook) => matches(hook.matcher, subjects));
      if (hooks.length === 0) return next();
      const cwd = directoryOf(ctx, exec.agent);
      const input = toolHookInput("PreToolUse", exec, cwd);
      let ask;
      for (const hook of hooks) {
        let output;
        try {
          output = parseHookOutput((await run(hook.command, { input, seconds: hook.seconds, cwd, signal: exec.signal })).stdout);
        } catch (error) {
          if (exec.signal?.aborted) return { kind: "cancel" };
          if (error instanceof HookTimeoutError && hook.failClosed === false) {
            warn("preToolUse hook timed out; the call goes on, as the hook sets failClosed: false");
            continue;
          }
          return { kind: "deny", reason: toBlockReason(error) };
        }
        if (output.decision === "deny") {
          return { kind: "deny", reason: output.reason || "Blocked by a preToolUse hook." };
        }
        if (output.decision === "ask") ask ??= output.reason || "A preToolUse hook asked for confirmation.";
      }
      const decision = await next();
      return ask !== undefined && decision.kind === "allow" ? { kind: "ask", reason: ask } : decision;
    }, { prepend: true });
  }

  if (HOOKS.postToolUse || HOOKS.postToolUseFailure) {
    // A call that was denied or cancelled before it ran also reaches
    // tools/post-execute, as a failed one.
    const dispatched = new WeakSet();
    ctx.on("tools/execute", (exec, next) => {
      dispatched.add(exec);
      return next();
    });
    ctx.on("tools/post-execute", async (exec, result, next) => {
      const event = result.isError ? "postToolUseFailure" : "postToolUse";
      if (!HOOKS[event] || !dispatched.has(exec)) return next();
      const cwd = directoryOf(ctx, exec.agent);
      const { feedback, contexts } = await observe({
        event,
        subjects: [exec.name, canonicalToolName(exec.name)],
        cwd,
        input: result.isError
          ? toolHookInput("PostToolUseFailure", exec, cwd, { error: result.error?.message ?? textOf(result.content) })
          : toolHookInput("PostToolUse", exec, cwd, { tool_response: { content: result.content, value: result.value } }),
        signal: exec.signal,
      });
      const decision = await next();
      // The tool has run, so its result stays and the feedback is added to it.
      const added = [...feedback.map((reason) => event + " hook feedback:\n" + reason), ...contexts];
      if (added.length === 0) return decision;
      return {
        ...decision,
        additionalContexts: [userMessage(added.join("\n\n")), ...(decision.additionalContexts ?? [])],
      };
    });
  }

  if (HOOKS.stop) {
    // The turn each agent was last kept going in: once per turn, so a hook that
    // always blocks cannot loop.
    const continuedTurns = new WeakMap();
    ctx.on("agent/turn-stopping", async ({ agent, turn, signal }) => {
      if (isSubagent(agent)) return;
      const cwd = directoryOf(ctx, agent);
      const active = continuedTurns.get(agent) === turn;
      const { feedback } = await observe({
        event: "stop",
        subjects: [],
        cwd,
        input: hookInput("Stop", agent.session.header.id, cwd, { stop_hook_active: active }),
        signal,
      });
      if (feedback.length === 0 || signal?.aborted) return;
      if (active) {
        warn("stop hook asked to continue again in the same turn; the turn ends");
        return;
      }
      continuedTurns.set(agent, turn);
      agent.steer(userMessage("Stop hook feedback:\n" + feedback.join("\n\n")));
    });
  }

  if (HOOKS.subagentStart || HOOKS.subagentStop) {
    // The child is gone from the registry when subagent/end fires, so its
    // directory is read at the start.
    const directories = new Map();
    const subagentInput = (event, info, cwd, fields) =>
      hookInput(event, info.parentSessionId, cwd, { agent_id: info.id, agent_type: SUBAGENT_TYPE, ...fields });
    ctx.on("subagent/start", async (info) => {
      try {
        const child = ctx.get("agents")?.get(info.id);
        const cwd = directoryOf(ctx, child);
        directories.set(info.runId, cwd);
        const { contexts } = await observe({
          event: "subagentStart",
          subjects: [],
          cwd,
          input: subagentInput("SubagentStart", info, cwd),
        });
        if (contexts.length > 0) child?.inject(userMessage(contexts.join("\n\n")));
      } catch (error) {
        warn("subagentStart hook failed: " + toBlockReason(error));
      }
    });
    ctx.on("subagent/end", async (info) => {
      const cwd = directories.get(info.runId) ?? process.cwd();
      directories.delete(info.runId);
      const { feedback } = await observe({
        event: "subagentStop",
        subjects: [],
        cwd,
        input: subagentInput("SubagentStop", info, cwd, {
          stop_hook_active: false,
          last_assistant_message: textOf(info.lastAssistantMessage),
        }),
      });
      for (const reason of feedback) warn("subagentStop hook feedback (dsh cannot continue the subagent): " + reason);
    });
  }
}
`.trimStart();

/**
 * Warn about a capitalized name in a tool matcher that no dsh tool answers to:
 * dsh's own names are lowercase, so such a hook can never run.
 */
function warnUnknownToolNames({
  event,
  matcher,
  logger,
}: {
  event: string;
  matcher: string;
  logger?: Logger;
}): void {
  const known = new Set(Object.values(DSH_CANONICAL_TOOL_NAMES));
  const unknown = capitalizedMatcherNames(matcher).filter((name) => !known.has(name));
  if (unknown.length === 0) return;
  logger?.warn(
    `DeepSeek Harness tool names are lowercase, and ` +
      `${unknown.map((name) => quoteValueForWarning(name)).join(", ")} in the ` +
      `${quoteValueForWarning(event)} matcher ${quoteValueForWarning(matcher)} has no dsh counterpart ` +
      `known to rulesync, so it will likely never match. Use the tool name dsh reports instead.`,
  );
}

/** The generated `matches` helper, applied to {@link SUBAGENT_TYPE}, which no plain-name matcher is. */
function matchesSubagentType(matcher: string): boolean {
  return !/^[A-Za-z0-9_|]+$/.test(matcher) && new RegExp(matcher).test(SUBAGENT_TYPE);
}

function warnSubagentType({
  event,
  matcher,
  logger,
}: {
  event: string;
  matcher: string;
  logger?: Logger;
}): void {
  logger?.warn(
    `Skipped the ${quoteValueForWarning(event)} hook with the matcher ${quoteValueForWarning(matcher)}: ` +
      `DeepSeek Harness does not tell kinds of subagents apart, and every one is reported as "${SUBAGENT_TYPE}".`,
  );
}

function collectHandlers({
  config,
  supportedEvents,
  matcherEvents,
  logger,
}: {
  config: HooksConfig;
  supportedEvents: readonly string[];
  matcherEvents: readonly string[];
  logger?: Logger;
}): Record<string, DshHandler[]> {
  const configHooks: HooksConfig["hooks"] = { ...config.hooks, ...config.dsh?.hooks };
  const table: Record<string, DshHandler[]> = {};
  for (const event of supportedEvents) {
    const handlers: DshHandler[] = [];
    for (const def of configHooks[event] ?? []) {
      if ((def.type ?? "command") !== "command" || !def.command) continue;
      const { timeout, failClosed } = hookTimingOf(def);
      const handler: DshHandler = { command: def.command, seconds: timeout };
      if (def.matcher && def.matcher !== "*" && matcherEvents.includes(event)) {
        const matcher = sanitizeMatcherRegex(def.matcher);
        if (SUBAGENT_EVENTS.has(event)) {
          // Decided here: every subagent has the one type dsh can report.
          if (!matchesSubagentType(matcher)) {
            warnSubagentType({ event, matcher, logger });
            continue;
          }
        } else {
          handler.matcher = matcher;
          if (TOOL_MATCHER_EVENTS.has(event)) warnUnknownToolNames({ event, matcher, logger });
        }
      }
      if (event === "preToolUse" && failClosed !== undefined) handler.failClosed = failClosed;
      handlers.push(handler);
    }
    if (handlers.length > 0) table[event] = handlers;
  }
  return table;
}

/**
 * Generate the Rulesync-owned Cordis plugin that runs the configured hook
 * commands on DeepSeek Harness's own seams: a table of the hooks followed by a
 * fixed runtime. `hasHandlers` is false when no hook applies, and the module is
 * then one that does nothing.
 */
export function generateDshPluginCode({
  config,
  supportedEvents,
  matcherEvents,
  logger,
}: {
  config: HooksConfig;
  supportedEvents: readonly string[];
  matcherEvents: readonly string[];
  logger?: Logger;
}): { code: string; hasHandlers: boolean } {
  const table = collectHandlers({ config, supportedEvents, matcherEvents, logger });
  const header = "// Generated by rulesync. Do not edit manually.";
  const nameLine = `export const name = ${JSON.stringify(DSH_HOOKS_ROW_ID)};`;
  if (Object.keys(table).length === 0) {
    return {
      code: [header, nameLine, "export function apply() {}", ""].join("\n"),
      hasHandlers: false,
    };
  }
  const code = [
    header,
    'import { spawn } from "node:child_process";',
    'import { randomUUID } from "node:crypto";',
    'import { resolve as resolvePath } from "node:path";',
    "",
    nameLine,
    "",
    `const HOOKS = ${JSON.stringify(table, null, 2)};`,
    "",
    `const CANONICAL_TOOL_NAMES = ${JSON.stringify(DSH_CANONICAL_TOOL_NAMES, null, 2)};`,
    `const SUBAGENT_TYPE = ${JSON.stringify(SUBAGENT_TYPE)};`,
    "",
    ...buildNodeRunHelperLines({ typed: false }),
    "",
    ...buildBlockReasonSanitizerLines({ typed: false }),
    "",
    ...buildToBlockReasonLines({ typed: false }),
    "",
    DSH_PLUGIN_RUNTIME,
  ].join("\n");
  return { code, hasHandlers: true };
}
