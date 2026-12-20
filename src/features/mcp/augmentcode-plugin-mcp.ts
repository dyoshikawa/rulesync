import { isMcpServers } from "../../types/mcp.js";
import type { Logger } from "../../utils/logger.js";
import { isAugmentcodeSingleExecutable, toAugmentcodeMcpServers } from "./augmentcode-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import {
  anchorPluginServer,
  isPluginRelativeCommand,
  mapPluginServers,
  type PluginMcpParams,
  relativizePluginServer,
  staysInsidePlugin,
  warnPluginPathsLeavingRoot,
  warnPluginRootKeptOnImport,
} from "./claudecode-plugin-mcp.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import type {
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
} from "./tool-mcp.js";

/**
 * The placeholder generate writes for the installed plugin's own directory.
 * Auggie's plugin loader replaces it, and the two aliases below, wherever it
 * appears in a `.mcp.json` server's `command`, `args`, `env` values and `cwd`
 * before the server is started (`@augmentcode/auggie` 1.2.3 and
 * 1.3.0-prerelease, the plugin `.mcp.json` loader in `auggie-v2.mjs`). Only the
 * braced spelling is replaced. `AUGMENT_PLUGIN_ROOT` is the name Auggie's
 * plugin documentation lists first and the one plugin hooks are anchored to.
 * @see https://docs.augmentcode.com/cli/plugins
 */
const PLUGIN_ROOT_PLACEHOLDER = "${AUGMENT_PLUGIN_ROOT}";

// The spellings of the plugin root that import turns back into `./`: the
// placeholder generate writes and the two aliases Auggie replaces the same way.
const PLUGIN_ROOT_PREFIX = /^\$\{(?:AUGMENT|AUGGIE|CLAUDE)_PLUGIN_ROOT\}\//;

// The same braced spellings anywhere in a value, for the import warning about
// a placeholder the canonical source keeps.
const PLUGIN_ROOT_ANYWHERE = /\$\{(?:AUGMENT|AUGGIE|CLAUDE)_PLUGIN_ROOT\}/;

/**
 * Whether generate anchors this `command`: a path inside the plugin that
 * Auggie 1.3.0+ starts as one executable. Import asks the same question of the
 * `./` form before relativizing, so the two stay each other's reverse.
 */
function isAnchoredCommand(command: string): boolean {
  return isPluginRelativeCommand(command) && isAugmentcodeSingleExecutable(command);
}

/**
 * MCP servers bundled in an Auggie plugin (`.mcp.json` at the plugin root,
 * Claude-style `mcpServers`).
 *
 * The file shape is Claude Code's, but Auggie's loader reads a stdio server's
 * `command` as one string and, from 1.3.0 on, launches it directly, so the
 * servers go through the same conversion as `.augment/settings.json`
 * (`toAugmentcodeMcpServers`): an array `command` is split into `command` and
 * `args`, and a command line or combined argument that 1.3.0 cannot start is
 * warned about.
 *
 * Auggie starts a plugin's stdio server in the workspace root unless the
 * server sets `cwd`, so a relative `command` such as `./servers/db-server`
 * would be looked up in the consumer's repository, where the bundled binary
 * does not exist. Generate therefore anchors a relative `command`, and the
 * `./` script a script runner executes (`node ./dist/server.js`,
 * `uv run ./server.py`), to `${AUGMENT_PLUGIN_ROOT}/…`, by the rules
 * `claudecode-plugin` follows (see `ClaudecodePluginMcp`): other `./`
 * arguments are data the server reads relative to the consumer's project and
 * stay as written, as do bare executables, absolute paths, values that already
 * start with a variable (`${workspaceFolder}/…`, which Auggie expands, points
 * at a file in the consumer's repository), and `env`, `cwd`, `url` and
 * `headers`. Two more kinds of value are left as written: a `command` Auggie
 * 1.3.0+ would not start as one executable (a command line such as
 * `node ./server.js`, already warned about), since prefixing it would rename
 * the program, and a path whose `..` segments lead out of the plugin
 * (`./../x`, `servers/../../x`).
 *
 * Import turns the three braced plugin-root spellings back into `./` at the
 * same positions, under the same conditions: a `command` whose `./` form
 * generate would not anchor again keeps its spelling (a command line such as
 * `${AUGMENT_PLUGIN_ROOT}/bin/server --verbose`, which Auggie 1.2.x runs
 * through a shell), and so does any value whose `..` segments lead out of
 * the plugin root, which would otherwise become a path other targets resolve
 * outside the project.
 *
 * On Auggie 1.2.x, where a stdio server is started through `/bin/sh -c` or
 * `cmd.exe /c` by default, the substituted plugin root reaches the shell
 * unquoted, so a plugin root or path holding a space does not start unless the
 * server sets `"useShellInterpolation": false`.
 *
 * @see https://docs.augmentcode.com/cli/plugins
 * @see https://docs.augmentcode.com/cli/integrations
 */
export class AugmentcodePluginMcp extends ClaudecodeMcp {
  protected static override readonly splitsArrayCommand = false;

  static override async fromRulesyncMcp(
    params: ToolMcpFromRulesyncMcpParams,
  ): Promise<AugmentcodePluginMcp> {
    const base = await super.fromRulesyncMcp(params);
    const json = base.getJson();
    const mcpServers = isMcpServers(json.mcpServers)
      ? toAugmentcodeMcpServers({
          mcpServers: json.mcpServers,
          logger: params.logger,
          toolName: "AugmentCode plugin",
        })
      : json.mcpServers;
    warnPluginPathsLeavingRoot({
      mcpServers,
      toolName: "AugmentCode plugin",
      placeholder: PLUGIN_ROOT_PLACEHOLDER,
      // A command line is already warned about, and is not anchored either way.
      shouldCheckCommand: isAugmentcodeSingleExecutable,
      logger: params.logger,
    });
    const anchored = mapPluginServers({
      mcpServers,
      transform: (server) =>
        anchorPluginServer({
          server,
          placeholder: PLUGIN_ROOT_PLACEHOLDER,
          shouldAnchorCommand: isAnchoredCommand,
        }),
    });
    return new AugmentcodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: base.getRelativeDirPath(),
      relativeFilePath: base.getRelativeFilePath(),
      fileContent: JSON.stringify({ ...json, mcpServers: anchored }, null, 2),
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

  static override async fromFile(params: ToolMcpFromFileParams): Promise<AugmentcodePluginMcp> {
    const base = await super.fromFile(params);
    return new AugmentcodePluginMcp({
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
      transform: (server) =>
        relativizePluginServer({
          server,
          prefix: PLUGIN_ROOT_PREFIX,
          shouldRelativize: ({ relativized, isCommand }) =>
            staysInsidePlugin(relativized) && (!isCommand || isAnchoredCommand(relativized)),
        }),
    });
    warnPluginRootKeptOnImport({
      mcpServers,
      toolName: "AugmentCode plugin",
      pattern: PLUGIN_ROOT_ANYWHERE,
      placeholder: PLUGIN_ROOT_PLACEHOLDER,
      logger: this.importLogger,
    });
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static override forDeletion(params: ToolMcpForDeletionParams): AugmentcodePluginMcp {
    return new AugmentcodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: params.relativeDirPath,
      relativeFilePath: params.relativeFilePath,
      fileContent: "{}",
      validate: false,
      global: params.global ?? false,
    });
  }
}
