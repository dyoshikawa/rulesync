import { buildBlockReasonSanitizerLines, buildStripTextLines } from "./hook-block-reason.js";
import { buildNodeRunHelperLines, buildToBlockReasonLines } from "./hook-node-runner.js";

/** The script generated `hooks.json` commands run through, next to `hooks.json`. */
export const ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME = "rulesync-antigravity-hook.mjs";

/** The deny reply a `PreToolUse` command prints when the adapter itself cannot run. */
export const ANTIGRAVITY_HOOK_DENY_FILE_NAME = "rulesync-antigravity-hook-deny.json";

/** Tells a generated adapter from a user's own file of the same name. */
const ADAPTER_MARKER = "rulesync-owned: antigravity-hooks";

/** Starts the deny reply, and tells its generated file from a user's. */
const NOT_RUN_REASON = "Rulesync hook adapter did not run";

const DENY_REASON = `${NOT_RUN_REASON}. Check that Antigravity finds Node.js on its PATH and run rulesync generate again.`;

export const ANTIGRAVITY_HOOK_DENY_FILE_CONTENT = `${JSON.stringify({
  decision: "deny",
  reason: DENY_REASON,
})}\n`;

/** Whether an existing file at a generated path was written by Rulesync. */
export function isGeneratedAntigravityHookFile(fileContent: string): boolean {
  return fileContent.includes(ADAPTER_MARKER) || fileContent.includes(NOT_RUN_REASON);
}

/** Antigravity's documented default `timeout`, in seconds. */
const DEFAULT_TIMEOUT_SECONDS = 30;

/** Just under the longest delay `setTimeout` can wait (2,147,483 seconds). */
const MAX_TIMEOUT_SECONDS = 2_147_000;

/**
 * Seconds Antigravity waits beyond the hook's own timeout. Antigravity lets
 * the call through when its timeout passes, so the adapter has to notice a
 * command that takes too long, and answer, before Antigravity gives up on it.
 */
const TIMEOUT_MARGIN_SECONDS = 5;

/**
 * Run when the adapter cannot start or crashes: Antigravity ignores a hook that
 * exits non-zero, so the command line itself has to print the deny. `sh` reads
 * the file with `cat`, or prints the same decision when the file is gone too;
 * `cmd.exe` has neither `cat` nor `printf` and reads the file with `type`. The
 * line holds no double quote, since how Antigravity hands one to `cmd.exe` is
 * not documented (`\042` is `printf`'s octal escape for it).
 */
const DENY_FALLBACK =
  ` || cat ./${ANTIGRAVITY_HOOK_DENY_FILE_NAME}` +
  ` || printf '{\\042decision\\042:\\042deny\\042,\\042reason\\042:\\042${NOT_RUN_REASON}\\042}'` +
  ` || type ${ANTIGRAVITY_HOOK_DENY_FILE_NAME}`;

export type AdaptedHook = {
  command: string;
  /** Present for a command to spawn as an executable, without a shell. */
  args?: string[];
  /** Seconds; Antigravity's default when unset. */
  timeout?: number;
  failClosed?: boolean;
};

/**
 * Spell a command as one word no shell gives a meaning to: letters, digits and
 * `_./:-` stay readable, every other UTF-8 byte becomes `+XX`. Quoting is not
 * an option, since the line runs in `sh` on macOS and Linux and in `cmd.exe` on
 * Windows, which quote differently. A lone `+` is the empty word.
 */
function encodeWord(word: string): string {
  if (word === "") return "+";
  return Array.from(Buffer.from(word, "utf8"), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_./:-]/.test(char)
      ? char
      : `+${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

function decodeWord(encoded: string): string {
  return encoded === "+" ? "" : decodeURIComponent(encoded.replaceAll("+", "%"));
}

/**
 * The `command` and `timeout` to write into `hooks.json` for a shared hook.
 * `projectScope` marks a `hooks.json` in `<project>/.agents/`, whose commands
 * run from the project root (see the adapter's `workingDirectory`).
 */
export function wrapAntigravityHook({
  hook,
  toolEvent,
  projectScope,
}: {
  hook: AdaptedHook;
  toolEvent: string;
  projectScope: boolean;
}): { command: string; timeout: number } {
  const timeout =
    hook.timeout !== undefined && hook.timeout > 0 && Number.isFinite(hook.timeout)
      ? hook.timeout
      : undefined;
  const failClosed = typeof hook.failClosed === "boolean" ? hook.failClosed : undefined;
  const fallback = toolEvent === "PreToolUse" && failClosed !== false ? DENY_FALLBACK : "";
  const command = [
    "node",
    `./${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME}`,
    toolEvent,
    projectScope ? "project" : "-",
    timeout ?? "-",
    failClosed ?? "-",
    hook.args === undefined ? "shell" : "exec",
    ...[hook.command, ...(hook.args ?? [])].map(encodeWord),
  ].join(" ");
  return {
    command: `${command}${fallback}`,
    timeout:
      Math.ceil(Math.min(timeout ?? DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS)) +
      TIMEOUT_MARGIN_SECONDS,
  };
}

const WRAPPED_COMMAND_PATTERN = new RegExp(
  `^node \\./${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME.replaceAll(".", "\\.")} ` +
    `[A-Za-z]+ (?:project|-) (-|[0-9.e+-]+) (-|true|false) (shell|exec)` +
    `((?: (?:\\+|(?:[A-Za-z0-9_./:-]|\\+[0-9A-F]{2})+)(?= |$))+?)` +
    `(?: \\|\\| cat \\./${ANTIGRAVITY_HOOK_DENY_FILE_NAME.replaceAll(".", "\\.")} .*)?$`,
);

/** The hook a {@link wrapAntigravityHook} command was made from, or nothing for any other command. */
export function unwrapAntigravityHook(command: string): AdaptedHook | undefined {
  const match = WRAPPED_COMMAND_PATTERN.exec(command);
  if (match === null) return undefined;
  const [, timeoutText = "-", failClosedText = "-", form, encoded = ""] = match;
  const timeout = Number(timeoutText);
  let words: string[];
  try {
    words = encoded.slice(1).split(" ").map(decodeWord);
  } catch {
    // Not UTF-8, so not a command Rulesync encoded.
    return undefined;
  }
  const [original = "", ...args] = words;
  if (form === "shell" && args.length > 0) return undefined;
  return {
    command: original,
    ...(form === "exec" && { args }),
    ...(timeoutText !== "-" && Number.isFinite(timeout) && { timeout }),
    ...(failClosedText !== "-" && { failClosed: failClosedText === "true" }),
  };
}

/**
 * Whether a command names a path through the parent directory (`cd .. && x`,
 * `node ../scripts/x.mjs`). Before commands went through the adapter, that was
 * the way to reach the project root from `.agents/`, so such a command keeps
 * running there. The adapter carries the same expression.
 */
const PARENT_PATH_PATTERN = /(?:^|[\s"'=;&|(])\.\.(?:[\\/"'\s;&|)]|$)/;

export function climbsToParentDirectory({ command, args = [] }: AdaptedHook): boolean {
  return [command, ...args].some((word) => PARENT_PATH_PATTERN.test(word));
}

/**
 * The adapter script. Antigravity hands a hook its own payload and reads its
 * own reply format, and it ignores both a non-zero exit and Claude Code's
 * `hookSpecificOutput`, so a guard written for Claude Code would let every call
 * through. The script gives the command Claude Code's payload and translates
 * the answer.
 *
 * Antigravity's own fields stay in the payload, and an answer in Antigravity's
 * format is passed on, so a shared hook that was written for Antigravity keeps
 * working.
 *
 * As in the Pi, OpenCode and DeepSeek Harness adapters, a `preToolUse` command
 * that fails for any reason (exit code, timeout, too much output) denies the
 * call; `failClosed: false` limits that to exit code 2 and an explicit deny.
 *
 * @see https://antigravity.google/docs/hooks
 * @see https://code.claude.com/docs/en/hooks
 */
export function generateAntigravityHookAdapter({
  toolNames,
}: {
  /** Antigravity's tool names mapped to Claude Code's. */
  toolNames: Readonly<Record<string, string>>;
}): string {
  return [
    "// Generated by rulesync: edit .rulesync/hooks.jsonc and regenerate.",
    `// ${ADAPTER_MARKER}`,
    "//",
    "// Runs a hook command written for Claude Code from Antigravity's hooks.json:",
    "// node <this file> <event> <scope> <timeout> <failClosed> <shell|exec> <encoded command> [args]",
    'import { spawn } from "node:child_process";',
    'import { realpathSync } from "node:fs";',
    'import { homedir } from "node:os";',
    'import { basename, dirname, isAbsolute, join, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "",
    `const TOOL_NAMES = ${JSON.stringify(toolNames)};`,
    "",
    ...buildNodeRunHelperLines({ typed: false, execForm: true }),
    "",
    ...buildBlockReasonSanitizerLines({ typed: false }),
    "",
    ...buildToBlockReasonLines({ typed: false }),
    "",
    ...buildStripTextLines(),
    "",
    ADAPTER_BODY,
  ].join("\n");
}

const ADAPTER_BODY = `
const [event, scope, timeoutText, failClosed, form, ...encodedWords] = process.argv.slice(2);
const seconds = timeoutText === "-" ? ${DEFAULT_TIMEOUT_SECONDS} : Math.min(Number(timeoutText), ${MAX_TIMEOUT_SECONDS});

let answered = false;

// Antigravity reads an answer only from a hook that exits with 0.
function answer(output) {
  if (answered) return;
  answered = true;
  for (const kill of [...runningHookCommands]) kill();
  process.stdout.write(JSON.stringify(output) + "\\n", () => process.exit(0));
}

// The hook gave no verdict: only a preToolUse hook then stops anything.
function fail(reason) {
  console.error("[rulesync] " + event + " hook failed: " + reason);
  answer(event === "PreToolUse" && failClosed !== "false" ? { decision: "deny", reason } : {});
}

process.on("uncaughtException", (error) => fail(toBlockReason(error)));
process.on("unhandledRejection", (error) => fail(toBlockReason(error)));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => fail("Hook command was cancelled."));
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// The fields a guard reads in each Claude Code tool's input, with Antigravity's
// argument for each: the current name, then the one the retired tools take.
const TOOL_FIELDS = {
  Bash: { command: ["CommandLine"] },
  Read: { file_path: ["Path", "AbsolutePath"] },
  Write: { file_path: ["Path", "TargetFile"], content: ["Content", "CodeContent"] },
  Edit: {
    file_path: ["Path", "TargetFile"],
    old_string: ["Target", "TargetContent"],
    new_string: ["Replacement", "ReplacementContent"],
  },
};
const RETIRED_TOOLS = ["view_file", "write_to_file", "replace_file_content"];

// Claude Code sends an absolute path. Only a URL other than file:// is kept as
// written, unless it climbs with \`..\`, which only a path can mean.
function absolutePath(value, cwd) {
  if (/^file:\\/\\//i.test(value)) {
    try {
      return fileURLToPath(value);
    } catch {}
  }
  if (/^~(?:[\\\\/]|$)/.test(value)) return join(homedir(), value.slice(1));
  if (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(value) && !/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)/.test(value)) return value;
  return resolve(cwd, value);
}

// Claude Code's name and input of a tool call. Antigravity's own arguments stay
// in the input; the fields a guard reads are written last, so an argument the
// model added under such a name cannot hide the real one. \`fields\` maps each of
// them back to the argument it came from.
function claudeToolCall(toolCall, cwd) {
  const name = toolCall?.name;
  if (typeof name !== "string") throw new Error("Antigravity sent no tool name.");
  const args = isObject(toolCall.args) ? toolCall.args : {};
  if (name === "call_mcp_tool" && typeof args.ServerName === "string" && typeof args.ToolName === "string") {
    return { name: "mcp__" + args.ServerName + "__" + args.ToolName, input: args.Arguments ?? {}, args, isMcp: true };
  }
  const claudeName = Object.hasOwn(TOOL_NAMES, name) ? TOOL_NAMES[name] : name;
  if (!Object.hasOwn(TOOL_FIELDS, claudeName)) return { name: claudeName, input: args, args };

  const input = { ...args };
  const fields = {};
  for (const [field, names] of Object.entries(TOOL_FIELDS[claudeName])) {
    const candidates = RETIRED_TOOLS.includes(name) ? [...names].reverse() : names;
    const key = candidates.find((candidate) => typeof args[candidate] === "string");
    const chunks = claudeName === "Edit" && field !== "file_path" ? (args.ReplacementChunks ?? []) : [];
    const chunkTexts = Array.isArray(chunks) ? chunks.map((chunk) => chunk?.[names[1]]) : [undefined];
    // Several replacements in one call: the guard sees the text of them all.
    const texts = [args[key], ...chunkTexts].filter((text) => typeof text === "string");
    // A value the model supplied under Claude Code's name must not stand in.
    delete input[field];
    if (texts.length > 0) input[field] = field === "file_path" ? absolutePath(texts[0], cwd) : texts.join("\\n");
    if (key !== undefined && chunkTexts.length === 0) fields[field] = key;
    if (texts.length === 0 || chunkTexts.some((text) => typeof text !== "string")) {
      const problem = "Antigravity's " + name + " call has no " + candidates[0] + " argument to check.";
      if (event === "PreToolUse" && failClosed !== "false") throw new Error(problem);
      // The call goes on without a verdict, so the command at least sees the rest.
      console.error("[rulesync] " + problem + " The hook gets the other arguments.");
    }
  }
  if (claudeName === "Bash") {
    delete input.dangerouslyDisableSandbox;
    if (args.BypassSandbox === true) input.dangerouslyDisableSandbox = true;
  }
  return { name: claudeName, input, args, fields };
}

function isSame(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Claude Code's \`updatedInput\`, which replaces the whole input, as Antigravity's
// \`overwrite\`, which is merged into the arguments; nothing when a change has no
// counterpart there.
function overwriteOf(updated, { name, input, args, fields, isMcp }) {
  if (!isObject(updated)) return undefined;
  if (isMcp) return isSame(updated, input) ? {} : { Arguments: updated };
  if (!fields && Object.keys(input).some((key) => !Object.hasOwn(updated, key))) return undefined;

  const overwrite = {};
  const translated = new Set(fields ? [...Object.keys(TOOL_FIELDS[name]), "dangerouslyDisableSandbox"] : []);
  for (const [key, value] of Object.entries(updated)) {
    if (translated.has(key) || isSame(value, input[key])) continue;
    if (fields && !Object.hasOwn(args, key)) return undefined;
    overwrite[key] = value;
  }
  for (const field of fields ? Object.keys(TOOL_FIELDS[name]) : []) {
    if (updated[field] === input[field]) continue;
    if (typeof updated[field] !== "string") return undefined;
    if (fields[field] === undefined) return undefined;
    overwrite[fields[field]] = updated[field];
  }
  if (name === "Bash") {
    const bypasses = updated.dangerouslyDisableSandbox === true;
    if (bypasses !== (args.BypassSandbox === true)) overwrite.BypassSandbox = bypasses;
  } else if (fields && updated.dangerouslyDisableSandbox !== undefined) {
    return undefined;
  }
  return overwrite;
}

// The tool call as the command sees it, kept for translating its answer.
let call;

function claudePayload(payload, cwd) {
  const input = {
    ...payload,
    session_id: payload.conversationId,
    transcript_path: payload.transcriptPath,
    cwd,
    hook_event_name: event,
  };
  if (event === "PreToolUse" || event === "PostToolUse") {
    call = claudeToolCall(payload.toolCall, cwd);
    Object.assign(input, { tool_name: call.name, tool_input: call.input, tool_use_id: payload.toolCall.id });
  }
  if (event === "PostToolUse") input.tool_response = payload.result;
  if (event === "Stop") input.stop_hook_active = payload.continuationActive === true;
  return input;
}

function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

// For a project's hooks.json, the workspace whose .agents/ this is (it may be a
// link to a directory elsewhere), or else the directory above.
function projectDirectory(payload) {
  const here = process.cwd();
  const workspaces = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths.filter((path) => typeof path === "string" && isAbsolute(path))
    : [];
  if (scope !== "project") return payload.cwd || workspaces[0] || here;
  const real = realPath(here);
  const linked = workspaces.find((path) => real !== undefined && realPath(join(path, ".agents")) === real);
  return linked ?? dirname(here);
}

// The project root for a project's hooks.json, which is where every other tool
// runs a shared hook; a global or plugin hook stays in the directory of its
// hooks.json. So does a command that climbs out of .agents/ by itself.
function workingDirectory(words, projectDir) {
  const climbs = words.some((word) => ${PARENT_PATH_PATTERN.toString()}.test(word));
  return scope === "project" && !climbs ? projectDir : process.cwd();
}

function parseOutput(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function reasonText(reason) {
  return typeof reason === "string" ? sanitizeBlockReason(reason) : "";
}

// Capped at Claude Code's 10,000 characters.
function contextText(text) {
  return typeof text === "string" ? dropTrailingLoneSurrogate(stripText(text).slice(0, 10000)) : "";
}

function pick(output, keys) {
  return Object.fromEntries(keys.filter((key) => output[key] !== undefined).map((key) => [key, output[key]]));
}

function preToolUseAnswer(output) {
  if (!output) return {};
  const specific = isObject(output.hookSpecificOutput) ? output.hookSpecificOutput : {};
  const reason = reasonText(specific.permissionDecisionReason) || reasonText(output.reason);
  const denies = ["deny", "block"];
  if (denies.includes(specific.permissionDecision) || denies.includes(output.decision)) {
    return { decision: "deny", reason: reason || "Blocked by a preToolUse hook." };
  }
  if (output.continue === false) {
    return { decision: "deny", reason: reasonText(output.stopReason) || "Stopped by a preToolUse hook." };
  }
  let overwrite = {};
  if (specific.updatedInput !== undefined && specific.permissionDecision !== "defer") {
    overwrite = overwriteOf(specific.updatedInput, call);
    if (overwrite === undefined) {
      return {
        decision: "force_ask",
        reason: "A preToolUse hook changed this call in a way Antigravity cannot apply. Allow it unchanged?",
      };
    }
  }
  const change = Object.keys(overwrite).length > 0 ? { overwrite } : {};
  // Antigravity's own "ask" is skipped for what "Always Allow" covers.
  if (specific.permissionDecision === "ask") {
    return { decision: "force_ask", reason: reason || "A preToolUse hook asked for confirmation.", ...change };
  }
  // A restriction in Antigravity's own format holds beside a Claude Code reply.
  const restricts = ["force_ask", "ask", "deny_unless_prior_grant"].includes(output.decision);
  if (change.overwrite || (restricts && specific.permissionDecision !== undefined)) {
    return { ...(restricts && pick(output, ["decision", "reason"])), ...change };
  }
  // Claude Code's "allow" grants nothing here: Antigravity's own checks go on.
  if (specific.permissionDecision !== undefined || output.decision === "approve") return {};
  return pick(output, ["decision", "reason", "overwrite", "permissionOverrides"]);
}

function postToolUseAnswer(output, blockReason, payload) {
  const added = [];
  const feedback = blockReason || (output?.decision === "block" ? reasonText(output.reason) : "");
  if (feedback) added.push("PostToolUse hook feedback:\\n" + feedback);
  const context = contextText(output?.hookSpecificOutput?.additionalContext);
  if (context) added.push(context);
  const specific = output?.hookSpecificOutput;
  const updated = specific?.updatedToolOutput ?? specific?.updatedMCPToolOutput ?? output?.overwriteResult;
  // Antigravity's result is text, so another shape is written out as JSON.
  const overwritten = updated === undefined || typeof updated === "string" ? updated : JSON.stringify(updated);
  if (added.length === 0) return overwritten === undefined ? {} : { overwriteResult: overwritten };
  const result = overwritten ?? (payload.result || payload.error || "");
  return { overwriteResult: [result, ...added].filter(Boolean).join("\\n\\n") };
}

function sessionStartAnswer(output, stdout) {
  if (Array.isArray(output?.injectSteps)) return pick(output, ["injectSteps"]);
  const context = contextText(output ? output.hookSpecificOutput?.additionalContext : stdout);
  return context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {};
}

function stopAnswer(output, blockReason, payload) {
  if (output?.decision === "continue") return pick(output, ["decision", "reason"]);
  if (output?.continue === false) return {};
  const reason =
    blockReason || (output?.decision === "block" ? reasonText(output.reason) || "Blocked by a stop hook." : "");
  if (!reason) return {};
  // Claude Code runs Stop hooks when the agent is done, not after an error or
  // when the user interrupts it, and a hook that always blocks must not loop.
  if (payload.continuationActive === true || (payload.terminationReason ?? "NO_TOOL_CALL") !== "NO_TOOL_CALL") {
    console.error("[rulesync] Stop hook asked to continue, but the agent stops: " + reason);
    return {};
  }
  return { decision: "continue", reason: "Stop hook feedback:\\n" + reason };
}

async function main() {
  const payload = JSON.parse(await readStdin());
  if (!isObject(payload)) throw new Error("Antigravity sent no hook payload.");
  const projectDir = projectDirectory(payload);
  const input = JSON.stringify(claudePayload(payload, payload.cwd || projectDir));
  let words = encodedWords.map((word) => (word === "+" ? "" : decodeURIComponent(word.replaceAll("+", "%"))));
  const cwd = workingDirectory(words, projectDir);
  if (form === "exec") {
    // Without a shell, Claude Code fills in this placeholder itself.
    words = words.map((word) => word.replaceAll("\${CLAUDE_PROJECT_DIR}", () => projectDir));
    if (basename(words[0]) !== words[0]) words[0] = resolve(cwd, words[0]);
  }
  const [command, ...args] = words;

  let stdout = "";
  let blockReason = "";
  try {
    ({ stdout } = await run(command, {
      input,
      seconds,
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
      args: form === "exec" ? args : undefined,
    }));
  } catch (error) {
    if (error?.code !== 2) return fail(toBlockReason(error));
    blockReason = toBlockReason(error);
  }
  const output = blockReason ? undefined : parseOutput(stdout);
  switch (event) {
    case "PreToolUse":
      return answer(blockReason ? { decision: "deny", reason: blockReason } : preToolUseAnswer(output));
    case "PostToolUse":
      return answer(postToolUseAnswer(output, blockReason, payload));
    case "SessionStart":
      return answer(blockReason ? {} : sessionStartAnswer(output, stdout));
    case "Stop":
      return answer(stopAnswer(output, blockReason, payload));
    default:
      return answer({});
  }
}

// Also covers a payload that never ends.
setTimeout(() => fail("Hook timed out."), (seconds + 2) * 1000).unref();
main().catch((error) => fail(toBlockReason(error)));
`.trimStart();
