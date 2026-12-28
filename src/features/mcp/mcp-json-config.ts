import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isRecord } from "../../utils/type-guards.js";

/**
 * Parse a hand-written MCP config file, wrapping a syntax error in a message
 * that names the tool (`label`) and the file. The root is not checked: this is
 * the historical behavior of the writers that read their file with a bare
 * `JSON.parse`, and the return type matches what they assumed of it. Prefer
 * {@link parseMcpJsonObjectOrThrow}, which also refuses a non-object root. A
 * leading byte order mark is skipped whatever `parse` is given.
 */
export function parseMcpJsonOrThrow({
  fileContent,
  relativePath,
  label,
  parse = JSON.parse,
}: {
  fileContent: string;
  relativePath: string;
  label: string;
  parse?: (content: string) => unknown;
}): Record<string, unknown> {
  try {
    return parse(blankBom(fileContent)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Failed to parse ${label} MCP config at ${relativePath}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Parse a hand-written MCP config file whose root must be a JSON object,
 * failing closed on malformed content or a non-object root (`null`, an array,
 * a scalar) rather than spreading whatever came back into the regenerated
 * file. `parse` is the tool's dialect (`JSON.parse`, `parseJsonc`, ...);
 * `label` names the tool in the error message.
 */
export function parseMcpJsonObjectOrThrow({
  fileContent,
  relativePath,
  label,
  parse,
}: {
  fileContent: string;
  relativePath: string;
  label: string;
  parse: (content: string) => unknown;
}): Record<string, unknown> {
  const parsed: unknown = parseMcpJsonOrThrow({ fileContent, relativePath, label, parse });
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Failed to parse ${label} MCP config at ${relativePath}: expected a JSON object at the root`,
    );
  }
  return parsed;
}

/**
 * Read a server map written in rulesync's own spelling (Claude Code's
 * `.mcp.json` shape: `type`, `command`, `args`, `env`, `url`, `headers`, ...)
 * back into the canonical shape. Entries pass through with only
 * prototype-pollution keys dropped; a value that is not a server map yields no
 * servers, and an entry that is not an object is skipped.
 */
export function convertFromPassThroughMcpServers(mcpServers: unknown): McpServers {
  if (!isMcpServers(mcpServers)) {
    return {};
  }
  const result: McpServers = {};
  for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(serverName) || !isRecord(serverConfig)) continue;
    result[serverName] = omitPrototypePollutionKeys(serverConfig);
  }
  return result;
}

const COMMAND_ADVICE = "Write `command` as a string, or as a non-empty list of strings.";

/**
 * Why an array `command` cannot be split into a string `command` and `args`,
 * with what to change in the source, or `undefined` when it can.
 */
function describeCommandSplitBlocker(
  server: Record<string, unknown>,
): { reason: string; advice: string } | undefined {
  const parts: unknown[] = Array.isArray(server.command) ? server.command : [];
  if (parts.length === 0) return { reason: "its `command` list is empty", advice: COMMAND_ADVICE };
  if (!parts.every((part) => typeof part === "string")) {
    return {
      reason: "its `command` list holds a value that is not a string",
      advice: COMMAND_ADVICE,
    };
  }
  if (parts[0] === "") {
    return { reason: "its `command` list starts with an empty string", advice: COMMAND_ADVICE };
  }
  if (server.args !== undefined && !Array.isArray(server.args)) {
    return {
      reason:
        "its `args` is not a list, so the arguments in its `command` list cannot be joined to it",
      advice: "Write `args` as a list of strings, or remove it.",
    };
  }
  return undefined;
}

/**
 * Write the canonical array `command` (`["npx", "-y", "server"]`) as the
 * string `command` plus `args` that Claude Code's `.mcp.json` format has.
 * Claude Code types `command` as a string and skips a server whose `command`
 * is an array (`command: expected string, received array`), as do the other
 * tools that read the same file (bb's schema is `command: z.string().min(1)`).
 *
 * The first member becomes `command`; the rest go in front of any existing
 * `args`, which keep their order. `args` takes the place the server already
 * gives it, or follows `command` when the server has none. A server whose
 * `command` is a string or absent is returned as it is.
 *
 * An array that cannot be split (it is empty, holds a non-string, starts with
 * an empty string, or stands beside an `args` that is not a list to join the
 * arguments to) is written as authored, with a warning when a
 * `logger` is given: the file is shared between tools, which each read an
 * entry on their own terms, and an entry left out would say nothing about why.
 *
 * @see https://code.claude.com/docs/en/mcp
 */
export function splitArrayCommandsInMcpServers({
  mcpServers,
  toolName,
  relativePath,
  logger,
}: {
  mcpServers: McpServers;
  /** The tool named in the warning as the one that will not run the server. */
  toolName: string;
  relativePath: string;
  logger?: Logger;
}): McpServers {
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, server]) => {
      if (!isRecord(server) || !Array.isArray(server.command)) return [serverName, server];
      const blocker = describeCommandSplitBlocker(server);
      if (blocker !== undefined) {
        logger?.warn(
          `${toolName} MCP: server ${quoteValueForWarning(serverName)} in ${relativePath} is written as authored, ` +
            `but ${blocker.reason}, and ${toolName} reads \`command\` as a single non-empty string. ` +
            blocker.advice,
        );
        return [serverName, server];
      }
      const [command, ...inlineArgs] = server.command;
      const args = [...inlineArgs, ...(server.args ?? [])];
      const split: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(server)) {
        // An own `__proto__` key would replace the prototype of `split`.
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        if (key === "command") {
          split.command = command;
          if (server.args === undefined && args.length > 0) split.args = args;
        } else if (key === "args") {
          if (server.args !== undefined) split.args = args;
        } else {
          split[key] = value;
        }
      }
      return [serverName, split];
    }),
  );
}
