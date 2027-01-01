import { join } from "node:path";

import {
  COPILOT_LEGACY_MCP_DIR,
  COPILOT_LEGACY_MCP_FILE_NAME,
  COPILOT_MCP_FILE_NAME,
} from "../../constants/copilot-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { isMcpServers, McpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import { fileExists, readFileContent, readFileContentOrNull } from "../../utils/file.js";
import { blankBom, parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { recordPassedOver } from "../../utils/read-recorder.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  buildCopilotcliMcpSettingsFiles,
  copilotCliSettingsPaths,
  CopilotcliMcp,
} from "./copilotcli-mcp.js";
import { convertEnvVarRefsFromToolFormat } from "./mcp-env-var-format.js";
import { parseMcpJsonObjectOrThrow, splitArrayCommandsInMcpServers } from "./mcp-json-config.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

/**
 * The deprecated `.vscode/mcp.json` (the Local harness's editor-managed file)
 * keeps its servers under `servers`, next to `inputs` and `sandbox`. rulesync
 * wrote that file before it moved to the workspace-root `.mcp.json`; it is
 * now only read back, on import, when no `.mcp.json` exists.
 *
 * @see https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */
type CopilotLegacyMcpConfig = {
  servers?: McpServers;
  [key: string]: unknown;
};

/**
 * `.vscode/mcp.json` resolves environment variables only through VS Code's
 * `${env:NAME}` variable syntax, so an imported reference is mapped back to
 * the canonical `${NAME}`. Variable names exclude `:`, matching the canonical
 * pattern.
 */
const COPILOT_LEGACY_ENV_VAR_PATTERN = /\$\{env:([^}:]+)\}/g;

function convertFromCopilotLegacyFormat(legacyConfig: CopilotLegacyMcpConfig): McpServers {
  return convertEnvVarRefsFromToolFormat({
    mcpServers: isMcpServers(legacyConfig.servers) ? legacyConfig.servers : {},
    pattern: COPILOT_LEGACY_ENV_VAR_PATTERN,
  });
}

const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} }, null, 2);

/**
 * Parse the workspace-root `.mcp.json`. It is shared with Claude Code and the
 * other targets that write it, so a malformed file or a non-object root is
 * refused rather than being spread into the regenerated file.
 */
function parseCopilotMcpConfig({
  fileContent,
  relativePath,
}: {
  fileContent: string;
  relativePath: string;
}): Record<string, unknown> {
  return parseMcpJsonObjectOrThrow({
    fileContent: fileContent || "{}",
    relativePath,
    label: "GitHub Copilot",
    parse: parseJsonc,
  });
}

/**
 * The server names the deprecated `.vscode/mcp.json` still declares, or an
 * empty list when it is absent, unreadable or holds no `servers`.
 */
async function readLegacyServerNames(filePath: string): Promise<string[]> {
  const content = await readFileContentOrNull(filePath);
  if (content === null) return [];
  let parsed: unknown;
  try {
    parsed = parseJsonc(content);
  } catch {
    return [];
  }
  const servers = isPlainObject(parsed) ? parsed.servers : undefined;
  return isPlainObject(servers) ? Object.keys(servers) : [];
}

/**
 * Earlier rulesync versions wrote the project servers to `.vscode/mcp.json`.
 * VS Code still forwards that file's eligible servers to the Copilot harness,
 * so servers left there would run next to the ones now in `.mcp.json`. The
 * file may also hold hand-written `inputs`, `sandbox` or servers, so it is
 * never rewritten or deleted: name the servers, and the ones `.mcp.json` now
 * defines too (the real duplicates), and let the user clean up.
 */
async function warnAboutLegacyMcpFile({
  outputRoot,
  generatedNames,
  logger,
}: {
  outputRoot: string;
  generatedNames: string[];
  logger?: Logger;
}): Promise<void> {
  if (!logger) return;
  const relativePath = join(COPILOT_LEGACY_MCP_DIR, COPILOT_LEGACY_MCP_FILE_NAME);
  const names = await readLegacyServerNames(join(outputRoot, relativePath));
  if (names.length === 0) return;
  const generated = new Set(generatedNames);
  const duplicates = names.filter((name) => generated.has(name));
  const duplicateNote =
    duplicates.length > 0
      ? ` Also defined in ${COPILOT_MCP_FILE_NAME}, so they would run twice: ${duplicates.map(quoteValueForWarning).join(", ")}.`
      : "";
  logger.warn(
    `GitHub Copilot: MCP servers are now written to ${COPILOT_MCP_FILE_NAME}, which the VS Code Copilot harness reads natively. ` +
      `${relativePath} (the deprecated Local harness format) still declares ${names.map(quoteValueForWarning).join(", ")}, ` +
      `which VS Code forwards to the Copilot harness as well.${duplicateNote} ` +
      `Remove the servers rulesync wrote there earlier; rulesync no longer updates that file.`,
  );
}

/** The servers whose `env`, `headers` or `args` use a `${input:id}` prompt. */
function findServersWithInputRefs(mcpServers: McpServers): string[] {
  return Object.entries(mcpServers)
    .filter(([, config]) => JSON.stringify(config).includes("${input:"))
    .map(([name]) => name);
}

/**
 * The global `~/.copilot/mcp-config.json` is replaced as a whole `mcpServers`
 * map, the same way `copilotcli` writes it, so a server added by hand or with
 * `copilot mcp add` that the sources do not declare is removed unless
 * `preserveUnownedMcpServers` is on. Before this target had a global scope it
 * never touched the file, so name those servers rather than drop them
 * silently. A file that cannot be read as JSON is left to the writer, which
 * reports it.
 */
async function warnAboutDroppedServers({
  filePath,
  declaredNames,
  logger,
}: {
  filePath: string;
  declaredNames: string[];
  logger?: Logger;
}): Promise<void> {
  if (!logger) return;
  const existingContent = await readFileContentOrNull(filePath);
  if (existingContent === null) return;
  let existing: unknown;
  try {
    existing = JSON.parse(blankBom(existingContent));
  } catch {
    return;
  }
  const existingServers = isPlainObject(existing) ? existing.mcpServers : undefined;
  if (!isPlainObject(existingServers)) return;
  const declared = new Set(declaredNames);
  const dropped = Object.keys(existingServers).filter((name) => !declared.has(name));
  if (dropped.length === 0) return;
  logger.warn(
    `${filePath}: removing MCP server(s) the sources do not declare: ${dropped.map(quoteValueForWarning).join(", ")}. ` +
      `Add them to .rulesync/mcp.jsonc, or set "preserveUnownedMcpServers": true in rulesync.jsonc, to keep them.`,
  );
}

/**
 * - **Project scope**: the workspace-root `.mcp.json`, which the VS Code
 *   Copilot harness reads natively in the `mcpServers` format. It is the same
 *   file the `claudecode`, `codebuddy`, `commandcode`, `qoder` and `bb` targets
 *   write, so the servers are written in the same pass-through shape
 *   `ClaudecodeMcp` uses and whichever target generates last leaves
 *   byte-identical content. Other top-level keys are kept, and `--delete` may
 *   remove the file. The deprecated `.vscode/mcp.json` is read on import when
 *   no `.mcp.json` exists, and never written.
 * - **Global scope**: `~/.copilot/mcp-config.json`, the portable user file the
 *   VS Code Copilot harness reads natively. It is the same file, in the same
 *   documented `mcpServers` format, that the `copilotcli` target writes at
 *   global scope, so this scope delegates to the `copilotcli` writer: the two
 *   targets then produce identical content instead of fighting over the file,
 *   and the file is never deleted because it is shared with the user and with
 *   Copilot CLI.
 *
 * @see https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */
export class CopilotMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    // JSONC, not JSON: the deprecated `.vscode/mcp.json` read on import is a
    // file VS Code's own "MCP: Add Server" scaffold writes a comment into.
    this.json = parseCopilotMcpConfig({
      fileContent: this.fileContent,
      relativePath: join(params.relativeDirPath, params.relativeFilePath),
    });
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  private isLegacyFile(): boolean {
    return (
      !this.global &&
      this.relativeDirPath === COPILOT_LEGACY_MCP_DIR &&
      this.relativeFilePath === COPILOT_LEGACY_MCP_FILE_NAME
    );
  }

  /**
   * The global `~/.copilot/mcp-config.json` is shared with Copilot CLI and may
   * hold servers the user added by hand, so it is never deleted.
   */
  override isDeletable(): boolean {
    return !this.global;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return CopilotcliMcp.getSettablePaths({ global: true });
    }
    return { relativeDirPath: ".", relativeFilePath: COPILOT_MCP_FILE_NAME };
  }

  /**
   * At global scope the `disabledMcpServers` toggle in `~/.copilot/settings.json`
   * is written the same way `copilotcli` writes it. Declared so the write-order
   * derivation sees this target as one of that file's writers.
   */
  static getExtraSharedWritePaths({
    global = false,
  }: { global?: boolean } = {}): SharedWritePath[] {
    return global ? [copilotCliSettingsPaths({ global: true })] : [];
  }

  /** Wraps the `copilotcli` view of the shared global file as a `copilot` file. */
  private static fromCopilotcliMcp({
    outputRoot,
    validate,
    copilotcliMcp,
  }: {
    outputRoot: string;
    validate: boolean;
    copilotcliMcp: CopilotcliMcp;
  }): CopilotMcp {
    const paths = this.getSettablePaths({ global: true });
    return new CopilotMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: copilotcliMcp.getFileContent(),
      validate,
      global: true,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<CopilotMcp> {
    const paths = this.getSettablePaths({ global });
    if (global) {
      return this.fromCopilotcliMcp({
        outputRoot,
        validate,
        copilotcliMcp: await CopilotcliMcp.fromFile({ outputRoot, validate, global: true }),
      });
    }

    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const legacyRelativePath = join(COPILOT_LEGACY_MCP_DIR, COPILOT_LEGACY_MCP_FILE_NAME);
    if (!(await fileExists(filePath)) && (await fileExists(join(outputRoot, legacyRelativePath)))) {
      // Backward compatibility: a project that still keeps its servers in the
      // deprecated `.vscode/mcp.json` imports from there.
      logger?.warn(
        `GitHub Copilot: importing MCP servers from the deprecated ${legacyRelativePath}. ` +
          `rulesync now writes them to ${COPILOT_MCP_FILE_NAME}, which the VS Code Copilot harness reads natively.`,
      );
      const legacyMcp = new CopilotMcp({
        outputRoot,
        relativeDirPath: COPILOT_LEGACY_MCP_DIR,
        relativeFilePath: COPILOT_LEGACY_MCP_FILE_NAME,
        fileContent: await readFileContent(join(outputRoot, legacyRelativePath)),
        validate,
      });
      // `${input:id}` prompts exist only in the editor-managed format; the
      // portable `.mcp.json` cannot resolve them, so the imported servers will
      // not start until the value is replaced (for example with `${VAR}`).
      const serversWithInputs = findServersWithInputRefs(
        convertFromCopilotLegacyFormat(legacyMcp.getJson()),
      );
      if (serversWithInputs.length > 0) {
        logger?.warn(
          `GitHub Copilot: ${legacyRelativePath} uses \${input:...} prompts, which ${COPILOT_MCP_FILE_NAME} cannot resolve. ` +
            `Replace them (for example with \${VAR} environment variable references) in these imported servers: ` +
            `${serversWithInputs.map(quoteValueForWarning).join(", ")}.`,
        );
      }
      return legacyMcp;
    }
    recordPassedOver(join(outputRoot, legacyRelativePath));

    return new CopilotMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: await readFileContent(filePath),
      validate,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
    preserveUnowned = false,
  }: ToolMcpFromRulesyncMcpParams): Promise<CopilotMcp> {
    const paths = this.getSettablePaths({ global });
    if (global) {
      // The portable format is the Copilot CLI one: `type` on every server,
      // `enabledTools` as the `tools` allowlist, and canonical `${VAR}` /
      // `${VAR:-default}` written as-is, which the portable file supports.
      const copilotcliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot,
        rulesyncMcp,
        validate,
        global: true,
        logger,
        preserveUnowned,
      });
      if (!preserveUnowned) {
        await warnAboutDroppedServers({
          filePath: join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
          declaredNames: Object.keys(rulesyncMcp.getMcpServers()),
          logger,
        });
      }
      return this.fromCopilotcliMcp({ outputRoot, validate, copilotcliMcp });
    }

    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const relativePath = join(paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? EMPTY_MCP_CONFIG;
    await warnAboutLegacyMcpFile({
      outputRoot,
      generatedNames: Object.keys(rulesyncMcp.getMcpServers()),
      logger,
    });

    // Canonical `${VAR}` / `${VAR:-default}` are the portable file's own
    // syntax, and getMcpServers() strips rulesync-only fields, so the servers
    // pass through exactly as the other `.mcp.json` writers emit them. Like
    // them, the canonical array `command` is split into the string `command`
    // and `args` the portable format documents.
    const fileContent = JSON.stringify(
      {
        ...parseCopilotMcpConfig({ fileContent: existingContent, relativePath }),
        mcpServers: splitArrayCommandsInMcpServers({
          mcpServers: rulesyncMcp.getMcpServers(),
          toolName: "Copilot",
          relativePath,
          logger,
        }),
      },
      null,
      2,
    );

    return new CopilotMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  /**
   * At global scope a server marked `disabled: true` is switched off through
   * `disabledMcpServers` in `~/.copilot/settings.json`, exactly as for
   * `copilotcli`, so both targets leave the shared files in the same state.
   */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
    rulesyncMcp,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    rulesyncMcp: RulesyncMcp;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    if (!global) {
      return [];
    }
    return buildCopilotcliMcpSettingsFiles({
      outputRoot,
      global: true,
      rulesyncMcp,
      logger,
      toolTarget: "copilot",
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    if (this.global) {
      return new CopilotcliMcp({
        outputRoot: this.outputRoot,
        relativeDirPath: this.relativeDirPath,
        relativeFilePath: this.relativeFilePath,
        fileContent: this.fileContent,
        validate: false,
        global: true,
      }).toRulesyncMcp();
    }
    const mcpServers = this.isLegacyFile()
      ? convertFromCopilotLegacyFormat(this.json)
      : isMcpServers(this.json.mcpServers)
        ? this.json.mcpServers
        : {};
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): CopilotMcp {
    return new CopilotMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
