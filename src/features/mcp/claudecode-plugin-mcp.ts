import { posix, win32 } from "node:path";

import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  CODE_OPTIONS,
  PACKAGE_RUNNERS,
  RUN_SUBCOMMANDS,
  SCRIPT_RUNNER_PATTERN,
  SHELL_CODE_OPTION,
  SHELL_NAME_PATTERN,
  VALUE_OPTIONS,
  optionsFor,
} from "../hooks/hook-command-paths.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import type {
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
} from "./tool-mcp.js";

/**
 * A plugin MCP file's parameters, with the logger `fromFile` was given for
 * the warnings `toRulesyncMcp` gives on import.
 */
export type PluginMcpParams = ToolMcpParams & { importLogger?: Logger };

/**
 * The placeholder Claude Code substitutes with the installed plugin's own
 * directory in an MCP server's `command`, `args` and `env`.
 * @see https://code.claude.com/docs/en/plugins-reference
 */
const PLUGIN_ROOT_PLACEHOLDER = "${CLAUDE_PLUGIN_ROOT}";

// The spellings of the plugin root that import turns back into `./`: the
// braced placeholder Claude Code documents, and the shell-variable forms a
// hand-written file may use instead.
const PLUGIN_ROOT_PREFIX =
  /^(?:\$\{CLAUDE_PLUGIN_ROOT\}|"\$CLAUDE_PLUGIN_ROOT"|\$CLAUDE_PLUGIN_ROOT)\//;

/**
 * Whether a relative path stays inside the plugin once its `..` segments are
 * resolved. `../x`, `./../x` and `servers/../../x` name a file outside the
 * plugin, so generate leaves them as written rather than anchoring them to a
 * placeholder they would climb out of.
 */
export function staysInsidePlugin(path: string): boolean {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  return normalized !== ".." && !normalized.startsWith("../");
}

/**
 * Whether a server `command` names a file inside the plugin rather than an
 * executable found on `PATH`. The command is spawned without a shell, so a
 * name with a slash is a path, and one without (`npx`, `node`, `uvx`) is a
 * `PATH` lookup. An absolute path, a home path, one whose `..` segments leave
 * the plugin (`../x`, `./../x`, `servers/../../x`), and one that already
 * starts with a variable are left as written.
 */
export function isPluginRelativeCommand(command: string): boolean {
  return (
    /[\\/]/.test(command) &&
    !command.startsWith("$") &&
    !command.startsWith("%") &&
    !command.startsWith("~") &&
    staysInsidePlugin(command) &&
    !posix.isAbsolute(command) &&
    !win32.isAbsolute(command)
  );
}

function anchorToPluginRoot({ path, placeholder }: { path: string; placeholder: string }): string {
  return `${placeholder}/${path.replace(/^\.[\\/]/, "")}`;
}

/** The runner name of a command word: its basename without a `.exe` suffix. */
function runnerName(command: string): string {
  return (command.split(/[\\/]/).pop() ?? command).replace(/\.exe$/i, "");
}

type Expecting = "subcommand" | "command" | "script" | "none";

/** What follows a command word, as plugin hook commands read it. */
function afterCommandWord(name: string): Expecting {
  if (Object.hasOwn(RUN_SUBCOMMANDS, name)) return "subcommand";
  if (PACKAGE_RUNNERS.has(name)) return "command";
  return SCRIPT_RUNNER_PATTERN.test(name) ? "script" : "none";
}

/**
 * The positions in `args` that name a file the server runs, read with the
 * rules plugin hook commands follow (`hook-command-paths.ts`): the script of a
 * script runner (`node ./dist/server.js`), the command after a run subcommand
 * or package runner (`uv run ./server.py`, `npx tsx ./x.ts`), and the value of
 * an option that loads a file (`node -r ./register.js`). Only a position whose
 * value `isPath` accepts is returned. Everything else is data the server reads
 * relative to the consumer's project (`server-filesystem ./docs`), and the
 * scan stops at an option that runs inline code or standard input
 * (`node -e`, `python3 -m`, `sh -c`, `bash -s`).
 */
function fileArgumentIndices({
  command,
  args,
  isPath,
}: {
  command: string;
  args: readonly unknown[];
  isPath: (value: string) => boolean;
}): Set<number> {
  const indices = new Set<number>();
  let owner = runnerName(command);
  let expecting = afterCommandWord(owner);
  for (let index = 0; index < args.length && expecting !== "none"; index++) {
    const arg = args[index];
    if (typeof arg !== "string") break;
    if (arg.startsWith("-") && arg !== "-") {
      const isCode =
        optionsFor({ table: CODE_OPTIONS, name: owner })?.has(arg) ||
        (SHELL_NAME_PATTERN.test(owner) && SHELL_CODE_OPTION.test(arg));
      if (isCode) break;
      if (optionsFor({ table: VALUE_OPTIONS, name: owner })?.has(arg)) {
        const value = args[index + 1];
        if (typeof value === "string" && isPath(value)) indices.add(index + 1);
        index++;
      }
      continue;
    }
    if (expecting === "subcommand") {
      if (RUN_SUBCOMMANDS[owner]?.has(arg)) {
        expecting = "command";
        continue;
      }
      // `bun ./x.ts`: a runner that also takes a script directly.
      if (!SCRIPT_RUNNER_PATTERN.test(owner)) break;
      expecting = "script";
    }
    if (isPath(arg)) indices.add(index);
    if (expecting === "script") break;
    // A command word: the runner it names decides what follows.
    owner = runnerName(arg);
    expecting = afterCommandWord(owner);
  }
  return indices;
}

function isDotRelative(value: string): boolean {
  return /^\.[\\/]/.test(value);
}

/** Turn a plugin-root path back into its `./` form, or return it unchanged. */
function relativizeFromPluginRoot({ value, prefix }: { value: string; prefix: RegExp }): string {
  return prefix.test(value) ? value.replace(prefix, "./") : value;
}

/** The command and arguments of a stdio server, with inline array arguments split out. */
function splitCommand(server: Record<string, unknown>): {
  command: string | undefined;
  args: unknown[];
} {
  if (Array.isArray(server.command)) {
    // The canonical form allows the arguments inline after the command.
    const [first, ...rest] = server.command as unknown[];
    return {
      command: typeof first === "string" ? first : undefined,
      args: [...rest, ...(Array.isArray(server.args) ? server.args : [])],
    };
  }
  return {
    command: typeof server.command === "string" ? server.command : undefined,
    args: Array.isArray(server.args) ? server.args : [],
  };
}

/**
 * Rewrite a server's command and the argument positions that name a file it
 * runs (see `fileArgumentIndices`), leaving every other argument as written.
 * Generate and import share this, so a position generate never anchors is
 * never relativized on import either, and a hand-written
 * `${CLAUDE_PLUGIN_ROOT}/…` data argument keeps its meaning.
 */
function rewriteServer({
  server,
  rewriteCommand,
  isPath,
  rewritePath,
}: {
  server: Record<string, unknown>;
  rewriteCommand: (command: string) => string;
  isPath: (value: string) => boolean;
  rewritePath: (value: string) => string;
}): Record<string, unknown> {
  const { command, args } = splitCommand(server);
  if (command === undefined) return server;
  const indices = fileArgumentIndices({ command, args, isPath });
  const rewriteArgs = (values: unknown[], offset: number): unknown[] =>
    values.map((value, index) =>
      indices.has(index + offset) && typeof value === "string" ? rewritePath(value) : value,
    );
  const next: Record<string, unknown> = { ...server };
  if (Array.isArray(server.command)) {
    const inlineArgs = server.command.slice(1);
    next.command = [rewriteCommand(command), ...rewriteArgs(inlineArgs, 0)];
    if (Array.isArray(server.args)) next.args = rewriteArgs(server.args, inlineArgs.length);
  } else {
    next.command = rewriteCommand(command);
    if (Array.isArray(server.args)) next.args = rewriteArgs(server.args, 0);
  }
  return next;
}

/**
 * Anchor a server's plugin-relative command and the files its runner executes
 * to `placeholder`, the plugin-root placeholder the tool substitutes (Claude
 * Code's by default). `shouldAnchorCommand` narrows which commands are
 * rewritten, for a tool that reads `command` differently, and
 * `shouldAnchorPath` which `./` file arguments are (by default those whose
 * `..` segments stay inside the plugin).
 */
export function anchorPluginServer({
  server,
  placeholder = PLUGIN_ROOT_PLACEHOLDER,
  shouldAnchorCommand = isPluginRelativeCommand,
  shouldAnchorPath = staysInsidePlugin,
}: {
  server: Record<string, unknown>;
  placeholder?: string;
  shouldAnchorCommand?: (command: string) => boolean;
  shouldAnchorPath?: (path: string) => boolean;
}): Record<string, unknown> {
  return rewriteServer({
    server,
    rewriteCommand: (command) =>
      shouldAnchorCommand(command) ? anchorToPluginRoot({ path: command, placeholder }) : command,
    isPath: (value) => isDotRelative(value) && shouldAnchorPath(value),
    rewritePath: (path) => anchorToPluginRoot({ path, placeholder }),
  });
}

/**
 * Turn the plugin-root forms generate writes back into `./`. `prefix` matches
 * the spellings of the plugin root, up to and including the separator after
 * it (Claude Code's by default). `shouldRelativize` can keep a value as
 * written: it is asked with the `./` form the value would become and whether
 * the value is the server's `command`. By default a value whose `..` segments
 * lead out of the plugin root keeps its spelling: relativized, it would become
 * a `./../` path that other targets resolve outside the project. This is the
 * reverse of generate, which anchors only paths that stay inside the plugin.
 */
export function relativizePluginServer({
  server,
  prefix = PLUGIN_ROOT_PREFIX,
  shouldRelativize = ({ relativized }) => staysInsidePlugin(relativized),
}: {
  server: Record<string, unknown>;
  prefix?: RegExp;
  shouldRelativize?: (params: { relativized: string; isCommand: boolean }) => boolean;
}): Record<string, unknown> {
  const relativize = (value: string): string => relativizeFromPluginRoot({ value, prefix });
  const isRelativized = ({ value, isCommand }: { value: string; isCommand: boolean }): boolean =>
    prefix.test(value) && shouldRelativize({ relativized: relativize(value), isCommand });
  return rewriteServer({
    server,
    rewriteCommand: (value) =>
      isRelativized({ value, isCommand: true }) ? relativize(value) : value,
    isPath: (value) => isRelativized({ value, isCommand: false }),
    rewritePath: relativize,
  });
}

/**
 * Whether a value is a relative path whose `..` segments lead out of the
 * plugin (`../x`, `./../x`, `servers/../../x`): a path with a separator that
 * is neither absolute nor a home path and does not start with a variable.
 */
function leavesPlugin(path: string): boolean {
  return (
    /[\\/]/.test(path) &&
    !path.startsWith("$") &&
    !path.startsWith("%") &&
    !path.startsWith("~") &&
    !posix.isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    !staysInsidePlugin(path)
  );
}

/**
 * Whether an argument written in the shape generate anchors (`./…`, or `../…`
 * for one level up) leads out of the plugin. A bare relative argument such as
 * `dist/server.js` is never anchored, so it is not reported either.
 */
function isDotRelativeLeavingPlugin(value: string): boolean {
  return /^\.\.?[\\/]/.test(value) && !staysInsidePlugin(value);
}

/**
 * Warn, once per server, when a stdio server's `command` or a file its runner
 * executes (the positions `anchorPluginServer` anchors) is a relative path that
 * leads out of the plugin. Generate leaves such a path as written, so it is
 * not anchored to `placeholder` and the tool resolves it against the
 * consumer's working directory, not the plugin. Arguments are checked only in
 * the `./` / `../` shape generate anchors, and a server that sets its own
 * string `cwd` is skipped. `shouldCheckCommand` narrows
 * which commands are checked, for a tool that does not start every `command`
 * as one executable. Only the server name is printed: not the path, a url or
 * an `env` value.
 */
export function warnPluginPathsLeavingRoot({
  mcpServers,
  toolName,
  placeholder = PLUGIN_ROOT_PLACEHOLDER,
  shouldCheckCommand = () => true,
  logger,
}: {
  mcpServers: unknown;
  toolName: string;
  placeholder?: string;
  shouldCheckCommand?: (command: string) => boolean;
  logger?: Logger;
}): void {
  if (logger === undefined || !isPlainObject(mcpServers)) return;
  for (const [name, server] of Object.entries(mcpServers)) {
    // A server with its own `cwd` resolves relative paths against it, which
    // may well be inside the plugin.
    if (!isPlainObject(server) || typeof server.cwd === "string") continue;
    const { command, args } = splitCommand(server);
    if (command === undefined) continue;
    const parts = [
      ...(shouldCheckCommand(command) && leavesPlugin(command) ? ["its `command`"] : []),
      ...(fileArgumentIndices({ command, args, isPath: isDotRelativeLeavingPlugin }).size > 0
        ? ["a file its runner executes"]
        : []),
    ];
    if (parts.length === 0) continue;
    const verbs =
      parts.length === 1
        ? { subject: "is a path that leads", rest: "it is not anchored", resolves: "resolves" }
        : { subject: "are paths that lead", rest: "they are not anchored", resolves: "resolve" };
    logger.warn(
      `${toolName} MCP server ${quoteForLog(name)}: ${parts.join(" and ")} ${verbs.subject} out of the plugin ` +
        `through "..", so ${verbs.rest} to ${placeholder} and ${verbs.resolves} against the user's working directory, ` +
        `not the plugin. Keep the file inside the plugin, or write an absolute path.`,
    );
  }
}

// The spellings of the plugin root anywhere in a value: the braced
// placeholder and the shell-variable form a hand-written file may copy from a
// hook command.
const PLUGIN_ROOT_ANYWHERE = /\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/;

/**
 * Warn, once per server, when an imported server still holds a plugin-root
 * spelling (`pattern`) anywhere in its `command`, arguments, `cwd` or `env`
 * values after `relativizePluginServer`: a path whose `..` segments lead out
 * of the plugin (`${CLAUDE_PLUGIN_ROOT}/../x`), a data argument or option
 * value written with the placeholder (`--config=${CLAUDE_PLUGIN_ROOT}/x`), or
 * a `cwd` or `env` value, which import leaves as written. The canonical
 * source then carries a placeholder only the plugin target substitutes, and
 * every other target (such as the root `.mcp.json` of `claudecode`) receives
 * it unexpanded. Only the server name is printed.
 */
export function warnPluginRootKeptOnImport({
  mcpServers,
  toolName,
  pattern = PLUGIN_ROOT_ANYWHERE,
  placeholder = PLUGIN_ROOT_PLACEHOLDER,
  logger,
}: {
  mcpServers: unknown;
  toolName: string;
  pattern?: RegExp;
  placeholder?: string;
  logger?: Logger;
}): void {
  if (logger === undefined || !isPlainObject(mcpServers)) return;
  for (const [name, server] of Object.entries(mcpServers)) {
    if (!isPlainObject(server)) continue;
    const { command, args } = splitCommand(server);
    const values = [
      command,
      ...args,
      server.cwd,
      ...(isPlainObject(server.env) ? Object.values(server.env) : []),
    ];
    if (!values.some((value) => typeof value === "string" && pattern.test(value))) continue;
    logger.warn(
      `Import from ${toolName}: MCP server ${quoteForLog(name)} keeps a plugin-root placeholder such as ${placeholder} ` +
        `in its \`command\`, arguments, \`cwd\` or \`env\` (a path that leads out of the plugin through "..", ` +
        `or a value that is not a file the server runs), which only the ${toolName} target substitutes, ` +
        `so other targets generated from the imported source receive it unexpanded. ` +
        `Write a path inside the plugin, or an absolute path, if other targets should run this server.`,
    );
  }
}

/** Apply a per-server transform to every server entry that is an object. */
export function mapPluginServers({
  mcpServers,
  transform,
}: {
  mcpServers: unknown;
  transform: (server: Record<string, unknown>) => Record<string, unknown>;
}): unknown {
  if (mcpServers === null || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return mcpServers;
  }
  return Object.fromEntries(
    Object.entries(mcpServers).map(([name, server]) =>
      server === null || typeof server !== "object" || Array.isArray(server)
        ? [name, server]
        : [name, transform(server as Record<string, unknown>)],
    ),
  );
}

/**
 * MCP servers bundled in a Claude Code plugin (`.mcp.json` at the plugin
 * root).
 *
 * The plugin loader reads `command` as a string, like the root `.mcp.json`:
 * `claude plugin validate` (Claude Code 2.1.347) reports an array `command` as
 * `expected string, received array. The plugin loader drops this server at
 * load.` So an array `command` is split into `command` and `args` the way
 * `ClaudecodeMcp` splits it, before the paths below are anchored.
 *
 * Claude Code loads a plugin's `.mcp.json` with the consumer's project as the
 * working directory, so a relative `command` such as `./servers/db-server`
 * would be looked up in the consumer's repository, where the bundled binary
 * does not exist. Generate therefore rewrites a relative `command`, and the
 * `./` script a script runner executes (`node ./dist/server.js`,
 * `uv run ./server.py`), to `${CLAUDE_PLUGIN_ROOT}/…`, which Claude Code
 * substitutes with the installed plugin's directory. Other `./` arguments are
 * data the server reads relative to the consumer's project
 * (`server-filesystem ./docs`), so they are left as written, the same rule
 * plugin hook commands follow. Bare executables (`npx`, `node`), absolute paths,
 * paths whose `..` segments lead out of the plugin (`../x`, `./../x`,
 * `servers/../../x`) and values that already start with a variable pass
 * through. `env` values and
 * the remote transports' `url` / `headers` are left as written, because
 * rulesync cannot tell a path from an opaque string there. Import turns the
 * plugin-root forms in `command` and `args` back into `./`, including the
 * shell-variable spellings a hand-written file may have copied from a hook
 * command (which Claude Code does not substitute in MCP config). A value
 * whose `..` segments lead out of the plugin root keeps its spelling, as in
 * `augmentcode-plugin`.
 *
 * @see https://code.claude.com/docs/en/plugins-reference
 * @see https://code.claude.com/docs/en/mcp#plugin-provided-mcp-servers
 */
export class ClaudecodePluginMcp extends ClaudecodeMcp {
  protected static override readonly toolDisplayName: string = "Claude Code plugin";

  static override async fromRulesyncMcp(
    params: ToolMcpFromRulesyncMcpParams,
  ): Promise<ClaudecodePluginMcp> {
    const base = await super.fromRulesyncMcp(params);
    const json = base.getJson();
    warnPluginPathsLeavingRoot({
      mcpServers: json.mcpServers,
      toolName: "Claude Code plugin",
      logger: params.logger,
    });
    const mcpServers = mapPluginServers({
      mcpServers: json.mcpServers,
      transform: (server) => anchorPluginServer({ server }),
    });
    return new ClaudecodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: base.getRelativeDirPath(),
      relativeFilePath: base.getRelativeFilePath(),
      fileContent: JSON.stringify({ ...json, mcpServers }, null, 2),
      validate: params.validate ?? true,
      global: params.global ?? false,
    });
  }

  /** The logger `fromFile` was given, for the warnings `toRulesyncMcp` gives. */
  private readonly importLogger?: Logger;

  constructor({ importLogger, ...params }: PluginMcpParams) {
    super(params);
    this.importLogger = importLogger;
  }

  static override async fromFile(params: ToolMcpFromFileParams): Promise<ClaudecodePluginMcp> {
    const base = await super.fromFile(params);
    return new ClaudecodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: base.getRelativeDirPath(),
      relativeFilePath: base.getRelativeFilePath(),
      fileContent: base.getFileContent(),
      validate: params.validate ?? true,
      global: params.global ?? false,
      importLogger: params.logger,
    });
  }

  override toRulesyncMcp(): RulesyncMcp {
    const mcpServers = mapPluginServers({
      mcpServers: this.getJson().mcpServers ?? {},
      transform: (server) => relativizePluginServer({ server }),
    });
    warnPluginRootKeptOnImport({
      mcpServers,
      toolName: "Claude Code plugin",
      logger: this.importLogger,
    });
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static override forDeletion(params: ToolMcpForDeletionParams): ClaudecodePluginMcp {
    return new ClaudecodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: params.relativeDirPath,
      relativeFilePath: params.relativeFilePath,
      fileContent: "{}",
      validate: false,
      global: params.global ?? false,
    });
  }
}
