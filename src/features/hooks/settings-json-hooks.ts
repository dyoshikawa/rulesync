import { join } from "node:path";

import type { HooksConfig } from "../../types/hooks.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { readPreviouslyOwnedHooks } from "./hooks-ownership-lock.js";
import { mergeGeneratedHookLists } from "./preserve-unowned-hook-commands.js";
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
 * The tool-specific half of a Claude-Code-compatible `settings.json` hooks
 * adapter. Everything else — reading the file, merging the `hooks` key into it
 * through the shared-config gateway, converting in both directions with the
 * shared converter, deletion — is the same for every such tool and lives in
 * {@link SettingsJsonHooks}.
 */
export type SettingsJsonHooksSpec = {
  /** How the tool is named in error messages ("Cortex Code", "Continue"). */
  readonly displayName: string;
  /**
   * The tool's override key in `.rulesync/hooks.*` (`cortexcode` for
   * `cortexcode.hooks`): read on generate, and written back on import for
   * events the canonical model does not know.
   */
  readonly overrideKey: string;
  readonly converterConfig: ToolHooksConverterConfig;
  /**
   * Native event names the tool accepts in the override block, next to the
   * canonical `supportedEvents`. When set, any other override key is dropped
   * on generate instead of being written verbatim (the processor reports it
   * through `dropsUnknownOverrideEvents`), for tools whose settings schema
   * rejects the whole hooks block over one unknown key. When unset, every
   * override key is written.
   */
  readonly knownOverrideEvents?: readonly string[];
};

/**
 * Shared implementation for the tools whose hooks live under the top-level
 * `hooks` key of a JSON settings file in Claude Code's shape —
 * `{ "<Event>": [{ "matcher"?: "<regex>", "hooks": [{ "type": "command", ... }] }] }`
 * — and whose file also holds settings rulesync does not own, so generation
 * merges the `hooks` key into it (see `SHARED_CONFIG_OWNERSHIP`) instead of
 * overwriting it, and `--delete` never removes the file wholesale.
 *
 * A concrete adapter supplies its {@link SettingsJsonHooksSpec} and its
 * settable paths; the event mapping, the matcher rules and the per-hook
 * fields the tool documents are all expressed in the spec's converter config.
 * An adapter that also supports preserving unowned hooks (Claude Code) opts in
 * through {@link ToolHooks.supportsPreserveUnowned}.
 */
export abstract class SettingsJsonHooks extends ToolHooks {
  override isDeletable(): boolean {
    // The settings file carries user-managed settings beyond hooks, so it is
    // never removed wholesale; clearing hooks happens via an in-place merge.
    return false;
  }

  /** The tool-specific half of the adapter. Every concrete class overrides this. */
  static getSpec(): SettingsJsonHooksSpec {
    throw new Error(`${this.name} does not define getSpec()`);
  }

  /**
   * The converter config used for both directions. A separate hook so a
   * subclass can swap tool-specific details (e.g. the project directory
   * variable) without redefining the whole spec.
   */
  static getConverterConfig(): ToolHooksConverterConfig {
    return this.getSpec().converterConfig;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    throw new Error(`${this.name} does not define getSettablePaths()`);
  }

  /**
   * A last pass over the generated `hooks` map, after the shared converter and
   * before the merge into the settings file, for tool rules the converter
   * config cannot express (Codebuff's matcher and timeout limits). The default
   * returns the map unchanged.
   */
  static adjustGeneratedHooks({
    hooks,
  }: {
    hooks: Record<string, unknown[]>;
    logger?: Logger;
  }): Record<string, unknown[]> {
    return hooks;
  }

  /**
   * The `SHARED_CONFIG_OWNERSHIP` key the settings file is merged under. By
   * default it is derived from the settable paths; an adapter whose file is
   * declared under another tool's key (the Claude Code plugin bundle) overrides
   * it.
   */
  static getSharedFileKey(paths: ToolHooksSettablePaths): string {
    return sharedConfigFileKey(paths);
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    preserveUnowned = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<SettingsJsonHooks> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);

    const config = rulesyncHooks.getJson();
    const generatedHooks = this.adjustGeneratedHooks({
      hooks: canonicalToToolHooks({
        config,
        toolOverrideHooks: knownOverrideHooks({
          hooks: overrideHooksOf({ config, overrideKey: this.getSpec().overrideKey }),
          spec: this.getSpec(),
        }),
        converterConfig: this.getConverterConfig(),
        logger,
      }),
      logger,
    });
    const preserving = preserveUnowned && this.supportsPreserveUnowned();
    const previouslyOwned = preserving
      ? await readPreviouslyOwnedHooks({ outputRoot, relativeDirPath: paths.relativeDirPath })
      : undefined;
    const merged = mergeGeneratedHookLists({
      existingContent,
      generatedHooks,
      shape: "matcher-groups",
      preserveUnowned: preserving,
      previouslyOwned,
      logger,
    });
    const fileContent = applySharedConfigPatch({
      fileKey: this.getSharedFileKey(paths),
      feature: "hooks",
      existingContent,
      patch: { hooks: merged.hooks },
      filePath,
      logger,
    });
    return this.instantiate({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      ownedHookRefs: preserving ? merged.owned : undefined,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const ctor = this.constructor as typeof SettingsJsonHooks;
    const spec = ctor.getSpec();
    const configPath = join(this.getRelativeDirPath(), this.getRelativeFilePath());
    let settings: Record<string, unknown>;
    try {
      // Fail closed on an unparseable root rather than reading a partial file.
      settings = parseSharedConfig({
        format: "json",
        fileContent: this.getFileContent(),
        filePath: configPath,
        invalidRootPolicy: "error",
      });
    } catch (error) {
      // `parseSharedConfig` carries the bare reason as `cause` so the file is
      // named once, by this prefix, rather than by both.
      const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      throw new Error(
        `Failed to parse ${spec.displayName} hooks content in ${configPath}: ${formatError(reason)}`,
        { cause: error },
      );
    }
    const hooks = toolHooksToCanonical({
      logger,
      hooks: settings.hooks,
      converterConfig: ctor.getConverterConfig(),
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey: spec.overrideKey }),
        null,
        2,
      ),
    });
  }
}

/**
 * The override hooks the tool can take: all of them, unless the spec lists
 * {@link SettingsJsonHooksSpec.knownOverrideEvents}, in which case only those
 * native names and the supported events, by their canonical or native name, are
 * kept. (The converter reads such a native name as its canonical event.)
 */
function knownOverrideHooks({
  hooks,
  spec,
}: {
  hooks: HooksConfig["hooks"] | undefined;
  spec: SettingsJsonHooksSpec;
}): HooksConfig["hooks"] | undefined {
  if (hooks === undefined || spec.knownOverrideEvents === undefined) {
    return hooks;
  }
  const known: Set<string> = new Set([
    ...spec.converterConfig.supportedEvents,
    ...spec.knownOverrideEvents,
  ]);
  const { toolToCanonicalEventNames } = spec.converterConfig;
  return Object.fromEntries(
    Object.entries(hooks).filter(
      ([event]) =>
        known.has(event) ||
        known.has(lookupOwn({ record: toolToCanonicalEventNames, key: event }) ?? event),
    ),
  );
}

/**
 * The `hooks` map of a tool's override block (`config.<overrideKey>.hooks`),
 * or `undefined` when the block states none. The schema keeps every override
 * block loose, so the lookup goes through the record form.
 */
export function overrideHooksOf({
  config,
  overrideKey,
}: {
  config: HooksConfig;
  overrideKey: string;
}): HooksConfig["hooks"] | undefined {
  const override = lookupOwn({ record: config as Record<string, unknown>, key: overrideKey });
  if (!isPlainObject(override)) {
    return undefined;
  }
  const hooks = override.hooks;
  return isPlainObject(hooks) ? (hooks as HooksConfig["hooks"]) : undefined;
}
