import { join } from "node:path";

import { dump } from "js-yaml";

import { ROVODEV_CONFIG_FILE_NAME, ROVODEV_DIR } from "../../constants/rovodev-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { isPermissionAction } from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isRecord, isStringArray, toRecord } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  fromRovodevBashCommand,
  type RovodevBashCommand,
  toRovodevBashCommands,
} from "./rovodev-bash-patterns.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { CATCH_ALL_PATTERN, honorAllToolsOnBash } from "./shell-command-categories.js";
import { failSafeCatchAllAction } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

// Rovo Dev's per-tool permission keys. Each holds a single level (no per-pattern
// rules), so a whole rulesync category maps to one of these via its catch-all.
// https://support.atlassian.com/rovo/docs/use-tools-in-rovo-dev-cli/
type RovodevToolPermissionKey =
  | "create_file"
  | "delete_file"
  | "move_file"
  | "find_and_replace_code"
  | "open_files"
  | "expand_code_chunks"
  | "expand_folder"
  | "grep"
  // The planning and Atlassian tools. These reach Jira and Confluence rather
  // than the working tree, but they split the same way the file tools do —
  // `get*` inspects, `create*`/`update*` mutates — so they ride the canonical
  // `read`/`edit` categories rather than inventing a category for them.
  // `createTechnicalPlan` is grouped with the mutating tools because it is the
  // planning tool that produces an artifact rather than reading one.
  | "createTechnicalPlan"
  | "getJiraIssue"
  | "createJiraIssue"
  | "updateJiraIssue"
  | "getConfluencePage"
  | "createConfluencePage"
  | "updateConfluencePage";

// Maps a rulesync canonical category to the Rovo Dev per-tool keys it controls.
// The mapping is intentionally conservative: only categories with a clean Rovo
// Dev counterpart are translated; everything else is reported and skipped.
//   - `read`  -> the read/inspection tools.
//   - `edit`/`write` -> the file mutation tools.
// `bash` is handled separately (it owns `bash.default`/`bash.commands`).
const CATEGORY_TO_TOOL_KEYS: Record<string, RovodevToolPermissionKey[]> = {
  read: [
    "open_files",
    "expand_code_chunks",
    "expand_folder",
    "grep",
    "getJiraIssue",
    "getConfluencePage",
  ],
  edit: [
    "find_and_replace_code",
    "create_file",
    "delete_file",
    "move_file",
    "createTechnicalPlan",
    "createJiraIssue",
    "updateJiraIssue",
    "createConfluencePage",
    "updateConfluencePage",
  ],
  write: [
    "create_file",
    "delete_file",
    "move_file",
    "find_and_replace_code",
    "createTechnicalPlan",
    "createJiraIssue",
    "updateJiraIssue",
    "createConfluencePage",
    "updateConfluencePage",
  ],
};

// Reverse of CATEGORY_TO_TOOL_KEYS: which canonical category a Rovo Dev tool key
// maps back to on import. `edit` is preferred over `write` because the forward
// mapping keys overlap and `edit` is the canonical mutation category rulesync
// emits first.
const TOOL_KEY_TO_CATEGORY: Record<RovodevToolPermissionKey, "read" | "edit"> = {
  open_files: "read",
  expand_code_chunks: "read",
  expand_folder: "read",
  grep: "read",
  getJiraIssue: "read",
  getConfluencePage: "read",
  find_and_replace_code: "edit",
  create_file: "edit",
  delete_file: "edit",
  move_file: "edit",
  createTechnicalPlan: "edit",
  createJiraIssue: "edit",
  updateJiraIssue: "edit",
  createConfluencePage: "edit",
  updateConfluencePage: "edit",
};

// Every per-tool key rulesync writes, from both directions of the mapping so a
// key added to only one of them is still cleaned up on the next generate.
const MANAGED_TOOL_KEYS: readonly RovodevToolPermissionKey[] = [
  ...new Set([
    ...Object.values(CATEGORY_TO_TOOL_KEYS).flat(),
    ...(Object.keys(TOOL_KEY_TO_CATEGORY) as RovodevToolPermissionKey[]),
  ]),
];

// Keys directly under `toolPermissions` that rulesync rewrites from
// `.rulesync/permissions.*` on every generate. `tools` and `bash` are handled
// separately because only the managed keys *inside* them are owned.
const OWNED_TOOL_PERMISSION_KEYS = ["allowedExternalPaths", "default"] as const;

// The `toolPermissions.bash` leaves rulesync writes. The container itself is
// not owned: Rovo Dev documents siblings this adapter never produces — `env`,
// the `${VAR}` passthrough that is the only way to hand a CI run a secret whose
// name matches Rovo Dev's `token|key|password|secret|auth|credential` filter,
// and `runInSandbox` — so replacing the whole map would delete a repo-committed
// Bitbucket Pipelines setup on the next generate.
// https://support.atlassian.com/bitbucket-cloud/docs/rovo-dev-advanced-agentic-configuration/
// https://support.atlassian.com/rovo/docs/manage-rovo-dev-cli-settings/
const MANAGED_BASH_KEYS = ["default", "commands"] as const;

type RovodevBash = {
  default?: PermissionAction;
  commands?: RovodevBashCommand[];
};

type RovodevToolPermissions = {
  /**
   * The level applied to any tool with no more specific setting. Rovo Dev
   * defaults it to `ask`.
   *
   * @see https://support.atlassian.com/rovo/docs/manage-rovo-dev-cli-settings/
   */
  default?: PermissionAction;
  bash?: RovodevBash;
  allowedExternalPaths?: string[];
  /**
   * Per-tool levels live one level down, under `toolPermissions.tools`. Writing
   * them directly under `toolPermissions` produces a file Rovo Dev ignores.
   *
   * @see https://support.atlassian.com/rovo/docs/use-tools-in-rovo-dev-cli/
   */
  tools?: Partial<Record<RovodevToolPermissionKey, PermissionAction>>;
};

/**
 * Permissions adapter for Rovo Dev CLI.
 *
 * Rovo Dev reads tool permissions from the `toolPermissions` block of
 * `config.yml` — the global `~/.rovodev/config.yml`, and since the Bitbucket
 * Cloud Agentic Pipelines docs, also the repo-committed project
 * `.rovodev/config.yml` (referenced from `bitbucket-pipelines.yml` via
 * `config.path`, or the `--config-file` CLI flag). Both scopes use the
 * same relative path, resolved against the project root or home directory.
 *
 * Rovo Dev's three levels (`allow`/`ask`/`deny`) are an exact 1:1 with rulesync's
 * canonical action enum, so action values pass through verbatim.
 *
 * Mapping decisions (rulesync canonical -> Rovo Dev):
 *   - `bash`: the catch-all `*` pattern -> `bash.default`; every other pattern ->
 *     `bash.commands[]` entries `{ command: <regex>, permission }` (see
 *     `toRovodevBashCommands`).
 *   - the all-tools category `*`: its catch-all -> `toolPermissions.default`,
 *     the level Rovo Dev falls back to for any tool with no more specific
 *     setting (Rovo Dev's own default is `ask`).
 *   - `read` -> the inspection tools (`open_files`, `expand_code_chunks`,
 *     `expand_folder`, `grep`, `getJiraIssue`, `getConfluencePage`);
 *     `edit`/`write` -> the mutation tools (`find_and_replace_code`,
 *     `create_file`, `delete_file`, `move_file`, `createTechnicalPlan`,
 *     `createJiraIssue`, `updateJiraIssue`, `createConfluencePage`,
 *     `updateConfluencePage`) — so these two categories reach Jira and
 *     Confluence, not just the working tree.
 *     These Rovo Dev keys hold a single level (no per-pattern rules), so only the
 *     catch-all `*` of each category sets the level. Non-catch-all `allow` rules
 *     in those categories are surfaced as `allowedExternalPaths` so explicit path
 *     grants are not silently dropped; non-`allow` non-catch-all rules cannot be
 *     expressed per-path and are reported via `logger.warn` and skipped.
 *   - Any other canonical category has no clean Rovo Dev target and is reported
 *     and skipped rather than invented.
 *
 * `config.yml` holds all of Rovo Dev's settings (`agent`, `sessions`, `mcp`,
 * etc.), so the `toolPermissions` block is merged in place, every other top-level
 * key is preserved, and the file is never deleted.
 */
export class RovodevPermissions extends ToolPermissions {
  /** The config directory, in both scopes; Rovo CLI reads `~/.rovo/`. */
  protected static readonly configDir: string = ROVODEV_DIR;
  /** The product named in messages. */
  protected static readonly productName: string = "Rovo Dev";

  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "",
    });
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolPermissionsSettablePaths {
    // The processor roots the path at the home directory in global mode.
    return {
      relativeDirPath: this.configDir,
      relativeFilePath: ROVODEV_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<RovodevPermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<RovodevPermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so a dry-run/check does not create the user's
    // global config.yml as a side effect (mirrors the Warp/Zed adapters).
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";

    let parsed: unknown;
    try {
      parsed = existingContent.trim() === "" ? {} : loadYaml(existingContent);
    } catch (error) {
      throw new Error(
        `Failed to parse existing ${this.productName} config at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
    const config = isRecord(parsed) ? { ...parsed } : {};

    const rulesyncConfig = rulesyncPermissions.getJson();
    const toolPermissions = convertRulesyncToRovodevToolPermissions({
      config: rulesyncConfig,
      logger,
      productName: this.productName,
    });
    const resolvedToolPermissions = resolveToolPermissionsBlock({
      existing: config.toolPermissions,
      generated: toolPermissions,
      // A source that states no rule at all is a deliberate clean slate; one
      // whose rules Rovo Dev simply cannot express is not.
      sourceStatesRules: Object.values(rulesyncConfig.permission).some(
        (rules) => Object.keys(rules).length > 0,
      ),
      filePath,
      logger,
      productName: this.productName,
    });
    // `undefined` means the block is not this run's to touch, so a `config.yml`
    // without one does not gain an empty `toolPermissions:`. The write goes
    // through the shared-config gateway: the MCP feature also patches this
    // file (its `mcp.disabledMcpServers` auxiliary write), so both writers
    // must declare ownership instead of hand-rolling the merge.
    const fileContent =
      resolvedToolPermissions !== undefined
        ? applySharedConfigPatch({
            fileKey: sharedConfigFileKey(paths),
            feature: "permissions",
            existingContent,
            patch: { toolPermissions: resolvedToolPermissions },
            filePath,
          })
        : dump(config);

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate: true,
      global,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let parsed: unknown;
    try {
      const content = this.getFileContent();
      parsed = content.trim() === "" ? {} : loadYaml(content);
    } catch (error) {
      const { productName } = this.constructor as typeof RovodevPermissions;
      throw new Error(
        `Failed to parse ${productName} permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = toRecord(parsed);
    const toolPermissions = toRecord(config.toolPermissions);
    const rulesyncConfig = convertRovodevToolPermissionsToRulesync(toolPermissions);

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(rulesyncConfig, null, 2),
    });
  }
}

/**
 * Report a `toolPermissions.bash.runInSandbox: false` that this generate is
 * about to carry through.
 *
 * The unmanaged `bash` siblings survive untouched, which for this one means a
 * generate is not the reset a user might read it as: every command the agent
 * runs stays outside the sandbox. Rulesync never authors the key and will not
 * start owning it, but a setting that persists on a committed file and loosens
 * containment should not do so without saying anything — least of all on the
 * path where the user just tightened `.rulesync/permissions.*`.
 */
function warnAboutPreservedSandboxOptOut({
  existingToolPermissions,
  filePath,
  logger,
  productName,
}: {
  existingToolPermissions: Record<string, unknown>;
  filePath: string;
  logger?: Logger;
  productName: string;
}): void {
  const existingBash = existingToolPermissions.bash;
  if (!isRecord(existingBash) || existingBash.runInSandbox !== false) {
    return;
  }
  logger?.warn(
    `${filePath}: keeping toolPermissions.bash.runInSandbox: false — rulesync does not manage ` +
      `that key, so regenerating does not restore ${productName}'s sandbox for bash commands.`,
  );
}

/**
 * Resolve the `toolPermissions` block to write, merging the generated levels
 * over the existing file. Every other top-level key of `config.yml` is the
 * caller's to preserve; inside this block, keys rulesync manages are owned and
 * keys it does not are kept as-is.
 */
function resolveToolPermissionsBlock({
  existing,
  generated,
  sourceStatesRules,
  filePath,
  logger,
  productName,
}: {
  existing: unknown;
  generated: RovodevToolPermissions;
  sourceStatesRules: boolean;
  filePath: string;
  logger?: Logger;
  productName: string;
}): Record<string, unknown> | undefined {
  const existingToolPermissions = isRecord(existing) ? { ...existing } : {};

  // Before any of the return paths below, all of which carry the key through.
  warnAboutPreservedSandboxOptOut({ existingToolPermissions, filePath, logger, productName });

  if (Object.keys(generated).length === 0 && sourceStatesRules) {
    if (!isRecord(existing)) {
      // Nothing of ours to write and nothing of theirs to read: an absent block
      // stays absent, and one of some other shape is left for its author.
      return undefined;
    }
    // Nothing to write, so the block stays — except for the grants a previous
    // run left there. Whatever the user revoked is in that set, and dropping an
    // `allow` only ever falls back to Rovo Dev's stricter default, so this half
    // of the ownership is safe to apply with nothing to replace it with.
    const strippedKeys = stripPermissiveOwnedValues(existingToolPermissions);
    logger?.warn(
      `${productName} permissions: the rulesync source produced no rule ${productName} can express, so the ` +
        `toolPermissions block in ${filePath} keeps its current levels` +
        (strippedKeys.length > 0
          ? `, minus the grants ${strippedKeys.map((key) => `"${key}"`).join(", ")}.`
          : `.`),
    );
    return existingToolPermissions;
  }

  const hasExistingToolsRecord = isRecord(existingToolPermissions.tools);
  const existingTools = hasExistingToolsRecord
    ? { ...(existingToolPermissions.tools as Record<string, unknown>) }
    : {};
  const hasExistingBashRecord = isRecord(existingToolPermissions.bash);
  // A `bash` of some other shape (a bare `bash: allow`, say) is not a map of
  // leaves to reason about, so it is left alone exactly as a non-record `tools`
  // is — this run overwrites it only when it has bash levels of its own to
  // write there.
  const existingBash = hasExistingBashRecord
    ? { ...(existingToolPermissions.bash as Record<string, unknown>) }
    : {};
  warnAboutDroppedOwnedKeys({
    existingToolPermissions,
    existingTools,
    existingBash,
    generated,
    filePath,
    logger,
    productName,
  });

  // Every key rulesync manages is owned, so drop whatever a previous run left
  // behind before writing the current set. Without this, a rule the user has
  // since removed from `.rulesync/permissions.*` stays in the file: still live
  // in `tools`/`bash`/`allowedExternalPaths`, and — for the legacy flat per-tool
  // copies an older rulesync wrote one level up, which Rovo Dev ignores but this
  // adapter still imports — resurrected on the next import. Tool keys rulesync
  // has no category for are left untouched.
  for (const ownedKey of OWNED_TOOL_PERMISSION_KEYS) {
    delete existingToolPermissions[ownedKey];
  }
  for (const toolKey of MANAGED_TOOL_KEYS) {
    delete existingToolPermissions[toolKey];
    delete existingTools[toolKey];
  }
  for (const bashKey of MANAGED_BASH_KEYS) {
    delete existingBash[bashKey];
  }
  const tools = { ...existingTools, ...generated.tools };
  const bash = { ...existingBash, ...generated.bash };
  if (hasExistingToolsRecord) {
    // Re-added below only when non-empty, so an emptied block leaves no
    // `tools: {}`. A `tools` of some other shape is not ours to interpret, so it
    // is left in place unless this run has levels to write there.
    delete existingToolPermissions.tools;
  }
  if (hasExistingBashRecord) {
    // Same treatment as `tools`: the unmanaged siblings (`env`, `runInSandbox`)
    // are carried through `bash` below, so the original key would only
    // resurrect the managed leaves this run is replacing.
    delete existingToolPermissions.bash;
  }
  return {
    ...existingToolPermissions,
    ...generated,
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
    // After `generated`, whose `bash` holds only the managed leaves.
    ...(Object.keys(bash).length > 0 ? { bash } : {}),
  };
}

/**
 * Name the owned keys this generate is about to remove. `allowedExternalPaths`
 * and the per-tool levels are written from inside a Rovo Dev session too — by
 * `/directories` and by an "always allow" answer to a prompt — so their removal
 * must not be silent.
 */
function warnAboutDroppedOwnedKeys({
  existingToolPermissions,
  existingTools,
  existingBash,
  generated,
  filePath,
  logger,
  productName,
}: {
  existingToolPermissions: Record<string, unknown>;
  existingTools: Record<string, unknown>;
  existingBash: Record<string, unknown>;
  generated: RovodevToolPermissions;
  filePath: string;
  logger?: Logger;
  productName: string;
}): void {
  const newTools = generated.tools ?? {};
  const newBash = generated.bash ?? {};
  const droppedKeys = [
    ...OWNED_TOOL_PERMISSION_KEYS.filter(
      (ownedKey) =>
        existingToolPermissions[ownedKey] !== undefined && generated[ownedKey] === undefined,
    ),
    // Only the nested block counts — the legacy flat copies are keys Rovo Dev
    // never read, so removing one loses nothing.
    ...MANAGED_TOOL_KEYS.filter(
      (toolKey) => existingTools[toolKey] !== undefined && newTools[toolKey] === undefined,
    ).map((toolKey) => `tools.${toolKey}`),
    // The bash leaves, for the same reason: an "always allow" answer to a bash
    // prompt is written into `bash.commands` from inside a session. Unmanaged
    // siblings such as `env` survive, so they are never named here.
    ...MANAGED_BASH_KEYS.filter(
      (bashKey) => existingBash[bashKey] !== undefined && newBash[bashKey] === undefined,
    ).map((bashKey) => `bash.${bashKey}`),
  ];
  if (droppedKeys.length > 0) {
    logger?.warn(
      `${productName} permissions: removing ${droppedKeys.map((key) => `"${key}"`).join(", ")} from ` +
        `${filePath} because the rulesync source no longer produces them.`,
    );
  }
}

/**
 * Remove the permissive values rulesync owns, leaving the restrictive ones in
 * place. Used when a generate has no rule of its own to write: dropping an
 * `allow` hands the decision back to Rovo Dev's default, so it can never grant
 * more than the file already did.
 */
function stripPermissiveOwnedValues(toolPermissions: Record<string, unknown>): string[] {
  const strippedKeys: string[] = [];

  if (isRecord(toolPermissions.tools)) {
    const tools = { ...toolPermissions.tools };
    for (const toolKey of MANAGED_TOOL_KEYS) {
      if (tools[toolKey] === "allow") {
        delete tools[toolKey];
        strippedKeys.push(`tools.${toolKey}`);
      }
    }
    if (Object.keys(tools).length > 0) {
      toolPermissions.tools = tools;
    } else {
      delete toolPermissions.tools;
    }
  }

  // The legacy copies one level up are keys Rovo Dev never reads, but this
  // adapter still imports them, so a stale grant there is worth the same sweep.
  for (const toolKey of MANAGED_TOOL_KEYS) {
    if (toolPermissions[toolKey] === "allow") {
      delete toolPermissions[toolKey];
      strippedKeys.push(toolKey);
    }
  }

  if (toolPermissions.allowedExternalPaths !== undefined) {
    delete toolPermissions.allowedExternalPaths;
    strippedKeys.push("allowedExternalPaths");
  }

  // A tool-wide `allow` default is the widest grant in the file, so it goes
  // the same way `bash.default: allow` does — dropping it hands the decision
  // back to Rovo Dev's own `ask` default.
  if (toolPermissions.default === "allow") {
    delete toolPermissions.default;
    strippedKeys.push("default");
  }

  const bash = toolPermissions.bash;
  if (isRecord(bash)) {
    const stripped: Record<string, unknown> = { ...bash };
    if (stripped.default === "allow") {
      delete stripped.default;
      strippedKeys.push("bash.default");
    }
    if (Array.isArray(stripped.commands)) {
      const kept = stripped.commands.filter(
        (entry) => !(isRecord(entry) && entry.permission === "allow"),
      );
      if (kept.length !== stripped.commands.length) {
        strippedKeys.push("bash.commands");
      }
      if (kept.length > 0) {
        stripped.commands = kept;
      } else {
        delete stripped.commands;
      }
    }
    // An emptied container is not itself a grant, so it is not named again.
    if (Object.keys(stripped).length > 0) {
      toolPermissions.bash = stripped;
    } else {
      delete toolPermissions.bash;
    }
  }

  return strippedKeys;
}

/**
 * Convert a rulesync permissions config into a Rovo Dev `toolPermissions` block.
 */
function convertRulesyncToRovodevToolPermissions({
  config,
  logger,
  productName,
}: {
  config: PermissionsConfig;
  logger?: Logger;
  productName: string;
}): RovodevToolPermissions {
  const toolPermissions: RovodevToolPermissions = {};
  const allowedExternalPaths: string[] = [];
  // Tool keys some category restricts at a path they cannot express. `edit` and
  // `write` share their keys, so a skipped `write` deny must also stop an
  // `edit` catch-all allow from auto-approving those keys.
  const restrictedToolKeys = new Set<RovodevToolPermissionKey>();
  const deniedToolKeys = new Set<RovodevToolPermissionKey>();

  warnOnEditWriteConflict({ config, logger, productName });

  for (const [category, rules] of Object.entries(honorAllToolsOnBash(config.permission))) {
    if (category === CATCH_ALL_PATTERN) {
      const toolWideDefault = convertAllToolsRules({ rules, logger, productName });
      if (toolWideDefault) {
        toolPermissions.default = toolWideDefault;
      }
      continue;
    }

    if (category === "bash") {
      const bash = convertBashRules(rules);
      if (bash) {
        toolPermissions.bash = bash;
      }
      continue;
    }

    const toolKeys = lookupOwn({ record: CATEGORY_TO_TOOL_KEYS, key: category });
    if (!toolKeys) {
      logger?.warn(
        `${productName} permissions have no target for the "${category}" category. Skipping it.`,
      );
      markSharedToolKeyRestriction({ category, rules, restrictedToolKeys, deniedToolKeys });
      continue;
    }

    // A catch-all `allow` beside a per-path `deny`/`ask` that cannot be
    // expressed is downgraded to `ask`, so the restricted path still prompts
    // instead of being auto-approved by the tool-wide level.
    // The `*` catch-all is `toolPermissions.default`, which Rovo Dev's per-tool
    // levels override natively (and import reads back that way), so only the
    // narrower `*` restrictions are passed in: they downgrade the catch-all,
    // while the default itself does not raise it.
    const catchAll = failSafeCatchAllAction({
      rules,
      allToolsRules: narrowerAllToolsRules(config.permission[CATCH_ALL_PATTERN]),
    });
    if (catchAll.downgraded) {
      logger?.warn(
        `${productName}: "${category}" allows "*", but a narrower deny or ask (in it or in the "*" ` +
          `category) cannot be expressed by its per-tool levels, so ${toolKeys.join(", ")} are set to "ask" instead of ` +
          `"allow" and will not be auto-approved.`,
      );
    }
    if (catchAll.action !== undefined) {
      toolPermissions.tools ??= {};
      for (const toolKey of toolKeys) {
        // `edit` and `write` write to the same keys, so fold rather than
        // overwrite; with one category per key this just stores the action.
        toolPermissions.tools[toolKey] = strictestAction(
          toolPermissions.tools[toolKey],
          catchAll.action,
        );
      }
    }

    for (const [pattern, action] of Object.entries(rules)) {
      if (pattern === CATCH_ALL_PATTERN) {
        continue;
      }

      // Per-tool keys carry a single level (no per-pattern rules). A path that
      // is explicitly allowed can still be surfaced via `allowedExternalPaths`;
      // anything else cannot be expressed per-path, so warn and skip.
      if (action === "allow") {
        allowedExternalPaths.push(pattern);
        continue;
      }
      logger?.warn(
        `${productName} cannot express per-path "${action}" for the "${category}" category (pattern "${pattern}"). Skipping it.`,
      );
      for (const toolKey of toolKeys) {
        restrictedToolKeys.add(toolKey);
      }
    }
  }

  downgradeRestrictedToolKeys({
    toolPermissions,
    restrictedToolKeys,
    deniedToolKeys,
    logger,
    productName,
  });

  if (allowedExternalPaths.length > 0) {
    toolPermissions.allowedExternalPaths = [...new Set(allowedExternalPaths)].toSorted();
  }

  return toolPermissions;
}

/** The all-tools rules without their catch-all, which is `toolPermissions.default`. */
function narrowerAllToolsRules(
  rules: Record<string, PermissionAction> | undefined,
): Record<string, PermissionAction> | undefined {
  if (rules === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(rules).filter(([pattern]) => pattern !== CATCH_ALL_PATTERN),
  );
}

/**
 * `read` writes the `grep` tool key while the `grep` category has no target of
 * its own, so a skipped `grep` restriction must still stop a `read` allow from
 * auto-approving searches.
 */
function markSharedToolKeyRestriction({
  category,
  rules,
  restrictedToolKeys,
  deniedToolKeys,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  restrictedToolKeys: Set<RovodevToolPermissionKey>;
  deniedToolKeys: Set<RovodevToolPermissionKey>;
}): void {
  if (category !== "grep" || !Object.values(rules).some((action) => action !== "allow")) {
    return;
  }
  restrictedToolKeys.add("grep");
  // A catch-all deny covers every search, so the key can carry it as is.
  if (rules[CATCH_ALL_PATTERN] === "deny") {
    deniedToolKeys.add("grep");
  }
}

/**
 * Set every tool key left at `allow` — or unset under an `allow`
 * `toolPermissions.default` — to `ask` when a category mapping onto it
 * restricts a path the key cannot express. The per-category downgrade already
 * covers a restriction in the same category; this catches the one from
 * another category sharing the key (`edit: {"*": "allow"}` beside
 * `write: {"secrets/**": "deny"}`).
 */
function downgradeRestrictedToolKeys({
  toolPermissions,
  restrictedToolKeys,
  deniedToolKeys,
  logger,
  productName,
}: {
  toolPermissions: RovodevToolPermissions;
  restrictedToolKeys: ReadonlySet<RovodevToolPermissionKey>;
  deniedToolKeys: ReadonlySet<RovodevToolPermissionKey>;
  logger?: Logger | undefined;
  productName: string;
}): void {
  const downgraded: string[] = [];
  for (const toolKey of restrictedToolKeys) {
    // A key left unset falls back to `toolPermissions.default`, so an `allow`
    // default would auto-approve the restricted path just the same.
    const effective = toolPermissions.tools?.[toolKey] ?? toolPermissions.default;
    const target: PermissionAction = deniedToolKeys.has(toolKey) ? "deny" : "ask";
    if (effective === undefined || strictestAction(effective, target) !== effective) {
      if (effective === undefined && target === "ask") {
        // An unset key under an unset default keeps Rovo Dev's own `ask`.
        continue;
      }
      toolPermissions.tools ??= {};
      toolPermissions.tools[toolKey] = target;
      downgraded.push(toolKey);
    }
  }
  if (downgraded.length > 0) {
    logger?.warn(
      `${productName}: ${downgraded.join(", ")} ${downgraded.length === 1 ? "is" : "are"} made stricter ` +
        `than "allow" because a category mapping onto ${downgraded.length === 1 ? "it" : "them"} ` +
        `restricts a path the per-tool level cannot express.`,
    );
  }
}

/**
 * `edit` and `write` collapse onto the same Rovo Dev file-mutation tools, so a
 * conflicting catch-all between them cannot be represented. Warn that the loss
 * is happening; the conversion keeps the stricter of the two — the same
 * fail-closed rule the import direction uses when those tools disagree, so the
 * resolution never grants more than the author asked for.
 */
function warnOnEditWriteConflict({
  config,
  logger,
  productName,
}: {
  config: PermissionsConfig;
  logger?: Logger | undefined;
  productName: string;
}): void {
  const editCatchAll = config.permission.edit?.[CATCH_ALL_PATTERN];
  const writeCatchAll = config.permission.write?.[CATCH_ALL_PATTERN];
  if (editCatchAll && writeCatchAll && editCatchAll !== writeCatchAll) {
    logger?.warn(
      `${productName} maps both "edit" and "write" onto the same file-mutation tools, but they have ` +
        `conflicting catch-all permissions ("edit": "${editCatchAll}", "write": "${writeCatchAll}"). ` +
        `The stricter of the two ("${strictestAction(editCatchAll, writeCatchAll)}") is used.`,
    );
  }
}

/**
 * The canonical all-tools category. Its catch-all sets the tool-wide
 * `toolPermissions.default`, the same way `bash`'s catch-all sets
 * `bash.default` — both are the level Rovo Dev falls back to. Pattern rules
 * under `*` have no counterpart (the default is a single level), so they are
 * reported and skipped like any other rule Rovo Dev cannot express.
 */
function convertAllToolsRules({
  rules,
  logger,
  productName,
}: {
  rules: Record<string, PermissionAction>;
  logger?: Logger | undefined;
  productName: string;
}): PermissionAction | undefined {
  for (const pattern of Object.keys(rules)) {
    if (pattern === CATCH_ALL_PATTERN) {
      continue;
    }
    logger?.warn(
      `${productName}'s tool-wide default is a single level, so it cannot express the ` +
        `pattern "${pattern}" in the "*" category. Skipping it.`,
    );
  }
  // A catch-all `allow` beside a skipped `deny`/`ask` falls back to `ask`, so
  // the input that rule restricts is not auto-approved by the tool-wide default.
  const { action, downgraded } = failSafeCatchAllAction({ rules });
  if (downgraded) {
    logger?.warn(
      `${productName}: the "*" category allows "*" but restricts narrower patterns the tool-wide ` +
        `default cannot express, so toolPermissions.default is set to "ask" instead of "allow".`,
    );
  }
  return action;
}

function convertBashRules(rules: Record<string, PermissionAction>): RovodevBash | undefined {
  const bash: RovodevBash = {};
  const { [CATCH_ALL_PATTERN]: catchAll, ...patternRules } = rules;
  if (catchAll !== undefined) {
    bash.default = catchAll;
  }

  const commands = toRovodevBashCommands(Object.entries(patternRules));
  if (commands.length > 0) {
    bash.commands = commands;
  }

  return Object.keys(bash).length > 0 ? bash : undefined;
}

/**
 * Convert a Rovo Dev `toolPermissions` block back into a rulesync config.
 */
function convertRovodevToolPermissionsToRulesync(
  toolPermissions: Record<string, unknown>,
): PermissionsConfig {
  const permission: PermissionsConfig["permission"] = {};

  // The tool-wide fallback level comes back as the canonical all-tools category,
  // mirroring how `bash.default` comes back as `bash`'s catch-all.
  if (isPermissionAction(toolPermissions.default)) {
    permission[CATCH_ALL_PATTERN] = { [CATCH_ALL_PATTERN]: toolPermissions.default };
  }

  const bash = toolPermissions.bash;
  if (isRecord(bash)) {
    const bashRules: Record<string, PermissionAction> = {};
    if (isPermissionAction(bash.default)) {
      bashRules[CATCH_ALL_PATTERN] = bash.default;
    }
    if (Array.isArray(bash.commands)) {
      for (const entry of bash.commands) {
        if (
          isRecord(entry) &&
          typeof entry.command === "string" &&
          isPermissionAction(entry.permission)
        ) {
          const pattern = fromRovodevBashCommand({
            command: entry.command,
            permission: entry.permission,
          });
          // Several entries can stand for one pattern (see
          // `toRovodevBashCommands`), and which of two entries for the same
          // command Rovo Dev follows is not documented: keep the stricter.
          bashRules[pattern] = strictestAction(
            Object.hasOwn(bashRules, pattern) ? bashRules[pattern] : undefined,
            entry.permission,
          );
        }
      }
    }
    if (Object.keys(bashRules).length > 0) {
      permission.bash = bashRules;
    }
  }

  // Read from `toolPermissions.tools`, falling back to the top level for a file
  // an earlier rulesync wrote at the wrong depth, so those still import.
  const nestedTools = toRecord(toolPermissions.tools);
  // The level Rovo Dev applies to a tool key the file says nothing about.
  const implicitLevel: PermissionAction = isPermissionAction(toolPermissions.default)
    ? toolPermissions.default
    : "ask";

  for (const category of new Set(Object.values(TOOL_KEY_TO_CATEGORY))) {
    // `tools` is what Rovo Dev actually reads, so a key present there settles
    // the level even when its value is unusable; the legacy flat copy is only
    // consulted when `tools` says nothing about the key at all.
    const levels = (Object.entries(TOOL_KEY_TO_CATEGORY) as [RovodevToolPermissionKey, string][])
      .filter(([, mapped]) => mapped === category)
      .map(([toolKey]) => {
        const value = Object.hasOwn(nestedTools, toolKey)
          ? nestedTools[toolKey]
          : toolPermissions[toolKey];
        return isPermissionAction(value) ? value : undefined;
      });

    // A category the file says nothing about at all is not a rule; giving it the
    // implicit level here would invent one for every category in every file.
    if (levels.every((level) => level === undefined)) {
      continue;
    }

    // A category maps onto several tool keys that can disagree — Rovo Dev
    // rewrites a single key when the user answers "always allow" to one prompt.
    // They collapse back onto one catch-all here, taking the strictest rather
    // than whichever key is iterated last, which would quietly widen the rest.
    //
    // A key the file is silent about counts as the implicit level rather than
    // as absent. Without that, one "always allow" answer about `create_file`
    // would import as a blanket `edit: allow`, and the next generate would hand
    // that grant to every other tool of the category — Jira and Confluence
    // writes included, now that they ride the same category.
    permission[category] ??= {};
    permission[category][CATCH_ALL_PATTERN] = levels.reduce<PermissionAction>(
      (strictest, level) => strictestAction(strictest, level ?? implicitLevel)!,
      permission[category][CATCH_ALL_PATTERN]!,
    );
  }

  if (isStringArray(toolPermissions.allowedExternalPaths)) {
    for (const path of toolPermissions.allowedExternalPaths) {
      permission.read ??= {};
      // Never widen a level already read from the tool keys: the `/directories`
      // command edits this list from inside a Rovo Dev session, so a stray `*`
      // entry would otherwise turn a `read` deny into an allow.
      if (!Object.hasOwn(permission.read, path)) {
        permission.read[path] = "allow";
      }
    }
  }

  return { permission };
}

// Ordered strictest first, so two levels that collapse onto one canonical rule
// resolve to the safer of the pair rather than to iteration order.
const ACTION_STRICTNESS: readonly PermissionAction[] = ["deny", "ask", "allow"];

function strictestAction(
  current: PermissionAction | undefined,
  candidate: PermissionAction,
): PermissionAction {
  if (current === undefined) {
    return candidate;
  }
  return ACTION_STRICTNESS.indexOf(current) <= ACTION_STRICTNESS.indexOf(candidate)
    ? current
    : candidate;
}
