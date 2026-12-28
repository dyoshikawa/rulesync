import { join } from "node:path";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_MCP_FILE_NAME,
} from "../../constants/factorydroid-paths.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  isRemoteMcpServer,
  resolveHttpOrSseRemoteType,
  resolveRemoteMcpUrl,
  skipServersWithEmptyEnabledTools,
} from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const TOOL_NAME = "factorydroid";

/** The namespaced canonical key that carries Factory Droid's per-server `oauth`. */
const FACTORYDROID_OAUTH_CANONICAL_KEY = "factorydroidOauth";

/**
 * Translate the canonical `oauth` block (shaped for Claude Code) into Factory
 * Droid's `oauth` overrides. `false` and `callbackPort` mean the same in both
 * tools. Factory has no `authServerMetadataUrl`; it requires
 * `authorizationServerIssuer` whenever `clientId` / `clientSecret` are set; and
 * `clientMetadataUrl` excludes `clientId` / `clientSecret` and any
 * `tokenEndpointAuthMethod` other than `"none"`. Fields breaking those rules
 * are dropped with a warning instead of writing a block Factory rejects.
 * https://docs.factory.com/harness/mcp
 */
function toFactorydroidOauth({
  serverName,
  oauth,
  logger,
}: {
  serverName: string;
  oauth: unknown;
  logger?: Logger;
}): unknown {
  if (!isRecord(oauth)) return oauth;

  const result: Record<string, unknown> = { ...oauth };
  const warn = (message: string): void => {
    logger?.warn(
      `${TOOL_NAME} MCP server ${quoteValueForWarning(serverName)}: ${message} Set \`${FACTORYDROID_OAUTH_CANONICAL_KEY}\` to author Factory Droid's own OAuth overrides.`,
    );
  };

  if ("authServerMetadataUrl" in result) {
    delete result.authServerMetadataUrl;
    warn("dropped `oauth.authServerMetadataUrl`, which Factory Droid does not support.");
  }
  const credentialKeys = ["clientId", "clientSecret"].filter((key) => key in result);
  const describeKeys = (keys: string[]): string =>
    keys.map((key) => `\`oauth.${key}\``).join(" and ");
  if ("clientMetadataUrl" in result) {
    if (credentialKeys.length > 0) {
      for (const key of credentialKeys) delete result[key];
      warn(
        `dropped ${describeKeys(credentialKeys)}, which Factory Droid does not accept together with \`clientMetadataUrl\`.`,
      );
    }
    if ("tokenEndpointAuthMethod" in result && result.tokenEndpointAuthMethod !== "none") {
      delete result.tokenEndpointAuthMethod;
      warn(
        'dropped `oauth.tokenEndpointAuthMethod`, which Factory Droid only accepts as `"none"` together with `clientMetadataUrl`.',
      );
    }
  } else if (credentialKeys.length > 0 && result.authorizationServerIssuer === undefined) {
    for (const key of credentialKeys) delete result[key];
    warn(
      `dropped ${describeKeys(credentialKeys)}, which Factory Droid only accepts together with \`authorizationServerIssuer\`.`,
    );
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Whether Factory Droid reads `oauth` on this server: only http/sse servers
 * carry it, so stdio and WebSocket servers do not.
 */
function isHttpOrSseServer(config: McpServer): boolean {
  if (!isRemoteMcpServer(config)) return false;
  return (
    resolveHttpOrSseRemoteType({
      stated: config.type ?? config.transport,
      url: resolveRemoteMcpUrl(config) ?? "",
    }) !== undefined
  );
}

/**
 * Write each server's OAuth in Factory Droid's shape: the namespaced
 * `factorydroidOauth` (read from the unstripped source, since
 * `getMcpServers()` removes it) replaces the canonical `oauth` on an http/sse
 * server; otherwise the canonical `oauth` is translated. Both are left out,
 * with a warning, on any other server.
 */
function toFactorydroidServers({
  mcpServers,
  rulesyncMcp,
  logger,
}: {
  mcpServers: McpServers;
  rulesyncMcp: RulesyncMcp;
  logger?: Logger;
}): McpServers {
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, config]): [string, McpServer] => {
      const raw = rulesyncMcp.getRawMcpServer(serverName);
      const factorydroidOauth = isRecord(raw) ? raw[FACTORYDROID_OAUTH_CANONICAL_KEY] : undefined;
      const { oauth, ...rest } = config;
      const httpOrSse = isHttpOrSseServer(config);
      const warnDropped = (key: string): void => {
        logger?.warn(
          `${TOOL_NAME} MCP server ${quoteValueForWarning(serverName)}: dropped \`${key}\`, which Factory Droid only reads on http/sse servers.`,
        );
      };

      if (isRecord(factorydroidOauth)) {
        if (httpOrSse) return [serverName, { ...rest, oauth: factorydroidOauth }];
        warnDropped(FACTORYDROID_OAUTH_CANONICAL_KEY);
      }

      if (oauth === undefined) return [serverName, config];
      if (!httpOrSse) {
        warnDropped("oauth");
        return [serverName, rest];
      }
      const translated = toFactorydroidOauth({ serverName, oauth, logger });
      return [serverName, translated === undefined ? rest : { ...rest, oauth: translated }];
    }),
  );
}

/**
 * Read a Factory Droid `oauth` object back into the namespaced
 * `factorydroidOauth` key so it stays Factory-only. `oauth: false` means the
 * same canonically and is kept as is.
 */
function fromFactorydroidServers(mcpServers: unknown): unknown {
  if (!isRecord(mcpServers)) return mcpServers;
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, config]) => {
      if (!isRecord(config) || !isRecord(config.oauth)) return [serverName, config];
      const { oauth, ...rest } = config;
      return [serverName, { ...rest, [FACTORYDROID_OAUTH_CANONICAL_KEY]: oauth }];
    }),
  );
}

export class FactorydroidMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = this.fileContent !== undefined ? JSON.parse(blankBom(this.fileContent)) : {};
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths(): ToolMcpSettablePaths {
    return {
      relativeDirPath: FACTORYDROID_DIR,
      relativeFilePath: FACTORYDROID_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolMcpFromFileParams): Promise<FactorydroidMcp> {
    const fileContent = await readFileContent(
      join(
        outputRoot,
        this.getSettablePaths().relativeDirPath,
        this.getSettablePaths().relativeFilePath,
      ),
    );

    return new FactorydroidMcp({
      outputRoot,
      relativeDirPath: this.getSettablePaths().relativeDirPath,
      relativeFilePath: this.getSettablePaths().relativeFilePath,
      fileContent,
      validate,
    });
  }

  static fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    logger,
  }: ToolMcpFromRulesyncMcpParams): FactorydroidMcp {
    // Use getMcpServers() (not getJson()) so rulesync-only fields and
    // codex-only fields (`envVars`) are stripped before writing the
    // Factory Droid config.
    const mcpServers = toFactorydroidServers({
      mcpServers: skipServersWithEmptyEnabledTools({
        mcpServers: rulesyncMcp.getMcpServers(),
        toolName: TOOL_NAME,
        productName: "Factory Droid",
        logger,
      }),
      rulesyncMcp,
      logger,
    });

    // Factory Droid uses the standard MCP format apart from its `oauth` shape
    const factorydroidConfig = {
      mcpServers,
    };

    const fileContent = JSON.stringify(factorydroidConfig, null, 2);

    return new FactorydroidMcp({
      outputRoot,
      relativeDirPath: this.getSettablePaths().relativeDirPath,
      relativeFilePath: this.getSettablePaths().relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const json = { ...this.json };
    if ("mcpServers" in json) json.mcpServers = fromFactorydroidServers(json.mcpServers);
    return this.toRulesyncMcpDefault({ fileContent: JSON.stringify(json) });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolMcpForDeletionParams): FactorydroidMcp {
    return new FactorydroidMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
    });
  }
}
