import { join } from "node:path";

import {
  CLAUDECODE_DIR,
  CLAUDECODE_GLOBAL_MCP_FILE_NAME,
  CLAUDECODE_MCP_FILE_NAME,
} from "../../constants/claudecode-paths.js";
import { getClaudecodeConfigDir } from "../../utils/claudecode-config-dir.js";
import { fileExists, readFileContent, readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { recordPassedOver } from "../../utils/read-recorder.js";
import { splitArrayCommandsInMcpServers } from "./mcp-json-config.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

export class ClaudecodeMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = JSON.parse(blankBom(this.fileContent || "{}"));
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  /**
   * In global mode, ~/.claude.json should not be deleted as it is the
   * user's primary Claude Code config and contains many other settings
   * managed by Claude Code itself (feature flags, project trust list,
   * hooks, user settings, model selection, etc.).
   * In local mode, .mcp.json can be safely deleted.
   */
  override isDeletable(): boolean {
    return !this.global;
  }

  /**
   * Legacy global path used by rulesync ≤ v8.17.0. The documented store
   * is `~/.claude.json`; `fromFile` falls back here with a deprecation
   * warning (mirrors PR #333). Never modified or removed by rulesync.
   */
  private static readonly LEGACY_GLOBAL_DIR = CLAUDECODE_DIR;
  private static readonly LEGACY_GLOBAL_FILE = CLAUDECODE_GLOBAL_MCP_FILE_NAME;

  /**
   * Whether `fromRulesyncMcp` splits an array `command` into `command` and
   * `args`. `augmentcode-plugin` turns it off: it splits the servers itself,
   * through the `.augment/settings.json` conversion.
   */
  protected static readonly splitsArrayCommand: boolean = true;

  /** The tool named in the warning about an array `command` that cannot be split. */
  protected static readonly toolDisplayName: string = "Claude Code";

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return {
        relativeDirPath: ".",
        relativeFilePath: CLAUDECODE_GLOBAL_MCP_FILE_NAME,
      };
    }
    return {
      relativeDirPath: ".",
      relativeFilePath: CLAUDECODE_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<ClaudecodeMcp> {
    const paths = this.getSettablePaths({ global });
    const recommendedPath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);

    // Not under a `CLAUDE_CONFIG_DIR` relocation: the output root then is the
    // configuration directory itself, so the legacy spelling would name a
    // `.claude/.claude.json` inside it that no rulesync version ever wrote.
    const legacyPath =
      global && getClaudecodeConfigDir() === undefined
        ? join(outputRoot, ClaudecodeMcp.LEGACY_GLOBAL_DIR, ClaudecodeMcp.LEGACY_GLOBAL_FILE)
        : undefined;

    // Try the recommended path first.
    if (await fileExists(recommendedPath)) {
      if (legacyPath !== undefined) recordPassedOver(legacyPath);
      const fileContent = await readFileContent(recommendedPath);
      const json = JSON.parse(blankBom(fileContent));
      const newJson = { ...json, mcpServers: json.mcpServers ?? {} };
      return new ClaudecodeMcp({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: JSON.stringify(newJson, null, 2),
        validate,
        global,
      });
    }

    // Backward compatibility: fall back to the legacy path with a
    // deprecation warning. Mirrors `RulesyncMcp.fromFile` (PR #333).
    if (legacyPath !== undefined) {
      if (await fileExists(legacyPath)) {
        logger?.warn(
          `Warning: using deprecated path "${legacyPath}". Please migrate to "${recommendedPath}"`,
        );
        const fileContent = await readFileContent(legacyPath);
        const json = JSON.parse(blankBom(fileContent));
        const newJson = { ...json, mcpServers: json.mcpServers ?? {} };
        // Reflect the legacy path so callers see where data came from;
        // `fromRulesyncMcp` always writes to the recommended path.
        return new ClaudecodeMcp({
          outputRoot,
          relativeDirPath: ClaudecodeMcp.LEGACY_GLOBAL_DIR,
          relativeFilePath: ClaudecodeMcp.LEGACY_GLOBAL_FILE,
          fileContent: JSON.stringify(newJson, null, 2),
          validate,
          global,
        });
      }
    }

    // Neither recommended nor legacy exists: initialize empty mcpServers
    // at the recommended path (existing fromFile contract).
    return new ClaudecodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ mcpServers: {} }, null, 2),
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
  }: ToolMcpFromRulesyncMcpParams): Promise<ClaudecodeMcp> {
    const paths = this.getSettablePaths({ global });

    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? JSON.stringify({ mcpServers: {} }, null, 2);
    const json = JSON.parse(blankBom(fileContent));

    // Claude Code types `command` as a string and skips a server whose
    // `command` is an array, so the canonical array form is split.
    const mcpServers = this.splitsArrayCommand
      ? splitArrayCommandsInMcpServers({
          mcpServers: rulesyncMcp.getMcpServers(),
          toolName: this.toolDisplayName,
          relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
          logger,
        })
      : rulesyncMcp.getMcpServers();
    const mcpJson = { ...json, mcpServers };

    // The legacy path `~/.claude/.claude.json` is intentionally not touched
    // here — see the LEGACY_GLOBAL_* docstring above for the rationale.

    return new ClaudecodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(mcpJson, null, 2),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: this.json.mcpServers ?? {} }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): ClaudecodeMcp {
    return new ClaudecodeMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
