import { join } from "node:path";

import {
  AUGMENTCODE_DIR,
  AUGMENTCODE_SETTINGS_FILE_NAME,
} from "../../constants/augmentcode-paths.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import {
  parseAugmentcodeSettingsDocument,
  readAugmentcodeSettingsWithLocalOverlay,
} from "../../utils/augmentcode-settings.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { isRemoteMcpServer } from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

function parseAugmentcodeSettings(
  fileContent: string,
  relativeDirPath: string,
  relativeFilePath: string,
): Record<string, unknown> {
  return parseAugmentcodeSettingsDocument({
    fileContent,
    configPath: join(relativeDirPath, relativeFilePath),
  });
}

// An `args` entry that is an option followed by whitespace and more text
// (`--port 3000`, `-p 3000`) is almost certainly two arguments written as one.
// An option whose value is attached with `=` (`--name=a b`) is one argument.
const COMBINED_OPTION_ARGUMENT = /^--?[^\s=-][^\s=]*\s+\S/;

// The start of a path written from a root: `/`, `\\server`, `~/`, `./`,
// `../`, a drive (`C:\`, `C:/`), or a `${VAR}` Auggie expands in `command`.
const PATH_START = /^(?:[/\\]|~[/\\]|\.{1,2}[/\\]|[A-Za-z]:[/\\]|\$\{[^}]+\}[/\\])/;

// Programs that are run with arguments rather than being an MCP server
// themselves: interpreters, package runners, container engines and the like.
const KNOWN_LAUNCHERS: ReadonlySet<string> = new Set([
  "node",
  "nodejs",
  "python",
  "python3",
  "uv",
  "uvx",
  "npx",
  "npm",
  "pnpm",
  "bun",
  "bunx",
  "deno",
  "docker",
  "podman",
  "env",
  "sh",
  "bash",
  "zsh",
  "java",
  "ruby",
  "php",
  "curl",
  "go",
  "cargo",
  "dotnet",
  "tsx",
  "ts-node",
  "yarn",
  "pipx", // cspell:disable-line -- the Python application runner
  "perl",
  "pwsh",
]);

/**
 * Whether a `command` holding whitespace reads as one executable path with
 * spaces in its directories (`/opt/My Tools (beta)/mcp-server`,
 * `C:\Program Files\nodejs\node.exe`), which Auggie 1.3.0+ starts as is,
 * rather than as a program followed by arguments. It is a command line when
 * the value does not start from a root; when its first word names a known
 * launcher (`/usr/bin/node dist/index.js`, `C:\tools\node.exe dist\index.js`,
 * `/usr/local/bin/docker run mcp/fetch`), ignoring case, a `.exe` / `.cmd`
 * suffix and a trailing version (`python3.12`, `node22`); a directory named
 * like a launcher right before the first space
 * (`/Applications/Python 3.12/bin/python3`) is caught too, so it is warned
 * about; when its first word ends in `.exe`, `.cmd` or `.bat` and more words
 * follow; when a later word starts like an option or another path, or holds
 * `://`; or when the file name after the last separator holds whitespace
 * (`/usr/bin/node server.js`). An unknown program followed by arguments that
 * are relative paths (`/opt/tools/my-server config/settings.json`) still reads
 * as a path with spaces, so it is not warned about.
 */
function isExecutablePathWithSpaces(command: string): boolean {
  if (!PATH_START.test(command)) return false;
  const [firstWord = "", ...laterWords] = command.split(/\s+/);
  const firstFileName = firstWord.split(/[/\\]/).pop() ?? "";
  const programName = firstFileName.toLowerCase().replace(/\.(?:exe|cmd)$/, "");
  if (KNOWN_LAUNCHERS.has(programName) || KNOWN_LAUNCHERS.has(programName.replace(/[\d.]+$/, ""))) {
    return false;
  }
  if (/\.(?:exe|cmd|bat)$/i.test(firstWord) && laterWords.length > 0) return false;
  if (
    laterWords.some((word) => word.startsWith("-") || word.includes("://") || PATH_START.test(word))
  ) {
    return false;
  }
  const lastSeparator = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
  return !/\s/.test(command.slice(lastSeparator + 1));
}

/**
 * Why Auggie 1.3.0+ cannot start a stdio server whose executable (a string
 * `command`, or the first element of an array one) is `executable`: one
 * sentence per problem, none when it can. 1.3.0 hands the value to the
 * operating system as the program name, without a shell to split or trim it,
 * so a value with leading whitespace that is also a command line gets both.
 */
function describeExecutableProblems(executable: string | undefined): string[] {
  if (executable === undefined || executable.trim() === "") {
    return [
      'is empty, so Auggie reports the server as invalid and does not start it; set "command" to the program to run.',
    ];
  }
  const problems: string[] = [];
  const trimmed = executable.trim();
  if (executable !== trimmed) {
    problems.push(
      "has leading or trailing whitespace. Auggie 1.3.0+ starts stdio servers directly, so the whitespace becomes part of the executable name; remove it.",
    );
  }
  if (/\s/.test(trimmed) && !isExecutablePathWithSpaces(trimmed)) {
    problems.push(
      'looks like a command line rather than one executable. Auggie 1.3.0+ starts stdio servers directly, so it is read as one executable with that literal name; put the program in "command" and each argument in its own "args" entry, or use "/bin/sh" with "-c" for shell syntax.',
    );
  }
  return problems;
}

/**
 * Whether Auggie 1.3.0+ starts `command` as the one executable it names, rather
 * than reading it as a command line or rejecting it.
 */
export function isAugmentcodeSingleExecutable(command: string): boolean {
  return describeExecutableProblems(command).length === 0;
}

/**
 * Convert canonical MCP servers into the shape Auggie reads, for both
 * `.augment/settings.json` and a plugin's `.mcp.json`.
 *
 * Auggie reads a stdio server's `command` as a single string, so the canonical
 * array form (`["npx", "-y", "foo-mcp"]`) is split into `command` (the first
 * element) and `args` (the rest, followed by any `args` already stated).
 *
 * Starting with Auggie 1.3.0, a stdio server is launched directly instead of
 * through a shell, from `.augment/settings.json` and a plugin's `.mcp.json`
 * alike: `command` names one executable and each `args` entry is passed as
 * exactly one argument. A `command` that reads as a command line
 * (`"node server.js"`) or has leading or trailing whitespace, and an `args`
 * entry holding an option and its value (`"--port 3000"`), keep working on
 * 1.2.x but fail on 1.3.0+, so each is written as authored with a warning
 * rather than rewritten. An executable path with spaces in its directories
 * (`/opt/My Tools/mcp-server`) is what 1.3.0 starts without quoting, so it is
 * not warned about (see `isExecutablePathWithSpaces` for how the two are told
 * apart, and the case it misses). An empty `command` (`""`, or `[]`, which
 * leaves no `command` to write) is warned about too, since Auggie rejects the
 * server.
 * `useShellInterpolation` is not emitted, since Auggie discourages it and plans
 * to deprecate it.
 *
 * @see https://docs.augmentcode.com/cli/integrations
 */
export function toAugmentcodeMcpServers({
  mcpServers,
  logger,
  toolName = "AugmentCode",
}: {
  mcpServers: McpServers;
  logger?: Logger;
  toolName?: string;
}): McpServers {
  const converted: McpServers = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    const next =
      isRemoteMcpServer(server) || server.command === undefined
        ? server
        : toAugmentcodeStdioServer({ name, server, logger, toolName });
    // Defined rather than assigned, so a server named `__proto__` stays a key.
    Object.defineProperty(converted, name, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return converted;
}

function toAugmentcodeStdioServer({
  name,
  server,
  logger,
  toolName,
}: {
  name: string;
  server: McpServers[string];
  logger?: Logger;
  toolName: string;
}): McpServers[string] {
  const { command, args } = server;
  const commandParts: string[] = Array.isArray(command)
    ? command
    : command === undefined
      ? []
      : [command];
  const [executable, ...inlineArgs] = commandParts;
  const mergedArgs = [...inlineArgs, ...(args ?? [])];
  const quotedName = quoteValueForWarning(name);

  for (const problem of describeExecutableProblems(executable)) {
    warnWithFallback(logger, `${toolName} MCP: the command of ${quotedName} ${problem}`);
  }
  const combined = mergedArgs.filter((arg) => COMBINED_OPTION_ARGUMENT.test(arg));
  if (combined.length > 0) {
    warnWithFallback(
      logger,
      `${toolName} MCP: ${quotedName} has args entries that look like several arguments (${combined
        .map((arg) => quoteValueForWarning(arg))
        .join(
          ", ",
        )}). Auggie 1.3.0+ passes each "args" entry as exactly one argument; split them into separate entries.`,
    );
  }

  if (!Array.isArray(command)) {
    return server;
  }
  // Spread first so every key keeps its position in the written file.
  const next: McpServers[string] = { ...server };
  if (executable === undefined) {
    delete next.command;
  } else {
    next.command = executable;
  }
  if (mergedArgs.length > 0) {
    next.args = mergedArgs;
  }
  return next;
}

/**
 * AugmentCode (Auggie CLI) MCP servers.
 *
 * MCP servers are persisted in the shared settings file `.augment/settings.json`
 * at either scope: the committed workspace file for team-shared servers (project)
 * or `~/.augment/settings.json` (global). That same file also holds `hooks` and
 * `toolPermissions`, so generation merges the `mcpServers` block into the
 * existing settings instead of overwriting it, and the file is never deleted. On
 * project-scope import the gitignored `.augment/settings.local.json` overrides
 * file is overlaid on top (the same layering the hooks/permissions adapters use).
 *
 * @see https://docs.augmentcode.com/cli/config
 */
export class AugmentcodeMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    if (this.fileContent !== undefined) {
      this.json = parseAugmentcodeSettings(
        this.fileContent,
        this.relativeDirPath,
        this.relativeFilePath,
      );
    } else {
      this.json = {};
    }
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    // settings.json is shared with the hooks and permissions features, so it
    // must never be removed wholesale; clearing MCP happens via an in-place
    // merge instead.
    return false;
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolMcpSettablePaths {
    return {
      relativeDirPath: AUGMENTCODE_DIR,
      relativeFilePath: AUGMENTCODE_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<AugmentcodeMcp> {
    const paths = this.getSettablePaths({ global });
    // On project-scope import, overlay the gitignored
    // `.augment/settings.local.json` ON TOP of `settings.json` so machine-local
    // MCP overrides are picked up. The overrides file is project-only (there is
    // no global `~/.augment/settings.local.json`), so it is skipped in global
    // mode.
    const fileContent = await readAugmentcodeSettingsWithLocalOverlay({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      baseFileName: paths.relativeFilePath,
      baseFallbackContent: "{}",
      includeLocalOverlay: !global,
      logger,
    });
    const json = parseAugmentcodeSettings(
      fileContent,
      paths.relativeDirPath,
      paths.relativeFilePath,
    );
    const newJson = { ...json, mcpServers: json.mcpServers ?? {} };

    return new AugmentcodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(newJson, null, 2),
      validate,
      global,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<AugmentcodeMcp> {
    const paths = this.getSettablePaths({ global });

    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    const mcpServers = toAugmentcodeMcpServers({
      mcpServers: rulesyncMcp.getMcpServers(),
      logger,
    });

    return new AugmentcodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent,
        // With no server left the key is retracted rather than left as an
        // empty `mcpServers` object in the shared settings file.
        patch: { mcpServers: Object.keys(mcpServers).length > 0 ? mcpServers : undefined },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers = isMcpServers(this.json.mcpServers) ? this.json.mcpServers : {};
    // Do not spread the full settings JSON: tool-specific keys (hooks,
    // toolPermissions, etc.) must not leak into rulesync mcp.json.
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): AugmentcodeMcp {
    // The shared settings file is never deleted (isDeletable() === false), but
    // forDeletion must still return a well-formed instance.
    return new AugmentcodeMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify({ mcpServers: {} }, null, 2),
      validate: false,
      global,
    });
  }
}
