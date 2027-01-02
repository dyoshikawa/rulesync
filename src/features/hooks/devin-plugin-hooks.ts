import { join, posix, win32 } from "node:path";

import {
  DEVIN_PLUGIN_EXTRA_HOOKS_FILE_PATH,
  DEVIN_PLUGIN_HOOKS_FILE_NAME,
  DEVIN_PLUGIN_MANIFEST_DIR,
  DEVIN_PLUGIN_MANIFEST_FILE_NAME,
} from "../../constants/plugin-paths.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, resolvedPathEscapesRoot } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { DEVIN_CONVERTER_CONFIG, DevinHooks } from "./devin-hooks.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type {
  ToolHooksFromFileParams,
  ToolHooksFromRulesyncHooksParams,
  ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Plugin hook scripts ship inside the plugin, so a dot-relative command is
 * anchored to the plugin install directory rather than run against the
 * consumer's workspace. Devin CLI v3000.5.20+ sets `DEVIN_PLUGIN_ROOT` in the
 * environment of hooks contributed by a plugin, and runs `command` as a shell
 * command, so the quoted `"${DEVIN_PLUGIN_ROOT:?}"/...` form expands there.
 * The `:?` makes an older CLI, which leaves the variable empty, stop the hook
 * with an error rather than run `/scripts/...` from the filesystem root. Bare
 * commands such as `npx prettier --write` are left intact.
 *
 * `DEVIN_PLUGIN_ROOT` is chosen over the shorter `PLUGIN_ROOT` (v3000.11.92+)
 * because it is the Devin-native name and works on older CLI versions. On
 * import, `PLUGIN_ROOT` and `CLAUDE_PLUGIN_ROOT` (which Devin also sets for
 * Claude Code plugin hooks) are converted back to `./` too.
 *
 * @see https://docs.devin.ai/cli/changelog/stable
 * @see https://docs.devin.ai/cli/extensibility/hooks/overview
 */
export const DEVIN_PLUGIN_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  ...DEVIN_CONVERTER_CONFIG,
  projectDirVar: "$DEVIN_PLUGIN_ROOT",
  failsClosedOnEmptyProjectDirVar: true,
  prefixDotRelativeCommandsOnly: true,
  importedProjectDirVarAliases: ["$PLUGIN_ROOT", "$CLAUDE_PLUGIN_ROOT"],
};

const MANIFEST_PATH = posix.join(DEVIN_PLUGIN_MANIFEST_DIR, DEVIN_PLUGIN_MANIFEST_FILE_NAME);

/** Whether a manifest path is spelled outside the plugin, which Devin drops. */
function isUnsafePluginPath(path: string): boolean {
  return (
    path.trim() === "" ||
    path.startsWith("~") ||
    posix.isAbsolute(path) ||
    win32.isAbsolute(path) ||
    path.split(/[\\/]/).includes("..")
  );
}

/**
 * The hook files a plugin's manifest names in its `hooks` field: a path, a
 * list of paths, or `{ "paths": [...], "exclusive": true }`, which makes Devin
 * skip the default `hooks.json` and `hooks/hooks.json`. Any other value leaves
 * the default files in effect, as does a manifest that cannot be read.
 *
 * @see https://docs.devin.ai/cli/extensibility/plugins#hooks
 */
async function readManifestHookPaths({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger;
}): Promise<{ paths: string[]; exclusive: boolean }> {
  const none = { paths: [], exclusive: false };
  const content = await readFileContentOrNull(
    join(outputRoot, DEVIN_PLUGIN_MANIFEST_DIR, DEVIN_PLUGIN_MANIFEST_FILE_NAME),
  );
  if (content === null) return none;
  let manifest: unknown;
  try {
    manifest = JSON.parse(blankBom(content));
  } catch {
    logger?.warn(
      `The Devin plugin manifest ${MANIFEST_PATH} is not valid JSON, so its "hooks" field was not read.`,
    );
    return none;
  }
  const hooks = isRecord(manifest) ? manifest.hooks : undefined;
  if (typeof hooks === "string") return { paths: [hooks], exclusive: false };
  const list = isRecord(hooks) ? hooks.paths : hooks;
  if (!Array.isArray(list)) return none;
  const paths = list.filter((path) => typeof path === "string");
  if (paths.length < list.length) {
    logger?.warn(
      `Skipping ${list.length - paths.length} entries of the "hooks" field in ${MANIFEST_PATH} that are not strings.`,
    );
  }
  return { paths, exclusive: isRecord(hooks) && hooks.exclusive === true };
}

/** The plugin's hook files in the order Devin reads them, each named once. */
async function listHookFiles({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger;
}): Promise<{ files: string[]; exclusive: boolean }> {
  const { paths, exclusive } = await readManifestHookPaths({ outputRoot, logger });
  const files = new Set<string>(
    exclusive ? [] : [DEVIN_PLUGIN_HOOKS_FILE_NAME, DEVIN_PLUGIN_EXTRA_HOOKS_FILE_PATH],
  );
  for (const path of paths) {
    if (
      isUnsafePluginPath(path) ||
      (await resolvedPathEscapesRoot({ rootPath: outputRoot, targetPath: join(outputRoot, path) }))
    ) {
      logger?.warn(
        `Skipping the hook file ${quoteValueForWarning(path)} that ${MANIFEST_PATH} names: it is outside the plugin.`,
      );
      continue;
    }
    files.add(posix.normalize(path));
  }
  return { files: [...files], exclusive };
}

/**
 * The content of one hook file, `null` when it does not exist, or `undefined`
 * (after warning) when a file other than the root one cannot be read, such as
 * a manifest entry that names a directory.
 */
async function readHookFile({
  outputRoot,
  file,
  logger,
}: {
  outputRoot: string;
  file: string;
  logger?: Logger;
}): Promise<string | null | undefined> {
  try {
    return await readFileContentOrNull(join(outputRoot, file));
  } catch (error) {
    if (file === DEVIN_PLUGIN_HOOKS_FILE_NAME) throw error;
    logger?.warn(
      `Skipping the Devin plugin hook file ${quoteValueForWarning(file)}, which cannot be read: ${formatError(error)}`,
    );
    return undefined;
  }
}

/**
 * The event map of one hook file: the whole document, or its `hooks` key in
 * the Claude Code layout `hooks/hooks.json` comes from. A root `hooks.json`
 * that does not hold a JSON object fails the import; any other file is skipped
 * with a warning, so it cannot take the root file's hooks with it.
 */
function parseHookFile({
  content,
  file,
  logger,
}: {
  content: string;
  file: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(content));
    if (!isRecord(parsed)) throw new Error("Expected a JSON object");
  } catch (error) {
    if (file !== DEVIN_PLUGIN_HOOKS_FILE_NAME) {
      logger?.warn(
        `Skipping the Devin plugin hook file ${quoteValueForWarning(file)}: it does not hold a JSON object.`,
      );
      return undefined;
    }
    throw new Error(`Failed to parse Devin hooks content in ${file}: ${formatError(error)}`, {
      cause: error,
    });
  }
  return isRecord(parsed.hooks) ? parsed.hooks : parsed;
}

function withoutRepeatedHooks(hooks: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(hooks).map(([event, definitions]) => [
      event,
      Array.isArray(definitions)
        ? [...new Map(definitions.map((hook) => [JSON.stringify(hook), hook])).values()]
        : definitions,
    ]),
  );
}

/**
 * Hooks inside a Devin plugin bundle (`<plugin>/hooks.json`). The file is the
 * same bare event map as `.devin/hooks.v1.json` (no `hooks` wrapper key), as
 * in Cognition's plugin templates. Unlike the `devin` target, `./`-relative
 * commands are anchored to `${DEVIN_PLUGIN_ROOT:?}` (see
 * `DEVIN_PLUGIN_CONVERTER_CONFIG`).
 *
 * Generate writes only the root `hooks.json`. Import reads every file Devin
 * loads: that one, `hooks/hooks.json` and the files the manifest names.
 *
 * @see https://docs.devin.ai/cli/extensibility/plugins/overview
 * @see https://github.com/CognitionAI/plugin-template/blob/main/plugins/kitchen-sink/hooks.json
 */
export class DevinPluginHooks extends DevinHooks {
  static override getSettablePaths(): ToolHooksSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: DEVIN_PLUGIN_HOOKS_FILE_NAME };
  }

  protected static override getConverterConfig(): ToolHooksConverterConfig {
    return DEVIN_PLUGIN_CONVERTER_CONFIG;
  }

  /** Whether the content was merged from more than one hook file. */
  private mergedFromSeveralFiles = false;

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    logger,
  }: ToolHooksFromFileParams): Promise<DevinPluginHooks> {
    const { files, exclusive } = await listHookFiles({ outputRoot, logger });
    const events = new Map<string, unknown[]>();
    const read: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const content = await readHookFile({ outputRoot, file, logger });
      if (content === undefined) {
        skipped.push(file);
        continue;
      }
      if (content === null) {
        if (file !== DEVIN_PLUGIN_HOOKS_FILE_NAME && file !== DEVIN_PLUGIN_EXTRA_HOOKS_FILE_PATH) {
          logger?.warn(
            `The hook file ${quoteValueForWarning(file)} that ${MANIFEST_PATH} names does not exist.`,
          );
        }
        continue;
      }
      const parsed = parseHookFile({ content, file, logger });
      if (parsed === undefined) {
        skipped.push(file);
        continue;
      }
      read.push(file);
      for (const [event, entries] of Object.entries(parsed)) {
        if (!Array.isArray(entries)) continue;
        events.set(event, [...(events.get(event) ?? []), ...entries]);
      }
    }

    if (events.size === 0 && skipped.length > 0) {
      // Empty hooks would replace the ones already in the rulesync source.
      const names = skipped.map((file) => quoteValueForWarning(file)).join(", ");
      throw new Error(`Failed to read any Devin plugin hooks: ${names} could not be loaded`);
    }

    const others = read.filter((file) => file !== DEVIN_PLUGIN_HOOKS_FILE_NAME);
    if (others.length > 0) {
      const names = others.map((file) => quoteValueForWarning(file)).join(", ");
      logger?.warn(
        `Imported Devin plugin hooks from ${names}. Rulesync writes every hook to ` +
          `${DEVIN_PLUGIN_HOOKS_FILE_NAME} and leaves the other files alone` +
          (exclusive
            ? "."
            : ", so after the next generate Devin runs these hooks twice until the plugin no longer loads them from there."),
      );
    }

    const paths = this.getSettablePaths();
    const hooks = new DevinPluginHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(Object.fromEntries(events), null, 2),
      validate,
    });
    hooks.mergedFromSeveralFiles = read.length > 1;
    return hooks;
  }

  static override async fromRulesyncHooks(
    params: ToolHooksFromRulesyncHooksParams & { global?: boolean; logger?: Logger },
  ): Promise<DevinHooks> {
    const hooks = await super.fromRulesyncHooks(params);
    const { outputRoot = process.cwd(), logger } = params;
    if (hooks.getFileContent() === "{}") return hooks;
    const { files, exclusive } = await listHookFiles({ outputRoot });
    if (exclusive && !files.includes(DEVIN_PLUGIN_HOOKS_FILE_NAME)) {
      logger?.warn(
        `The Devin plugin manifest ${MANIFEST_PATH} names its hook files as "exclusive" without ` +
          `"${DEVIN_PLUGIN_HOOKS_FILE_NAME}", so Devin does not run the hooks Rulesync writes ` +
          `there. Rulesync leaves the manifest unchanged; add "${DEVIN_PLUGIN_HOOKS_FILE_NAME}" to its hooks.paths, ` +
          `and take out any file whose hooks are now in it, or Devin runs them twice.`,
      );
    }
    return hooks;
  }

  /**
   * The same hook in several files (a bundle generated for Claude Code and
   * Devin from one source, or one imported before) comes back once. Otherwise
   * every import and generate would add another copy.
   */
  override toRulesyncHooks(params: { logger?: Logger } = {}): RulesyncHooks {
    const rulesyncHooks = super.toRulesyncHooks(params);
    if (!this.mergedFromSeveralFiles) return rulesyncHooks;
    const config = rulesyncHooks.getJson();
    const devin = config.devin?.hooks;
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        {
          ...config,
          hooks: withoutRepeatedHooks(config.hooks),
          ...(devin !== undefined && {
            devin: { ...config.devin, hooks: withoutRepeatedHooks(devin) },
          }),
        },
        null,
        2,
      ),
    });
  }
}
