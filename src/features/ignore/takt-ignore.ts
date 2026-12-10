import { join } from "node:path";

import { TAKT_CONFIG_FILE_NAME, TAKT_DIR } from "../../constants/takt-paths.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  readClaudeDenyList,
  resolveTaktClaudeDenyContext,
  TAKT_CLAUDE_PERMISSIONS_DENY_KEY,
  TAKT_CLAUDE_PERMISSIONS_KEY,
  TAKT_CLAUDE_PROVIDER_OPTIONS_KEY,
  TAKT_PROVIDER_OPTIONS_KEY,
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

const DENY_LIST_PATH =
  `${TAKT_PROVIDER_OPTIONS_KEY}.${TAKT_CLAUDE_PROVIDER_OPTIONS_KEY}.` +
  `${TAKT_CLAUDE_PERMISSIONS_KEY}.${TAKT_CLAUDE_PERMISSIONS_DENY_KEY}`;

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
 * The entries are added to the list already in the file and nothing is ever
 * removed from it, so a deny the user or the permissions feature wrote is never
 * dropped (the permissions feature, which runs later, keeps these `Read(...)`
 * entries in turn). A pattern taken out of `.aiignore` therefore stays in the
 * list until it is removed by hand.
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
  if (readDenies.length === 0) {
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
    logger?.warn(
      `Takt ignore: not writing the ignore patterns to "${DENY_LIST_PATH}" in ${filePath} ` +
        `because the active provider ${quoteValueForWarning(context.provider)} does not read ` +
        `that list (only claude-sdk, claude and claude-headless do).`,
    );
    return existingContent;
  }
  if (context.runtimeActive) {
    logger?.warn(
      `Takt ignore: not writing the ignore patterns to "${DENY_LIST_PATH}" in ${filePath} ` +
        `because ${context.runtimeFilePaths.join(" + ")} puts Takt in runtime provider mode, ` +
        `where any legacy provider setting in config.yaml makes Takt fail. To have Claude ` +
        `enforce them, add ${readDenies.join(", ")} under ` +
        `\`${TAKT_CLAUDE_PERMISSIONS_KEY}.${TAKT_CLAUDE_PERMISSIONS_DENY_KEY}\` in the options ` +
        `of a Claude profile in runtime.yaml.`,
    );
    return existingContent;
  }

  const existingDeny = denyListOf(config) ?? [];
  const deny = [...new Set([...existingDeny, ...readDenies])];

  // Takt replaces a deny list per layer instead of concatenating it, so the
  // project list hides the global one. The global entries are usually personal
  // paths and are not copied into the (committed) project file; a warning names
  // the ones Claude stops applying here instead.
  const shadowedGlobalDeny = context.globalDeny.filter((rule) => !deny.includes(rule));
  if (shadowedGlobalDeny.length > 0) {
    logger?.warn(
      `Takt ignore: the "${DENY_LIST_PATH}" list in ${filePath} replaces the one in ` +
        `${context.globalFilePath ?? "the global config.yaml"} for this project, because Takt ` +
        `does not concatenate deny lists across layers. Claude will no longer apply ` +
        `${shadowedGlobalDeny.join(", ")} here unless you add them to .rulesync/.aiignore or to ` +
        `the project list.`,
    );
  }
  return applySharedConfigPatch({
    fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
    feature: "ignore",
    existingContent,
    patch: {
      [TAKT_PROVIDER_OPTIONS_KEY]: {
        [TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]: {
          [TAKT_CLAUDE_PERMISSIONS_KEY]: { [TAKT_CLAUDE_PERMISSIONS_DENY_KEY]: deny },
        },
      },
    },
    filePath,
  });
}
