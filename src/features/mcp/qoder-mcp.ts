import { join } from "node:path";

import {
  QODER_DIR,
  QODER_PROJECT_MCP_FILE_NAME,
  QODER_SETTINGS_FILE_NAME,
} from "../../constants/qoder-paths.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  convertFromPassThroughMcpServers,
  parseMcpJsonObjectOrThrow,
  splitArrayCommandsInMcpServers,
} from "./mcp-json-config.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} }, null, 2);

/**
 * Parse a Qoder MCP file. The user settings file follows the shared-config
 * gateway's fail-closed declaration; the project `.mcp.json` is shared with
 * other agents, so a malformed file or a non-object root is refused rather
 * than being spread into the regenerated file.
 */
function parseQoderMcpConfig({
  fileContent,
  relativeDirPath,
  relativeFilePath,
  global,
}: {
  fileContent: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global: boolean;
}): Record<string, unknown> {
  const relativePath = join(relativeDirPath, relativeFilePath);
  if (global) {
    return parseSharedConfigFile({
      fileKey: sharedConfigFileKey({ relativeDirPath, relativeFilePath }),
      fileContent: fileContent || "{}",
      filePath: relativePath,
    });
  }
  return parseMcpJsonObjectOrThrow({
    fileContent: fileContent || "{}",
    relativePath,
    label: "Qoder",
    parse: JSON.parse,
  });
}

/**
 * Qoder MCP configuration.
 *
 * - Project scope: `.mcp.json` at the project root, documented as the file
 *   "usually committed with the project". It is the same file the
 *   `claudecode` and `commandcode` targets write, so the servers are written
 *   in the same pass-through shape `ClaudecodeMcp` uses: whichever target
 *   generates last leaves byte-identical content. Top-level sibling keys are
 *   kept, and `--delete` may remove the file.
 * - Global scope: the `mcpServers` key of `~/.qoder/settings.json`. That file
 *   holds every other Qoder setting, so the key is merged in place through the
 *   shared-config gateway and the file is never deleted.
 *
 * The per-machine `.qoder/settings.local.json` scope is left to the user.
 *
 * @see https://docs.qoder.com/en/cli/04-extending-qoder-cli/mcp-servers
 */
export class QoderMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = parseQoderMcpConfig({
      fileContent: this.fileContent,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      global: this.global,
    });
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    return !this.global;
  }

  /** The user-level config directory; Qoder CN reads `~/.qoder-cn/`. */
  protected static readonly globalConfigDir: string = QODER_DIR;

  /** The tool named in warnings; Qoder CN names itself. */
  protected static readonly toolDisplayName: string = "Qoder";

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    // Project: `<project>/.mcp.json`; global: `~/.qoder/settings.json`, or
    // `~/.qoder-cn/settings.json` for Qoder CN (the processor supplies the
    // home directory as outputRoot in global mode).
    return global
      ? { relativeDirPath: this.globalConfigDir, relativeFilePath: QODER_SETTINGS_FILE_NAME }
      : { relativeDirPath: ".", relativeFilePath: QODER_PROJECT_MCP_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<QoderMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? EMPTY_MCP_CONFIG;

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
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
  }: ToolMcpFromRulesyncMcpParams): Promise<QoderMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? EMPTY_MCP_CONFIG;
    // Use getMcpServers() (not getJson()) so rulesync-only fields are stripped.
    // Qoder documents `command` as a string with `args` beside it, so the
    // canonical array form is split, exactly as the other `.mcp.json` writers do.
    const mcpServers = splitArrayCommandsInMcpServers({
      mcpServers: rulesyncMcp.getMcpServers(),
      toolName: this.toolDisplayName,
      relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });

    const fileContent = global
      ? applySharedConfigPatch({
          fileKey: sharedConfigFileKey(paths),
          feature: "mcp",
          existingContent,
          // With no server left the key is retracted rather than left as an
          // empty object, so the file states nothing Rulesync no longer generates.
          patch: { mcpServers: undefinedWhenEmpty(mcpServers) },
          filePath,
        })
      : JSON.stringify(
          {
            ...parseQoderMcpConfig({
              fileContent: existingContent,
              relativeDirPath: paths.relativeDirPath,
              relativeFilePath: paths.relativeFilePath,
              global,
            }),
            mcpServers,
          },
          null,
          2,
        );

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers = convertFromPassThroughMcpServers(this.json.mcpServers);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): QoderMcp {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
