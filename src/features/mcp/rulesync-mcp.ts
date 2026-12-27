import { basename, dirname, join, relative } from "node:path";

import {
  RULESYNC_MCP_DEPRECATED_DOTFILE_NAME,
  RULESYNC_MCP_FILE_NAME,
  RULESYNC_MCP_LEGACY_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { McpServerSchema, McpServers } from "../../types/mcp.js";
import {
  RulesyncFile,
  RulesyncFileFromFileParams,
  RulesyncFileParams,
} from "../../types/rulesync-file.js";
import {
  resolveToolTargetAliasesInBlocks,
  resolveToolTargetAliasesInList,
} from "../../types/tool-target-aliases.js";
import { mcpProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { RulesyncTargetsSchema, ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { fileExistsStrict, readFileContent, toPosixPath } from "../../utils/file.js";
import { droppedPollutionKeysError, parseJsoncReportingDroppedKeys } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import {
  getRulesyncSourceCandidates,
  RulesyncSourceNotFoundError,
  type RulesyncSourceSettablePaths,
} from "../../utils/rulesync-source-path.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";

// Schema for rulesync MCP server (extends base schema with optional targets)
// Note: `targets` is DEPRECATED — author tool-scoped `{toolname}.mcpServers`
// blocks instead. It defaults to ["*"] when omitted (applied during
// filtering, not at parse time).
const RulesyncMcpServerSchema = v.looseObject({
  ...McpServerSchema.entries,
  targets: v.optional(RulesyncTargetsSchema),
  description: v.optional(v.string()),
  exposed: v.optional(v.boolean()),
  // Rulesync-source-only generation filter: a server with `enabled: false` is
  // kept in the source file but emitted to NO tool config at all. Distinct
  // from the canonical `disabled`, which is a pass-through field the tools
  // read (written as `disabled: true`, or translated to `enabled: false` for
  // tools that spell it that way) — `enabled: false` wins and drops the
  // server entirely; `disabled` only matters for servers still emitted.
  // Omitted = enabled, so existing configs keep generating everything.
  enabled: v.optional(v.boolean()),
});

const RulesyncMcpConfigSchema = v.object({
  mcpServers: v.record(v.string(), RulesyncMcpServerSchema),
});
type RulesyncMcpConfig = v.InferOutput<typeof RulesyncMcpConfigSchema>;

/**
 * Tool-scoped MCP block: servers that apply only to one tool. A named entry
 * replaces/adds the same-named shared server wholesale for that tool; `null`
 * removes the shared server for that tool. Mirrors `{toolname}.hooks` in
 * `.rulesync/hooks.jsonc` and `{toolname}.permission` in
 * `.rulesync/permissions.jsonc`.
 */
const toolScopedMcpSchema = v.looseObject({
  mcpServers: v.optional(v.record(v.string(), v.nullable(RulesyncMcpServerSchema))),
});

/**
 * Upper bound of Kimi Code's `[mcp] startup_wait_ms`, which Kimi validates as a
 * 32-bit signed integer (0 to 2147483647).
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
export const KIMI_CODE_MAX_STARTUP_WAIT_MS = 2147483647;

/**
 * Upper bound of Kimi Code's `[mcp] max_stdio_message_bytes`: Node's
 * `buffer.constants.MAX_STRING_LENGTH` on 64-bit platforms, which Kimi uses as
 * the cap because one message is decoded into a single string.
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
export const KIMI_CODE_MAX_STDIO_MESSAGE_BYTES = 536870888;

/**
 * Kimi Code's tool-scoped block also carries the `[mcp]` defaults from its
 * shared user config: connect and per-tool-call timeouts that apply to *every*
 * MCP server, including ones rulesync did not write, `startupWaitMs` (Kimi Code
 * 2.9.0, MoonshotAI/kimi-code#5433), which caps how long session startup waits
 * for the initial MCP discovery, and (Kimi Code 2.3.0) `defaultDeferred`, which
 * loads every server's tools on demand unless the server opts out with
 * `deferred: false`. Kimi Code 2.9.0 (MoonshotAI/kimi-code#5433) made `true`
 * the default, so `defaultDeferred: false` is now the opt-out that restores
 * inline tools. Per-server `startupTimeoutMs` / `toolTimeoutMs` / `deferred`
 * in `mcpServers` still win. `defaultDeferred` takes effect when the model
 * declares `dynamically_loaded_tools` (Kimi Code 2.3.0 through 2.7.x also
 * needed the experimental `tool-select` flag, removed in 2.8.0 by
 * MoonshotAI/kimi-code#5237), and is captured when a server connects
 * (MoonshotAI/kimi-code#4210). `reconnectInitialDelayMs` / `reconnectMaxDelayMs`
 * (Kimi Code 2.4.0) set the first delay and the cap of the automatic reconnect
 * backoff for workspace-level servers (MoonshotAI/kimi-code#4283).
 * `maxStdioMessageBytes` (Kimi Code 2.10.1, MoonshotAI/kimi-code#5854) caps one
 * newline-delimited message from a stdio server (default 32 MiB); a larger one
 * closes the connection and stops the server.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
const kimiCodeScopedMcpSchema = v.looseObject({
  ...toolScopedMcpSchema.entries,
  startupTimeoutMs: v.optional(v.number()),
  startupWaitMs: v.optional(
    v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(KIMI_CODE_MAX_STARTUP_WAIT_MS)),
  ),
  toolTimeoutMs: v.optional(v.number()),
  maxStdioMessageBytes: v.optional(
    v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(KIMI_CODE_MAX_STDIO_MESSAGE_BYTES),
    ),
  ),
  defaultDeferred: v.optional(v.boolean()),
  reconnectInitialDelayMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  reconnectMaxDelayMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});

/**
 * Qwen Code's tool-scoped block also carries the server-level allow/deny lists
 * from `settings.json` (`mcp.allowed` / `mcp.excluded`): MCP server names or
 * `*` / `?` globs over the `mcpServers` keys, with `excluded` winning when a
 * server matches both. They gate every server, including ones rulesync did not
 * write, so they live here rather than on a canonical server entry.
 *
 * @see https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/
 */
const qwencodeScopedMcpSchema = v.looseObject({
  ...toolScopedMcpSchema.entries,
  allowed: v.optional(v.array(v.string())),
  excluded: v.optional(v.array(v.string())),
});

export const RulesyncMcpFileSchema = v.looseObject({
  $schema: v.optional(v.string()),
  ...RulesyncMcpConfigSchema.entries,
  // One optional tool-scoped block per MCP-capable tool target. The
  // deprecated `claudecode-legacy` target reads the `claudecode` block, and
  // the Kiro IDE/CLI targets read the `kiro` block (all three write the same
  // `.kiro/settings/mcp.json`, so per-variant blocks would make that shared
  // file depend on generation order). In project mode `claudecode`,
  // `codebuddy`, `commandcode`, `qoder` and `qodercn` share the root
  // `.mcp.json`, so all of them apply all four blocks there. `qodercn` reads
  // the `qoder` block at both scopes.
  amp: v.optional(toolScopedMcpSchema),
  "antigravity-cli": v.optional(toolScopedMcpSchema),
  "antigravity-ide": v.optional(toolScopedMcpSchema),
  aiassistant: v.optional(toolScopedMcpSchema),
  aiderdesk: v.optional(toolScopedMcpSchema),
  augmentcode: v.optional(toolScopedMcpSchema),
  bob: v.optional(toolScopedMcpSchema),
  claudecode: v.optional(toolScopedMcpSchema),
  cline: v.optional(toolScopedMcpSchema),
  codebuddy: v.optional(toolScopedMcpSchema),
  codewhale: v.optional(toolScopedMcpSchema),
  codexcli: v.optional(toolScopedMcpSchema),
  commandcode: v.optional(toolScopedMcpSchema),
  continue: v.optional(toolScopedMcpSchema),
  copilot: v.optional(toolScopedMcpSchema),
  copilotcli: v.optional(toolScopedMcpSchema),
  cortexcode: v.optional(toolScopedMcpSchema),
  crush: v.optional(toolScopedMcpSchema),
  cursor: v.optional(toolScopedMcpSchema),
  deepagents: v.optional(toolScopedMcpSchema),
  devin: v.optional(toolScopedMcpSchema),
  dsh: v.optional(toolScopedMcpSchema),
  factorydroid: v.optional(toolScopedMcpSchema),
  freehand: v.optional(toolScopedMcpSchema),
  fx: v.optional(toolScopedMcpSchema),
  gajaecode: v.optional(toolScopedMcpSchema),
  gitlabduo: v.optional(toolScopedMcpSchema),
  goose: v.optional(toolScopedMcpSchema),
  grokbuild: v.optional(toolScopedMcpSchema),
  hermesagent: v.optional(toolScopedMcpSchema),
  jcode: v.optional(toolScopedMcpSchema),
  junie: v.optional(toolScopedMcpSchema),
  kilo: v.optional(toolScopedMcpSchema),
  kimchi: v.optional(toolScopedMcpSchema),
  "kimi-code": v.optional(kimiCodeScopedMcpSchema),
  kiro: v.optional(toolScopedMcpSchema),
  maki: v.optional(toolScopedMcpSchema),
  mimocode: v.optional(toolScopedMcpSchema),
  omp: v.optional(toolScopedMcpSchema),
  openclaw: v.optional(toolScopedMcpSchema),
  opencode: v.optional(toolScopedMcpSchema),
  opencodev1: v.optional(toolScopedMcpSchema),
  pi: v.optional(toolScopedMcpSchema),
  qoder: v.optional(toolScopedMcpSchema),
  qwencode: v.optional(qwencodeScopedMcpSchema),
  reasonix: v.optional(toolScopedMcpSchema),
  roo: v.optional(toolScopedMcpSchema),
  rovodev: v.optional(toolScopedMcpSchema),
  tabnine: v.optional(toolScopedMcpSchema),
  takt: v.optional(toolScopedMcpSchema),
  theia: v.optional(toolScopedMcpSchema),
  trae: v.optional(toolScopedMcpSchema),
  vibe: v.optional(toolScopedMcpSchema),
  warp: v.optional(toolScopedMcpSchema),
  warpcli: v.optional(toolScopedMcpSchema),
  warpfactory: v.optional(toolScopedMcpSchema),
  xum: v.optional(toolScopedMcpSchema),
  zed: v.optional(toolScopedMcpSchema),
});

export type RulesyncMcpParams = RulesyncFileParams;

export type RulesyncMcpFromFileParams = Pick<
  RulesyncFileFromFileParams,
  "outputRoot" | "validate" | "relativeDirPath"
>;

type RulesyncMcpSettablePaths = RulesyncSourceSettablePaths;

/**
 * The tool-scoped block keys that carry a `{toolname}.mcpServers` sub-map.
 * Derived from `RulesyncMcpFileSchema`'s own shape so this set can never drift
 * from the schema — every tool-scoped block declared above is treated as a
 * "merge servers by name" site by `mergeMcpJsonOverlays`, and everything else
 * (including `$schema`, top-level Kimi Code timeout fields and Qwen Code's
 * `allowed` / `excluded` lists) is replaced
 * atomically.
 */
const TOOL_SCOPED_MCP_KEYS = new Set<string>(
  Object.keys(RulesyncMcpFileSchema.entries).filter(
    (key) => key !== "$schema" && key !== "mcpServers",
  ),
);

/**
 * Return the first candidate path (recommended, then legacy variants) that
 * exists under `outputRoot`, or `undefined` when none is present. Shared
 * between `fromFile` (single-root) and `fromRoots` (multi-root) so both
 * paths honour the same intra-root resolution order.
 *
 * When `overrideDirPath` is provided it replaces the candidates'
 * class-level `relativeDirPath` (which defaults to `.rulesync/`) so the
 * caller can point at a non-default source tree (e.g. `.rulesync.local/`).
 * Also returned is the effective `relativeDirPath` for the winning
 * candidate so the caller can reconstruct a `RulesyncMcp` with matching
 * anchor fields.
 */
async function findFirstExistingCandidate({
  paths,
  outputRoot,
  overrideDirPath,
}: {
  paths: RulesyncMcpSettablePaths;
  outputRoot: string;
  overrideDirPath?: string;
}): Promise<
  { filePath: string; candidate: { relativeDirPath: string; relativeFilePath: string } } | undefined
> {
  for (const candidate of getRulesyncSourceCandidates({ paths })) {
    const candidateDirPath = overrideDirPath ?? candidate.relativeDirPath;
    const filePath = join(outputRoot, candidateDirPath, candidate.relativeFilePath);

    if (await fileExistsStrict(filePath)) {
      return {
        filePath,
        candidate: {
          relativeDirPath: candidateDirPath,
          relativeFilePath: candidate.relativeFilePath,
        },
      };
    }
  }

  return undefined;
}

/**
 * Merge two parsed MCP JSON objects with the one-level policy from the
 * inputRoots plan: the top-level `mcpServers` map and each
 * `<toolname>.mcpServers` sub-map are merged by server name (later wins per
 * key). Every other value — individual server configs, other top-level keys
 * — is replaced atomically. This keeps the merge predictable: an overlay can
 * add or replace whole shared servers, but a partial patch of one server's
 * `args`/`env` is deliberately not supported.
 */
function getRecordField({
  value,
  path,
}: {
  value: unknown;
  path: string;
}): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new Error(`Invalid MCP overlay: '${path}' must be an object.`);
  }
  return value;
}

/**
 * Overlay one record onto another, dropping any overlay key that could reach
 * `Object.prototype`. Every overlay merge goes through this so a `__proto__`
 * entry cannot enter the merged config from any depth — top-level
 * `mcpServers`, a tool-scoped block, or that block's own `mcpServers`.
 */
function mergeRecordsSkippingPollutionKeys({
  base,
  overlay,
}: {
  base: Record<string, unknown>;
  overlay: Record<string, unknown>;
}): Record<string, unknown> {
  const merged = { ...base };

  for (const [key, value] of Object.entries(overlay)) {
    if (isPrototypePollutionKey(key)) continue;

    merged[key] = value;
  }

  return merged;
}

export function mergeMcpJsonOverlays({
  base,
  overlay,
}: {
  base: Record<string, unknown>;
  overlay: Record<string, unknown>;
}): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };

  for (const [key, overlayValue] of Object.entries(overlay)) {
    if (isPrototypePollutionKey(key)) continue;

    if (key === "mcpServers") {
      const baseServers = getRecordField({ value: base.mcpServers, path: "mcpServers" });
      const overlayServers = getRecordField({ value: overlayValue, path: "mcpServers" });

      merged.mcpServers = mergeRecordsSkippingPollutionKeys({
        base: baseServers,
        overlay: overlayServers,
      });
      continue;
    }

    if (TOOL_SCOPED_MCP_KEYS.has(key)) {
      const baseBlock = getRecordField({ value: base[key], path: key });
      const overlayBlock = getRecordField({ value: overlayValue, path: key });
      const mergedBlock: Record<string, unknown> = mergeRecordsSkippingPollutionKeys({
        base: baseBlock,
        overlay: overlayBlock,
      });

      const baseServers = getRecordField({
        value: baseBlock.mcpServers,
        path: `${key}.mcpServers`,
      });
      const overlayServers = getRecordField({
        value: overlayBlock.mcpServers,
        path: `${key}.mcpServers`,
      });

      if (Object.keys(baseServers).length > 0 || Object.keys(overlayServers).length > 0) {
        mergedBlock.mcpServers = mergeRecordsSkippingPollutionKeys({
          base: baseServers,
          overlay: overlayServers,
        });
      }

      merged[key] = mergedBlock;
      continue;
    }

    merged[key] = overlayValue;
  }

  return merged;
}

export class RulesyncMcp extends RulesyncFile {
  private readonly json: RulesyncMcpConfig;
  /**
   * Prototype-pollution keys the parser removed. They are dropped before the
   * schema ever sees them, so without this record a server named `__proto__`
   * would produce neither an error nor an entry in any generated file.
   */
  private readonly droppedKeys: readonly string[];

  constructor(params: RulesyncMcpParams) {
    super(params);

    // Sources may be authored as JSONC (`mcp.jsonc`); plain JSON is valid
    // JSONC, so both variants parse through the same strict parser.
    const { value, droppedKeys } = parseJsoncReportingDroppedKeys({ content: this.fileContent });
    // A block under a deprecated target alias (`grokcli`) is read as its
    // replacement's block.
    this.json = resolveToolTargetAliasesInBlocks({
      value,
      label: join(this.relativeDirPath, this.relativeFilePath),
    }) as RulesyncMcpConfig;
    this.droppedKeys = droppedKeys;

    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(): RulesyncMcpSettablePaths {
    return {
      recommended: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MCP_FILE_NAME,
      },
      legacy: [
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_MCP_LEGACY_FILE_NAME,
        },
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_MCP_DEPRECATED_DOTFILE_NAME,
        },
      ],
    };
  }

  validate(): ValidationResult {
    if (this.droppedKeys.length > 0) {
      return {
        success: false,
        error: droppedPollutionKeysError({
          sourcePath: this.getRelativePathFromCwd(),
          droppedKeys: this.droppedKeys,
        }),
      };
    }
    const result = v.safeParse(RulesyncMcpFileSchema, this.json);
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, error: null };
  }

  /**
   * Load and merge MCP source files across the configured input roots.
   *
   * `inputRoots` entries are the source trees themselves (e.g.
   * `/repo/.rulesync`, `/repo/.rulesync.local`). Per-root behavior mirrors
   * `fromFile`: each root's own candidate paths (recommended `mcp.jsonc`,
   * legacy `mcp.json`, deprecated `.mcp.json`) are checked INSIDE that
   * source tree and the first hit is loaded. Roots that have no candidate
   * contribute nothing.
   *
   * Cross-root behavior: the parsed JSON objects are folded left-to-right
   * with `mergeMcpJsonOverlays`, so later roots overlay earlier ones by
   * server name (one level deep) and replace every other value atomically.
   * With one root, this delegates to `fromFile` so JSONC formatting and the
   * actual candidate path are preserved. With multiple roots, each source is
   * parsed and schema-validated before merging so failures name the originating
   * file. The merged object is necessarily synthetic, serialized JSON anchored
   * to the first root's recommended path.
   *
   * A multi-root configuration where only one root actually supplies a file is
   * treated as the single-root case: nothing is merged, so the original file
   * content is kept verbatim (preserving JSONC comments) and the instance is
   * anchored at the root that supplied it rather than at the primary root's
   * recommended path.
   *
   * When no root supplies any candidate, this raises
   * `RulesyncSourceNotFoundError` against the primary root's recommended path,
   * matching the single-root behavior of `fromFile`. Absence is deliberately
   * never reported as a bare `ENOENT`, which callers cannot tell apart from a
   * read that was supposed to succeed.
   */
  static async fromRoots({
    inputRoots,
    validate = true,
    logger,
  }: {
    inputRoots: readonly [string, ...string[]];
    validate?: boolean;
    logger?: Logger;
  }): Promise<RulesyncMcp> {
    if (inputRoots.length === 1) {
      const [primary] = inputRoots;

      return this.fromFile({
        outputRoot: dirname(primary),
        relativeDirPath: basename(primary),
        validate,
        logger,
      });
    }

    const paths = this.getSettablePaths();
    const rootSources: {
      record: Record<string, unknown>;
      outputRoot: string;
      relativeDirPath: string;
      relativeFilePath: string;
      fileContent: string;
    }[] = [];

    for (const root of inputRoots) {
      // Each `root` is a source tree itself (e.g. `/repo/.rulesync.local`);
      // its parent is the anchor and its basename replaces the default
      // `.rulesync/` prefix in the candidate lookup.
      const parent = dirname(root);
      const treeName = basename(root);
      const found = await findFirstExistingCandidate({
        paths,
        outputRoot: parent,
        overrideDirPath: treeName,
      });

      if (found === undefined) continue;

      const { filePath, candidate } = found;

      if (filePath.endsWith(RULESYNC_MCP_DEPRECATED_DOTFILE_NAME)) {
        const recommendedPath = join(parent, treeName, paths.recommended.relativeFilePath);

        logger?.warn(
          `⚠️  Using deprecated path "${filePath}". Please migrate to "${recommendedPath}"`,
        );
      }

      const fileContent = await readFileContent(filePath);
      let parsed: Record<string, unknown>;
      let droppedKeys: readonly string[];

      try {
        // The reporting parse, not the plain one: a merged config is
        // re-serialized from these records, so a `__proto__` server dropped
        // here would vanish without the single-root path's report ever running.
        const result = parseJsoncReportingDroppedKeys({ content: fileContent });

        if (!isRecord(result.value)) {
          throw new Error("Expected a JSON object.");
        }

        // Rewrite deprecated alias blocks (`grokcli`) per file, before the
        // overlay merge, so an overlay's alias block still overrides the
        // base file's block under the current name.
        parsed = resolveToolTargetAliasesInBlocks({
          value: result.value,
          label: filePath,
        }) as Record<string, unknown>;
        droppedKeys = result.droppedKeys;
      } catch (error) {
        throw new Error(`Invalid MCP source file '${filePath}': ${formatError(error)}`, {
          cause: error,
        });
      }

      if (validate) {
        // Thrown outside the wrapper above: that message already names the
        // file, and this one names it too. The path is made relative and posix
        // to match how the single-root path reports the same problem, which
        // goes through `getRelativePathFromCwd()`.
        if (droppedKeys.length > 0) {
          throw droppedPollutionKeysError({
            sourcePath: toPosixPath(relative(process.cwd(), filePath)),
            droppedKeys,
          });
        }

        const result = v.safeParse(RulesyncMcpFileSchema, parsed);

        if (!result.success) {
          throw new Error(`Invalid MCP source file '${filePath}': ${formatError(result.error)}`, {
            cause: result.error,
          });
        }
      }

      rootSources.push({
        record: parsed,
        outputRoot: parent,
        relativeDirPath: candidate.relativeDirPath,
        relativeFilePath: candidate.relativeFilePath,
        fileContent,
      });
    }

    if (rootSources.length === 0) {
      const primary = inputRoots[0];

      return this.fromFile({
        outputRoot: dirname(primary),
        relativeDirPath: basename(primary),
        validate,
        logger,
      });
    }

    const onlySource = rootSources.length === 1 ? rootSources[0]! : undefined;

    if (onlySource !== undefined) {
      // Nothing was merged, so keep the file exactly as authored — re-emitting
      // it through `JSON.stringify` would drop JSONC comments — and anchor the
      // instance at the root that actually supplied it rather than at the
      // primary root's recommended path.
      return new RulesyncMcp({
        outputRoot: onlySource.outputRoot,
        relativeDirPath: onlySource.relativeDirPath,
        relativeFilePath: onlySource.relativeFilePath,
        fileContent: onlySource.fileContent,
        validate,
      });
    }

    const merged = rootSources.reduce<Record<string, unknown>>(
      (acc, next) => mergeMcpJsonOverlays({ base: acc, overlay: next.record }),
      {},
    );

    // A merged config has no single source file, so it is anchored at the
    // primary root's recommended path; comments cannot survive a merge of
    // several files anyway.
    const primary = inputRoots[0];

    return new RulesyncMcp({
      outputRoot: dirname(primary),
      relativeDirPath: basename(primary),
      relativeFilePath: paths.recommended.relativeFilePath,
      fileContent: JSON.stringify(merged, null, 2),
      validate,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    validate = true,
    logger,
  }: RulesyncMcpFromFileParams & { logger?: Logger }): Promise<RulesyncMcp> {
    const paths = this.getSettablePaths();
    const overrideDirPath = relativeDirPath;

    for (const candidate of getRulesyncSourceCandidates({ paths })) {
      const candidateDirPath = overrideDirPath ?? candidate.relativeDirPath;
      const filePath = join(outputRoot, candidateDirPath, candidate.relativeFilePath);

      if (!(await fileExistsStrict(filePath))) {
        continue;
      }

      if (candidate.relativeFilePath === RULESYNC_MCP_DEPRECATED_DOTFILE_NAME) {
        const recommendedPath = join(
          outputRoot,
          candidateDirPath,
          paths.recommended.relativeFilePath,
        );

        logger?.warn(
          `⚠️  Using deprecated path "${filePath}". Please migrate to "${recommendedPath}"`,
        );
      }

      const fileContent = await readFileContent(filePath);

      return new RulesyncMcp({
        outputRoot,
        relativeDirPath: candidateDirPath,
        relativeFilePath: candidate.relativeFilePath,
        fileContent,
        validate,
      });
    }

    const fallbackDirPath = overrideDirPath ?? paths.recommended.relativeDirPath;
    const recommendedPath = join(outputRoot, fallbackDirPath, paths.recommended.relativeFilePath);

    // Every candidate was ruled out, so absence is reported as itself rather
    // than as whatever `readFileContent` would have raised. A bare `ENOENT`
    // here reads the same as one thrown from deep inside a read that was
    // supposed to succeed, and callers have to tell those two apart.
    throw new RulesyncSourceNotFoundError(`No ${recommendedPath} found.`);
  }

  /**
   * Return one server exactly as authored, before `getMcpServers()` strips
   * rulesync- and tool-specific fields. Keep this lookup here so every target
   * that re-merges one of those fields shares the same own-property and
   * prototype-pollution guards.
   */
  getRawMcpServer(name: string): unknown {
    if (isPrototypePollutionKey(name)) return undefined;

    const mcpServers = isRecord(this.json) ? this.json.mcpServers : undefined;
    return isRecord(mcpServers) && Object.hasOwn(mcpServers, name) ? mcpServers[name] : undefined;
  }

  getMcpServers(): McpServers {
    // Tolerate missing/empty mcpServers (e.g., a RulesyncMcp constructed
    // from `{}` with validation disabled). Callers that previously read
    // `getJson().mcpServers` via the `isMcpServers` guard relied on this
    // resilience.
    const mcpServers = this.json.mcpServers ?? {};
    const entries = Object.entries(mcpServers);

    return Object.fromEntries(
      entries
        // `enabled: false` is the rulesync-source-only generation filter: the
        // definition stays in the source file and produces no output. This
        // also covers tool-scoped `{toolname}.mcpServers` entries, which
        // `forTarget()` merges into the shared map before this runs.
        .filter(([, serverConfig]) => serverConfig.enabled !== false)
        .map(([serverName, serverConfig]) => {
          // `envVars`, `experimentalEnvironment` and `codexcliTools` are codex-specific: the
          // codex generator reads them directly from the unfiltered source
          // JSON. Strip here so they do not leak into other tools' outputs —
          // including the raw `experimental_environment` spelling, which is
          // what someone copying a codex config writes and which no other tool
          // understands. `musecodeMode` is the same arrangement for Muse Code,
          // whose generator re-merges it from the raw JSON the same way, and
          // `rovodevEnableInstructions` for Rovo Dev — along with the raw
          // `enable_instructions` spelling someone copying a Rovo Dev config
          // writes. That pair is stripped for a stronger reason than the
          // others: it decides whether a third-party server's own instructions
          // are pasted into the agent's system prompt, so carrying it to a tool
          // the author never named would widen what steers the model.
          // The `crush*` OAuth, sessionless and channel keys — and the raw Crush
          // spellings someone copying a `crush.json` entry writes — are
          // re-merged by the crush generator the same way; the client secret
          // among them is the reason they must not reach any other tool.
          // `poolAllow` is Pool's approval allowlist, re-merged by the pool
          // generator the same way; it is an approval decision only Pool reads.
          // `zcodeOauth` is ZCode's OAuth block, re-merged by the zcode
          // generators the same way; it may carry a client secret. `zeroOauth`
          // is the same arrangement for Zero, `factorydroidOauth` for Factory
          // Droid, and `dshOauth` for DeepSeek Harness. `devinOauthClientSecret`
          // and the raw `oauthClientSecret` hold Devin's client secret, which
          // the devin generators read back themselves. The `copilotcliOauth*`
          // keys — and the raw `oauthPublicClient` / `oauthGrantType` an earlier
          // Copilot CLI import left or a copied Copilot CLI entry holds — are
          // re-merged by the copilotcli generator; only Copilot CLI's OAuth flow
          // reads them. `copilotcliOidc` and the raw `oidc` are the same
          // arrangement: the flag makes Copilot CLI attach an OIDC token to
          // the server, which no other tool's config should ask for.
          // `enabled` is stripped because OpenCode, Kilo, Grok Build
          // and Goose have a NATIVE `enabled` field with different semantics a
          // leaked value would silently collide with.
          return [
            serverName,
            withoutKeys(serverConfig, [
              "targets",
              "description",
              "exposed",
              "envVars",
              "experimentalEnvironment",
              "experimental_environment",
              "codexcliTools",
              "musecodeMode",
              "rovodevEnableInstructions",
              "enable_instructions",
              "crushOauth",
              "crushOauthClientId",
              "crushOauthClientSecret",
              "crushOauthCallbackPort",
              "crushSessionless",
              "crushChannelEnabled",
              "crushChannelReply",
              "poolAllow",
              "zcodeOauth",
              "zeroOauth",
              "factorydroidOauth",
              "dshOauth",
              "devinOauthClientSecret",
              "oauthClientSecret",
              "copilotcliOauthPublicClient",
              "copilotcliOauthGrantType",
              "copilotcliOauthRedirectPath",
              "oauthPublicClient",
              "oauthGrantType",
              "copilotcliOidc",
              "oidc",
              "oauth_client_id",
              "oauth_client_secret",
              "oauth_callback_port",
              "sessionless",
              "channel_enabled",
              "channel_reply",
              "enabled",
            ]),
          ];
        }),
    );
  }

  /**
   * Create a new RulesyncMcp with specified fields stripped from each server config.
   * Returns the same instance if no fields need stripping.
   */
  stripMcpServerFields(fields: string[]): RulesyncMcp {
    if (fields.length === 0) return this;

    const filteredServers = Object.fromEntries(
      Object.entries(this.json.mcpServers).map(([name, config]) => [
        name,
        Object.fromEntries(Object.entries(config).filter(([key]) => !fields.includes(key))),
      ]),
    );

    return new RulesyncMcp({
      outputRoot: this.outputRoot,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      fileContent: JSON.stringify({ mcpServers: filteredServers }, null, 2),
    });
  }

  getJson(): RulesyncMcpConfig {
    return this.json;
  }

  /**
   * Build the effective MCP config for one tool target:
   *
   * 1. Filter shared servers by the DEPRECATED per-server `targets` field
   *    (missing/`["*"]` means every tool). A deprecation warning points at
   *    the tool-scoped blocks that replace it.
   * 2. Overlay the tool-scoped `{toolname}.mcpServers` block(s): a named
   *    entry replaces/adds the shared server wholesale for this tool; `null`
   *    removes it.
   *
   * Targets that share one output file resolve identically so the shared
   * file's content never depends on which of them generates last — see
   * `resolveMcpTarget` for the alias groups (kiro trio, claudecode/-legacy,
   * the Antigravity pair, and the project-scope Claude Code / Command Code
   * pair, which is why the scope is part of the resolution).
   *
   * Returns the same instance when neither mechanism is used.
   */
  forTarget({
    toolTarget,
    global = false,
    logger,
  }: {
    toolTarget: ToolTarget;
    global?: boolean;
    logger?: Logger;
  }): RulesyncMcp {
    const { blockKeys, acceptedTargetNames } = resolveMcpTarget({ toolTarget, global });
    const json: Record<string, unknown> = this.json;
    const sharedServers = this.json.mcpServers ?? {};

    const serverNamesWithTargets = Object.entries(sharedServers)
      .filter(([, serverConfig]) => serverConfig.targets !== undefined)
      .map(([serverName]) => serverName);
    if (serverNamesWithTargets.length > 0) {
      this.warnTargetsDeprecationOnce({ serverNamesWithTargets, logger });
    }

    // Blocks authored under a name that always resolves to another key
    // (e.g. "kiro-cli" instead of "kiro") are never read — surface that
    // instead of silently ignoring them.
    for (const ignoredKey of MCP_IGNORED_ALIAS_SOURCE_KEYS) {
      if (!isRecord(json[ignoredKey])) continue;
      this.warnOncePerFile(
        `alias:${ignoredKey}`,
        `The "${ignoredKey}" block in ${join(this.relativeDirPath, this.relativeFilePath)} is ignored. Author it under the "${MCP_BLOCK_KEY_ALIASES[ignoredKey]}" key instead.`,
        logger,
      );
    }

    const toolBlockKeys = Object.keys(json).filter((key) => MCP_TOOL_BLOCK_KEYS.has(key));

    if (serverNamesWithTargets.length === 0 && toolBlockKeys.length === 0) {
      return this;
    }

    const effectiveServers: Record<string, unknown> = Object.fromEntries(
      Object.entries(sharedServers).filter(([, serverConfig]) => {
        const targets = serverConfig.targets;
        if (targets === undefined) return true;
        // `this.json` is the raw source, which the schema's alias rewrite never
        // touches, so a deprecated alias (`grokcli`) is resolved here.
        return resolveToolTargetAliasesInList({ names: targets, logger }).some(
          (target) => target === "*" || acceptedTargetNames.has(target),
        );
      }),
    );

    for (const blockKey of blockKeys) {
      const toolBlock = json[blockKey];
      const toolServers =
        isRecord(toolBlock) && isRecord(toolBlock.mcpServers) ? toolBlock.mcpServers : undefined;
      for (const [serverName, serverConfig] of Object.entries(toolServers ?? {})) {
        // Defense in depth: parseJsonc already drops prototype-pollution
        // keys, but this bracket assignment must never rely on that.
        if (isPrototypePollutionKey(serverName)) continue;
        if (serverConfig === null) {
          delete effectiveServers[serverName];
        } else {
          effectiveServers[serverName] = serverConfig;
        }
      }
    }

    // Strip every tool-scoped block so translators that spread the whole
    // rulesync JSON into their output (e.g. Junie) never leak other tools'
    // blocks into a generated config.
    const rest = Object.fromEntries(
      Object.entries(json).filter(([key]) => !MCP_TOOL_BLOCK_KEYS.has(key)),
    );
    // Tool-wide fields the target's translator reads from its own block (e.g.
    // Qwen Code's server allow/deny lists) are carried through under that
    // block's key; every other field of the block has been resolved above.
    const retainedBlocks: Record<string, Record<string, unknown>> = {};
    for (const blockKey of blockKeys) {
      const toolBlock = json[blockKey];
      const retainedFields = MCP_TOOL_BLOCK_RETAINED_FIELDS[blockKey];
      if (!isRecord(toolBlock) || retainedFields === undefined) continue;
      const retained = Object.fromEntries(
        retainedFields
          .filter((field) => field in toolBlock)
          .map((field) => [field, toolBlock[field]]),
      );
      if (Object.keys(retained).length > 0) {
        retainedBlocks[blockKey] = retained;
      }
    }

    return new RulesyncMcp({
      outputRoot: this.outputRoot,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      fileContent: JSON.stringify(
        { ...rest, ...retainedBlocks, mcpServers: effectiveServers },
        null,
        2,
      ),
    });
  }

  /**
   * The deprecation warning would otherwise repeat once per generated tool
   * target (a full `--targets "*"` run creates one RulesyncMcp per target),
   * so it is deduplicated per source file path.
   */
  private warnTargetsDeprecationOnce({
    serverNamesWithTargets,
    logger,
  }: {
    serverNamesWithTargets: string[];
    logger?: Logger;
  }): void {
    this.warnOncePerFile(
      "targets-deprecation",
      `The per-server "targets" field in ${join(this.relativeDirPath, this.relativeFilePath)} is deprecated (servers: ${serverNamesWithTargets.join(", ")}). Author tool-scoped "{toolname}.mcpServers" blocks instead.`,
      logger,
    );
  }

  private warnOncePerFile(kind: string, message: string, logger?: Logger): void {
    const dedupeKey = `${this.getFilePath()}#${kind}`;
    if (warnedOnceKeys.has(dedupeKey)) return;
    warnedOnceKeys.add(dedupeKey);
    logger?.warn(message);
  }
}

/**
 * All keys that may hold a tool-scoped `{toolname}.mcpServers` block. Derived
 * from the MCP processor's target tuple so a newly added MCP-capable tool is
 * covered automatically.
 */
const MCP_TOOL_BLOCK_KEYS: ReadonlySet<string> = new Set(mcpProcessorToolTargetTuple);

/**
 * Tool-wide (not per-server) fields of a tool-scoped block that `forTarget`
 * keeps for that tool's own translator instead of stripping with the rest of
 * the block. Only fields a translator maps into the generated config belong
 * here, so translators that spread the whole rulesync JSON never see them.
 */
const MCP_TOOL_BLOCK_RETAINED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  qwencode: ["allowed", "excluded"],
};

/**
 * Targets whose `{toolname}.mcpServers` block key is ALWAYS another target's
 * key (at every scope): `claudecode-legacy` is a deprecated alias of
 * `claudecode`, and the Kiro IDE/CLI targets share the `kiro` block because
 * all three write the same `.kiro/settings/mcp.json` at both scopes. Blocks
 * authored under these source names are never read (a warning is emitted).
 */
const MCP_BLOCK_KEY_ALIASES: Partial<Record<string, string>> = {
  "claudecode-legacy": "claudecode",
  "kiro-cli": "kiro",
  "kiro-ide": "kiro",
  // Qoder CN writes the same project `.mcp.json` as Qoder in Qoder's shape.
  qodercn: "qoder",
  // Rovo CLI writes Rovo Dev's `mcp.json` shape under `~/.rovo/`.
  rovo: "rovodev",
};

const MCP_IGNORED_ALIAS_SOURCE_KEYS = Object.keys(MCP_BLOCK_KEY_ALIASES);

/** Targets that share the project-root `.mcp.json` with Claude Code. */
const PROJECT_SHARED_ROOT_MCP_TARGETS = [
  "claudecode",
  "claudecode-legacy",
  "codebuddy",
  "commandcode",
  "qoder",
  "qodercn",
  "bb",
  "copilot",
] as const;

const PROJECT_SHARED_ROOT_MCP_TARGET_SET: ReadonlySet<string> = new Set(
  PROJECT_SHARED_ROOT_MCP_TARGETS,
);

const PROJECT_SHARED_ROOT_MCP_BLOCK_KEYS: readonly string[] = [
  ...new Set(
    PROJECT_SHARED_ROOT_MCP_TARGETS.map((target) => MCP_BLOCK_KEY_ALIASES[target] ?? target),
  ),
];

type McpTargetResolution = {
  /** Tool-scoped block keys applied in order (a later block wins per server). */
  blockKeys: readonly string[];
  /** Names accepted by the deprecated per-server `targets` filter. */
  acceptedTargetNames: ReadonlySet<string>;
};

/**
 * Resolve which tool-scoped blocks a target reads and which deprecated
 * `targets` names match it. Targets that share one output file must resolve
 * identically, otherwise the shared file's content would depend on which
 * target happened to generate last:
 *
 * - `claudecode-legacy` aliases `claudecode`; the Kiro trio shares `kiro`
 *   (same output file at both scopes).
 * - `antigravity-ide` / `antigravity-cli` share their output file at BOTH
 *   scopes — `.agents/mcp_config.json` (project) and
 *   `~/.gemini/config/mcp_config.json` (global; both global subdirs are
 *   `config`) — so both targets always apply both blocks in a fixed order
 *   (`antigravity-ide` first, `antigravity-cli` second — the CLI block wins
 *   per server on conflict).
 * - `qodercn` reads the `qoder` block at both scopes (Qoder CN writes Qoder's
 *   shape; its project file is Qoder's `.mcp.json`).
 * - `rovo` reads the `rovodev` block (Rovo CLI writes Rovo Dev's shape under
 *   `~/.rovo/`), but `targets: ["rovodev"]` names only `rovodev`: to reach
 *   `rovo`, name it explicitly or use `*`.
 * - `claudecode` (and its legacy alias), `codebuddy`, `commandcode`, `qoder`
 *   (with `qodercn`), `bb` and `copilot` share the root `.mcp.json` in PROJECT
 *   mode only (their global files differ: `~/.claude.json`,
 *   `~/.codebuddy/.mcp.json`, `~/.commandcode/mcp.json`,
 *   `~/.qoder/settings.json` and `~/.copilot/mcp-config.json`; `bb` has no
 *   global MCP file), so in project mode they all apply the `claudecode`,
 *   `codebuddy`, `commandcode`, `qoder`, `bb` and `copilot` blocks in that
 *   fixed order (a later block wins per server on conflict); in global mode
 *   each reads its own block.
 * - `copilot` and `copilotcli` share `~/.copilot/mcp-config.json` (and the
 *   `disabledMcpServers` toggle in `~/.copilot/settings.json`) in GLOBAL mode
 *   only (their project files differ: `.mcp.json` and `.github/mcp.json`), so
 *   in global mode both apply the `copilot` and `copilotcli` blocks in that
 *   fixed order (the CLI block wins per server on conflict); in project mode
 *   `copilotcli` reads its own block.
 */
function resolveMcpTarget({
  toolTarget,
  global,
}: {
  toolTarget: ToolTarget;
  global: boolean;
}): McpTargetResolution {
  if (!global && PROJECT_SHARED_ROOT_MCP_TARGET_SET.has(toolTarget)) {
    return {
      blockKeys: PROJECT_SHARED_ROOT_MCP_BLOCK_KEYS,
      acceptedTargetNames: PROJECT_SHARED_ROOT_MCP_TARGET_SET,
    };
  }
  if (global && (toolTarget === "copilot" || toolTarget === "copilotcli")) {
    return {
      blockKeys: ["copilot", "copilotcli"],
      acceptedTargetNames: new Set(["copilot", "copilotcli"]),
    };
  }
  if (toolTarget === "claudecode" || toolTarget === "claudecode-legacy") {
    return {
      blockKeys: ["claudecode"],
      acceptedTargetNames: new Set(["claudecode", "claudecode-legacy"]),
    };
  }
  if (toolTarget === "kiro" || toolTarget === "kiro-cli" || toolTarget === "kiro-ide") {
    return {
      blockKeys: ["kiro"],
      acceptedTargetNames: new Set(["kiro", "kiro-cli", "kiro-ide"]),
    };
  }
  if (toolTarget === "antigravity-ide" || toolTarget === "antigravity-cli") {
    return {
      blockKeys: ["antigravity-ide", "antigravity-cli"],
      acceptedTargetNames: new Set(["antigravity-ide", "antigravity-cli"]),
    };
  }
  const aliasedBlockKey = MCP_BLOCK_KEY_ALIASES[toolTarget];
  if (aliasedBlockKey !== undefined) {
    return { blockKeys: [aliasedBlockKey], acceptedTargetNames: new Set([toolTarget]) };
  }
  return { blockKeys: [toolTarget], acceptedTargetNames: new Set([toolTarget]) };
}

/**
 * Deduplication set for once-per-source-file warnings, keyed by
 * `<absolute file path>#<warning kind>`. Never cleared: rulesync CLI runs
 * are one-shot processes, and in a long-lived embedding (the rulesync MCP
 * server) repeating the same warning per generate would only add noise.
 */
const warnedOnceKeys = new Set<string>();
