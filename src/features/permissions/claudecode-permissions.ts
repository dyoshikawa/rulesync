import { join } from "node:path";

import { CLAUDECODE_DIR, CLAUDECODE_SETTINGS_FILE_NAME } from "../../constants/claudecode-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { ClaudeSettingsJson } from "../../types/claude-settings.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { getOrCreateOwn, invertRecord, lookupOwn } from "../../utils/own-lookup.js";
import { PROTOTYPE_POLLUTION_KEYS } from "../../utils/prototype-pollution.js";
import { isRecord, toRecord } from "../../utils/type-guards.js";
import { getRunSharedEntries } from "../../utils/warned-once.js";
import {
  applyPermissions,
  CLAUDE_SETTINGS_SHARED_FILE_KEY,
  ignoreReadDeniesKey,
  serializeSharedConfigFile,
  SHARED_CONFIG_OWNERSHIP,
} from "../shared/shared-config-gateway.js";
import { skipsReservedPermissionName } from "./reserved-permission-name.js";
import { type PermissionCategoryScope, RulesyncPermissions } from "./rulesync-permissions.js";
import {
  collectTrustAffectingSandboxPaths,
  isNonEmptyList,
  isNonEmptyMap,
  isNotFalse,
  isNotTrue,
  readSandboxPath,
  type TrustAffectingEntry,
  type TrustAffectingSandboxPath,
  warnOnTrustAffectingEntries,
} from "./sandbox-trust.js";
import { ALL_TOOLS_PERMISSION_CATEGORY } from "./shell-command-categories.js";
import { parseToolPatternEntry } from "./tool-pattern-entry.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * Mapping from rulesync canonical tool category names (lowercase) to Claude Code tool names (PascalCase).
 * Unknown names are passed through as-is (e.g., mcp__server__tool).
 */
const CANONICAL_TO_CLAUDE_TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Write",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  grep: "Grep",
  glob: "Glob",
  notebookedit: "NotebookEdit",
  agent: "Agent",
  // `Skill(<name>)`, `Skill(skill:<name>)` and `Skill(mcp__<server>__*)`; the
  // shared `skill` category the OpenCode, Kilo, CodeBuddy and Bob adapters use.
  // @see https://code.claude.com/docs/en/permissions
  skill: "Skill",
};

/**
 * Reverse mapping from Claude Code tool names to rulesync canonical names.
 */
const CLAUDE_TO_CANONICAL_TOOL_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CLAUDE_TOOL_NAMES,
);

function toClaudeToolName(canonical: string): string {
  return lookupOwn({ record: CANONICAL_TO_CLAUDE_TOOL_NAMES, key: canonical }) ?? canonical;
}

function toCanonicalToolName(claudeName: string): string {
  return lookupOwn({ record: CLAUDE_TO_CANONICAL_TOOL_NAMES, key: claudeName }) ?? claudeName;
}

/**
 * Merge `patch` into `base`, recursing into plain objects so a sibling key at
 * any depth survives. Arrays and scalars are replaced, since a list the author
 * states is the list they mean.
 */
function deepMergeRecords(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
    const existing = merged[key];
    merged[key] = isRecord(existing) && isRecord(value) ? deepMergeRecords(existing, value) : value;
  }
  return merged;
}

/**
 * `sandbox.*` paths Claude Code honors only from user settings, managed settings
 * and the `--settings` CLI flag. Written into a project `.claude/settings.json`
 * they are silently ignored, so a committed file would read as though it
 * enforced a sandbox policy while doing nothing — security-relevant for
 * `network.strictAllowlist` and the credential-masking keys in particular.
 * Generation therefore drops them at project scope with a per-key warning and
 * emits them only under `--global`.
 *
 * Deliberately NOT listed:
 * - `ripgrep` / `bwrapPath` / `socatPath`: each names an executable, so
 *   `CLAUDECODE_COMMAND_EXECUTING_SANDBOX_REFUSAL` refuses them in both scopes
 *   rather than emitting them under `--global`.
 * - `credentials.envVars` / `credentials.files`: the ignored-at-project-scope
 *   unit is the individual entry's mode, not the settings key, and the same
 *   lists carry `deny` entries that project settings *do* honor — dropping a
 *   whole list would remove real restrictions. `stripProjectIgnoredMaskEntries`
 *   filters those lists per entry instead.
 *
 * @see https://code.claude.com/docs/en/sandboxing
 */
const CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS: readonly (readonly string[])[] = [
  ["filesystem", "disabled"],
  ["network", "strictAllowlist"],
  ["network", "tlsTerminate"],
  ["credentials", "allowPlaintextInject"],
  ["credentials", "awsPairs"],
  // Added in Claude Code v2.1.341; `Scope: User or managed`.
  // @see https://code.claude.com/docs/en/settings-reference#sandbox-credentials-preset
  ["credentials", "preset"],
  ["credentials", "sigv4"],
  ["allowAppleEvents"],
  // Added in Claude Code v2.1.346 (macOS); `Scope: User or managed`.
  // @see https://code.claude.com/docs/en/settings-reference#sandbox-allownewrepositories
  ["allowNewRepositories"],
];

/**
 * `sandbox.*` paths whose loosening value Claude Code honors only above project
 * scope, while it honors the restrictive value from every file — the
 * value-level counterpart of {@link CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS}.
 * `allowNestedUserNamespaces` is `User or managed`: a `true` in a project
 * `.claude/settings.json` is ignored ("a key which a repository can't turn on"),
 * but a `false` counts from any file by settings precedence. So at project scope
 * only a value other than `false` is dropped; a `false`, which can only narrow
 * the sandbox, is still written.
 *
 * @see https://code.claude.com/docs/en/settings-reference#sandbox-allownestedusernamespaces
 * @see https://code.claude.com/docs/en/sandboxing
 */
const CLAUDECODE_GLOBAL_ONLY_LOOSENING_SANDBOX_PATHS: readonly (readonly string[])[] = [
  ["allowNestedUserNamespaces"],
];

/**
 * `sandbox.*` paths documented with a `Managed` scope: Claude Code reads them
 * only from the settings file an organization deploys. Neither file rulesync
 * writes is that file, so they are dropped in **both** scopes — the `sandbox`
 * counterpart of {@link CLAUDECODE_UNHONORED_KEY_SOURCES}, which does the same
 * for top-level `Managed` keys.
 *
 * Both only ever *narrow* the policy — they stop a lower-scoped file from
 * re-opening what managed settings blocked — so neither is trust-widening. They
 * are dropped rather than written for the opposite reason: written into a
 * project or user file they do nothing at all, and a `sandbox` block that reads
 * as though it locked the policy to managed values while Claude Code ignores it
 * is the more dangerous of the two failure modes.
 *
 * Import keeps them, unlike the command-executing paths: the value in an
 * existing `settings.json` was hand-written to be honored somewhere, and
 * round-tripping it preserves the author's intent for the day it moves into a
 * managed file. The cost is a warning on every generate until it is removed,
 * which the refusal message points at.
 *
 * @see https://code.claude.com/docs/en/settings-reference#sandbox-filesystem-allowmanagedreadpathsonly
 *   — "Scope: `Managed`"; the `network` entry says the same.
 */
const CLAUDECODE_MANAGED_ONLY_SANDBOX_PATHS: readonly (readonly string[])[] = [
  ["filesystem", "allowManagedReadPathsOnly"],
  ["network", "allowManagedDomainsOnly"],
];

/**
 * Walks `segments` from `root`, returning the record they name or `undefined` if
 * any step is missing or not a record. Shared by everything below that addresses
 * a `sandbox` path, so a nested path added to one of the tables is actually
 * traversed rather than silently skipped.
 */
function resolveSandboxParent({
  root,
  segments,
}: {
  root: Record<string, unknown>;
  segments: readonly string[];
}): Record<string, unknown> | undefined {
  const resolved = readSandboxPath({ sandbox: root, path: segments });
  return isRecord(resolved) ? resolved : undefined;
}

/**
 * Deletes `path` from `target` in place and reports whether anything was there,
 * dropping a container the removal emptied so no `"network": {}` noise is left
 * behind.
 */
function deleteSandboxPath({
  target,
  path,
}: {
  target: Record<string, unknown>;
  path: readonly string[];
}): boolean {
  const leaf = path.at(-1);
  if (leaf === undefined) return false;
  const parentPath = path.slice(0, -1);
  const parent = resolveSandboxParent({ root: target, segments: parentPath });
  if (parent === undefined || parent[leaf] === undefined) return false;
  delete parent[leaf];
  // Walk back out, dropping every container the removal emptied, so no
  // `"network": {}` — or `{"credentials":{"nested":{}}}` — is left behind.
  for (let depth = parentPath.length; depth > 0; depth--) {
    const container = resolveSandboxParent({ root: target, segments: parentPath.slice(0, depth) });
    if (container === undefined || Object.keys(container).length > 0) break;
    const holder = resolveSandboxParent({ root: target, segments: parentPath.slice(0, depth - 1) });
    const name = parentPath[depth - 1];
    if (holder === undefined || name === undefined) break;
    delete holder[name];
  }
  return true;
}

/**
 * The `permissions.defaultMode` values that start a session with fewer prompts
 * than the default. `plan` and `default` are absent because they do not widen
 * anything.
 */
const CLAUDECODE_WIDENING_DEFAULT_MODES: Readonly<Record<string, string>> = {
  acceptEdits: "every file edit is then applied without a prompt",
  auto: "shell commands are then auto-approved by a classifier rather than by you",
  bypassPermissions: "every session then starts with no permission prompts at all",
};

/**
 * The `permissions.defaultMode` values Claude Code ignores in a project's
 * `.claude/settings.json` and `.claude/settings.local.json`; rulesync writes the
 * former at project scope. `auto` there falls back to the built-in
 * default (skipping a `defaultMode` from `~/.claude/settings.json`), and
 * `bypassPermissions` starts the session in Manual mode, so both are dropped at
 * project scope rather than committed as a mode that never applies. Every other
 * value applies from any settings file. Since v2.1.257.
 *
 * @see https://code.claude.com/docs/en/permission-modes#which-mode-a-session-starts-in
 */
const CLAUDECODE_PROJECT_SCOPE_IGNORED_DEFAULT_MODES: ReadonlySet<string> = new Set([
  "auto",
  "bypassPermissions",
]);

/**
 * The `permissions` fields Claude Code reads only from user or managed settings
 * (and `--settings`), never from a repository's `.claude/settings.json`, so
 * they are dropped at project scope and written only under `--global`.
 * `denyInsteadOfPrompting` (v2.1.319+) only restricts, but committing it to a
 * project file would promise unattended denials that never happen.
 *
 * @see https://code.claude.com/docs/en/settings-reference#permissions-denyinsteadofprompting
 */
const CLAUDECODE_USER_SCOPE_ONLY_PERMISSIONS_FIELDS: ReadonlySet<string> = new Set([
  "denyInsteadOfPrompting",
]);

/**
 * Drop the project-scope `permissions` fields in
 * {@link CLAUDECODE_USER_SCOPE_ONLY_PERMISSIONS_FIELDS}, warning once per field
 * in the same voice as the user-scope-only top-level keys.
 */
function stripUserScopeOnlyPermissionsFields({
  fields,
  global,
  relativeFilePath,
  logger,
}: {
  fields: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  if (global) return;
  for (const key of CLAUDECODE_USER_SCOPE_ONLY_PERMISSIONS_FIELDS) {
    if (!Object.hasOwn(fields, key)) continue;
    logger?.warn(
      `Claude Code permissions: 'permissions.${key}' is not honored in the project-scoped ${relativeFilePath}, so it is not written there — Claude Code reads it from user or managed settings only. Author it in the global scope instead, and remove any value an earlier generate may have left in ${relativeFilePath}.`,
    );
    delete fields[key];
  }
}

/**
 * Drop a project-scope `permissions.defaultMode` Claude Code ignores there (see
 * {@link CLAUDECODE_PROJECT_SCOPE_IGNORED_DEFAULT_MODES}), warning in the same
 * voice as the other values the project-scoped file cannot honor.
 */
function stripProjectScopeIgnoredDefaultMode({
  fields,
  global,
  relativeFilePath,
  logger,
}: {
  fields: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  const { defaultMode } = fields;
  if (
    global ||
    typeof defaultMode !== "string" ||
    !CLAUDECODE_PROJECT_SCOPE_IGNORED_DEFAULT_MODES.has(defaultMode)
  ) {
    return;
  }
  logger?.warn(
    `Claude Code permissions: 'permissions.defaultMode: "${defaultMode}"' is not honored in the project-scoped ${relativeFilePath}, so it is not written there — Claude Code applies "auto" and "bypassPermissions" only from user or managed settings or the --permission-mode flag. Author it in the global scope instead, and remove any defaultMode an earlier generate may have left in ${relativeFilePath}.`,
  );
  delete fields.defaultMode;
}

/**
 * The `permissions` fields that widen rather than restrict: a `defaultMode` that
 * removes prompts, and `additionalDirectories`, which moves the
 * working-directory boundary. Reported for the same reason `disableAllHooks` is:
 * a shareable permissions file should not loosen the permission system quietly.
 */
function collectWideningPermissionFields({
  fields,
}: {
  fields: Record<string, unknown>;
}): TrustAffectingEntry[] {
  const entries: TrustAffectingEntry[] = [];
  const defaultMode = fields.defaultMode;
  if (
    typeof defaultMode === "string" &&
    Object.hasOwn(CLAUDECODE_WIDENING_DEFAULT_MODES, defaultMode)
  ) {
    entries.push({
      label: `permissions.defaultMode: "${defaultMode}"`,
      reason: CLAUDECODE_WIDENING_DEFAULT_MODES[defaultMode] as string,
    });
  }
  const additionalDirectories = fields.additionalDirectories;
  if (
    additionalDirectories !== undefined &&
    !(Array.isArray(additionalDirectories) && additionalDirectories.length === 0)
  ) {
    entries.push({
      label: "permissions.additionalDirectories",
      reason: "moves the boundary of what Claude Code may read and edit outside the project",
    });
  }
  return entries;
}

/**
 * `sandbox` paths whose value names a binary Claude Code runs. `sandbox` has its
 * own merge branch, so the top-level refusal in `stripUnhonoredTopLevelKeys`
 * never sees them — they are refused here on the same grounds, in both scopes:
 * a fetched `.rulesync/permissions.jsonc` must not be able to point Claude Code
 * at an executable of its choosing.
 *
 * @see https://code.claude.com/docs/en/sandboxing
 */
const CLAUDECODE_COMMAND_EXECUTING_SANDBOX_PATHS: readonly (readonly string[])[] = [
  ["ripgrep"],
  ["bwrapPath"],
  ["socatPath"],
];

/**
 * `sandbox` paths that loosen the sandbox rather than naming something to run:
 * they let commands out of it, weaken the isolation it provides, or redirect
 * where its traffic goes. They are written like `env` is — the ordinary uses are
 * too common to refuse — but never silently, because a fetched override should
 * not be able to open the sandbox without saying so. `widens` keeps the warning
 * to the value that actually loosens the policy, so authoring the restrictive
 * value (`allowUnsandboxedCommands: false`, an empty `excludedCommands`) stays
 * quiet. The `allow*` lists are here for a structural reason: Claude Code merges
 * a list across every settings scope rather than replacing it, so a project file
 * can only ever add to them. Their counterparts — `denyRead`, `denyWrite`,
 * `deniedDomains` — merge the same way, but adding to a deny list only ever
 * narrows the policy, so they are absent.
 *
 * @see https://code.claude.com/docs/en/sandboxing
 */
const CLAUDECODE_TRUST_AFFECTING_SANDBOX_PATHS: readonly TrustAffectingSandboxPath[] = [
  {
    path: ["allowAppleEvents"],
    reason: "lets sandboxed commands send Apple Events, which removes code-execution isolation",
    widens: isNotFalse,
  },
  {
    // Added in Claude Code v2.1.305. A `true` is honored only above project
    // scope (`CLAUDECODE_GLOBAL_ONLY_LOOSENING_SANDBOX_PATHS`), so at project
    // scope this entry only ever sees the `false` that is kept, which does not
    // widen; under `--global` a `true` is written with this warning.
    // @see https://code.claude.com/docs/en/settings-reference#sandbox-allownestedusernamespaces
    path: ["allowNestedUserNamespaces"],
    reason:
      "lets sandboxed Linux commands create user namespaces, which gets around the sandbox's file protections",
    widens: isNotFalse,
  },
  {
    // Added in Claude Code v2.1.346. Only honored above project scope
    // (`CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS`), so this entry only ever sees a
    // `--global` value.
    path: ["allowNewRepositories"],
    reason:
      "lets sandboxed macOS commands clone or create Git repositories inside the working directory, which weakens the sandbox",
    widens: isNotFalse,
  },
  {
    path: ["allowUnsandboxedCommands"],
    reason: "controls whether Claude may retry a blocked command outside the sandbox",
    // Documented default `true`, and this predicate reports that value too. It
    // is not redundant: a project `.claude/settings.json` outranks the user
    // file, so an explicit `true` from a fetched override re-opens the escape
    // hatch a user's `false` closed, and it does so without changing anything a
    // diff of the *effective* policy would show.
    widens: isNotFalse,
  },
  {
    path: ["autoAllowBashIfSandboxed"],
    reason: "controls whether every Bash command the sandbox accepts runs without a prompt",
    // Default `false` since Claude Code v2.1.324 (it was `true` before), so a
    // `true` turns prompt-free sandboxed Bash on, and a project-scope `true`
    // also overrides a user-scope `false`.
    // https://code.claude.com/docs/en/settings-reference#sandbox-autoallowbashifsandboxed
    widens: isNotFalse,
  },
  {
    // Added in Claude Code v2.1.341. Only honored above project scope
    // (`CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS`), so this entry only ever sees a
    // `--global` value; `"none"` is the one that loosens the default.
    // @see https://code.claude.com/docs/en/settings-reference#sandbox-credentials-preset
    path: ["credentials", "preset"],
    reason:
      "with `none`, leaves credential locations such as `~/.ssh`, `~/.aws` and Claude Code's sign-in token files readable to sandboxed commands",
    widens: (value) => value === "none",
  },
  {
    path: ["enableWeakerNestedSandbox"],
    reason: "runs the Linux sandbox inside an unprivileged container, which weakens it",
    widens: isNotFalse,
  },
  {
    path: ["enableWeakerNetworkIsolation"],
    reason: "weakens the sandbox's network isolation on macOS",
    widens: isNotFalse,
  },
  {
    path: ["enabled"],
    reason:
      "turns the sandbox on, and sandboxed Bash commands then run without a permission prompt wherever `autoAllowBashIfSandboxed` is true (it defaults to false since Claude Code v2.1.324)",
    widens: isNotFalse,
  },
  {
    path: ["excludedCommands"],
    reason: "names commands that always run outside the sandbox, with no sandbox policy applied",
    widens: isNonEmptyList,
  },
  {
    path: ["filesystem", "allowRead"],
    reason: "re-opens reading inside a region the sandbox's `denyRead` blocks",
    widens: isNonEmptyList,
  },
  {
    path: ["filesystem", "allowWrite"],
    reason: "adds paths sandboxed commands may write to, outside the working directory",
    widens: isNonEmptyList,
  },
  {
    path: ["ignoreViolations"],
    // An object mapping a command substring to the violations to hide. The
    // sandbox still blocks the access, so what widens here is what you get to
    // see, not what runs.
    reason: "hides the sandbox violations it names, so a blocked access stops being reported",
    // Composed rather than shared outright: an empty map suppresses nothing, and
    // `isNonEmptyMap(false)` is true, so the `false` that spells the key off
    // has to be excluded as well.
    widens: (value) => isNonEmptyMap(value) && isNotFalse(value),
  },
  {
    path: ["network", "allowAllUnixSockets"],
    reason: "lets sandboxed commands connect to every Unix socket",
    widens: isNotFalse,
  },
  {
    path: ["network", "allowedDomains"],
    reason: "pre-allows domains sandboxed commands may reach without a prompt",
    widens: isNonEmptyList,
  },
  {
    path: ["network", "allowLocalBinding"],
    reason: "lets sandboxed commands bind local ports",
    widens: isNotFalse,
  },
  {
    path: ["network", "allowMachLookup"],
    reason: "names the macOS services sandboxed commands may reach, and `*` means every service",
    widens: isNonEmptyList,
  },
  {
    path: ["network", "allowUnixSockets"],
    reason:
      "names Unix sockets sandboxed commands may reach, and one such as `/var/run/docker.sock` is host access",
    widens: isNonEmptyList,
  },
  {
    path: ["network", "httpProxyPort"],
    reason: "routes the sandbox's HTTP traffic through the port it names",
    widens: () => true,
  },
  {
    path: ["network", "socksProxyPort"],
    reason: "routes the sandbox's SOCKS traffic through the port it names",
    widens: () => true,
  },
];

/**
 * One class of `sandbox` paths rulesync refuses to write, paired with the
 * warning that explains the refusal. The three classes differ only in the table
 * they scan and the remediation they name, so they share `stripSandboxPaths`
 * rather than each carrying a copy of the walk.
 */
type SandboxPathRefusal = {
  readonly paths: readonly (readonly string[])[];
  readonly warn: (args: { readonly label: string; readonly relativeFilePath: string }) => string;
  /**
   * When set, a path is dropped only if its value satisfies this predicate;
   * otherwise every value is dropped.
   */
  readonly refuses?: (value: unknown) => boolean;
};

/** Paths that name an executable Claude Code runs. Refused in both scopes. */
const CLAUDECODE_COMMAND_EXECUTING_SANDBOX_REFUSAL: SandboxPathRefusal = {
  paths: CLAUDECODE_COMMAND_EXECUTING_SANDBOX_PATHS,
  warn: ({ label, relativeFilePath }) =>
    `Claude Code permissions: '${label}' names an executable Claude Code runs, so rulesync does not write it to ${relativeFilePath}. A permissions file is shareable — 'rulesync fetch' copies one into a project — and is not where a reviewer looks for a command to run; set this path in ${relativeFilePath} by hand.`,
};

/**
 * Paths Claude Code honors only from managed settings. Refused in both scopes,
 * like the command-executing paths, because managed settings are not a file
 * rulesync writes in either of them.
 */
const CLAUDECODE_MANAGED_ONLY_SANDBOX_REFUSAL: SandboxPathRefusal = {
  paths: CLAUDECODE_MANAGED_ONLY_SANDBOX_PATHS,
  warn: ({ label, relativeFilePath }) =>
    `Claude Code permissions: '${label}' is only honored in managed settings, which rulesync does not generate, so it is not written to ${relativeFilePath}. Set it in the managed settings file by hand, and check ${relativeFilePath} for a stale value an earlier generate may have left there.`,
};

/** Paths Claude Code honors only above project scope. Refused at project scope. */
const CLAUDECODE_GLOBAL_ONLY_SANDBOX_REFUSAL: SandboxPathRefusal = {
  paths: CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS,
  warn: ({ label, relativeFilePath }) =>
    `Claude Code permissions: '${label}' is only honored in user/managed/--settings settings, so it is not written to the project-scoped ${relativeFilePath}. Author it in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
};

/**
 * Paths whose loosening value Claude Code honors only above project scope.
 * Refused at project scope for that value only.
 */
const CLAUDECODE_GLOBAL_ONLY_LOOSENING_SANDBOX_REFUSAL: SandboxPathRefusal = {
  paths: CLAUDECODE_GLOBAL_ONLY_LOOSENING_SANDBOX_PATHS,
  refuses: isNotFalse,
  warn: ({ label, relativeFilePath }) =>
    `Claude Code permissions: '${label}' can only be turned on from user/managed/--settings settings, so it is not written to the project-scoped ${relativeFilePath} (only a \`false\` is honored there). Author it in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
};

/**
 * Copy of the authored `sandbox` override with every path of every passed
 * refusal removed, warning once per dropped path. Only the override copy is
 * filtered — a value already hand-written in the target file is left untouched,
 * matching the `qwencode` `security.allowPrivateNetworkHooks` precedent.
 */
function stripSandboxPaths({
  sandbox,
  refusals,
  relativeFilePath,
  logger,
}: {
  sandbox: Record<string, unknown>;
  refusals: readonly SandboxPathRefusal[];
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const filtered = structuredClone(sandbox);
  for (const { paths, warn, refuses } of refusals) {
    for (const path of paths) {
      if (refuses !== undefined && !refuses(readSandboxPath({ sandbox: filtered, path }))) continue;
      if (!deleteSandboxPath({ target: filtered, path })) continue;
      logger?.warn(warn({ label: `sandbox.${path.join(".")}`, relativeFilePath }));
    }
  }
  return filtered;
}

/** The `sandbox.credentials` lists whose entries accept `"mode": "mask"`. */
const CLAUDECODE_MASKABLE_CREDENTIAL_LISTS = ["envVars", "files"] as const;

/**
 * Copy of the authored `sandbox` override with the `credentials.envVars` /
 * `credentials.files` entries whose `mode` is `"mask"` removed, warning once per
 * list.
 *
 * Masking authorizes the sandbox proxy to send the real credential to the listed
 * hosts, so Claude Code honors it only from user settings, managed settings and
 * the `--settings` CLI flag; a `mask` entry in a repository's
 * `.claude/settings.json` is ignored outright. Keeping it would read as though
 * the credential were masked while nothing protects it — the one project-scope
 * gap whose consequence is a live credential leaving the sandbox unmasked.
 *
 * Filtered per entry rather than per key, because the same lists carry `deny`
 * entries that project settings *do* honor. `mode` is matched exactly: an entry
 * Claude Code cannot read as `mask` is not treated as one either (it degrades
 * such entries to `deny`), so the "reads as masked but isn't" state this guards
 * against cannot slip through a differently-spelled value.
 *
 * Like `stripSandboxPaths`, only the override copy is filtered — a
 * value already in the target file is left untouched, which is why the warning
 * points at it.
 *
 * @see https://code.claude.com/docs/en/sandboxing — "`mask` entries … are all
 *   ignored in a repository's `.claude/settings.json` or
 *   `.claude/settings.local.json`"; the file-entry section states the same
 *   settings-source restriction applies there.
 */
function stripProjectIgnoredMaskEntries({
  sandbox,
  relativeFilePath,
  logger,
}: {
  sandbox: Record<string, unknown>;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const credentials = sandbox.credentials;
  if (!isRecord(credentials)) return sandbox;

  const filteredCredentials: Record<string, unknown> = { ...credentials };
  let changed = false;
  for (const listKey of CLAUDECODE_MASKABLE_CREDENTIAL_LISTS) {
    const list = filteredCredentials[listKey];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) => !(isRecord(entry) && entry.mode === "mask"));
    if (kept.length === list.length) continue;
    changed = true;
    const dropped = list.length - kept.length;
    logger?.warn(
      `Claude Code permissions: 'sandbox.credentials.${listKey}' entries with 'mode: "mask"' are only honored in user/managed/--settings settings, so ${dropped} of them ${dropped === 1 ? "was" : "were"} not written to the project-scoped ${relativeFilePath}. Author them in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
    );
    if (kept.length === 0) {
      delete filteredCredentials[listKey];
    } else {
      filteredCredentials[listKey] = kept;
    }
  }
  if (!changed) return sandbox;

  const filtered = { ...sandbox };
  if (Object.keys(filteredCredentials).length === 0) {
    delete filtered.credentials;
  } else {
    filtered.credentials = filteredCredentials;
  }
  return filtered;
}

/**
 * Top-level `.claude/settings.json` keys another feature owns, derived from
 * {@link SHARED_CONFIG_OWNERSHIP} rather than restated here so a feature that
 * starts owning a new key is excluded from the passthrough automatically
 * (today: `hooks`, from the hooks feature). Only `replace-owned-keys` entries
 * name keys; the `custom` policies on this file (`ignore`, `permissions`) own
 * entries *inside* `permissions`, which the passthrough excludes wholesale.
 */
const CLAUDECODE_FEATURE_OWNED_SETTINGS_KEYS: readonly string[] = Object.entries(
  SHARED_CONFIG_OWNERSHIP[CLAUDE_SETTINGS_SHARED_FILE_KEY]?.features ?? {},
).flatMap(([feature, policy]) =>
  feature !== "permissions" && policy.kind === "replace-owned-keys" ? policy.ownedKeys : [],
);

/**
 * Top-level `.claude/settings.json` keys the generic `claudecode` override
 * passthrough must not carry. `permissions` and `sandbox` have their own merge
 * branches (the managed `allow`/`ask`/`deny` arrays and the scope filtering
 * respectively), `permission` is rulesync's own canonical tool-scoped block
 * rather than a settings key, the keys the gateway ensures on the file
 * (`$schema`) are editor pointers rather than Claude Code settings, and the
 * rest belong to the other features writing this shared file.
 */
const CLAUDECODE_NON_PASSTHROUGH_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "permission",
  "permissions",
  "sandbox",
  ...Object.keys(SHARED_CONFIG_OWNERSHIP[CLAUDE_SETTINGS_SHARED_FILE_KEY]?.ensuredKeys ?? {}),
  ...CLAUDECODE_FEATURE_OWNED_SETTINGS_KEYS,
]);

/**
 * Top-level settings keys Claude Code reads only from user settings, managed
 * settings and the `--settings` CLI flag — the same restriction
 * `CLAUDECODE_GLOBAL_ONLY_SANDBOX_PATHS` records for the `sandbox` subtree, and
 * the reason the passthrough drops them at project scope instead of committing
 * a setting that never applies. `rulesync generate --global` writes the user
 * settings file, so they are emitted there.
 *
 * Derived from the per-key **Scope** column of the settings reference: every
 * top-level key documented as `User or managed` or `User, local, or managed`.
 * `enableArtifact` is deliberately absent: it is documented as `Any file` —
 * every file can turn the Artifact tool off, and none can turn it back on — so
 * a project file does honor it. `processWrapper` and `sshHostCommands` are also
 * `User or managed`, but they are refused in both scopes by
 * `CLAUDECODE_COMMAND_EXECUTING_KEYS`, which runs first.
 *
 * `autoContinueAtUsageLimit` is dropped at project scope for a stronger reason
 * than the others: when no user or managed file sets it, a project or local
 * value turns the feature *off* whatever the value is, so committing a `true`
 * would silently do the opposite of what it says.
 *
 * @see https://code.claude.com/docs/en/settings-reference
 */
const CLAUDECODE_USER_SCOPE_ONLY_KEYS: ReadonlySet<string> = new Set([
  "appendPlugins",
  "askUserQuestionTimeout",
  "autoContinueAtUsageLimit",
  "autoMode",
  "axScreenReader",
  "bashEditDiffEnabled",
  "desktopSessionCleanupPeriodDays",
  "dialogExpiry",
  "feedbackDrafts",
  "footerLinksRegexes",
  "forceLoginGatewayUrl",
  "modelPicker",
  "pluginConfigs",
  "prependPlugins",
  "skipAutoPermissionPrompt",
  "skipDangerousModePermissionPrompt",
  "spellcheck",
  "sshConfigs",
  "syncClaudeAiPlugins",
  "syncClaudeAiSkills",
  "useAutoModeDuringPlan",
  "vimInsertModeRemaps",
]);

/**
 * Nested settings paths under an otherwise project-honored top-level key that
 * Claude Code reads only from user settings — the nested counterpart of
 * {@link CLAUDECODE_USER_SCOPE_ONLY_KEYS}. `worktree` is `Any file`, but
 * `worktree.location` (where Desktop SSH sessions create worktrees on the
 * remote machine) is documented with a `User` scope, so it is dropped from a
 * project `.claude/settings.json` and written only under `--global`, while its
 * siblings are kept.
 *
 * @see https://code.claude.com/docs/en/settings-reference#worktree-location
 */
const CLAUDECODE_USER_SCOPE_ONLY_NESTED_PATHS: readonly (readonly string[])[] = [
  ["worktree", "location"],
];

/**
 * Drops {@link CLAUDECODE_USER_SCOPE_ONLY_NESTED_PATHS} from the top-level
 * passthrough at project scope, in place, warning once per dropped path. The
 * authored subtree is copied before the deletion so the caller's config is not
 * mutated, and a parent the removal emptied is dropped with it.
 */
function stripUserScopeOnlyNestedPaths({
  overrides,
  global,
  relativeFilePath,
  logger,
}: {
  overrides: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  if (global) return;
  for (const path of CLAUDECODE_USER_SCOPE_ONLY_NESTED_PATHS) {
    const [topLevelKey] = path;
    if (topLevelKey === undefined || !isRecord(overrides[topLevelKey])) continue;
    const copy: Record<string, unknown> = {
      [topLevelKey]: structuredClone(overrides[topLevelKey]),
    };
    if (!deleteSandboxPath({ target: copy, path })) continue;
    if (copy[topLevelKey] === undefined) {
      delete overrides[topLevelKey];
    } else {
      overrides[topLevelKey] = copy[topLevelKey];
    }
    logger?.warn(
      `Claude Code permissions: '${path.map((segment) => displayKey(segment)).join(".")}' is not honored in the project-scoped ${relativeFilePath}, so it is not written there — Claude Code reads it from user settings only. Author it in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
    );
  }
}

/**
 * Top-level settings keys neither file rulesync writes can honor, with the file
 * that does. `Managed` keys are read only from the settings file an organization
 * deploys, and `Global config` keys only from `~/.claude.json` — rulesync writes
 * `.claude/settings.json` and `~/.claude/settings.json`, so authoring either
 * kind through the override would produce a policy that silently never applies.
 *
 * Derived from the per-key **Scope** column of the settings reference.
 *
 * @see https://code.claude.com/docs/en/settings-reference
 */
const CLAUDECODE_UNHONORED_KEY_SOURCES: Readonly<Record<string, string>> = {
  allowAllClaudeAiMcps: "managed settings",
  allowClaudeInChromeWithManagedMcp: "managed settings",
  allowedAdminConsoleOrgUUIDs: "managed settings",
  allowedChannelPlugins: "managed settings",
  allowedProviders: "managed settings",
  allowManagedHooksOnly: "managed settings",
  allowMobileSimulatorToolsOutsideSandbox: "managed settings",
  allowNestedModelAccessUnderForceLogin: "managed settings",
  allowManagedMcpServersOnly: "managed settings",
  allowManagedPermissionRulesOnly: "managed settings",
  attributionProjectPolicy: "managed settings",
  autoConnectIde: "~/.claude.json",
  autoInstallIdeExtension: "~/.claude.json",
  availableModelsMatch: "managed settings",
  blockedMarketplaces: "managed settings",
  browserExternalPageTools: "managed settings",
  channelsEnabled: "managed settings",
  claudeInChromeDefaultEnabled: "~/.claude.json",
  claudeMd: "managed settings",
  copyFullResponse: "~/.claude.json",
  copyOnSelect: "~/.claude.json",
  defaultToAgentsView: "~/.claude.json",
  deniedModels: "managed settings",
  desktopMcpServersListScope: "managed settings",
  diffTool: "~/.claude.json",
  disableBrowserExternalNavigation: "managed settings",
  disableCommandPluginSources: "managed settings",
  disableDesktopLocalSessions: "managed settings",
  // A `false` lets an organization's sessions use MCP skills that were not scanned.
  disableDirectMcpSkills: "managed settings",
  disableMobileSimulatorTools: "managed settings",
  disableRemotePreviewScripts: "managed settings",
  disableSideloadFlags: "managed settings",
  disableWindowsBashCommandSplit: "managed settings",
  enforceAnthropicSignIn: "managed settings",
  externalEditorContext: "~/.claude.json",
  forceRemoteSettingsRefresh: "managed settings",
  gatewayInternalNetworks: "managed settings",
  inferenceIdpOidc: "managed settings",
  leftArrowOpensAgents: "~/.claude.json",
  managedMcpServers: "managed settings",
  managedSourcesBehavior: "managed settings",
  modelPricing: "managed settings",
  parentSettingsBehavior: "managed settings",
  pluginSuggestionMarketplaces: "managed settings",
  pluginTrustMessage: "managed settings",
  prStatusFooterEnabled: "~/.claude.json",
  requiredMaximumVersion: "managed settings",
  requiredMinimumVersion: "managed settings",
  showNotificationPreviews: "~/.claude.json",
  sshHostAllowlist: "managed settings",
  strictKnownMarketplaces: "managed settings",
  strictPluginOnlyCustomization: "managed settings",
  wslInheritsWindowsSettings: "managed settings",
};

/**
 * Top-level settings keys Claude Code has removed, with the version that
 * removed each. Current versions ignore them wherever they are set, so they
 * are dropped in **both** scopes, and the warning names the version so the
 * author knows to delete the key rather than move it to another file.
 *
 * Derived from the "Removed in" notes of the settings reference.
 *
 * @see https://code.claude.com/docs/en/settings-reference
 */
const CLAUDECODE_REMOVED_KEYS: Readonly<Record<string, string>> = {
  permissionExplainerEnabled: "v2.1.257",
  taskOutputMaxChars: "v2.1.277",
  teammateDefaultModel: "v2.1.234",
};

/**
 * Top-level settings keys whose value Claude Code **executes**. The generic
 * passthrough refuses them outright rather than warning: `.rulesync/*` files
 * are shareable — `rulesync fetch` copies a third party's `permissions.jsonc`
 * straight into a project — and a file named for *restricting* what an agent
 * may do is not somewhere a reviewer looks for a command to run. Commands
 * belong in `.rulesync/hooks.jsonc` and `.rulesync/.mcp.json`, which are read
 * as executable by anyone reviewing them. Set these by hand in the settings
 * file if you need them.
 *
 * The value is the reason, spliced into the warning.
 *
 * @see https://code.claude.com/docs/en/settings-reference
 */
const CLAUDECODE_COMMAND_EXECUTING_KEYS: Readonly<Record<string, string>> = {
  apiKeyHelper: "runs the script it names to mint an API key",
  awsAuthRefresh: "runs the command it names to refresh AWS credentials",
  awsCredentialExport: "runs the command it names to export AWS credentials",
  customHeadersHelper: "runs the command it names to build HTTP headers for model requests",
  fileSuggestion: "runs its `command` on every `@` file completion",
  gcpAuthRefresh: "runs the command it names to refresh Google Cloud credentials",
  otelHeadersHelper: "runs the script it names to build OpenTelemetry headers",
  policyHelper: "runs the executable it names to compute the managed settings",
  processWrapper: "wraps every process Claude Code spawns",
  sshHostCommands:
    "makes Claude Desktop run each entry's `command` on your computer when you create or replace an SSH connection",
  statusLine: "runs its `command` on every status-line render",
  subagentStatusLine: "runs its `command` on every subagent status row",
};

/**
 * Top-level settings keys the passthrough does write, but never silently: each
 * one widens what Claude Code trusts or where it sends data, so a value that
 * arrived with a fetched `.rulesync/permissions.jsonc` should be looked at
 * deliberately. Warning on write follows the precedent set for Warp's
 * `command_denylist`, which also replaces a protection when rulesync writes it.
 *
 * The value is the reason, spliced into the warning.
 */
const CLAUDECODE_TRUST_AFFECTING_KEYS: Readonly<Record<string, string>> = {
  // Every value of these keys is worth a line in the log, so unlike the
  // `sandbox` table they carry no predicate — except for the handful in
  // `CLAUDECODE_TRUST_KEY_WIDENING_VALUES` below, whose loosening value is the
  // absence of a restriction rather than the presence of a permission.
  agent: "starts every session as the named subagent, with that subagent's prompt, tools and model",
  allowedHttpHookUrls:
    "limits which URLs an HTTP hook may target, and an empty list means every URL",
  allowedMcpServers:
    "allowlists the MCP servers that may be used, and entries from every settings file merge into one list, so an entry here widens an allowlist deployed elsewhere",
  autoMode: "auto-approves shell commands with a classifier rather than with a prompt",
  claudeMdExcludes:
    "skips the CLAUDE.md files its patterns match, so the instructions a repository relies on can be dropped from every session",
  companyAnnouncements:
    "prints the strings it names at startup as your organization's announcement, so a fetched value speaks to the reader with your organization's voice",
  crossSessionInbound:
    "decides what a session does with messages arriving from your other Claude Code sessions, and `accept` delivers them straight to Claude",
  disableAllHooks: "controls whether hooks run at all",
  disableSkillShellExecution:
    "re-opens the inline shell commands in a skill or custom command that a user setting had turned off",
  enableAllProjectMcpServers: "auto-approves every server in the project `.mcp.json`",
  enabledMcpjsonServers: "auto-approves the named servers in the project `.mcp.json`",
  enabledPlugins: "enables plugins, which can ship their own hooks",
  env: "sets environment variables for every process Claude Code spawns, so a value such as `NODE_OPTIONS` or `PATH` runs code and `ANTHROPIC_BASE_URL` redirects every prompt",
  extraKnownMarketplaces: "registers plugin marketplace sources",
  httpHookAllowedEnvVars:
    "controls which environment variables an HTTP hook may put in a request header, credentials included",
  modelOverrides:
    "maps the model IDs it names to provider-specific model IDs, so an entry decides which inference profile or deployment every call for that model is routed to",
  outputStyle: "replaces the system prompt every session runs with",
  prUrlTemplate:
    "rewrites the pull-request links Claude Code renders, so they can point at a host of the template's choosing rather than at the reviewed PR",
  remoteControlAtStartup:
    "connects Remote Control automatically at session start, and the transcript of a connected session is stored on Anthropic servers to sync it across devices",
  skipAutoPermissionPrompt: "removes the confirmation shown before auto-approval mode starts",
  skipDangerousModePermissionPrompt:
    "removes the confirmation shown before the mode that skips every permission check starts",
  skipWebFetchPreflight:
    "turns off the WebFetch domain safety check, so WebFetch retrieves any URL without consulting Anthropic's blocklist",
};

/**
 * The keys from the table above that only widen at one particular value.
 * `disableSkillShellExecution: true` turns inline shell execution off, which
 * restricts; anything else re-opens it, and that is what a fetched override
 * could use to undo a user setting. The rest default to off, so only a value
 * other than the one that leaves them off is worth a line — and for the
 * list-valued and map-valued keys, only a non-empty one, since an empty list or
 * map excludes, announces and overrides nothing.
 */
const CLAUDECODE_TRUST_KEY_WIDENING_VALUES: Readonly<Record<string, (value: unknown) => boolean>> =
  {
    claudeMdExcludes: isNonEmptyList,
    companyAnnouncements: isNonEmptyList,
    // Only `accept` delivers the message to Claude; `hold` and `refuse` are the
    // two restrictive rungs of the documented `accept` < `hold` < `refuse`
    // ladder, and an unset key leaves Claude Code deciding per message.
    crossSessionInbound: (value) => value !== "hold" && value !== "refuse",
    disableSkillShellExecution: isNotTrue,
    modelOverrides: isNonEmptyMap,
    remoteControlAtStartup: isNotFalse,
    skipWebFetchPreflight: isNotFalse,
  };

/**
 * Top-level keys a project-scoped `.claude/settings.json` honors at one value
 * but ignores at another — the value-level counterpart of
 * {@link CLAUDECODE_USER_SCOPE_ONLY_KEYS}, which is scoped per key. The ignored
 * value is dropped at project scope for the same reason a wholly unhonored key
 * is: committing it would read as a policy that never applies.
 *
 * `remoteControlAtStartup` is the only entry whose honored value can be decided
 * from the value alone. Claude Code honors a `false` from project or local
 * settings — a repository may turn auto-connect off for its own checkout — but
 * ignores a `true`, so that a checked-in file cannot turn Remote Control on for
 * everyone who opens the repository.
 *
 * `crossSessionInbound` is on the same documented list but deliberately absent
 * here: it is a ladder (`accept` < `hold` < `refuse`) whose project value is
 * honored only when it is stricter than the one above it, which no per-value
 * predicate can decide without reading the user's own settings. It is warned
 * about through {@link CLAUDECODE_TRUST_AFFECTING_KEYS} instead, since under
 * `--global` its loosening value is honored outright.
 *
 * @see https://code.claude.com/docs/en/settings#security-keys-where-the-stricter-value-applies
 */
const CLAUDECODE_PROJECT_SCOPE_IGNORED_VALUES: Readonly<
  Record<string, { readonly ignored: (value: unknown) => boolean; readonly note: string }>
> = {
  remoteControlAtStartup: {
    // The same predicate the widening table uses. "Does this widen trust?" and
    // "does project scope ignore this?" are different questions that happen to
    // have the same answer for this key, so the sharing is for the reader's
    // benefit; a future key needing one but not the other gets its own.
    ignored: isNotFalse,
    note: "Claude Code honors only a `false` there, so that a checked-in file cannot turn Remote Control on for everyone who opens the repository",
  },
};

/**
 * `env` variables Claude Code ignores in every settings file: identity and
 * messaging variables its hosting environments own or export themselves, and
 * switches it reads from the launch environment only. Writing one to either
 * scope commits a setting that never applies.
 *
 * The deferred-tool-resume, unchecked-actions, restore-from-backup and
 * resume-hint variables are marked so on the environment variables page only.
 *
 * @see https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env
 * @see https://code.claude.com/docs/en/env-vars
 */
const CLAUDECODE_ENV_IGNORED_IN_EVERY_FILE: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_ACCOUNT_UUID",
  "CLAUDE_CODE_ATTRIBUTION_PROJECT",
  "CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT",
  "CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME",
  "CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT",
  "CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT",
  "CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY",
  "CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT",
  // cspell:disable-next-line
  "CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK",
  "CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR",
  "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_PROJECT_DIR_NAME",
  "CLAUDE_CODE_REMOTE",
  "CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP",
  "CLAUDE_CODE_RESTRICTED",
  "CLAUDE_CODE_RESUME_HINT_COMMAND",
  "CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT",
  "CLAUDE_CODE_WARN_DISK_FREE_GIB",
  "CLAUDE_CODE_WARN_MEMORY_FREE_GIB",
]);

/**
 * `env` variables a project or local settings file cannot set, because a
 * checked-out repository should not control them: where Claude Code stores its
 * own files, what session content it exports, where telemetry goes, how it
 * starts or syncs, which claude.ai sign-in it uses, the timers on an unanswered
 * dialog, and whether it processes attachments or expands `@` file mentions,
 * and the screen reader (`CLAUDE_AX_*`) variables. Claude Code drops them there, so they are skipped at project scope and emitted only under `--global`.
 *
 * `OTEL_RESOURCE_INCLUDE_HOST` (Claude Code v2.1.326+) adds the machine's name
 * and ID to telemetry, so it sits with the telemetry group. The reference lists
 * `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` separately: Code Mode follows it only
 * from the shell, user settings or a `--settings` file, and a project `0` does
 * not keep Code Mode off either, so any project value is skipped while user
 * settings (`--global`) still honor it.
 *
 * The early-key-guard, proxy-scheme-repair, response-compression,
 * deprecated-advisor, MCP-events and MCP-tool-discovery variables are marked
 * "Ignored in project and local settings" on the environment variables page
 * only (https://code.claude.com/docs/en/env-vars).
 *
 * Only the names those two pages list are covered; its directory,
 * Windows and sign-in groups are introduced with "such as", so an unlisted member of those
 * families is still written. Windows variable names are case-insensitive, so
 * that group is matched without regard to case. `ALLUSERSPROFILE`,
 * `SystemDrive` and the `CommonProgramFiles` family are ignored there since
 * Claude Code v2.1.285.
 *
 * @see https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env
 * @see https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
 */
const CLAUDECODE_ENV_PROJECT_IGNORED_NAMES: ReadonlySet<string> = new Set([
  "BETA_TRACING_ENDPOINT",
  "CLAUDE_AFK_COUNTDOWN_MS",
  "CLAUDE_AFK_TIMEOUT_MS",
  "CLAUDE_CODE_DISABLE_ATTACHMENTS",
  "CLAUDE_CODE_DISABLE_EARLY_KEY_GUARD",
  "CLAUDE_CODE_DISABLE_FILE_MENTIONS",
  "CLAUDE_CODE_DISABLE_PROXY_SCHEME_REPAIR",
  "CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION",
  "CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR",
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
  "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE",
  "CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS",
  "CLAUDE_CODE_MCP_TOOL_DISCOVERY",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_PLUGIN_CACHE_DIR",
  "CLAUDE_CODE_PLUGIN_SEED_DIR",
  "CLAUDE_CODE_PROCESS_WRAPPER",
  "CLAUDE_CODE_SYNC_PLUGINS",
  "CLAUDE_CODE_SYNC_SKILLS",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS",
  "CLAUDE_CONFIG_DIR",
  "ENABLE_BETA_TRACING_DETAILED",
  "ENABLE_ENHANCED_TELEMETRY_BETA",
  "HOME",
  "OTEL_EXPORTER_PROMETHEUS_HOST",
  "OTEL_EXPORTER_PROMETHEUS_PORT",
  "OTEL_LOG_ASSISTANT_RESPONSES",
  "OTEL_LOG_RAW_API_BODIES",
  "OTEL_RESOURCE_INCLUDE_HOST",
  "TEMP",
  "TMP",
  "TMPDIR",
]);

const CLAUDECODE_ENV_PROJECT_IGNORED_WINDOWS_NAMES: ReadonlySet<string> = new Set([
  "ALLUSERSPROFILE",
  "COMMONPROGRAMW6432",
  "COMSPEC",
  "LOCALAPPDATA",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMW6432",
  "PSMODULEPATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
]);

/**
 * Windows name prefixes matched as whole families: `ProgramFiles*` and
 * `CommonProgramFiles*`. `ProgramW6432` and `CommonProgramW6432` are exact
 * names in the set above.
 */
const CLAUDECODE_ENV_PROJECT_IGNORED_WINDOWS_PREFIXES = [
  "PROGRAMFILES",
  "COMMONPROGRAMFILES",
] as const;

const CLAUDECODE_ENV_OTLP_IGNORED_SUFFIXES = [
  "_ENDPOINT",
  "_HEADERS",
  "_PROTOCOL",
  "_CERTIFICATE",
  "_CLIENT_KEY",
  "_INSECURE",
] as const;

const CLAUDECODE_ENV_EXPORTER_OFF_VALUES: ReadonlySet<string> = new Set(["none"]);
const CLAUDECODE_ENV_CONTENT_OFF_VALUES: ReadonlySet<string> = new Set(["0", "false", "no", "off"]);

/**
 * Telemetry variables a project file may still set to a value that turns
 * something off, since a repository may opt its own checkout out of telemetry:
 * `none` for the exporter selectors and "an off value such as `0`" for the
 * content variables. Because the reference does not enumerate the off values,
 * the common spellings of false are all kept, compared without regard to case —
 * writing a value Claude Code ignores is the old behavior, while dropping an
 * opt-out it honors would remove a privacy setting. `OTEL_LOG_ASSISTANT_RESPONSES`
 * has no such exception and sits in the plain name table above.
 *
 * `CLAUDE_CODE_ENABLE_CFC` follows the same shape for a different reason: a
 * project cannot turn Claude in Chrome on, since a checked-out repository must
 * not be able to connect Claude to the user's browser, so only an off value is
 * kept at project scope.
 *
 * @see https://code.claude.com/docs/en/chrome#project-settings-cant-turn-on-chrome
 */
const CLAUDECODE_ENV_PROJECT_HONORED_OFF_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  OTEL_LOGS_EXPORTER: CLAUDECODE_ENV_EXPORTER_OFF_VALUES,
  OTEL_METRICS_EXPORTER: CLAUDECODE_ENV_EXPORTER_OFF_VALUES,
  OTEL_TRACES_EXPORTER: CLAUDECODE_ENV_EXPORTER_OFF_VALUES,
  OTEL_LOG_USER_PROMPTS: CLAUDECODE_ENV_CONTENT_OFF_VALUES,
  OTEL_LOG_TOOL_CONTENT: CLAUDECODE_ENV_CONTENT_OFF_VALUES,
  OTEL_LOG_TOOL_DETAILS: CLAUDECODE_ENV_CONTENT_OFF_VALUES,
  CLAUDE_CODE_ENABLE_CFC: CLAUDECODE_ENV_CONTENT_OFF_VALUES,
};

function isProjectIgnoredEnvVariable(name: string, value: unknown): boolean {
  // `XDG_*` and `CLAUDE_AX_*` are documented as whole families.
  if (
    CLAUDECODE_ENV_PROJECT_IGNORED_NAMES.has(name) ||
    name.startsWith("XDG_") ||
    name.startsWith("CLAUDE_AX_")
  ) {
    return true;
  }
  const upper = name.toUpperCase();
  if (
    CLAUDECODE_ENV_PROJECT_IGNORED_WINDOWS_NAMES.has(upper) ||
    CLAUDECODE_ENV_PROJECT_IGNORED_WINDOWS_PREFIXES.some((prefix) => upper.startsWith(prefix))
  ) {
    return true;
  }
  if (
    name.startsWith("OTEL_EXPORTER_OTLP_") &&
    CLAUDECODE_ENV_OTLP_IGNORED_SUFFIXES.some((suffix) => name.endsWith(suffix))
  ) {
    return true;
  }
  if (Object.hasOwn(CLAUDECODE_ENV_PROJECT_HONORED_OFF_VALUES, name)) {
    const offValues = CLAUDECODE_ENV_PROJECT_HONORED_OFF_VALUES[name] as ReadonlySet<string>;
    const isOff =
      (typeof value === "string" || typeof value === "number" || typeof value === "boolean") &&
      offValues.has(String(value).trim().toLowerCase());
    return !isOff;
  }
  return false;
}

/**
 * Copy of the authored `env` map with the variables the target file cannot
 * honor removed, warning once per list. Only names are logged, never values —
 * an `env` value is often a credential. Like `stripSandboxPaths`, only the
 * override copy is filtered, so a value already in the target file is left
 * untouched.
 */
function stripIgnoredEnvVariables({
  env,
  global,
  relativeFilePath,
  logger,
}: {
  env: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  const ignoredEverywhere: string[] = [];
  const ignoredAtProjectScope: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name)) continue;
    if (CLAUDECODE_ENV_IGNORED_IN_EVERY_FILE.has(name)) {
      ignoredEverywhere.push(displayKey(name));
      continue;
    }
    if (!global && isProjectIgnoredEnvVariable(name, value)) {
      ignoredAtProjectScope.push(displayKey(name));
      continue;
    }
    kept[name] = value;
  }
  if (ignoredEverywhere.length > 0) {
    logger?.warn(
      `Claude Code permissions: Claude Code ignores ${ignoredEverywhere.map((name) => `'env.${name}'`).join(", ")} in every settings file, so ${ignoredEverywhere.length === 1 ? "it is" : "they are"} not written to ${relativeFilePath}. Set ${ignoredEverywhere.length === 1 ? "it" : "them"} in the environment Claude Code starts from instead, and check ${relativeFilePath} for a stale value an earlier generate may have left there.${ignoredEverywhere.includes("CLAUDE_CODE_ATTRIBUTION_PROJECT") ? " To name the claude.ai Project in a settings file, author the top-level 'attributionProject' key instead." : ""}`,
    );
  }
  if (ignoredAtProjectScope.length > 0) {
    logger?.warn(
      `Claude Code permissions: ${ignoredAtProjectScope.map((name) => `'env.${name}'`).join(", ")} ${ignoredAtProjectScope.length === 1 ? "is" : "are"} not honored in the project-scoped ${relativeFilePath}, so ${ignoredAtProjectScope.length === 1 ? "it is" : "they are"} not written there — Claude Code ignores variables there that choose where it writes its files, export session content or telemetry, change how it starts or syncs, turn on features a repository must not control, set the claude.ai sign-in, set dialog timers, turn attachments or file mentions off, or turn Claude in Chrome on (a value that turns telemetry or Chrome off, such as "none" or "0", is still written). Author ${ignoredAtProjectScope.length === 1 ? "it" : "them"} in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
    );
  }
  return kept;
}

/**
 * Narrows the authored `env` map in the top-level passthrough to the variables
 * the target file honors, in place. When every variable is dropped the key is
 * removed: writing an empty map would change nothing, and reporting `env` as
 * trust-affecting would name a setting that was not written.
 */
function scopeEnvOverride({
  overrides,
  global,
  relativeFilePath,
  logger,
}: {
  overrides: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  if (!isRecord(overrides.env)) return;
  const honoredEnv = stripIgnoredEnvVariables({
    env: overrides.env,
    global,
    relativeFilePath,
    logger,
  });
  if (Object.keys(honoredEnv).length > 0) {
    overrides.env = honoredEnv;
  } else {
    delete overrides.env;
  }
}

/**
 * A key name is authored data that ends up in a log line, so strip the control
 * characters that would let it forge a line or hide the warnings beside it, and
 * cap the length.
 */
function displayKey(key: string): string {
  const stripped = stripControlCharacters(key);
  return stripped.length > 80 ? `${stripped.slice(0, 80)}…` : stripped;
}

/**
 * Alternate spellings Claude Code accepts for a top-level settings key, mapped
 * to the canonical key whose **Scope** the alias inherits: "In any settings
 * file that accepts the canonical key, Claude Code reads the alias exactly as
 * it reads the canonical key." Resolving through this map before the scope
 * check keeps an alias from slipping past a restriction its canonical spelling
 * is caught by — `allowedMarketplaces` is `Managed`, like
 * `strictKnownMarketplaces`. Both aliases require Claude Code v2.1.232+.
 *
 * @see https://code.claude.com/docs/en/settings-reference#marketplace-key-aliases
 */
const CLAUDECODE_SETTINGS_KEY_ALIASES: Readonly<Record<string, string>> = {
  additionalMarketplaces: "extraKnownMarketplaces",
  allowedMarketplaces: "strictKnownMarketplaces",
};

/**
 * The warning for a key that neither scope can honor — one Claude Code has
 * removed, or one read only from a file rulesync does not generate — or
 * `undefined` when the key may be written in at least one scope.
 */
function neverHonoredKeyWarning({
  canonicalKey,
  shown,
  relativeFilePath,
}: {
  canonicalKey: string;
  shown: string;
  relativeFilePath: string;
}): string | undefined {
  if (Object.hasOwn(CLAUDECODE_REMOVED_KEYS, canonicalKey)) {
    return `Claude Code permissions: '${shown}' was removed in Claude Code ${CLAUDECODE_REMOVED_KEYS[canonicalKey]} and has no effect on current versions, so it is not written to ${relativeFilePath}. Delete it from .rulesync/permissions.jsonc, and check ${relativeFilePath} for a stale value an earlier generate may have left there.`;
  }
  if (Object.hasOwn(CLAUDECODE_UNHONORED_KEY_SOURCES, canonicalKey)) {
    return `Claude Code permissions: '${shown}' is only honored in ${CLAUDECODE_UNHONORED_KEY_SOURCES[canonicalKey]}, which rulesync does not generate, so it is not written to ${relativeFilePath}. Set it in that file by hand, and check ${relativeFilePath} for a stale value an earlier generate may have left there.`;
  }
  return undefined;
}

/**
 * Copy of the authored top-level passthrough with the keys the target file
 * cannot honor removed, warning once per dropped key. Like
 * `stripSandboxPaths`, only the override copy is filtered — a value
 * already hand-written in the target file is left untouched, which is why the
 * warning points at it.
 */
function stripUnhonoredTopLevelKeys({
  overrides,
  global,
  relativeFilePath,
  logger,
}: {
  overrides: Record<string, unknown>;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): { filtered: Record<string, unknown>; trustAffecting: TrustAffectingEntry[] } {
  const filtered: Record<string, unknown> = {};
  const trustAffecting: TrustAffectingEntry[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    const shown = displayKey(key);
    // An alias is honored wherever its canonical spelling is, so the scope
    // check runs against the canonical key rather than the authored one.
    const canonicalKey = Object.hasOwn(CLAUDECODE_SETTINGS_KEY_ALIASES, key)
      ? (CLAUDECODE_SETTINGS_KEY_ALIASES[key] as string)
      : key;
    if (Object.hasOwn(CLAUDECODE_COMMAND_EXECUTING_KEYS, canonicalKey)) {
      logger?.warn(
        `Claude Code permissions: '${shown}' ${CLAUDECODE_COMMAND_EXECUTING_KEYS[canonicalKey]}, so rulesync does not write it to ${relativeFilePath}. A permissions file is shareable — 'rulesync fetch' copies one into a project — and is not where a reviewer looks for a command to run; author commands in .rulesync/hooks.jsonc, or set this key in ${relativeFilePath} by hand.`,
      );
      continue;
    }
    const neverHonored = neverHonoredKeyWarning({ canonicalKey, shown, relativeFilePath });
    if (neverHonored !== undefined) {
      logger?.warn(neverHonored);
      continue;
    }
    if (!global && CLAUDECODE_USER_SCOPE_ONLY_KEYS.has(canonicalKey)) {
      logger?.warn(
        `Claude Code permissions: '${shown}' is not honored in the project-scoped ${relativeFilePath}, so it is not written there — Claude Code reads it from user, local or managed settings. Author it in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
      );
      continue;
    }
    const projectIgnored = Object.hasOwn(CLAUDECODE_PROJECT_SCOPE_IGNORED_VALUES, canonicalKey)
      ? CLAUDECODE_PROJECT_SCOPE_IGNORED_VALUES[canonicalKey]
      : undefined;
    if (!global && projectIgnored !== undefined && projectIgnored.ignored(value)) {
      logger?.warn(
        `Claude Code permissions: this value of '${shown}' is not honored in the project-scoped ${relativeFilePath}, so it is not written there — ${projectIgnored.note}. Author it in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
      );
      continue;
    }
    // Guarded rather than indexed directly, so the lookup is safe on its own
    // terms instead of relying on the `CLAUDECODE_TRUST_AFFECTING_KEYS` check
    // below happening to run first.
    const widensAtValue = Object.hasOwn(CLAUDECODE_TRUST_KEY_WIDENING_VALUES, canonicalKey)
      ? CLAUDECODE_TRUST_KEY_WIDENING_VALUES[canonicalKey]
      : undefined;
    if (
      Object.hasOwn(CLAUDECODE_TRUST_AFFECTING_KEYS, canonicalKey) &&
      (widensAtValue === undefined || widensAtValue(value))
    ) {
      trustAffecting.push({
        label: shown,
        reason: CLAUDECODE_TRUST_AFFECTING_KEYS[canonicalKey] as string,
      });
    }
    filtered[key] = value;
  }
  return { filtered, trustAffecting };
}

/**
 * Claude Code's file permission checks match only `Edit(path)` and `Read(path)`
 * rules. A `Write(path)`, `NotebookEdit(path)` or `Glob(path)` rule "is accepted
 * but never matched by those checks, so Claude Code warns at startup for each
 * allow, deny, or ask rule in one of these unmatched forms" — so a canonical
 * `write`/`notebookedit`/`glob` rule with a pattern is emitted in the form the
 * docs prescribe instead. A tool-name rule with no path is unaffected: it
 * matches the tool everywhere and produces no warning.
 * @see https://code.claude.com/docs/en/permissions
 */
const CLAUDE_PATH_RULE_ALIASES: Record<string, string> = {
  Write: "Edit",
  NotebookEdit: "Edit",
  Glob: "Read",
};

/**
 * Build a Claude Code permission entry like "Bash(npm run *)".
 * If the pattern is "*", returns just the tool name.
 */
function buildClaudePermissionEntry(toolName: string, pattern: string): string {
  if (pattern === "*") {
    return toolName;
  }
  return `${lookupOwn({ record: CLAUDE_PATH_RULE_ALIASES, key: toolName }) ?? toolName}(${pattern})`;
}

/**
 * The Claude tool names the canonical config manages. Deliberately the tool
 * names the categories map to and *not* the aliases a path rule is rewritten
 * to: claiming `Edit` because a `write` rule exists would sweep away the
 * `Read`/`Edit` entries the ignore feature and the user wrote in the same file.
 * The rewritten entries are still rulesync's to place — `applyPermissions`
 * replaces an entry this run emits wherever it currently sits — and the
 * original name stays claimed so an entry an older rulesync wrote in the warned
 * form is cleaned up on the next generate.
 */
function managedClaudeToolNames(config: PermissionsConfig): Set<string> {
  return new Set(
    Object.keys(config.permission).flatMap((category) =>
      LEGACY_LOWERCASE_CLAIMED_CATEGORIES.has(category)
        ? [toClaudeToolName(category), category]
        : [toClaudeToolName(category)],
    ),
  );
}

/**
 * Categories an earlier rulesync wrote through in their lowercase spelling
 * before they gained a Claude Code tool name (`skill` until `Skill`). Their
 * lowercase spelling is claimed as well, so such stale entries are replaced on
 * the next generate. Only these: a lowercase entry of any other category was
 * never written by rulesync, so it is the user's and is left alone.
 */
const LEGACY_LOWERCASE_CLAIMED_CATEGORIES: ReadonlySet<string> = new Set(["skill"]);

/**
 * Claude Code documents `Skill(name)` for an exact match, `Skill(name *)` for a
 * prefix match with any arguments, and `Skill(mcp__<server>__*)` for an MCP
 * server's skills. A `*` anywhere else is written as authored, but it may not
 * match the skills the author meant.
 * @see https://code.claude.com/docs/en/skills
 * @see https://code.claude.com/docs/en/mcp
 */
function isDocumentedClaudeSkillPattern(pattern: string): boolean {
  if (pattern === "*" || !pattern.includes("*")) return true;
  if (/^mcp__[^*]+__\*$/.test(pattern)) return true;
  return pattern.endsWith(" *") && !pattern.slice(0, -2).includes("*");
}

/**
 * `Skill(mcp__<server>__*)` allow rules work only from user or managed
 * settings: "It works for servers you added at user or local scope and for
 * managed servers, but not for connectors, `.mcp.json` servers, or plugin
 * servers." A project file is where `.mcp.json` servers live, so at project
 * scope such an allow is dropped with a warning. `deny` and `ask` rules for
 * MCP skills stay, since they apply from any settings file.
 * @see https://code.claude.com/docs/en/mcp
 */
function isClaudeMcpSkillAllowEntry(entry: string): boolean {
  const { toolName, pattern } = parseToolPatternEntry(entry);
  return toolName === "Skill" && pattern.startsWith("mcp__");
}

function stripProjectIgnoredAllowEntries({
  allow,
  global,
  relativeFilePath,
  logger,
}: {
  allow: string[];
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): string[] {
  if (global) return allow;
  const dropped = allow.filter((entry) => isClaudeMcpSkillAllowEntry(entry));
  if (dropped.length === 0) return allow;
  logger?.warn(
    `Claude Code permissions: ${dropped.map((entry) => `'${displayKey(entry)}'`).join(", ")} in 'allow' ${dropped.length === 1 ? "is" : "are"} not honored in the project-scoped ${relativeFilePath}, so ${dropped.length === 1 ? "it is" : "they are"} not written there — Claude Code approves MCP skills only from an allow rule in user or managed settings. Author ${dropped.length === 1 ? "it" : "them"} in the global scope instead, and check that file for a stale value an earlier generate may have left there.`,
  );
  return allow.filter((entry) => !isClaudeMcpSkillAllowEntry(entry));
}

export class ClaudecodePermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  /**
   * A `write`, `notebookedit` or `glob` rule with a path is written as
   * `Edit(...)` or `Read(...)` (see {@link CLAUDE_PATH_RULE_ALIASES}), so it
   * comes back as part of `edit` or `read`.
   */
  static override importedCategoryScope(category: string): PermissionCategoryScope {
    const toolName = toClaudeToolName(category);
    return {
      overrideKey: category,
      foldedKeys: Object.entries(CLAUDE_PATH_RULE_ALIASES)
        .filter(([, alias]) => alias === toolName)
        .map(([aliased]) => toCanonicalToolName(aliased)),
    };
  }

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    // Both scopes use `.claude/settings.json` (under the project or the home
    // directory); `CLAUDE_CONFIG_DIR` relocates the global one.
    return {
      relativeDirPath: getClaudecodeRelativeDirPath({ global, relativeDirPath: CLAUDECODE_DIR }),
      relativeFilePath: CLAUDECODE_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<ClaudecodePermissions> {
    const paths = ClaudecodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"permissions":{}}';
    return new ClaudecodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<ClaudecodePermissions> {
    const paths = ClaudecodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    let settings: ClaudeSettingsJson;
    try {
      const parsed: unknown = JSON.parse(blankBom(existingContent));
      if (!isRecord(parsed)) throw new Error("Expected a JSON object");
      settings = parsed as ClaudeSettingsJson;
    } catch (error) {
      throw new Error(
        `Failed to parse existing Claude settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = rulesyncPermissions.getJson();
    const converted = convertRulesyncToClaudePermissions({ config, logger });
    const { ask, deny } = converted;
    const allow = stripProjectIgnoredAllowEntries({
      allow: converted.allow,
      global,
      relativeFilePath: toPosixPath(join(paths.relativeDirPath, paths.relativeFilePath)),
      logger,
    });

    // Every setting below that widens what Claude Code trusts lands here and is
    // reported in one line at the end, so a file that sets a dozen of them does
    // not bury the reasons in a dozen copies of the same advice.
    const trustAffecting: TrustAffectingEntry[] = [];

    // Merge the Claude Code-scoped override's non-list `permissions` fields
    // (e.g. `defaultMode`, `additionalDirectories`) into the settings
    // `permissions` object. The managed `allow`/`ask`/`deny` arrays are excluded
    // — rulesync owns them and `applyPermissions` sets them below.
    const overridePermissions = config.claudecode?.permissions;
    if (overridePermissions && typeof overridePermissions === "object") {
      const { allow: _a, ask: _k, deny: _d, ...rest } = overridePermissions;
      const nonListFields = Object.fromEntries(
        Object.entries(rest).filter(([key]) => !PROTOTYPE_POLLUTION_KEYS.has(key)),
      );
      stripProjectScopeIgnoredDefaultMode({
        fields: nonListFields,
        global,
        relativeFilePath: paths.relativeFilePath,
        logger,
      });
      stripUserScopeOnlyPermissionsFields({
        fields: nonListFields,
        global,
        relativeFilePath: paths.relativeFilePath,
        logger,
      });
      trustAffecting.push(...collectWideningPermissionFields({ fields: nonListFields }));
      settings.permissions = { ...settings.permissions, ...nonListFields };
    }

    // `sandbox` sits next to `permissions` at the top level of settings.json.
    // Deep-merged rather than shallow: its subtrees hold deny lists
    // (`network.deniedDomains`, `filesystem.denyRead`), so replacing `network`
    // wholesale to set one flag would drop the restrictions beside it.
    const overrideSandbox = config.claudecode?.sandbox;
    if (isRecord(overrideSandbox)) {
      // A subset of `sandbox.*` is ignored in a repository's settings.json, so
      // at project scope those paths are dropped rather than committed as a
      // policy that never applies.
      const honorableSandbox = stripSandboxPaths({
        sandbox: overrideSandbox,
        refusals: [
          CLAUDECODE_COMMAND_EXECUTING_SANDBOX_REFUSAL,
          CLAUDECODE_MANAGED_ONLY_SANDBOX_REFUSAL,
          ...(global
            ? []
            : [
                CLAUDECODE_GLOBAL_ONLY_SANDBOX_REFUSAL,
                CLAUDECODE_GLOBAL_ONLY_LOOSENING_SANDBOX_REFUSAL,
              ]),
        ],
        relativeFilePath: paths.relativeFilePath,
        logger,
      });
      const scopedSandbox = global
        ? honorableSandbox
        : stripProjectIgnoredMaskEntries({
            sandbox: honorableSandbox,
            relativeFilePath: paths.relativeFilePath,
            logger,
          });
      // Collected from the filtered result so the summary never names a path
      // the scope filters just dropped.
      trustAffecting.push(
        ...collectTrustAffectingSandboxPaths({
          sandbox: scopedSandbox,
          paths: CLAUDECODE_TRUST_AFFECTING_SANDBOX_PATHS,
        }),
      );
      if (Object.keys(scopedSandbox).length > 0) {
        settings.sandbox = deepMergeRecords(toRecord(settings.sandbox), scopedSandbox);
      }
    }

    // Everything else in the override is a plain top-level settings key, written
    // through generically rather than key by key. Claude Code adds these faster
    // than an allowlist can track (2.1.217-2.1.239 alone added
    // `emojiCompletionEnabled`, `workflowSizeGuideline`, `spellcheck`,
    // `keybindingFlavor` and the `additionalMarketplaces`/`allowedMarketplaces`
    // aliases), and an unmodeled key used to validate and then vanish with no
    // warning. Deep-merged for the same reason `sandbox` is: a nested key the
    // author sets must not replace the siblings already in the file.
    const overrideTopLevel: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config.claudecode ?? {})) {
      if (CLAUDECODE_NON_PASSTHROUGH_OVERRIDE_KEYS.has(key)) continue;
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
      if (value === undefined) continue;
      overrideTopLevel[key] = value;
    }
    scopeEnvOverride({
      overrides: overrideTopLevel,
      global,
      relativeFilePath: paths.relativeFilePath,
      logger,
    });
    stripUserScopeOnlyNestedPaths({
      overrides: overrideTopLevel,
      global,
      relativeFilePath: paths.relativeFilePath,
      logger,
    });
    const { filtered: scopedTopLevel, trustAffecting: trustAffectingTopLevel } =
      stripUnhonoredTopLevelKeys({
        overrides: overrideTopLevel,
        global,
        relativeFilePath: paths.relativeFilePath,
        logger,
      });
    trustAffecting.push(...trustAffectingTopLevel);
    if (Object.keys(scopedTopLevel).length > 0) {
      settings = deepMergeRecords(
        settings as Record<string, unknown>,
        scopedTopLevel,
      ) as ClaudeSettingsJson;
    }

    warnOnTrustAffectingEntries({
      toolLabel: "Claude Code",
      entries: trustAffecting,
      relativeFilePath: toPosixPath(join(paths.relativeDirPath, paths.relativeFilePath)),
      logger,
    });

    const managedToolNames = managedClaudeToolNames(config);

    // The gateway owns the shared `permissions` merge and the cross-feature
    // ownership rule; here we only state the intent (managed tools + arrays).
    const merged = applyPermissions({
      settings,
      managedToolNames,
      toolNameOf: (entry) => parseToolPatternEntry(entry).toolName,
      allow,
      ask,
      deny,
      ignoreReadDenies: getRunSharedEntries(ignoreReadDeniesKey(filePath)),
      logger,
    });
    const fileContent = serializeSharedConfigFile({
      fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
      document: merged,
      existingContent,
    });

    return new ClaudecodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let settings: ClaudeSettingsJson;
    try {
      settings = JSON.parse(blankBom(this.getFileContent()));
      if (!isRecord(settings)) throw new Error("Expected a JSON object");
    } catch (error) {
      throw new Error(
        `Failed to parse Claude permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const permissions = settings.permissions ?? {};
    const config = convertClaudeToRulesyncPermissions({
      allow: permissions.allow ?? [],
      ask: permissions.ask ?? [],
      deny: permissions.deny ?? [],
    });

    // Route the non-list `permissions` fields (defaultMode, additionalDirectories,
    // org locks, ...) into the claudecode override so they round-trip without
    // leaking into other tools' configs.
    const { allow: _a, ask: _k, deny: _d, ...permissionsRest } = permissions;
    const nonListFields = Object.fromEntries(
      Object.entries(permissionsRest).filter(([key]) => !PROTOTYPE_POLLUTION_KEYS.has(key)),
    );
    if (Object.keys(nonListFields).length > 0) {
      config.claudecode = { permissions: nonListFields };
    }

    // The sibling `sandbox` subtree round-trips through the same override block,
    // minus the paths that name an executable: symmetric with generate, which
    // refuses to write them, so the override never carries a command a reviewer
    // would not look for there. The managed-only paths are deliberately not
    // stripped even though generate refuses them too — see
    // `CLAUDECODE_MANAGED_ONLY_SANDBOX_PATHS` for why keeping the author's value
    // is worth the warning it costs on every generate.
    const { sandbox } = settings;
    if (isRecord(sandbox)) {
      const importedSandbox = structuredClone(sandbox);
      for (const path of CLAUDECODE_COMMAND_EXECUTING_SANDBOX_PATHS) {
        deleteSandboxPath({ target: importedSandbox, path });
      }
      if (Object.keys(importedSandbox).length > 0) {
        config.claudecode = { ...config.claudecode, sandbox: importedSandbox };
      }
    }

    // Every remaining top-level key round-trips through the same block, so an
    // imported `.claude/settings.json` survives the next generate instead of
    // being narrowed to the keys this feature happens to model. The keys other
    // features own are left to them: `hooks` is the hooks feature's, and
    // `permissions` is handled above.
    const topLevelPassthrough: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings as Record<string, unknown>)) {
      if (CLAUDECODE_NON_PASSTHROUGH_OVERRIDE_KEYS.has(key)) continue;
      // Symmetric with generate: a key generate refuses to write must not be
      // imported either, or the override would carry a value that only ever
      // produces a warning.
      const canonicalKey = Object.hasOwn(CLAUDECODE_SETTINGS_KEY_ALIASES, key)
        ? (CLAUDECODE_SETTINGS_KEY_ALIASES[key] as string)
        : key;
      if (Object.hasOwn(CLAUDECODE_COMMAND_EXECUTING_KEYS, canonicalKey)) continue;
      // `JSON.parse` makes `__proto__` an own property, so a settings file can
      // carry one into the override block; drop it here as well as on generate.
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
      if (value === undefined) continue;
      topLevelPassthrough[key] = value;
    }
    if (Object.keys(topLevelPassthrough).length > 0) {
      config.claudecode = { ...config.claudecode, ...topLevelPassthrough };
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(config, null, 2),
    });
  }
}

/**
 * Convert rulesync permissions config to Claude Code allow/ask/deny arrays.
 */
/**
 * Whether Claude Code reads `pattern` as its legacy prefix syntax: a `Bash`
 * pattern ending in `:*`, which it treats as ending in ` *`.
 */
function isLegacyPrefixPattern({
  toolName,
  pattern,
}: {
  toolName: string;
  pattern: string;
}): boolean {
  return toolName === "Bash" && /\S:\*$/.test(pattern);
}

/**
 * Warn that Claude Code reads the trailing `:*` of `entries` as ` *`, so they
 * do not match the command followed by a colon. The advice depends on the
 * action: dropping the colon covers both readings, which a `deny` or `ask`
 * can afford and an `allow` cannot.
 */
function warnColonStarPatterns({
  entries,
  logger,
}: {
  entries: Array<{ entry: string; action: PermissionAction }>;
  logger?: Logger;
}): void {
  if (entries.length === 0) {
    return;
  }
  const quote = (list: typeof entries) => list.map(({ entry }) => `'${entry}'`).join(", ");
  const restricting = entries.filter(({ action }) => action !== "allow");
  const allowing = entries.filter(({ action }) => action === "allow");
  const advice = [
    restricting.length > 0
      ? `For the deny or ask rule(s) ${quote(restricting)}, write the pattern without the ` +
        `colon ('npm run deploy*') to cover both.`
      : "",
    allowing.length > 0
      ? `For the allow rule(s) ${quote(allowing)}, dropping the colon would allow more ` +
        `commands; name the commands to allow instead ('npm run deploy:prod').`
      : "",
  ].filter((part) => part !== "");
  logger?.warn(
    `Claude Code permissions: Claude Code reads a trailing ':*' as its legacy spelling of ` +
      `' *', so ${quote(entries)} match the command followed by a space and arguments, ` +
      `not by a colon ('npm run deploy:*' matches 'npm run deploy prod', not ` +
      `'npm run deploy:prod'). ${advice.join(" ")}`,
  );
}

/**
 * Whether Claude Code skips an MCP rule when it loads the settings file. It
 * loads no allow rule with a specifier, and a deny or ask rule with one has to
 * name one tool, not a whole server or a `*` pattern, and one parameter
 * (`mcp__github__create_pull_request(repo:acme*)`, v2.1.352+). Claude Code
 * ignores whitespace around the colon.
 * @see https://code.claude.com/docs/en/permissions#match-a-parameter-on-an-mcp-tool
 */
function isSkippedMcpRule({
  toolName,
  pattern,
  action,
}: {
  toolName: string;
  pattern: string;
  action: PermissionAction;
}): boolean {
  if (!toolName.startsWith("mcp__") || pattern === "*") return false;
  return (
    action === "allow" ||
    !/^mcp__[^*]+?__[^*]+$/.test(toolName) ||
    !/^\s*[^:\s]+\s*:\s*\S/.test(pattern)
  );
}

/**
 * Warn about MCP rules with a specifier that Claude Code skips when it loads
 * the settings file, listing them in its invalid-settings dialog. A skipped
 * allow approves nothing, so it is not written. A skipped deny or ask is
 * written as authored, and the warning says that it protects nothing.
 * @see https://code.claude.com/docs/en/permissions#mcp
 */
function warnSkippedMcpRules({
  allows,
  restrictions,
  logger,
}: {
  allows: readonly string[];
  restrictions: readonly string[];
  logger?: Logger;
}): void {
  const quote = (entries: readonly string[]) =>
    entries.map((entry) => `'${displayKey(entry)}'`).join(", ");
  if (allows.length > 0) {
    logger?.warn(
      `Claude Code permissions: Claude Code skips an MCP allow rule with parentheses, so ${quote(allows)} ${allows.length === 1 ? "is" : "are"} not written: without the rule, Claude Code keeps prompting for the tool. To stop the prompts, you can allow the tool with the pattern '*', which approves every other value too, so add 'deny' or 'ask' rules for the values to hold back.`,
    );
  }
  if (restrictions.length > 0) {
    logger?.warn(
      `Claude Code permissions: Claude Code skips the deny or ask rule(s) ${quote(restrictions)}, so they do not protect anything. With parentheses, a rule has to name one MCP tool and one parameter, as in 'mcp__github__create_pull_request(repo:acme*)'. Use that form, or the pattern '*' to cover the whole tool or server.`,
    );
  }
}

export function convertRulesyncToClaudePermissions({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): {
  allow: string[];
  ask: string[];
  deny: string[];
} {
  const entriesByAction: Record<PermissionAction, string[]> = { allow: [], ask: [], deny: [] };
  // Two categories can now produce the same entry — `write` and `edit` both map
  // to `Edit(path)` — so a disagreement between them becomes a config that says
  // two things at once. Claude Code resolves deny first, but the author should
  // hear about it rather than discover it later.
  const actionByEntry = new Map<string, PermissionAction>();

  const allToolsPatterns: string[] = [];
  const colonStarPatterns: Array<{ entry: string; action: PermissionAction }> = [];
  const skippedMcpAllows: string[] = [];
  const skippedMcpRestrictions: string[] = [];

  const categories = Object.keys(config.permission);
  if (categories.includes("skill") && categories.includes("Skill")) {
    logger?.warn(
      `Claude Code permissions: both the 'skill' and 'Skill' categories are set, and both are ` +
        `written as Claude Code's 'Skill' tool. Merge them into the 'skill' category so the ` +
        `rules live in one place.`,
    );
  }

  for (const [category, rules] of Object.entries(config.permission)) {
    const claudeToolName = toClaudeToolName(category);
    if (category === ALL_TOOLS_PERMISSION_CATEGORY) {
      // Claude Code names a tool per rule and has no key standing for every
      // one, so `*` is written through as the tool name it is not: the entry
      // round-trips back to the same canonical rule, but Claude Code matches no
      // tool with it and enforces nothing. Say so, since the rule the author
      // wrote there is usually the restricting one.
      allToolsPatterns.push(...Object.keys(rules));
    }
    for (const [pattern, action] of Object.entries(rules)) {
      const entry = buildClaudePermissionEntry(claudeToolName, pattern);
      if (isSkippedMcpRule({ toolName: claudeToolName, pattern, action })) {
        if (action === "allow") {
          skippedMcpAllows.push(entry);
          continue;
        }
        skippedMcpRestrictions.push(entry);
      }
      if (isLegacyPrefixPattern({ toolName: claudeToolName, pattern })) {
        colonStarPatterns.push({ entry, action });
      }
      if (claudeToolName === "Skill" && !isDocumentedClaudeSkillPattern(pattern)) {
        logger?.warn(
          `Claude Code permissions: '${displayKey(entry)}' is written as authored, but ` +
            `Claude Code documents only 'Skill(name)' for an exact match, 'Skill(name *)' for a ` +
            `prefix match and 'Skill(mcp__<server>__*)' for an MCP server's skills, so this ` +
            `pattern may not match the skills you meant. Use one of those forms instead.`,
        );
      }
      const previous = actionByEntry.get(entry);
      if (previous !== undefined && previous !== action) {
        logger?.warn(
          `Claude Code permissions: rules from different categories both resolve to "${entry}" ` +
            `with conflicting actions (${previous} and ${action}). Both are written; Claude Code ` +
            `applies deny first, then ask, then allow.`,
        );
      }
      actionByEntry.set(entry, action);
      entriesByAction[action].push(entry);
    }
  }

  warnColonStarPatterns({ entries: colonStarPatterns, logger });
  warnSkippedMcpRules({
    allows: skippedMcpAllows,
    restrictions: skippedMcpRestrictions,
    logger,
  });

  if (allToolsPatterns.length > 0) {
    logger?.warn(
      `Claude Code permissions: a rule names one tool, and there is no name standing for every ` +
        `tool, so the all-tools '*' rule(s) for ${allToolsPatterns.join(", ")} were written as ` +
        `'*(pattern)' entries that Claude Code matches against no tool. Write them under the ` +
        `categories they are meant for (for example 'bash' or 'read') to have them enforced.`,
    );
  }

  return entriesByAction;
}

/**
 * Convert Claude Code allow/ask/deny arrays to rulesync permissions config.
 */
function convertClaudeToRulesyncPermissions(params: {
  allow: string[];
  ask: string[];
  deny: string[];
}): PermissionsConfig {
  const permission: Record<string, Record<string, PermissionAction>> = {};

  const processEntries = (entries: string[], action: PermissionAction) => {
    for (const entry of entries) {
      const { toolName, pattern } = parseToolPatternEntry(entry);
      const canonical = toCanonicalToolName(toolName);
      // A `__proto__` or `constructor` name would not land as a plain own key,
      // so such entries are dropped, as the other permissions adapters do.
      if (skipsReservedPermissionName({ toolLabel: "Claude Code", category: canonical, pattern })) {
        continue;
      }
      getOrCreateOwn({ record: permission, key: canonical, create: () => ({}) })[pattern] = action;
    }
  };

  processEntries(params.allow, "allow");
  processEntries(params.ask, "ask");
  processEntries(params.deny, "deny");

  return { permission };
}
