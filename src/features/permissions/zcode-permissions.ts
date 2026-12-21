import { join } from "node:path";

import {
  ZCODE_ALLOWED_TOOLS_KEY,
  ZCODE_CONFIG_FILE_NAME,
  ZCODE_DIR,
  ZCODE_DISALLOWED_TOOLS_KEY,
  ZCODE_GLOBAL_CONFIG_DIR_PATH,
  ZCODE_PERMISSION_CONFIG_KEY,
} from "../../constants/zcode-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import {
  type PermissionAction,
  type PermissionsConfig,
  ZCODE_PERMISSION_MODES,
  type ZcodePermissionsOverride,
} from "../../types/permissions.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { skipsReservedPermissionName } from "./reserved-permission-name.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions } from "./shadowed-allows.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

const TOOL_LABEL = "ZCode";

/**
 * `ApplyPatch` is the patch-based file tool some models get instead of `Edit`
 * and `Write`: one call can update, create or delete files. It therefore
 * belongs to both the `edit` and the `write` category, and is denied when
 * either is denied but allowed only when both are allowed.
 */
const APPLY_PATCH_TOOL_NAME = "ApplyPatch";
const APPLY_PATCH_CATEGORIES = ["edit", "write"] as const;

/**
 * Canonical categories -> the built-in ZCode tool names a tool-wide rule
 * covers. ZCode matches `allowedTools` / `disallowedTools` against the exact
 * tool name, so a category whose tools have more than one name lists them all.
 * Any other category (e.g. `TodoWrite`, `mcp__<server>__<tool>`, the name ZCode
 * gives an MCP tool) passes through verbatim as a tool name.
 */
const CANONICAL_TO_ZCODE_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  bash: ["Bash"],
  read: ["Read"],
  edit: ["Edit", APPLY_PATCH_TOOL_NAME],
  write: ["Write", APPLY_PATCH_TOOL_NAME],
  glob: ["Glob"],
  grep: ["Grep"],
  webfetch: ["WebFetch"],
  websearch: ["WebSearch"],
  // `Task` is ZCode's Claude Code-compatible alias of the `Agent` tool,
  // registered as a tool of its own, so it is matched by its own name.
  agent: ["Agent", "Task"],
  skill: ["Skill"],
};

/**
 * Tools a canonical deny also blocks, but an allow does not approve: the `js`
 * tool runs JavaScript in a Node REPL, which can spawn shell commands, so a
 * `bash` deny also denies it.
 */
const CANONICAL_TO_DENY_ONLY_ZCODE_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  bash: ["js"],
};

// `ApplyPatch` belongs to two categories, so it is imported verbatim as a
// category of its own rather than as either of them.
const ZCODE_TO_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CANONICAL_TO_ZCODE_TOOL_NAMES).flatMap(([category, names]) =>
    names.filter((name) => name !== APPLY_PATCH_TOOL_NAME).map((name) => [name, category]),
  ),
);

const ZCODE_MODE_SET: ReadonlySet<string> = new Set(ZCODE_PERMISSION_MODES);

/** Modes in which ZCode approves tool calls without prompting. */
const AUTO_APPROVING_MODES: ReadonlySet<string> = new Set(["yolo", "guarded"]);

/** The boolean `permission` keys the `zcode` override block carries. */
const ZCODE_BOOLEAN_KEYS = ["autoApproveHighRisk", "allowMediumRiskInAuto"] as const;

/** The scalar `permission` keys the `zcode` override block carries. */
const ZCODE_SCALAR_KEYS = ["mode", ...ZCODE_BOOLEAN_KEYS] as const;

function toZcodeToolNames(category: string): readonly string[] {
  return lookupOwn({ record: CANONICAL_TO_ZCODE_TOOL_NAMES, key: category }) ?? [category];
}

function toCanonicalCategory(toolName: string): string {
  return lookupOwn({ record: ZCODE_TO_CANONICAL_TOOL_NAMES, key: toolName }) ?? toolName;
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

type ZcodeToolLists = {
  allowed: string[];
  disallowed: string[];
};

/**
 * Permissions adapter for ZCode.
 *
 * ZCode reads a `permission` block from its JSON config at both scopes —
 * `<project>/.zcode/config.json` and `~/.zcode/cli/config.json`, the files
 * the `zcode` MCP and hooks writers also merge into:
 *
 * ```json
 * { "permission": { "mode": "build", "allowedTools": ["Read"], "disallowedTools": ["WebFetch"] } }
 * ```
 *
 * The docs do not name these keys. The adapter follows the config-file schema
 * and the `PermissionService` of the shipped runtime (`resources/glm/zcode.cjs`
 * in the v4.2.0 Linux build): `allowedTools` / `disallowedTools` are sets of
 * exact tool names, so only tool-wide rules (the catch-all `*` pattern) can be
 * written; a project file's block is merged over the user one key by key, with
 * no workspace trust step; and the lists are skipped entirely in the `yolo`
 * and `guarded` modes, which approve every call before the lists are read.
 * @see https://zcode.z.ai/en/docs/safety-confirm
 *
 * On generate, rulesync rewrites `allowedTools` and `disallowedTools` and
 * keeps the other keys of the `permission` block (`mode`,
 * `autoApproveHighRisk`, `allowMediumRiskInAuto`) unless the `zcode` override
 * block sets them. Every other key of the file is kept. A project file left
 * with no key at all once the block is retracted is removed, like the other
 * shared config files rulesync merges into; the user file is kept.
 */
export class ZcodePermissions extends ToolPermissions {
  private readonly json: Record<string, unknown>;

  constructor(params: AiFileParams) {
    const fileContent = params.fileContent ?? "{}";
    super({ ...params, fileContent });
    this.json = parseSharedConfigFile({
      fileKey: sharedConfigFileKey(ZcodePermissions.getSettablePaths({ global: this.global })),
      fileContent,
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: global ? ZCODE_GLOBAL_CONFIG_DIR_PATH : ZCODE_DIR,
      relativeFilePath: ZCODE_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<ZcodePermissions> {
    const paths = ZcodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "{}";
    return new ZcodePermissions({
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
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<ZcodePermissions> {
    const paths = ZcodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing, so a dry run does not create the file.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const fileKey = sharedConfigFileKey(paths);
    const existing = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });

    const config = rulesyncPermissions.getJson();
    const lists = convertRulesyncToZcodeLists({ config, logger });
    const scalars = resolveZcodeScalars({ override: config.zcode, logger });

    // `permission` is owned as a whole key: its keys rulesync does not set
    // are carried over from the existing file before the lists replace theirs.
    const existingPermission = isRecord(existing[ZCODE_PERMISSION_CONFIG_KEY])
      ? existing[ZCODE_PERMISSION_CONFIG_KEY]
      : {};
    const nextPermission: Record<string, unknown> = { ...existingPermission, ...scalars };
    delete nextPermission[ZCODE_ALLOWED_TOOLS_KEY];
    delete nextPermission[ZCODE_DISALLOWED_TOOLS_KEY];
    // ZCode merges the project block over the user one key by key, so with no
    // project `allowedTools` the user list applies to the project. When the
    // canonical config restricts anything, the project list is written even
    // empty, so a user-scope allow cannot approve what the project asks about
    // or denies (a rule ZCode cannot carry, such as an `ask` or a pattern).
    if (lists.allowed.length > 0 || (!global && hasRestrictingRule(config.permission))) {
      nextPermission[ZCODE_ALLOWED_TOOLS_KEY] = lists.allowed;
    }
    if (lists.disallowed.length > 0) nextPermission[ZCODE_DISALLOWED_TOOLS_KEY] = lists.disallowed;
    // Checked on the merged block, so a value carried over from the existing
    // file is reported as well as one the override block sets.
    warnAboutAutoApproval({
      permission: nextPermission,
      fromOverride: new Set(Object.keys(scalars)),
      disallowed: lists.disallowed,
      filePath: global
        ? join("~", paths.relativeDirPath, paths.relativeFilePath)
        : join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });

    return new ZcodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "permissions",
        existingContent,
        patch: {
          [ZCODE_PERMISSION_CONFIG_KEY]:
            Object.keys(nextPermission).length > 0 ? nextPermission : undefined,
        },
        filePath,
        logger,
      }),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    const raw = this.json[ZCODE_PERMISSION_CONFIG_KEY];
    const permissionBlock = isRecord(raw) ? raw : {};
    const config: PermissionsConfig = convertZcodeListsToRulesync({
      allowed: stringListOf(permissionBlock[ZCODE_ALLOWED_TOOLS_KEY]),
      disallowed: stringListOf(permissionBlock[ZCODE_DISALLOWED_TOOLS_KEY]),
      logger,
    });

    const override: Record<string, unknown> = {};
    const mode = permissionBlock.mode;
    if (typeof mode === "string" && ZCODE_MODE_SET.has(mode)) {
      override.mode = mode;
    } else if (mode !== undefined) {
      warnWithFallback(
        logger,
        `${TOOL_LABEL} permission.mode ${quoteValueForWarning(mode)} in ` +
          `${this.getRelativePathFromCwd()} is not one rulesync writes, so it was not imported ` +
          `(it stays in the file).`,
      );
    }
    for (const key of ZCODE_BOOLEAN_KEYS) {
      if (typeof permissionBlock[key] === "boolean") override[key] = permissionBlock[key];
    }
    if (Object.keys(override).length > 0) {
      config.zcode = override;
    }

    return RulesyncPermissions.fromImportedFileContent({
      outputRoot: this.outputRoot,
      sourcePath: this.getRelativePathFromCwd(),
      fileContent: JSON.stringify(config, null, 2),
      logger,
    });
  }
}

/** Whether any canonical rule is a `deny` or an `ask`. */
function hasRestrictingRule(permission: PermissionsConfig["permission"]): boolean {
  return Object.entries(permission).some(
    ([category, rules]) =>
      !isPrototypePollutionKey(category) &&
      Object.entries(rules).some(
        ([pattern, action]) => !isPrototypePollutionKey(pattern) && action !== "allow",
      ),
  );
}

function stringListOf(value: unknown): string[] {
  return isStringArray(value) ? value : [];
}

/**
 * The scalar `permission` keys the `zcode` override block sets, validated.
 * A `mode` outside {@link ZCODE_PERMISSION_MODES} is dropped with a warning.
 */
function resolveZcodeScalars({
  override,
  logger,
}: {
  override: ZcodePermissionsOverride | undefined;
  logger?: Logger;
}): Record<string, unknown> {
  const scalars: Record<string, unknown> = {};
  if (!override) return scalars;

  for (const key of ZCODE_SCALAR_KEYS) {
    const value = override[key];
    if (value === undefined) continue;
    if (key === "mode" && !(typeof value === "string" && ZCODE_MODE_SET.has(value))) {
      warnWithFallback(
        logger,
        `${TOOL_LABEL} permissions: dropping mode ${quoteValueForWarning(value)}, as rulesync ` +
          `writes only ${ZCODE_PERMISSION_MODES.map((mode) => JSON.stringify(mode)).join(", ")} ` +
          `("auto" is reserved by ZCode and denies every tool call).`,
      );
      continue;
    }
    scalars[key] = value;
  }
  return scalars;
}

/**
 * Report a written `permission` block that lets ZCode approve tool calls
 * without prompting: a `yolo` / `guarded` mode (in which ZCode also skips
 * `disallowedTools`) or `autoApproveHighRisk: true`, whether the `zcode`
 * override block set it or it was kept from the existing file.
 */
function warnAboutAutoApproval({
  permission,
  fromOverride,
  disallowed,
  filePath,
  logger,
}: {
  permission: Record<string, unknown>;
  fromOverride: ReadonlySet<string>;
  disallowed: string[];
  filePath: string;
  logger?: Logger;
}): void {
  const origin = (key: string): string =>
    fromOverride.has(key) ? `written to ${filePath}` : `kept in ${filePath}`;
  const mode = permission.mode;
  if (typeof mode === "string" && AUTO_APPROVING_MODES.has(mode)) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions: mode "${mode}" ${origin("mode")} makes it the default ` +
        `session mode, which approves tool calls without prompting` +
        (mode === "guarded" ? " (dangerous commands still ask)" : "") +
        `. ZCode skips permission.disallowedTools in this mode` +
        (disallowed.length > 0 ? `, so ${disallowed.join(", ")} will not be blocked` : "") +
        ".",
    );
  }
  if (permission.autoApproveHighRisk === true) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions: autoApproveHighRisk: true ${origin("autoApproveHighRisk")} ` +
        `lets ZCode run high-risk tool calls without asking.`,
    );
  }
}

/**
 * Reduce one category's rules to the single tool-wide action ZCode can carry,
 * or undefined when nothing should be written: no catch-all rule, or a
 * catch-all allow next to a narrower deny/ask (an `allowedTools` entry would
 * approve the inputs those rules restrict).
 */
function resolveCategoryAction({
  category,
  rules,
  logger,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  logger?: Logger;
}): PermissionAction | undefined {
  let catchAllAction: PermissionAction | undefined;
  let restricted = false;
  const skipped: string[] = [];

  for (const [pattern, action] of Object.entries(rules)) {
    if (isPrototypePollutionKey(pattern)) continue;
    if (pattern === CATCH_ALL_PATTERN) {
      catchAllAction = action;
      continue;
    }
    skipped.push(`${quoteValueForWarning(pattern)} (${action})`);
    if (action !== "allow") restricted = true;
  }

  if (skipped.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}'s permission.allowedTools / disallowedTools match whole tool names, so the ` +
        `pattern rule(s) ${skipped.join(", ")} for "${category}" were skipped.`,
    );
  }
  if (catchAllAction === "allow" && restricted) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} cannot narrow an allowed tool, so "${category}" is not added to ` +
        `permission.allowedTools while it carries a pattern-specific deny/ask rule; ZCode keeps ` +
        `its default approval for it.`,
    );
    return undefined;
  }
  return catchAllAction;
}

/**
 * Convert a rulesync permissions config into ZCode's two tool lists. `ask`
 * writes nothing: a tool in neither list keeps the approval of the session
 * mode. The all-tools `*` category has no ZCode counterpart; its deny/ask
 * rules still withhold every allow they cover.
 */
export function convertRulesyncToZcodeLists({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): ZcodeToolLists {
  const allowed: string[] = [];
  const disallowed: string[] = [];
  const honored = honorAllToolsRestrictions({
    permission: config.permission,
    toolLabel: TOOL_LABEL,
    logger,
  });

  const actionByCategory = new Map<string, PermissionAction>();
  const unwrittenAsks: string[] = [];
  for (const [category, rules] of Object.entries(honored)) {
    if (isPrototypePollutionKey(category)) continue;
    if (category === ALL_TOOLS_PERMISSION_CATEGORY) {
      const entries = Object.entries(rules).filter(
        ([pattern]) => !isPrototypePollutionKey(pattern),
      );
      if (entries.length > 0) {
        warnWithFallback(
          logger,
          `${TOOL_LABEL} has no allow-all or deny-all tool list, so the rule(s) for "*" ` +
            `(${entries.map(([pattern, action]) => `${quoteValueForWarning(pattern)}: ${action}`).join(", ")}) ` +
            `were not written.`,
        );
      }
      continue;
    }
    const action = resolveCategoryAction({ category, rules, logger });
    if (action === undefined) continue;
    actionByCategory.set(category, action);
    if (action === "ask") unwrittenAsks.push(category);
  }

  const withheldApplyPatch: string[] = [];
  for (const [category, action] of actionByCategory) {
    if (action === "deny") {
      disallowed.push(
        ...toZcodeToolNames(category),
        ...(lookupOwn({ record: CANONICAL_TO_DENY_ONLY_ZCODE_TOOL_NAMES, key: category }) ?? []),
      );
      continue;
    }
    if (action !== "allow") continue;
    for (const name of toZcodeToolNames(category)) {
      // `ApplyPatch` edits and creates files, so a category that names it is
      // not enough: both `edit` and `write` must be allowed.
      if (
        name === APPLY_PATCH_TOOL_NAME &&
        category !== APPLY_PATCH_TOOL_NAME &&
        !APPLY_PATCH_CATEGORIES.every((each) => actionByCategory.get(each) === "allow")
      ) {
        withheldApplyPatch.push(category);
        continue;
      }
      allowed.push(name);
    }
  }
  if (withheldApplyPatch.length > 0 && !allowed.includes(APPLY_PATCH_TOOL_NAME)) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}'s ${APPLY_PATCH_TOOL_NAME} tool both edits and creates files, so the ` +
        `"${withheldApplyPatch.join('", "')}" allow does not add it to permission.allowedTools ` +
        `unless both "edit" and "write" are allowed.`,
    );
  }
  if (unwrittenAsks.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} has no ask list, so the "ask" rule(s) for "${unwrittenAsks.join('", "')}" ` +
        `were not written; whether ZCode asks for those tools depends on the session mode.`,
    );
  }

  // A disallowed tool is denied before ZCode reads allowedTools, so an entry
  // in both lists is only reported, and kept out of allowedTools.
  const disallowedSet = new Set(disallowed);
  const conflicting = uniq(allowed.filter((name) => disallowedSet.has(name)));
  if (conflicting.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions: ${conflicting.join(", ")} resolved to both allow and deny; ` +
        `only the deny was written.`,
    );
  }
  return {
    allowed: uniq(allowed.filter((name) => !disallowedSet.has(name))),
    disallowed: uniq(disallowed),
  };
}

/**
 * Convert ZCode's tool lists back into canonical rules: each entry becomes the
 * catch-all rule of its category, and a tool in both lists comes back as the
 * deny ZCode enforces. `ApplyPatch`, which belongs to both `edit` and `write`,
 * comes back verbatim as a category of its own.
 */
export function convertZcodeListsToRulesync({
  allowed,
  disallowed,
  logger,
}: ZcodeToolLists & { logger?: Logger }): PermissionsConfig {
  const permission: PermissionsConfig["permission"] = {};
  const set = (category: string, action: PermissionAction): void => {
    const bucket = lookupOwn({ record: permission, key: category }) ?? {};
    bucket[CATCH_ALL_PATTERN] = action;
    permission[category] = bucket;
  };
  const usable = (name: string): boolean =>
    name.trim() !== "" &&
    !skipsReservedPermissionName({ toolLabel: TOOL_LABEL, category: name, logger });

  const deniedCategories = new Set<string>();
  for (const name of disallowed) {
    if (!usable(name)) continue;
    const category = toCanonicalCategory(name);
    deniedCategories.add(category);
    set(category, "deny");
  }
  for (const name of allowed) {
    if (!usable(name)) continue;
    const category = toCanonicalCategory(name);
    if (deniedCategories.has(category)) continue;
    set(category, "allow");
  }
  return { permission };
}
