import { GOOSE_HOOKS_DIR_PATH, GOOSE_HOOKS_FILE_NAME } from "../../constants/goose-paths.js";
import {
  CANONICAL_TO_GOOSE_EVENT_NAMES,
  GOOSE_HOOK_EVENTS,
  GOOSE_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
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

export const GOOSE_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: GOOSE_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_GOOSE_EVENT_NAMES,
  toolToCanonicalEventNames: GOOSE_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  supportedHookTypes: new Set(["command"]),
  // Goose compiles `matcher` with `Regex::new` and drops the whole rule when
  // compilation fails ("Invalid hook matcher regex; skipping rule"). A bare
  // `"*"` is not a valid regex, so emitting the canonical catch-all verbatim
  // produces a hook that never runs; an absent matcher means match-all.
  // https://github.com/aaif-goose/goose/pull/10467
  wildcardMatcherMeansAll: true,
  // Goose v1.48.0+ spells the canonical `failClosed` as `on_failure: "block"`
  // (`enum OnFailure { Allow, Block }`, lowercase) and reads it on `PreToolUse`
  // command hooks only: on every other event the field is ignored, and on
  // `PreToolUse` a value other than the two keywords makes Goose refuse the
  // whole hooks file. So `true` is emitted as "block" there and nowhere else,
  // and `false` is omitted as upstream's default.
  // https://github.com/aaif-goose/goose/blob/v1.48.0/crates/goose/src/hooks/mod.rs
  keywordPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "on_failure",
      trueValue: "block",
      falseValue: "allow",
      commandOnly: true,
      events: new Set(["preToolUse"]),
    },
  ],
  // Goose tests `matcher` as an unanchored regex.
  // https://github.com/aaif-goose/goose/blob/v1.64.0/crates/goose/src/hooks/mod.rs
  joinsUnmatchableNameLists: true,
};

/**
 * Represents a Goose lifecycle hooks file.
 *
 * Goose adopts the Open Plugins hooks spec: a plugin directory containing
 * `hooks/hooks.json` is auto-discovered at startup. rulesync emits to
 * `.agents/plugins/rulesync/hooks/hooks.json` (project) or the same path under the
 * user home (`~/.agents/plugins/rulesync/hooks/hooks.json`) in global mode.
 *
 * The JSON shape matches Claude Code's: each PascalCase event maps to an array of
 * `{ matcher, hooks: [{ type: "command", command }] }` entries.
 * @see https://goose-docs.ai/docs/guides/context-engineering/hooks/
 */
export class GooseHooks extends ToolHooks {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    return {
      relativeDirPath: GOOSE_HOOKS_DIR_PATH,
      relativeFilePath: GOOSE_HOOKS_FILE_NAME,
    };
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
  }): Promise<GooseHooks> {
    const paths = GooseHooks.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();
    const gooseHooks = canonicalToToolHooks({
      config,
      toolOverrideHooks: config.goose?.hooks,
      converterConfig: GOOSE_CONVERTER_CONFIG,
      logger,
    });
    const fileContent = JSON.stringify({ hooks: gooseHooks }, null, 2);

    return new GooseHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: { hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Goose",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    // Event keys with no canonical mapping (e.g. Goose's `PreToolUseResult`)
    // keep their native name and land in the `goose.hooks` override block via
    // `buildImportedHooksConfig`, so they survive an import-generate round
    // trip. Goose ignores event names it does not define, so a stale key such
    // as `SubagentStart` is harmless when emitted back.
    const hooks = toolHooksToCanonical({
      hooks: parsed.hooks,
      converterConfig: GOOSE_CONVERTER_CONFIG,
      logger,
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey: "goose" }),
        null,
        2,
      ),
    });
  }
}
