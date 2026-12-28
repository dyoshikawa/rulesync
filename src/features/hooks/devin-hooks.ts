import { join } from "node:path";

import {
  DEVIN_CONFIG_FILE_NAME,
  DEVIN_DIR,
  DEVIN_GLOBAL_CONFIG_DIR_PATH,
  DEVIN_HOOKS_V1_FILE_NAME,
} from "../../constants/devin-paths.js";
import {
  CANONICAL_TO_DEVIN_EVENT_NAMES,
  DEVIN_HOOK_EVENTS,
  DEVIN_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Devin Local hook events that have no `matcher` field.
 *
 * Devin matches `matcher` against the event's `tool_name`, which is only
 * meaningful for the tool/permission lifecycle events
 * (`PreToolUse`/`PostToolUse`/`PermissionRequest`). `PreCompact` takes a
 * `manual` / `auto` trigger matcher instead. The other session, turn, and
 * compaction events are matcher-less; any matcher defined on them is dropped
 * with a warning.
 */
const DEVIN_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "sessionStart",
  "sessionEnd",
  "stop",
  "beforeSubmitPrompt",
  "postCompact",
  // `SessionTitle` has no `tool_name` to match against either.
  "sessionTitle",
]);

export const DEVIN_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: DEVIN_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_DEVIN_EVENT_NAMES,
  toolToCanonicalEventNames: DEVIN_TO_CANONICAL_EVENT_NAMES,
  // Devin documents plain `./script.sh` commands with no project-directory
  // variable, so commands are emitted verbatim.
  projectDirVar: "",
  supportedHookTypes: new Set(["command", "prompt"]),
  noMatcherEvents: DEVIN_NO_MATCHER_EVENTS,
  // Devin CLI v3000.11.205+ also accepts a matcher written as a list of
  // strings that matches any of them. Only the changelog documents it (the
  // hooks docs still describe a regex string), so a hand-written list is read
  // back as the equivalent regex alternation and generation keeps writing the
  // documented string form.
  // https://docs.devin.ai/cli/changelog/stable
  importsListMatcher: true,
  // Devin CLI v3000.11.205+ reads a per-hook `fail_closed: true`, which blocks
  // the action a hook guards when the hook itself fails to run instead of going
  // ahead without it — the canonical `failClosed` semantics. Only the changelog
  // documents the flag so far, and it names no event restriction, so it is
  // carried on every hook entry.
  // https://docs.devin.ai/cli/changelog/stable
  booleanPassthroughFields: [{ canonical: "failClosed", tool: "fail_closed" }],
  // Devin tests `matcher` as a regex.
  // https://docs.devin.ai/cli/extensibility/hooks/overview
  joinsUnmatchableNameLists: true,
};

/**
 * Hooks generator for Devin Local (native `.devin/` hooks).
 *
 * Devin Local adopts a Claude-Code-style lifecycle hooks model: each event maps
 * to an array of `{ matcher?, hooks: [{ type, command|prompt, timeout? }] }`
 * matcher groups.
 *
 * - Project scope: `.devin/hooks.v1.json`. This is a standalone file whose top
 *   level IS the event map (no wrapper key).
 * - Global scope: `~/.config/devin/config.json` under the `"hooks"` key. This
 *   file is shared with the permissions (`permissions`) feature (MCP moved to
 *   the dedicated mcp_config.json in v3000.3), so reads and writes merge into
 *   the existing JSON and the file is never deleted in global mode.
 *
 * @see https://docs.devin.ai/cli/extensibility/hooks/overview
 */
export class DevinHooks extends ToolHooks {
  /**
   * The project standalone `hooks.v1.json` is owned wholesale by rulesync and
   * may be deleted as an orphan. The global `config.json` is shared with the MCP
   * and permissions features, so it must never be deleted.
   */
  override isDeletable(): boolean {
    return this.getRelativeFilePath() !== DEVIN_CONFIG_FILE_NAME;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    if (global) {
      return {
        relativeDirPath: DEVIN_GLOBAL_CONFIG_DIR_PATH,
        relativeFilePath: DEVIN_CONFIG_FILE_NAME,
      };
    }
    return {
      relativeDirPath: DEVIN_DIR,
      relativeFilePath: DEVIN_HOOKS_V1_FILE_NAME,
    };
  }

  /**
   * The converter config for this file. The plugin bundle overrides it to
   * anchor relative commands to the plugin root.
   */
  protected static getConverterConfig(): ToolHooksConverterConfig {
    return DEVIN_CONVERTER_CONFIG;
  }

  protected static override getMissingFileContent(): string {
    return "{}";
  }

  protected static override getDeletionFileContent(): string {
    return "{}";
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<DevinHooks> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);

    const config = rulesyncHooks.getJson();
    const devinHooks = canonicalToToolHooks({
      config,
      toolOverrideHooks: config.devin?.hooks,
      converterConfig: this.getConverterConfig(),
      logger,
    });

    let fileContent: string;
    if (global) {
      // Global hooks live under the `hooks` key of the shared config.json, which
      // also carries `permissions` from the permissions feature, so
      // read-modify-write and preserve the sibling keys.
      const existingContent =
        (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
      fileContent = applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "hooks",
        existingContent,
        patch: { hooks: devinHooks },
        filePath,
      });
    } else {
      // The project hooks.v1.json is dedicated to hooks, so any existing content
      // is fully replaced; the write happens later in `writeAiFiles`.
      fileContent = JSON.stringify(devinHooks, null, 2);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: unknown = this.parseFileContentOrThrow({
      displayName: "Devin",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });

    // In config.json the hooks live under the `hooks` key; in the standalone
    // hooks.v1.json the event map is the entire file.
    const isConfigFile = this.getRelativeFilePath() === DEVIN_CONFIG_FILE_NAME;
    const events = isConfigFile
      ? isRecord(parsed) && isRecord(parsed.hooks)
        ? parsed.hooks
        : {}
      : parsed;

    const hooks = toolHooksToCanonical({
      hooks: events,
      converterConfig: (this.constructor as typeof DevinHooks).getConverterConfig(),
      logger,
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey: "devin" }),
        null,
        2,
      ),
    });
  }
}
