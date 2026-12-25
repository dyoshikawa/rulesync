import { FX_DIR, FX_HOOKS_FILE_NAME } from "../../constants/fx-paths.js";
import {
  CANONICAL_TO_FX_EVENT_NAMES,
  FX_HOOK_EVENTS,
  FX_MATCHER_HOOK_EVENTS,
  FX_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { SettingsJsonHooks, type SettingsJsonHooksSpec } from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksFromRulesyncHooksParams, ToolHooksSettablePaths } from "./tool-hooks.js";

const FX_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set(
  FX_HOOK_EVENTS.filter((event) => !FX_MATCHER_HOOK_EVENTS.includes(event)),
);

/**
 * fx sets `$FX_PROJECT_DIR` (and `$CLAUDE_PROJECT_DIR`) for every hook, so
 * dot-relative scripts are anchored to it. Matchers are written as-is: fx
 * matches Claude Code's tool names (`Bash`, `Edit`, `Write`, ...) against its
 * own tools (`shell`, `edit_file`, ...). Only `command` hooks run; fx reports
 * `http`, `prompt`, `agent` and `mcp_tool` hooks as not supported yet. Of the
 * handler fields fx reads, `timeout` (seconds), `args` (exec form) and
 * `onFailure` round-trip; `async` is not forwarded because fx still waits for
 * such a hook and reports it. An exec-form command (`args` present) is spawned
 * as is, with no shell and no variable expansion, from the session's working
 * directory, so it is written as authored rather than anchored with a
 * `${FX_PROJECT_DIR}` placeholder fx would never substitute.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/config.zig
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/match.zig
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/engine.zig
 */
const FX_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: FX_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_FX_EVENT_NAMES,
  toolToCanonicalEventNames: FX_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "$FX_PROJECT_DIR",
  prefixDotRelativeCommandsOnly: true,
  leavesExecFormCommandsVerbatim: true,
  noMatcherEvents: FX_NO_MATCHER_EVENTS,
  supportedHookTypes: new Set(["command"]),
  keywordPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "onFailure",
      trueValue: "block",
      falseValue: "continue",
      hookTypes: new Set(["command"]),
    },
  ],
  arrayPassthroughFields: [{ canonical: "args", tool: "args", commandOnly: true }],
  // fx reads a matcher of `[A-Za-z0-9_|]` as exact names and any other as a regex.
  // https://github.com/vercel-labs/fx/blob/v0.0.21/src/hooks/match.zig
  joinsUnmatchableNameLists: true,
};

const FX_SPEC: SettingsJsonHooksSpec = {
  displayName: "fx",
  overrideKey: "fx",
  converterConfig: FX_CONVERTER_CONFIG,
};

/**
 * fx hooks.
 *
 * fx reads hooks from the top-level `hooks` key of `.fx/hooks.json` (project)
 * and `~/.fx/hooks.json` (user), in the Claude-Code shape:
 * `{ "<Event>": [{ "matcher"?: "<pattern>", "hooks": [{ "type": "command",
 * "command": "...", "timeout"?: <seconds> }] }] }`. Project hooks run only in
 * a folder trusted with `fx hook trust`. The user file may also hold
 * `workspaces` and `claude_settings`, so generation merges the `hooks` key
 * into either file (see `SHARED_CONFIG_OWNERSHIP`) instead of overwriting it.
 * fx ignores a user file that the group or others can write, so the user file
 * is written with mode 0600.
 *
 * fx has no hooks page on fx.sh yet, so this follows the hook loader shipped
 * in the stable v0.0.19 and v0.0.20 releases.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/core/hooks_host/loader.zig
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/config.zig
 */
export class FxHooks extends SettingsJsonHooks {
  /** Set for the user file, which fx refuses when the group or others can write it. */
  private ownerOnly = false;

  static override getSpec(): SettingsJsonHooksSpec {
    return FX_SPEC;
  }

  static override getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // The same relative path is used for both scopes; the processor supplies
    // the home directory as outputRoot in global mode.
    return { relativeDirPath: FX_DIR, relativeFilePath: FX_HOOKS_FILE_NAME };
  }

  static override async fromRulesyncHooks(
    params: ToolHooksFromRulesyncHooksParams & { global?: boolean; logger?: Logger },
  ): Promise<FxHooks> {
    const hooks = (await super.fromRulesyncHooks(params)) as FxHooks;
    hooks.ownerOnly = params.global === true;
    return hooks;
  }

  /**
   * fx refuses a user hooks file that the group or others can write.
   * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/core/hooks_host/loader.zig
   */
  override getFileMode(): number | undefined {
    return this.ownerOnly ? 0o600 : undefined;
  }

  /**
   * The user file gets 0600 even when its content is unchanged, so a file
   * left group- or world-writable (0664, 0775, ...) is not kept as one fx
   * ignores.
   */
  override enforcesFileMode(): boolean {
    return this.ownerOnly;
  }
}
