import { dirname, join, resolve } from "node:path";

import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import {
  ALL_TOOL_TARGETS,
  type ToolTarget,
  isRulesyncConfigTargetsObject,
  type RulesyncConfigTargets,
} from "../types/tool-targets.js";
import {
  assertClaudecodeConfigDirOutsideInputRoots,
  getClaudecodeConfigDirWarning,
} from "../utils/claudecode-config-dir.js";
import {
  assertCodexHomeIsDirectory,
  assertCodexHomeOutsideInputRoots,
  followsCodexHome,
} from "../utils/codex-home.js";
import {
  fileExists,
  getHomeDirectory,
  readFileContent,
  resolvePath,
  validateOutputRoot,
} from "../utils/file.js";
import { getFreehandHomeWarning } from "../utils/freehand.js";
import { droppedPollutionKeysError, parseJsoncReportingDroppedKeys } from "../utils/jsonc.js";
import { assertKiroHomeOutsideInputRoots, getKiroCliHomeWarning } from "../utils/kiro.js";
import { fallbackLogger, type Logger, warnWithFallback } from "../utils/logger.js";
import * as v from "../utils/valibot.js";
import {
  assertInputRootFieldsExclusive,
  assertInputRootsNonEmpty,
  assertTargetsFeaturesExclusive,
  Config,
  ConfigFile,
  ConfigFileSchema,
  ConfigParams,
  expandInputRootSource,
  expandWildcardTargets,
  PartialConfigParams,
  RequiredConfigParams,
  resolveConfigTargetAliases,
} from "./config.js";
import type { OutputRoots } from "./config.js";

/**
 * CLI-resolvable params exclude `sources`, `flattenedCommandNaming`, and
 * `language` — they are config-file-only.
 */
export type ConfigResolverResolveParams = Partial<
  Omit<ConfigParams, "sources" | "flattenedCommandNaming" | "language"> & {
    configPath: string;
  }
>;

// `inputRoot`/`inputRoots` are intentionally optional — omitting them means
// "use CWD". All other fields are concrete defaults so callers (and the
// resolver) can rely on `getDefaults().<field>` being populated.
type ConfigDefaults = Omit<
  RequiredConfigParams,
  "inputRoot" | "inputRoots" | "language" | "preserveUnownedHooks"
> & {
  inputRoot?: string;
  inputRoots?: string[];
  // `language` has no default on purpose: "unset" is the meaningful state.
  language?: RequiredConfigParams["language"];
  // `preserveUnownedHooks` has no default either: unset lets each hooks target
  // apply its own default (see `ToolHooks.preservesUnownedByDefault`).
  preserveUnownedHooks?: boolean;
  configPath: string;
};

const getDefaults = (): ConfigDefaults => ({
  targets: ["agentsmd"],
  features: ["rules"],
  verbose: false,
  delete: false,
  outputRoots: [process.cwd()],
  configPath: RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  global: false,
  silent: false,
  simulateCommands: false,
  simulateSubagents: false,
  simulateSkills: false,
  preserveUnownedHooks: undefined,
  preserveUnmanagedRuleContent: false,
  preserveUnownedSkills: false,
  preserveUnownedMcpServers: false,
  deriveSubprojectPathFromGlobs: false,
  flattenedCommandNaming: "basename",
  gitignoreTargetsOnly: true,
  gitignoreDestination: "gitignore",
  dryRun: false,
  check: false,
  inputRoot: undefined,
  inputRoots: undefined,
  sources: [],
});

/**
 * Parse the content of a config file (`rulesync.jsonc` / `rulesync.local.jsonc`)
 * through the same strict, sanitizing JSONC parser as every other rulesync
 * source.
 *
 * `jsonc-parser`'s bare `parse` recovers from syntax errors without reporting
 * them, which let a typo (a missing comma, unquoted keys, trailing garbage)
 * silently drop keys and run rulesync with a different config than the user
 * wrote. Prototype-pollution keys are rejected rather than silently removed,
 * matching the hooks, MCP and permissions sources.
 */
export function parseConfigFileContent({
  content,
  filePath,
}: {
  content: string;
  filePath: string;
}): unknown {
  let result: ReturnType<typeof parseJsoncReportingDroppedKeys>;
  try {
    result = parseJsoncReportingDroppedKeys({ content });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ${JSON.stringify(filePath)}: ${detail}`, { cause: error });
  }
  if (result.droppedKeys.length > 0) {
    throw droppedPollutionKeysError({ sourcePath: filePath, droppedKeys: result.droppedKeys });
  }
  return result.value;
}

const loadConfigFromFile = async (filePath: string): Promise<PartialConfigParams> => {
  if (!(await fileExists(filePath))) {
    return {};
  }
  const fileContent = await readFileContent(filePath);
  const jsonData = parseConfigFileContent({ content: fileContent, filePath });
  // Parse with ConfigFileSchema to allow $schema property, then extract config params
  const parsed: ConfigFile = v.parse(ConfigFileSchema, jsonData);
  // Exclude $schema from config params, and rewrite deprecated target aliases
  // used as object keys (array-form `targets` is rewritten by the schema).
  const { $schema: _schema, ...parsedConfigParams } = parsed;
  const configParams = resolveConfigTargetAliases(parsedConfigParams);
  // Enforce mutual-exclusivity between object-form `targets` and
  // `features` on the user-authored file (before defaults are merged).
  assertTargetsFeaturesExclusive({
    targets: configParams.targets,
    features: configParams.features,
  });
  // Reject a single file declaring both `inputRoot` and `inputRoots`. The
  // cross-file case is handled at merge time (see `resolveEffectiveInputRoots`)
  // — base and local can each be valid in isolation and the resolver prefers
  // `inputRoots` when both survive.
  try {
    assertInputRootFieldsExclusive({
      inputRoot: configParams.inputRoot,
      inputRoots: configParams.inputRoots,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    throw new Error(`${detail} (in ${JSON.stringify(filePath)})`, { cause: error });
  }

  return configParams;
};

export type InputRootConfig = Pick<PartialConfigParams, "inputRoot" | "inputRoots">;

export function mergeInputRootConfigs({
  baseConfig,
  localConfig,
}: {
  baseConfig: InputRootConfig;
  localConfig: InputRootConfig;
}): InputRootConfig {
  return {
    inputRoot: localConfig.inputRoot ?? baseConfig.inputRoot,
    inputRoots: localConfig.inputRoots ?? baseConfig.inputRoots,
  };
}

const mergeConfigs = (
  baseConfig: PartialConfigParams,
  localConfig: PartialConfigParams,
): PartialConfigParams => {
  // Local config takes precedence over base config
  // Only override if the value is explicitly set (not undefined)
  const definedLocalConfig = Object.fromEntries(
    Object.entries(localConfig).filter(([, value]) => value !== undefined),
  );
  return { ...baseConfig, ...definedLocalConfig };
};

/**
 * Reject traversal patterns in the raw `inputRoot` / `inputRoots` values
 * before `resolve()` normalizes them away.
 */
function validateInputRootFields({ inputRoot, inputRoots }: InputRootConfig): void {
  if (inputRoot !== undefined) {
    validateOutputRoot(inputRoot);
  }

  if (inputRoots !== undefined) {
    for (const entry of inputRoots) {
      validateOutputRoot(entry);
    }
  }
}

/**
 * Resolve a single config value honouring precedence:
 * CLI option > config-file value > default. The first defined value wins.
 */
function pick<T>({
  cli,
  file,
  fallback,
}: {
  cli: T | undefined;
  file: T | undefined;
  fallback: T;
}): T {
  return cli ?? file ?? fallback;
}

/**
 * Re-validate `targets`/`features` mutual-exclusivity after the base and local
 * config files have been merged. A base file and local file can each be valid
 * in isolation yet merge into an invalid `{ targets: object, features: array }`
 * state, so this throws with a message naming both files.
 */
function assertMergedTargetsFeaturesExclusive({
  configByFile,
  validatedConfigPath,
  localConfigPath,
}: {
  configByFile: PartialConfigParams;
  validatedConfigPath: string;
  localConfigPath: string;
}): void {
  try {
    assertTargetsFeaturesExclusive({
      targets: configByFile.targets,
      features: configByFile.features,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${detail} (detected after merging '${validatedConfigPath}' with '${localConfigPath}' — the two files combined produce the invalid combination; remove the conflicting field from one of them).`,
      { cause: error },
    );
  }
}

/**
 * Resolve the effective `global` flag. When an input root (singular
 * `inputRoot` or plural `inputRoots`) is in play the user is decoupling
 * source from output, so a config-file `global: true` is dropped (unless
 * the caller also explicitly passes `global`); a warning is emitted in
 * that case. Returns the resolved boolean `global`.
 */
function resolveGlobal({
  logger,
  resolvedInputRoot,
  global,
  configByFile,
  validatedConfigPath,
}: {
  logger: Logger | undefined;
  resolvedInputRoot: string | undefined;
  global: boolean | undefined;
  configByFile: PartialConfigParams;
  validatedConfigPath: string;
}): boolean {
  if (resolvedInputRoot !== undefined && global === undefined && configByFile.global === true) {
    warnWithFallback(
      logger,
      `Ignoring "global: true" from ${JSON.stringify(validatedConfigPath)} because ` +
        `an input root was configured; pass global=true (CLI: --global) to keep ` +
        `user-scope output. Output will be project-scope (global=false).`,
    );
  }
  const configGlobal = resolvedInputRoot !== undefined ? false : configByFile.global;
  return pick({ cli: global, file: configGlobal, fallback: getDefaults().global });
}

/**
 * Resolve `features`/`targets` while honouring the strict mutual-exclusivity
 * rule enforced by `assertTargetsFeaturesExclusive`:
 *
 * - When the user provides `targets` in object form, `features` must stay
 *   undefined (the per-target feature config lives inside the `targets`
 *   object); skip the `features` default.
 * - Otherwise fall through to the array-form defaults.
 */
function resolveFeaturesAndTargets({
  features,
  targets,
  configByFile,
}: {
  features: ConfigResolverResolveParams["features"];
  targets: ConfigResolverResolveParams["targets"];
  configByFile: PartialConfigParams;
}): {
  resolvedFeatures: ConfigParams["features"];
  resolvedTargets: ConfigParams["targets"];
  defaultedSelection: NonNullable<ConfigParams["defaultedSelection"]>;
} {
  const userProvidedFeatures = features ?? configByFile.features;
  const userProvidedTargets = targets ?? configByFile.targets;
  const targetsIsObject = userProvidedTargets !== undefined && !Array.isArray(userProvidedTargets);
  const resolvedFeatures =
    userProvidedFeatures ?? (targetsIsObject ? undefined : getDefaults().features);
  const resolvedTargets = userProvidedTargets ?? getDefaults().targets;
  return {
    resolvedFeatures,
    resolvedTargets,
    defaultedSelection: {
      targets: userProvidedTargets === undefined,
      features: userProvidedFeatures === undefined && !targetsIsObject,
    },
  };
}

/**
 * Resolve the effective, non-empty, absolute-path list of source-tree roots
 * by applying CLI > file > default precedence and preferring `inputRoots`
 * over `inputRoot` when both survive the base+local merge. Duplicates (after
 * normalization to absolute paths) are removed silently so overlapping
 * base/local declarations do not double-count the same tree.
 *
 * Semantics (post-refactor):
 * - `inputRoots` entries are the source trees themselves (each holds
 *   `rules/`, `skills/`, `mcp.jsonc`, etc.); they are passed through
 *   unchanged.
 * - `inputRoot` (legacy singular) is a shorthand for "parent of the
 *   `.rulesync/` source tree" and is expanded to `join(inputRoot,
 *   ".rulesync")` before it hits any consumer.
 * - The "nothing configured" default expands to `[join(cwd, ".rulesync")]`
 *   so existing projects keep working unchanged.
 *
 * When both the merged file config has `inputRoots` and the CLI supplied
 * `inputRoot` (or vice versa), CLI wins outright — matching how every
 * other field is resolved. When only the file config supplies both, the
 * plural wins over the singular and the drop is logged at debug level.
 */
export function resolveEffectiveInputRoots({
  cliInputRoot,
  cliInputRoots,
  configByFile,
  cwd,
  logger,
}: {
  cliInputRoot: string | undefined;
  cliInputRoots: string[] | undefined;
  configByFile: PartialConfigParams;
  cwd: string;
  logger: Logger | undefined;
}): {
  inputRoots: [string, ...string[]];
  candidates: string[];
  field: "inputRoot" | "inputRoots" | undefined;
} {
  const hasCliInputRoot =
    (cliInputRoots !== undefined && cliInputRoots.length > 0) || cliInputRoot !== undefined;
  const fieldSource: InputRootConfig = hasCliInputRoot
    ? { inputRoot: cliInputRoot, inputRoots: cliInputRoots }
    : configByFile;

  if (
    !hasCliInputRoot &&
    configByFile.inputRoots !== undefined &&
    configByFile.inputRoots.length > 0 &&
    configByFile.inputRoot !== undefined
  ) {
    logger?.debug(
      `Both 'inputRoot' and 'inputRoots' were set after merging base and local configs; 'inputRoots' wins and 'inputRoot' was dropped.`,
    );
  }

  const field: "inputRoot" | "inputRoots" | undefined =
    fieldSource.inputRoots !== undefined && fieldSource.inputRoots.length > 0
      ? "inputRoots"
      : fieldSource.inputRoot !== undefined
        ? "inputRoot"
        : undefined;
  const source = expandInputRootSource({
    inputRoot: fieldSource.inputRoot,
    inputRoots: fieldSource.inputRoots,
    cwd,
  });

  // Resolve against the passed-in `cwd` rather than the ambient
  // `process.cwd()`, so a relative entry lands under the directory the caller
  // considers current (the default branch above already anchors to `cwd`).
  const candidates = source.map((entry) => resolve(cwd, entry));
  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const absolute of candidates) {
    if (seen.has(absolute)) continue;

    seen.add(absolute);
    resolved.push(absolute);
  }

  return {
    inputRoots: [resolved[0]!, ...resolved.slice(1)],
    candidates,
    field,
  };
}

/**
 * Retirement deletes files nothing regenerates afterwards, so everything about
 * it has to be named on the command line rather than inferred:
 * - It only runs over the configuration's full target list: a `--targets` run
 *   skips configured targets, which then claim none of the files they share
 *   with a retired one.
 * - The features to retire must be listed explicitly. The retired tool is no
 *   longer in the configuration, so nothing records which of its features
 *   Rulesync generated, and sweeping every feature would delete hand-written
 *   files (such as `.vscode/mcp.json`) it never owned.
 */
function assertRetireTargetsExplicit({
  retireTargets,
  targets,
  features,
}: {
  retireTargets?: unknown[];
  targets?: unknown;
  features?: unknown;
}): void {
  if (retireTargets === undefined || retireTargets.length === 0) return;
  if (targets !== undefined) {
    throw new Error("--retire-targets cannot be combined with --targets.");
  }
  if (!Array.isArray(features) || features.length === 0 || features.includes("*")) {
    throw new Error(
      "--retire-targets requires --features listing the features Rulesync generated for the retired tool(s) ('*' is not allowed).",
    );
  }
}

/**
 * The CLI `--features` of a retiring run names the features to retire. It also
 * scopes the run as usual — except with object-form `targets`, where per-target
 * features live in the configuration file and a CLI `features` list may not
 * replace them, and when a retired tool is still configured (only some of its
 * features are retired), where scoping the run to those features would
 * generate exactly what is being retired. In both cases the run keeps the
 * configured features. Only the file's `targets` decides: `--targets` cannot
 * be combined with `--retire-targets` (see `assertRetireTargetsExplicit`).
 */
function splitRetireFeatures({
  features,
  retireTargets,
  configByFile,
}: {
  features: ConfigResolverResolveParams["features"];
  retireTargets: ConfigResolverResolveParams["retireTargets"];
  configByFile: PartialConfigParams;
}): {
  runFeatures: ConfigResolverResolveParams["features"];
  retireFeatures: ConfigResolverResolveParams["features"];
} {
  if (retireTargets === undefined || retireTargets.length === 0) {
    return { runFeatures: features, retireFeatures: undefined };
  }
  const targetsIsObject =
    configByFile.targets !== undefined && !Array.isArray(configByFile.targets);
  const configuredTargets = new Set(extractConfigFileTargets(configByFile.targets));
  const retiresConfiguredTarget = retireTargets.some((target) => configuredTargets.has(target));
  return {
    runFeatures: targetsIsObject || retiresConfiguredTarget ? undefined : features,
    retireFeatures: features,
  };
}

// oxlint-disable-next-line no-extraneous-class
export class ConfigResolver {
  public static async resolve(
    {
      targets: rawTargets,
      features,
      verbose,
      delete: isDelete,
      outputRoots: rawOutputRoots,
      configPath = getDefaults().configPath,
      global,
      silent,
      simulateCommands,
      simulateSubagents,
      simulateSkills,
      deriveSubprojectPathFromGlobs,
      gitignoreTargetsOnly,
      dryRun,
      check,
      retireTargets: rawRetireTargets,
      gitignoreDestination,
      inputRoot,
      inputRoots,
    }: ConfigResolverResolveParams,
    { logger }: { logger?: Logger } = {},
  ): Promise<Config> {
    // Capture cwd once at the entry point so the resolved config is
    // deterministic and independent of any later `process.chdir()` calls.
    const cwd = resolve(process.cwd());

    // Enforce the CLI/programmatic-level mutex — combining the singular and
    // plural flags in one invocation is always a user error. The per-file
    // mutex is enforced separately in `loadConfigFromFile`; the cross-file
    // case where base has one and local has the other resolves cleanly with
    // `inputRoots` winning (see `resolveEffectiveInputRoots`).
    assertInputRootFieldsExclusive({ inputRoot, inputRoots });
    assertInputRootsNonEmpty({ inputRoots });
    assertRetireTargetsExplicit({
      retireTargets: rawRetireTargets,
      targets: rawTargets,
      features,
    });

    // Validate configPath to prevent path traversal attacks.
    //
    // Anchor precedence for the config file:
    // - CLI `inputRoot` (legacy singular alias): its value is a parent-of
    //   the source tree, so it remains the config-file anchor for backward
    //   compatibility.
    // - CLI `inputRoots` (plural) does not affect config discovery. Its
    //   entries are source trees, not config locations.
    // - Otherwise, including plural input roots, resolve from cwd.
    //
    // Validate the *raw* CLI-supplied input root(s) first so traversal
    // patterns like `/foo/../bar` cannot slip through `resolve()`'s
    // normalization. We do not validate cwd itself because cwd is trusted
    // process state, not attacker-controlled input.
    validateInputRootFields({ inputRoot, inputRoots });

    const cliConfigAnchor = inputRoot;
    const hasCliInputRootOverride = inputRoot !== undefined || inputRoots !== undefined;
    const configOutputRoot = resolve(cliConfigAnchor ?? cwd);
    const validatedConfigPath = resolvePath(configPath, configOutputRoot);

    // Load base config (rulesync.jsonc)
    const baseConfig = await loadConfigFromFile(validatedConfigPath);

    // Load local config (rulesync.local.jsonc) from the same directory as the base config
    const configDir = dirname(validatedConfigPath);
    const localConfigPath = join(configDir, RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH);
    const localConfig = await loadConfigFromFile(localConfigPath);

    // Merge configs: local config takes precedence over base config
    // Priority: CLI options > rulesync.local.jsonc > rulesync.jsonc > defaults
    const configByFile = mergeConfigs(baseConfig, localConfig);

    // Validate `inputRoot`/`inputRoots` coming from a config file too —
    // symmetric with the CLI/programmatic flow, which validated the raw
    // values above. We only validate the file values when the CLI/programmatic
    // caller did not supply their own (otherwise the CLI values already
    // covered that case above).
    if (!hasCliInputRootOverride) {
      validateInputRootFields({
        inputRoot: configByFile.inputRoot,
        inputRoots: configByFile.inputRoots,
      });
    }

    // Per-file `assertTargetsFeaturesExclusive` in `loadConfigFromFile` only
    // sees one file at a time, so a base file with array-form `features` plus
    // a local file with object-form `targets` (each valid in isolation) can
    // merge into an invalid `{ targets: object, features: array }` state.
    // Re-check after the merge and throw with a message that names both files
    // so the user knows where to look.
    assertMergedTargetsFeaturesExclusive({ configByFile, validatedConfigPath, localConfigPath });

    // Wire the resolved `verbose`/`silent` into the logger as soon as they are
    // known, so config-file settings are honored by every message emitted from
    // here on (including the warnings later in this resolution). CLI flags
    // still win via `pick`. Only re-configure when the caller threaded a
    // logger through — those call sites pass their CLI flags in the params, so
    // precedence stays intact. The shared `fallbackLogger` is kept in sync for
    // paths that have no logger threaded through: its `configure` reaches the
    // console it falls back to when no operation has adopted a logger, which is
    // what an unattended path writes to. That console is process-wide, so do
    // not call `resolve` with a logger from a long-lived process (e.g. the MCP
    // server), where one repository's `silent` would outlive its own run.
    const resolvedVerbose = pick({
      cli: verbose,
      file: configByFile.verbose,
      fallback: getDefaults().verbose,
    });
    const resolvedSilent = pick({
      cli: silent,
      file: configByFile.silent,
      fallback: getDefaults().silent,
    });
    if (logger !== undefined) {
      logger.configure({ verbose: resolvedVerbose, silent: resolvedSilent });
      fallbackLogger.configure({ verbose: resolvedVerbose, silent: resolvedSilent });
    }

    // Deprecated target aliases on the command line or in the programmatic
    // call (`--targets grokcli`) become their replacement here; the files'
    // aliases were rewritten when they were loaded.
    const { targets, outputRoots, retireTargets } = resolveConfigTargetAliases({
      targets: rawTargets,
      outputRoots: rawOutputRoots,
      retireTargets: rawRetireTargets,
    });

    // Compute the effective input roots via CLI > file precedence, preferring
    // `inputRoots` over `inputRoot` when both survive the merge (this supports
    // the intended overlay flow: team `inputRoot` in `rulesync.jsonc`,
    // developer `inputRoots` in `rulesync.local.jsonc`).
    const resolvedInputRootConfig = resolveEffectiveInputRoots({
      cliInputRoot: inputRoot,
      cliInputRoots: inputRoots,
      configByFile,
      cwd,
      logger,
    });
    const resolvedInputRoots = resolvedInputRootConfig.inputRoots;
    // When any explicit input root(s) is in play (from CLI, programmatic args,
    // or a config file) the user is decoupling source from output, so
    // "global: true" from the config file must not apply unless the caller
    // also explicitly passes --global. Warn when we drop it so the user is
    // not silently surprised by an output-scope change.
    const explicitInputRoot =
      inputRoot !== undefined ||
      inputRoots !== undefined ||
      configByFile.inputRoot !== undefined ||
      configByFile.inputRoots !== undefined;
    const resolvedGlobal = resolveGlobal({
      logger,
      resolvedInputRoot: explicitInputRoot ? resolvedInputRoots[0] : undefined,
      global,
      configByFile,
      validatedConfigPath,
    });

    const { runFeatures, retireFeatures } = splitRetireFeatures({
      features,
      retireTargets,
      configByFile,
    });
    const { resolvedFeatures, resolvedTargets, defaultedSelection } = resolveFeaturesAndTargets({
      features: runFeatures,
      targets,
      configByFile,
    });

    const configParams = {
      targets: resolvedTargets,
      features: resolvedFeatures,
      verbose: resolvedVerbose,
      delete: pick({ cli: isDelete, file: configByFile.delete, fallback: getDefaults().delete }),
      outputRoots: getOutputRootsInLightOfGlobal({
        outputRoots: pick({
          cli: outputRoots,
          file: configByFile.outputRoots,
          fallback: getDefaults().outputRoots,
        }),
        global: resolvedGlobal,
      }),
      global: resolvedGlobal,
      silent: resolvedSilent,
      simulateCommands: pick({
        cli: simulateCommands,
        file: configByFile.simulateCommands,
        fallback: getDefaults().simulateCommands,
      }),
      simulateSubagents: pick({
        cli: simulateSubagents,
        file: configByFile.simulateSubagents,
        fallback: getDefaults().simulateSubagents,
      }),
      simulateSkills: pick({
        cli: simulateSkills,
        file: configByFile.simulateSkills,
        fallback: getDefaults().simulateSkills,
      }),
      // Config-file only: preserving is a property of the destination files a
      // project shares with other tools, not of a single run.
      preserveUnownedHooks: pick({
        cli: undefined,
        file: configByFile.preserveUnownedHooks,
        fallback: getDefaults().preserveUnownedHooks,
      }),
      // Config-file only, like `preserveUnownedHooks`: whether a root rule file
      // keeps hand-written content is a property of that file, not of a run.
      preserveUnmanagedRuleContent: pick({
        cli: undefined,
        file: configByFile.preserveUnmanagedRuleContent,
        fallback: getDefaults().preserveUnmanagedRuleContent,
      }),
      // Config-file only, for the same reason: which skill directories are
      // someone else's is a property of the output root, not of a single run.
      preserveUnownedSkills: pick({
        cli: undefined,
        file: configByFile.preserveUnownedSkills,
        fallback: getDefaults().preserveUnownedSkills,
      }),
      // Config-file only, for the same reason: which MCP servers a host app
      // owns in a shared config file is a property of that file, not of a run.
      preserveUnownedMcpServers: pick({
        cli: undefined,
        file: configByFile.preserveUnownedMcpServers,
        fallback: getDefaults().preserveUnownedMcpServers,
      }),
      deriveSubprojectPathFromGlobs: pick({
        cli: deriveSubprojectPathFromGlobs,
        file: configByFile.deriveSubprojectPathFromGlobs,
        fallback: getDefaults().deriveSubprojectPathFromGlobs,
      }),
      gitignoreTargetsOnly: pick({
        cli: gitignoreTargetsOnly,
        file: configByFile.gitignoreTargetsOnly,
        fallback: getDefaults().gitignoreTargetsOnly,
      }),
      gitignoreDestination: pick({
        cli: gitignoreDestination,
        file: configByFile.gitignoreDestination,
        fallback: getDefaults().gitignoreDestination,
      }),
      dryRun: pick({ cli: dryRun, file: configByFile.dryRun, fallback: getDefaults().dryRun }),
      check: pick({ cli: check, file: configByFile.check, fallback: getDefaults().check }),
      retireTargets,
      retireFeatures,
      // Pass the fully-resolved absolute list so `Config.getInputRoots()` is
      // pure and never re-reads `process.cwd()` after construction. When
      // neither CLI nor config file supplied a root, the list is `[cwd]`.
      inputRoots: resolvedInputRoots,
      // The path actually loaded above, so callers that need to observe the
      // configuration file (e.g. `generate --watch`) never have to re-derive
      // it and risk diverging from this resolution.
      configFilePath: validatedConfigPath,
      configFileGlobal: configByFile.global,
      sources: configByFile.sources ?? getDefaults().sources,
      flattenedCommandNaming:
        configByFile.flattenedCommandNaming ?? getDefaults().flattenedCommandNaming,
      language: configByFile.language,
      configFileTargets: extractConfigFileTargets(configByFile.targets),
      configFileSelection:
        configByFile.targets === undefined
          ? undefined
          : {
              targets: configByFile.targets,
              // CLI --features still applies: this is the selection a run
              // without --targets would use.
              features: resolveFeaturesAndTargets({
                features: runFeatures,
                targets: undefined,
                configByFile,
              }).resolvedFeatures,
            },
      defaultedSelection,
    };
    const config = new Config(configParams);
    assertToolHomesOutsideInputRoots({ config, logger });
    return config;
  }
}

/**
 * For a global run, report a tool home environment variable rulesync will not
 * honor, and refuse one that overlaps an input root. Targets listed only in the
 * configuration file count too.
 */
function assertToolHomesOutsideInputRoots({
  config,
  logger,
}: {
  config: Config;
  logger: Logger | undefined;
}): void {
  if (!config.getGlobal()) return;
  if ([...config.getTargets(), ...config.getConfigFileTargets()].includes("kiro-cli")) {
    const kiroHomeWarning = getKiroCliHomeWarning();
    if (kiroHomeWarning !== undefined) warnWithFallback(logger, kiroHomeWarning);
    assertKiroHomeOutsideInputRoots({
      inputRoots: config.getInputRoots(),
      // Name the files when only their targets bring kiro-cli into the check.
      ...(config.getTargets().includes("kiro-cli")
        ? {}
        : {
            configFilePaths: [
              config.getConfigFilePath(),
              join(dirname(config.getConfigFilePath()), RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH),
            ],
          }),
    });
  }
  if (config.getTargets().includes("freehand")) {
    const freehandHomeWarning = getFreehandHomeWarning();
    if (freehandHomeWarning !== undefined) warnWithFallback(logger, freehandHomeWarning);
  }
  if (
    [...config.getTargets(), ...config.getConfigFileTargets()].some(
      (target) => target === "claudecode" || target === "claudecode-legacy",
    )
  ) {
    const configDirWarning = getClaudecodeConfigDirWarning();
    if (configDirWarning !== undefined) warnWithFallback(logger, configDirWarning);
    assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: config.getInputRoots() });
  }
  if ([...config.getTargets(), ...config.getConfigFileTargets()].includes("codexcli")) {
    assertCodexHomeOutsideInputRoots({ inputRoots: config.getInputRoots() });
    // Only a run that reads or writes a file there needs the directory.
    if (
      config.getTargets().includes("codexcli") &&
      config.getFeatures("codexcli").some(followsCodexHome)
    ) {
      assertCodexHomeIsDirectory();
    }
  }
}

function getOutputRootsInLightOfGlobal({
  outputRoots,
  global,
}: {
  outputRoots: OutputRoots;
  global: boolean;
}): OutputRoots {
  if (global) {
    // When global is true, the base directory is always the home directory
    return [getHomeDirectory()];
  }

  // Validate the *raw* user input first so traversal patterns like
  // `/foo/../bar` cannot slip through `resolve()`'s normalization. Then
  // resolve to absolute for downstream consumers.
  if (Array.isArray(outputRoots)) {
    outputRoots.forEach((outputRoot) => {
      validateOutputRoot(outputRoot);
    });

    return outputRoots.map((outputRoot) => resolve(outputRoot));
  }

  const resolvedOutputRoots: OutputRoots = {};
  for (const [target, targetOutputRoots] of Object.entries(outputRoots)) {
    const roots = Array.isArray(targetOutputRoots) ? targetOutputRoots : [targetOutputRoots];
    roots.forEach((outputRoot) => {
      validateOutputRoot(outputRoot);
    });
    resolvedOutputRoots[target as ToolTarget] = Array.isArray(targetOutputRoots)
      ? roots.map((outputRoot) => resolve(outputRoot))
      : resolve(targetOutputRoots);
  }

  return resolvedOutputRoots;
}

function extractConfigFileTargets(
  targets: RulesyncConfigTargets | undefined,
): ToolTarget[] | undefined {
  if (targets === undefined) return undefined;
  const validTargets = new Set<string>(ALL_TOOL_TARGETS);
  if (isRulesyncConfigTargetsObject(targets)) {
    return Object.keys(targets).filter((key): key is ToolTarget => validTargets.has(key));
  }
  // The wildcard form `["*"]` lists every (non-legacy) target in the config
  // file. Expand it via the shared helper (also used by `Config.getTargets()`)
  // so the returned list is the full config-file target set rather than an
  // empty array. An empty result would make `getConfigFileTargets()` fall back
  // to the CLI-filtered `getTargets()`, breaking root-file ownership
  // computation for the very common `targets: ["*"]` form (see #1981 / #1894).
  if (targets.includes("*")) {
    return [
      ...new Set([
        ...expandWildcardTargets({ explicitTargets: targets }),
        ...targets.filter((key): key is ToolTarget => key !== "*" && validTargets.has(key)),
      ]),
    ];
  }
  return targets.filter((key): key is ToolTarget => key !== "*" && validTargets.has(key));
}
