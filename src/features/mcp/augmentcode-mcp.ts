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

/**
 * Convert canonical MCP servers into the shape Auggie reads, for both
 * `.augment/settings.json` and a plugin's `.mcp.json`.
 *
 * Auggie reads a stdio server's `command` as a single string, so the canonical
 * array form (`["npx", "-y", "foo-mcp"]`) is split into `command` (the first
 * element) and `args` (the rest, followed by any `args` already stated).
 *
 * Starting with Auggie 1.3.0, a stdio server is launched directly instead of
 * through a shell: `command` names one executable and each `args` entry is
 * passed as exactly one argument. A string `command` containing whitespace
 * (`"node server.js"`) or an `args` entry holding an option and its value
 * (`"--port 3000"`) keeps working on 1.2.x but fails on 1.3.0+, so each is
 * written as authored with a warning rather than rewritten: rulesync cannot
 * tell a command line from an executable path that contains a space.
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

  if (typeof executable === "string" && /\s/.test(executable.trim())) {
    warnWithFallback(
      logger,
      `${toolName} MCP: the command of ${quotedName} contains whitespace. Auggie 1.3.0+ starts stdio servers directly, so it is read as one executable with that literal name; put the program in "command" and each argument in its own "args" entry, or use "/bin/sh" with "-c" for shell syntax.`,
    );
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
