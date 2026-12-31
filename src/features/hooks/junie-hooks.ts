import { join } from "node:path";

import { JUNIE_DIR, JUNIE_HOOKS_FILE_NAME } from "../../constants/junie-paths.js";
import {
  CANONICAL_TO_JUNIE_EVENT_NAMES,
  JUNIE_HOOK_EVENTS,
  JUNIE_TO_CANONICAL_EVENT_NAMES,
  type HookType,
} from "../../types/hooks.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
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

// Junie CLI applies matchers to `SessionStart`, `ModelResolve` (workflow
// phase), `SessionEnd`, `PreToolUse`, `PostToolUse`, `PermissionRequest` and
// `StopFailure`; `UserPromptSubmit`
// (beforeSubmitPrompt) and `Stop` (stop) are matcher-less and always run, so
// any matcher on those events is dropped to match the upstream capability. See https://junie.jetbrains.com/docs/junie-cli-hooks.html
const JUNIE_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set(["beforeSubmitPrompt", "stop"]);

// Junie runs in-process `type: "model"` hooks (a `model` plus an optional
// `effort`) on `ModelResolve` only; every other event runs `command` hooks
// only, so a `model` hook authored elsewhere is skipped with a warning.
// https://junie.jetbrains.com/docs/junie-cli-hooks.html
const JUNIE_COMMAND_ONLY: ReadonlySet<HookType> = new Set(["command"]);
const JUNIE_EVENT_HOOK_TYPES: Readonly<Partial<Record<string, ReadonlySet<HookType>>>> =
  Object.fromEntries(
    JUNIE_HOOK_EVENTS.map((event) => [
      event,
      event === "modelResolve" ? new Set<HookType>(["command", "model"]) : JUNIE_COMMAND_ONLY,
    ]),
  );

export const JUNIE_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: JUNIE_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_JUNIE_EVENT_NAMES,
  toolToCanonicalEventNames: JUNIE_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  // Junie CLI hooks support `type: "command"` everywhere and `type: "model"`
  // on `ModelResolve`; other types are dropped so generation matches the
  // declared capability.
  supportedHookTypes: new Set(["command", "model"]),
  eventHookTypes: JUNIE_EVENT_HOOK_TYPES,
  // `model` is not a canonical type other tools import, so it is mapped here
  // only: a Junie model hook keeps its `model` / `effort` on import instead of
  // degrading into an empty command hook.
  importedHookTypeAliases: { model: "model" },
  noMatcherEvents: JUNIE_NO_MATCHER_EVENTS,
  // Matcher-entry fields: `when` restricts when the entry's hooks run (AND
  // with `matcher`), so hooks with different conditions go into separate
  // entries and an entry with an unusable `when` is skipped on import rather
  // than widened. `id` only names the entry; an unusable one is dropped.
  groupPassthroughFields: [
    {
      canonical: "id",
      tool: "id",
      valueType: "string",
      subdividesGroup: true,
      onInvalidImport: "drop-field",
    },
    { canonical: "when", tool: "when", valueType: "object", subdividesGroup: true },
  ],
  // Junie hook objects support `blockOnError` (block the action on hook failure)
  // and `async` (run in the background). `blockOnError` maps onto the canonical
  // `failClosed` field (shared with Cursor's identical semantics); `async` maps
  // onto the canonical `async` field. `strictJsonOutput` (a Junie extension
  // requiring non-empty stdout to be a JSON object) keeps its name.
  // https://junie.jetbrains.com/docs/junie-cli-hooks.html
  booleanPassthroughFields: [
    { canonical: "failClosed", tool: "blockOnError" },
    { canonical: "async", tool: "async" },
    { canonical: "strictJsonOutput", tool: "strictJsonOutput" },
  ],
  // Junie tests `matcher` as a regex.
  // https://junie.jetbrains.com/docs/junie-cli-hooks.html
  joinsUnmatchableNameLists: true,
};

export class JunieHooks extends ToolHooks {
  override isDeletable(): boolean {
    // ~/.junie/config.json is the user's primary Junie CLI config and holds
    // other user settings besides hooks; it must never be deleted.
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Junie CLI only runs user-scope hooks, so generation always targets
    // `~/.junie/config.json`. In global mode the same relative path is
    // resolved under the user home; project hooks are ignored by Junie.
    return { relativeDirPath: JUNIE_DIR, relativeFilePath: JUNIE_HOOKS_FILE_NAME };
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
  }): Promise<JunieHooks> {
    const paths = JunieHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    let settings: Record<string, unknown>;
    try {
      settings = JSON.parse(blankBom(existingContent));
    } catch (error) {
      throw new Error(
        `Failed to parse existing Junie config at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
    const config = rulesyncHooks.getJson();
    const junieHooks = canonicalToToolHooks({
      config,
      toolOverrideHooks: config.junie?.hooks,
      converterConfig: JUNIE_CONVERTER_CONFIG,
      logger,
    });
    const merged = { ...settings, hooks: junieHooks };
    const fileContent = JSON.stringify(merged, null, 2);
    return new JunieHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const settings: { hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Junie",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = toolHooksToCanonical({
      hooks: settings.hooks,
      converterConfig: JUNIE_CONVERTER_CONFIG,
      logger,
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey: "junie" }),
        null,
        2,
      ),
    });
  }
}
