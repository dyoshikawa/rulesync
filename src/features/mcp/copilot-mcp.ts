import { join } from "node:path";

import { COPILOT_MCP_DIR, COPILOT_MCP_FILE_NAME } from "../../constants/copilot-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { McpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import { readFileContent, readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  buildCopilotcliMcpSettingsFiles,
  copilotCliSettingsPaths,
  CopilotcliMcp,
} from "./copilotcli-mcp.js";
import {
  convertEnvVarRefsFromToolFormat,
  convertEnvVarRefsToToolFormat,
} from "./mcp-env-var-format.js";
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
 * `.vscode/mcp.json` has three documented top-level sections: `servers` (the
 * one rulesync manages), `inputs` (secret prompts referenced as
 * `${input:id}`) and `sandbox` (filesystem/network rules for sandboxed
 * servers). Only `servers` is generated; the rest of the document is read back
 * and preserved, since VS Code recommends committing this file and dropping an
 * `inputs` entry would leave `${input:…}` unresolvable at startup.
 *
 * @see https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */
type CopilotMcpConfig = {
  servers?: McpServers;
  [key: string]: unknown;
};

/**
 * VS Code's `.vscode/mcp.json` resolves environment variables only through its
 * `${env:NAME}` variable syntax; the bare `${NAME}` form is documented for the
 * portable `.mcp.json` / `~/.copilot/mcp-config.json` files only. Variable
 * names exclude `:`, matching the canonical pattern.
 *
 * @see https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */
const COPILOT_ENV_VAR_PATTERN = /\$\{env:([^}:]+)\}/g;

function convertFromCopilotFormat(copilotConfig: CopilotMcpConfig): McpServers {
  return convertEnvVarRefsFromToolFormat({
    mcpServers: copilotConfig.servers ?? {},
    pattern: COPILOT_ENV_VAR_PATTERN,
  });
}

/** Canonical `${VAR:-default}`, which `.vscode/mcp.json` cannot express. */
const DEFAULT_VALUE_ENV_VAR_PATTERN = /\$\{[^}:]+:-[^}]*\}/;

function findServersWithDefaultValueEnvVarRefs(mcpServers: McpServers): string[] {
  const hasRef = (record: Record<string, string> | undefined): boolean =>
    Object.values(record ?? {}).some(
      (value) => typeof value === "string" && DEFAULT_VALUE_ENV_VAR_PATTERN.test(value),
    );
  return Object.entries(mcpServers)
    .filter(([, config]) => hasRef(config.env) || hasRef(config.headers))
    .map(([name]) => name);
}

function convertToCopilotFormat(mcpServers: McpServers): McpServers {
  return convertEnvVarRefsToToolFormat({ mcpServers, replacement: "${env:$1}" });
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
    existing = JSON.parse(existingContent);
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
 * - **Project scope**: `.vscode/mcp.json`, VS Code's editor-managed `servers`
 *   file.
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
  private readonly json: CopilotMcpConfig;

  constructor(params: ToolMcpParams) {
    super(params);
    // JSONC, not JSON: `.vscode/mcp.json` is a file VS Code's own "MCP: Add
    // Server" scaffold writes a comment into, and the gateway now preserves
    // those comments on write-back, so this content can carry them.
    this.json =
      this.fileContent !== undefined ? (parseJsonc(this.fileContent) as CopilotMcpConfig) : {};
  }

  getJson(): CopilotMcpConfig {
    return this.json;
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
    return {
      relativeDirPath: COPILOT_MCP_DIR,
      relativeFilePath: COPILOT_MCP_FILE_NAME,
    };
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
  }: ToolMcpFromFileParams): Promise<CopilotMcp> {
    const paths = this.getSettablePaths({ global });
    if (global) {
      return this.fromCopilotcliMcp({
        outputRoot,
        validate,
        copilotcliMcp: await CopilotcliMcp.fromFile({ outputRoot, validate, global: true }),
      });
    }

    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );

    return new CopilotMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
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
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";
    const mcpServers = rulesyncMcp.getMcpServers();
    const serversWithDefaults = findServersWithDefaultValueEnvVarRefs(mcpServers);
    if (serversWithDefaults.length > 0) {
      logger?.warn(
        `${filePath}: \${VAR:-default} env var references have no .vscode/mcp.json equivalent and are written as-is (servers: ${serversWithDefaults.join(", ")})`,
      );
    }

    return new CopilotMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // The shared-config gateway owns only `servers`, parses the file as the
      // JSONC VS Code actually writes (its "MCP: Add Server" scaffold starts
      // with a comment), and fails closed rather than overwriting a file it
      // could not fully parse. With no managed server left, `servers` is
      // retracted rather than written as `{}` (the VS Code schema requires no
      // top-level key), so `inputs` and `sandbox` stay as they are.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent,
        patch: { servers: undefinedWhenEmpty(convertToCopilotFormat(mcpServers)) },
        filePath,
        logger,
      }),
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
    const mcpServers = convertFromCopilotFormat(this.json);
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
