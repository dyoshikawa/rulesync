import { join } from "node:path";

import { TAKT_CONFIG_FILE_NAME, TAKT_DIR } from "../../constants/takt-paths.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { getRunFeatures, recordRunSharedEntries } from "../../utils/warned-once.js";
import {
  readClaudeDenyList,
  quoteList,
  resolveTaktClaudeDenyContext,
  TAKT_CLAUDE_DENY_LIST_PATH,
  TAKT_CLAUDE_PERMISSIONS_DENY_KEY,
  TAKT_CLAUDE_PERMISSIONS_KEY,
  TAKT_CLAUDE_PROVIDER_OPTIONS_KEY,
  TAKT_PROVIDER_OPTIONS_KEY,
  taktIgnoreDeclinedKey,
  taktIgnoreReadDeniesKey,
  toReplacementPatch,
  withClaudeDenyList,
} from "../permissions/takt-permissions.js";
import {
  applySharedConfigPatch,
  buildReadDenyEntry,
  isReadDenyEntry,
  parseSharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import { claudeReadDenyPathToIgnorePattern } from "./claude-read-deny-pattern.js";
import { RulesyncIgnore } from "./rulesync-ignore.js";
import {
  parseIgnorePatterns,
  ToolIgnore,
  ToolIgnoreForDeletionParams,
  ToolIgnoreFromFileParams,
  ToolIgnoreFromRulesyncIgnoreParams,
  ToolIgnoreParams,
  ToolIgnoreSettablePaths,
} from "./tool-ignore.js";

export type TaktIgnoreParams = ToolIgnoreParams;

const TAKT_TOOL_TARGET = "takt";

/** The Claude deny list of a parsed Takt `config.yaml`, when it has one. */
const denyListOf = (config: Record<string, unknown>): string[] | undefined => {
  const providerOptions = config[TAKT_PROVIDER_OPTIONS_KEY];
  return isPlainObject(providerOptions)
    ? readClaudeDenyList(providerOptions[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY])
    : undefined;
};

/**
 * Ignore adapter for Takt (`.takt/config.yaml`, project scope).
 *
 * Takt has no ignore file. Its only per-path read restriction is
 * `provider_options.claude.permissions.deny` (Takt 0.76.0+), a list of Claude
 * Code permission rules passed to the Claude-family providers (`claude-sdk`,
 * its `claude` alias, `claude-headless`; not `claude-terminal`). Each
 * `.rulesync/.aiignore` pattern is written there as `Read(<pattern>)`, the same
 * entry the Claude Code ignore adapter writes to `.claude/settings.json`.
 * https://github.com/nrslib/takt/blob/main/docs/configuration.md#claude-read-deny-rules
 *
 * Ownership mirrors the Claude Code ignore target (`applyIgnoreReadDenies`):
 * the `Read(...)` entries of the list belong to the ignore source and are
 * replaced as a whole, so a pattern taken out of `.aiignore` is removed; every
 * other entry is kept. When the permissions feature also writes the list in
 * the same run, the existing `Read(...)` entries are kept here and permissions
 * (which runs later) removes the stale ones, so each file is written in its
 * final shape. The entries are recorded for the run so permissions keeps them.
 * A list that does not exist yet is not created while the global
 * `~/.takt/config.yaml` has one, because the project list would replace it.
 *
 * Nothing is written when the active provider is not Claude-family (no other
 * provider reads the list) or, with a warning, in runtime provider mode, where
 * `provider_options` in config.yaml stops Takt with "Mixed provider
 * configuration detected".
 */
export class TaktIgnore extends ToolIgnore {
  constructor(params: TaktIgnoreParams) {
    super(params);
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: this.fileContent,
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      invalidRootPolicy: "error",
    });
    this.patterns = denyListOf(config) ?? [];
  }

  static getSettablePaths(): ToolIgnoreSettablePaths {
    return {
      relativeDirPath: TAKT_DIR,
      relativeFilePath: TAKT_CONFIG_FILE_NAME,
    };
  }

  /** config.yaml is the user's primary Takt config; never delete it. */
  override isDeletable(): boolean {
    return false;
  }

  /** Never bring config.yaml into existence just to hold nothing. */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  toRulesyncIgnore(): RulesyncIgnore {
    const patterns = this.patterns
      .filter((entry) => isReadDenyEntry(entry))
      .map((entry) =>
        claudeReadDenyPathToIgnorePattern({ path: entry.slice(5, -1), toolLabel: "Takt" }),
      )
      .filter((pattern): pattern is string => pattern !== null && pattern.length > 0);

    return this.toRulesyncIgnoreDefault({ fileContent: patterns.join("\n") });
  }

  static async fromRulesyncIgnore({
    outputRoot = process.cwd(),
    rulesyncIgnore,
    logger,
  }: ToolIgnoreFromRulesyncIgnoreParams): Promise<TaktIgnore> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so a dry run does not create config.yaml.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: existingContent,
      filePath,
      invalidRootPolicy: "error",
    });

    const readDenies = toReadDenies({
      patterns: parseIgnorePatterns(rulesyncIgnore.getFileContent()),
      logger,
    });
    const fileContent = await buildFileContent({
      outputRoot,
      config,
      existingContent,
      filePath,
      readDenies,
      logger,
    });

    return new TaktIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate: true,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolIgnoreFromFileParams): Promise<TaktIgnore> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";

    return new TaktIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolIgnoreForDeletionParams): TaktIgnore {
    return new TaktIgnore({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}

/**
 * The `.aiignore` patterns as `Read(<pattern>)` rules. A negation (`!pattern`)
 * re-includes files in gitignore syntax and has no deny-list form, so it is
 * skipped with a warning rather than written as a rule that matches nothing.
 */
function toReadDenies({
  patterns,
  logger,
}: {
  patterns: string[];
  logger?: Logger | undefined;
}): string[] {
  const negations = patterns.filter((pattern) => pattern.startsWith("!"));
  if (negations.length > 0) {
    logger?.warn(
      `Takt ignore: skipping ${negations.map((pattern) => quoteValueForWarning(pattern)).join(", ")}: ` +
        `a negated pattern cannot be expressed in Takt's Claude deny list, so the files it ` +
        `re-includes stay denied by the patterns before it.`,
    );
  }
  return [
    ...new Set(
      patterns
        .filter((pattern) => !pattern.startsWith("!"))
        .map((pattern) => buildReadDenyEntry(pattern)),
    ),
  ];
}

async function buildFileContent({
  outputRoot,
  config,
  existingContent,
  filePath,
  readDenies,
  logger,
}: {
  outputRoot: string;
  config: Record<string, unknown>;
  existingContent: string;
  filePath: string;
  readDenies: string[];
  logger?: Logger | undefined;
}): Promise<string> {
  const existingDeny = denyListOf(config);
  if (readDenies.length === 0 && existingDeny === undefined) {
    return existingContent;
  }

  const context = await resolveTaktClaudeDenyContext({
    outputRoot,
    config,
    filePath,
    global: false,
    logger,
  });
  if (!context.claudeFamily) {
    if (readDenies.length > 0) {
      logger?.warn(
        `Takt ignore: not writing the ignore patterns to "${TAKT_CLAUDE_DENY_LIST_PATH}" in ` +
          `${filePath} because the active provider ${quoteValueForWarning(context.provider)} ` +
          `does not read that list (only claude-sdk, claude and claude-headless do).`,
      );
    }
    return existingContent;
  }
  if (context.runtimeActive) {
    if (readDenies.length > 0) {
      logger?.warn(
        `Takt ignore: not writing the ignore patterns to "${TAKT_CLAUDE_DENY_LIST_PATH}" in ` +
          `${filePath} because ${context.runtimeFilePaths.join(" + ")} puts Takt in runtime ` +
          `provider mode, where any legacy provider setting in config.yaml makes Takt fail. To ` +
          `have Claude enforce them, add ${quoteList(readDenies)} under ` +
          `\`${TAKT_CLAUDE_PERMISSIONS_KEY}.${TAKT_CLAUDE_PERMISSIONS_DENY_KEY}\` in the options ` +
          `of a Claude profile in runtime.yaml.`,
      );
    }
    return existingContent;
  }

  // Whether the permissions feature also writes this list in this run (it
  // runs later). It then owns the `Read(...)` entries this step does not, and
  // removes the stale ones itself, so they are kept here: this write is
  // already the final shape instead of a stripped intermediate.
  const permissionsInRun = getRunFeatures(TAKT_TOOL_TARGET)?.includes("permissions") ?? false;
  const entriesKey = taktIgnoreReadDeniesKey(filePath);
  recordRunSharedEntries(entriesKey, readDenies);

  if (existingDeny === undefined && context.globalDeny.length > 0) {
    // Takt replaces a deny list per layer instead of concatenating it, so a
    // new project list would switch off every rule of a global one for this
    // project — `Bash(...)` rules included. The global rules are usually
    // personal and are never copied into the (committed) project file, so the
    // list is not created here; the permissions feature adds these entries
    // only when it creates the list anyway for its own rules.
    recordRunSharedEntries(taktIgnoreDeclinedKey(filePath), ["declined"]);
    logger?.warn(
      `Takt ignore: not writing the ignore patterns (${quoteList(readDenies)}) to ` +
        `"${TAKT_CLAUDE_DENY_LIST_PATH}" in ${filePath}: that file has no such list yet, and ` +
        `creating one would replace the list in ` +
        `${context.globalFilePath ?? "the global config.yaml"} for this project (Takt does ` +
        `not concatenate deny lists across layers), so Claude would stop applying ` +
        `${quoteList(context.globalDeny)} here. The permissions feature still adds them when ` +
        `it creates that list in this run for its own rules (canonical \`read\` deny rules or ` +
        `\`takt.provider_options.claude.permissions.deny\` in .rulesync/permissions.*); ` +
        `otherwise, to opt in, author that \`takt\` list (copying the global rules you want ` +
        `to keep) or add the list to ${filePath} yourself.`,
    );
    return existingContent;
  }

  // Mirrors `applyIgnoreReadDenies`: the `Read(...)` entries are the ignore
  // source's and are replaced as a whole, so a pattern taken out of
  // `.rulesync/.aiignore` is removed; every other entry is kept.
  const preserved = (existingDeny ?? []).filter(
    (rule) => !isReadDenyEntry(rule) || permissionsInRun || readDenies.includes(rule),
  );
  const deny = [...new Set([...preserved, ...readDenies])];
  const base = isPlainObject(config[TAKT_PROVIDER_OPTIONS_KEY])
    ? config[TAKT_PROVIDER_OPTIONS_KEY]
    : {};
  const desired = withClaudeDenyList({ providerOptions: base, deny });
  return applySharedConfigPatch({
    fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
    feature: "ignore",
    existingContent,
    patch: {
      [TAKT_PROVIDER_OPTIONS_KEY]:
        desired === undefined ? undefined : toReplacementPatch({ base, desired }),
    },
    filePath,
  });
}
