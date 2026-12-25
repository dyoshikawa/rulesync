import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  COPILOT_DIR,
  COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
  COPILOTCLI_SETTINGS_FILE_NAME,
} from "../../constants/copilot-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import {
  COPILOTCLI_DEFAULT_PERMISSION_MODES,
  COPILOTCLI_ENV_VAR_REFERENCE_PATTERN,
  COPILOTCLI_PERMISSIONS_OVERRIDE_KEYS,
  COPILOTCLI_SANDBOX_PLATFORMS,
  type CopilotcliDefaultPermissionMode,
  type CopilotcliSandbox,
  CopilotcliSandboxCredentialEnvVarsSchema,
  CopilotcliSandboxProxySchema,
  type PermissionAction,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  collectRestrictionLosingSandboxEntries,
  collectTrustAffectingSandboxPaths,
  isNonEmptyList,
  isNonEmptyMap,
  isNotFalse,
  isNotTrue,
  readSandboxPath,
  type RestrictionLosingSandboxPath,
  type TrustAffectingSandboxPath,
  UNREADABLE_SANDBOX_PATH,
  warnOnTrustAffectingEntries,
} from "./sandbox-trust.js";
import { honorAllToolsRestrictions, withholdAllowsShadowedByAsks } from "./shadowed-allows.js";
import { ALL_TOOLS_PERMISSION_CATEGORY } from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * The only canonical category the Copilot CLI settings can express: URL
 * approvals. Every other category (`bash`, `edit`, `read`, ...) has no
 * user-authorable surface — the CLI's `permissions.allow`/`ask`/`deny` rule
 * arrays are accepted only in MDM/enterprise managed settings, and session
 * tool approvals are machine-written to `permissions-config.json`.
 */
const WEBFETCH_CATEGORY = "webfetch";

/** `~/.copilot/settings.json` and `.github/copilot/settings.json` keys. */
const ALLOWED_URLS_KEY = "allowedUrls";
const DENIED_URLS_KEY = "deniedUrls";

/**
 * `~/.copilot/settings.json` only: the startup permission mode for new
 * interactive sessions, authored through the `copilotcli.defaultPermissionMode`
 * override. It is a user setting — the repository settings file does not list
 * it among its repo-overridable keys.
 */
const DEFAULT_PERMISSION_MODE_KEY = "defaultPermissionMode";

function isCopilotcliDefaultPermissionMode(
  value: unknown,
): value is CopilotcliDefaultPermissionMode {
  return COPILOTCLI_DEFAULT_PERMISSION_MODES.some((mode) => mode === value);
}

const TOOL_LABEL = "Copilot CLI";

/**
 * `~/.copilot/settings.json` only: the sandbox policy, authored through the
 * `copilotcli.sandbox` override. "Sandbox settings are user-level or
 * enterprise-managed. They are not repository-overridable."
 */
const SANDBOX_KEY = "sandbox";

/**
 * Both settings files: skill names that are discovered but not loaded. The
 * repository list is merged into the user list as a union (a repository may add entries,
 * never remove them).
 */
const DISABLED_SKILLS_KEY = "disabledSkills";

/** `~/.copilot/settings.json` only: `subagents.disabledSubagents`. */
const SUBAGENTS_KEY = "subagents";
const DISABLED_SUBAGENTS_KEY = "disabledSubagents";

const StringListSchema = v.array(v.string());

const FILESYSTEM_LISTS = [
  "readonlyPaths",
  "readwritePaths",
  "deniedPaths",
  "enumeratePaths",
] as const;

/**
 * The path under `sandbox` of one filesystem list in each per-OS branch, which
 * the CLI appends to the common list of the same name on that OS.
 */
function platformPaths(list: (typeof FILESYSTEM_LISTS)[number]): string[][] {
  return COPILOTCLI_SANDBOX_PLATFORMS.map((platform) => [
    "userPolicy",
    "filesystem",
    "platforms",
    platform,
    list,
  ]);
}

const PROXY_KEY = "proxy";
const PROXY_CREDENTIAL_FIELDS = ["username", "password"] as const;

/**
 * The `copilotcli.sandbox` leaves rulesync manages, each addressed by its path
 * under `sandbox` and re-checked with the shape the CLI documents on import, so
 * a hand-written value the schema does not accept is skipped rather than
 * failing the whole import. A leaf is written only when authored, so a value
 * set through `/sandbox` survives unless the override states that same leaf.
 */
const SANDBOX_LEAVES: readonly { path: readonly string[]; schema: v.GenericSchema }[] = [
  { path: ["enabled"], schema: v.boolean() },
  { path: ["allowBypass"], schema: v.boolean() },
  { path: ["sandboxMcpServers"], schema: v.boolean() },
  { path: ["computerUseBypass"], schema: v.boolean() },
  { path: ["sandboxLspServers"], schema: v.boolean() },
  { path: ["sandboxExtensions"], schema: v.boolean() },
  { path: ["allowDevToolAccess"], schema: v.boolean() },
  { path: ["addCurrentWorkingDirectory"], schema: v.boolean() },
  { path: ["auth", "git"], schema: v.boolean() },
  { path: ["auth", "gh"], schema: v.boolean() },
  { path: ["credentials", "envVars"], schema: CopilotcliSandboxCredentialEnvVarsSchema },
  { path: ["userPolicy", "network", "allowOutbound"], schema: v.boolean() },
  { path: ["userPolicy", "network", "allowLocalNetwork"], schema: v.boolean() },
  { path: ["userPolicy", "network", "proxy"], schema: CopilotcliSandboxProxySchema },
  { path: ["userPolicy", "network", "allowedHosts"], schema: StringListSchema },
  { path: ["userPolicy", "network", "blockedHosts"], schema: StringListSchema },
  { path: ["userPolicy", "network", "extraCaCertificates"], schema: StringListSchema },
  ...FILESYSTEM_LISTS.map((list) => ({
    path: ["userPolicy", "filesystem", list],
    schema: StringListSchema,
  })),
  ...FILESYSTEM_LISTS.flatMap((list) =>
    platformPaths(list).map((path) => ({ path, schema: StringListSchema })),
  ),
  { path: ["userPolicy", "seatbelt", "keychainAccess"], schema: v.boolean() },
  { path: ["userPolicy", "seatbelt", "extraMachLookups"], schema: StringListSchema },
  { path: ["userPolicy", "seatbelt", "extraMachRegisters"], schema: StringListSchema },
  { path: ["userPolicy", "capabilities"], schema: StringListSchema },
];

/**
 * `copilotcli.sandbox` values that loosen the CLI sandbox. They are still
 * written — a sandbox policy is the user's call — but never silently.
 */
const COPILOTCLI_TRUST_AFFECTING_SANDBOX_PATHS: readonly TrustAffectingSandboxPath[] = [
  {
    path: ["enabled"],
    reason: "turns the sandbox off, so shell commands and MCP/LSP servers run unconfined",
    widens: (value) => value !== true,
  },
  {
    path: ["allowBypass"],
    reason: "lets sandboxed commands ask to bypass the sandbox for specific operations",
    widens: isNotFalse,
  },
  {
    path: ["sandboxMcpServers"],
    reason: "runs MCP servers outside the sandbox",
    widens: isNotTrue,
  },
  {
    path: ["computerUseBypass"],
    reason: "runs the built-in Computer Use server outside the sandbox",
    widens: isNotFalse,
  },
  {
    path: ["sandboxLspServers"],
    reason: "runs language servers outside the sandbox",
    widens: isNotTrue,
  },
  {
    path: ["sandboxExtensions"],
    reason: "runs extension processes outside the sandbox",
    widens: isNotTrue,
  },
  {
    path: ["allowDevToolAccess"],
    reason:
      "lets sandboxed commands read developer-tool configuration, registry tokens included, and write shared build caches",
    widens: isNotFalse,
  },
  {
    path: ["addCurrentWorkingDirectory"],
    reason: "lets sandboxed commands read and modify the working directory and its `.git`",
    widens: isNotFalse,
  },
  {
    path: ["auth", "git"],
    reason: "hands your Git credentials to sandboxed commands",
    widens: isNotFalse,
  },
  {
    path: ["auth", "gh"],
    reason: "hands your GitHub CLI credentials to sandboxed commands",
    widens: isNotFalse,
  },
  {
    path: ["credentials", "envVars"],
    reason: "lets the sandbox send the named environment variables' values to the listed hosts",
    widens: isNonEmptyMap,
  },
  {
    path: ["userPolicy", "network", "allowOutbound"],
    reason: "lets sandboxed commands reach public and private networks",
    widens: isNotFalse,
  },
  {
    path: ["userPolicy", "network", "allowLocalNetwork"],
    reason: "lets sandboxed commands reach host-local services",
    widens: isNotFalse,
  },
  {
    path: ["userPolicy", "network", PROXY_KEY],
    reason: "sends sandboxed network traffic through this proxy, which can observe it",
    widens: () => true,
  },
  {
    path: ["userPolicy", "network", "extraCaCertificates"],
    reason: "makes sandboxed commands trust extra CA certificates for TLS",
    widens: isNonEmptyList,
  },
  {
    path: ["userPolicy", "filesystem", "readwritePaths"],
    reason: "adds paths sandboxed commands may read and modify",
    widens: isNonEmptyList,
  },
  {
    path: ["userPolicy", "filesystem", "readonlyPaths"],
    reason: "adds paths sandboxed commands may read",
    widens: isNonEmptyList,
  },
  {
    path: ["userPolicy", "filesystem", "enumeratePaths"],
    reason: "adds directories sandboxed commands may list",
    widens: isNonEmptyList,
  },
  ...platformPaths("readwritePaths").map((path) => ({
    path,
    reason: "adds paths sandboxed commands may read and modify on that OS",
    widens: isNonEmptyList,
  })),
  ...platformPaths("readonlyPaths").map((path) => ({
    path,
    reason: "adds paths sandboxed commands may read on that OS",
    widens: isNonEmptyList,
  })),
  ...platformPaths("enumeratePaths").map((path) => ({
    path,
    reason: "adds directories sandboxed commands may list on that OS",
    widens: isNonEmptyList,
  })),
  {
    path: ["userPolicy", "seatbelt", "keychainAccess"],
    reason: "grants sandboxed commands access to the macOS keychain",
    widens: isNotFalse,
  },
  {
    path: ["userPolicy", "seatbelt", "extraMachLookups"],
    reason: "lets sandboxed commands look up extra macOS Mach services",
    widens: isNonEmptyList,
  },
  {
    path: ["userPolicy", "seatbelt", "extraMachRegisters"],
    reason: "lets sandboxed commands register macOS Mach services other processes can reach",
    widens: isNonEmptyList,
  },
  // An absent list means `["packageQuery"]`, so only `[]` opts out.
  {
    path: ["userPolicy", "capabilities"],
    reason:
      "gives sandboxed commands these Windows capabilities, which only an empty list withholds",
    widens: isNonEmptyList,
  },
];

/**
 * Restricting lists an authored leaf replaces whole: replacing one with a list
 * that lacks entries the file had is reported, since a restriction is lost.
 * `allowedHosts` is an allowlist ("empty lists add no restriction"), so it
 * loosens by gaining entries or by emptying out.
 */
const COPILOTCLI_RESTRICTION_LOSING_SANDBOX_PATHS: readonly RestrictionLosingSandboxPath[] = [
  {
    path: ["userPolicy", "network", "allowedHosts"],
    reason:
      "adds to the host allowlist already in the file, or empties it so every host becomes reachable again",
    loosens: ({ before, after }) =>
      after.length === 0 || after.some((entry) => !before.includes(entry)),
  },
  {
    path: ["userPolicy", "network", "blockedHosts"],
    reason: "drops hosts the block list already in the file kept out of reach",
    loosens: ({ before, after }) => before.some((entry) => !after.includes(entry)),
  },
  {
    path: ["userPolicy", "filesystem", "deniedPaths"],
    reason: "drops paths the deny list already in the file kept out of reach",
    loosens: ({ before, after }) => before.some((entry) => !after.includes(entry)),
  },
  ...platformPaths("deniedPaths").map((path): RestrictionLosingSandboxPath => ({
    path,
    reason: "drops paths the deny list already in the file kept out of reach on that OS",
    loosens: ({ before, after }) => before.some((entry) => !after.includes(entry)),
  })),
];

const ENV_VARS_LABEL = "sandbox.credentials.envVars";

type CopilotcliSandboxEnvVars = NonNullable<
  NonNullable<CopilotcliSandbox["credentials"]>["envVars"]
>;

/**
 * Every `VAR -> host, host` pair of a `credentials.envVars` map. Names and
 * hosts are JSON-quoted so control characters cannot forge log lines.
 */
function describeEnvVars(envVars: CopilotcliSandboxEnvVars): string {
  return Object.entries(envVars)
    .map(
      ([name, { injectHosts }]) =>
        `${JSON.stringify(name)} -> ${injectHosts.map((host) => JSON.stringify(host)).join(", ")}`,
    )
    .join("; ");
}

/**
 * A separate, stronger warning for `injectHosts` entries containing `*`: the
 * sandbox may then send the credential to any host the pattern matches.
 */
function warnOnWildcardInjectHosts({
  envVars,
  relativeFilePath,
  logger,
}: {
  envVars: CopilotcliSandboxEnvVars | undefined;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  if (envVars === undefined) {
    return;
  }
  const wildcards = Object.entries(envVars).flatMap(([name, { injectHosts }]) =>
    injectHosts
      .filter((host) => host.includes("*"))
      .map((host) => `${JSON.stringify(name)} -> ${JSON.stringify(host)}`),
  );
  if (wildcards.length === 0) {
    return;
  }
  logger?.warn(
    `${TOOL_LABEL}: '${ENV_VARS_LABEL}' in ${relativeFilePath} lets the sandbox send credentials to any host matching a wildcard: ${wildcards.join("; ")}. Review these patterns, since the credential can reach every matching host.`,
  );
}

/**
 * A copy of `target` with `value` set at `path`, creating (or replacing a
 * non-object) container on the way. Siblings are kept.
 */
function setAtPath(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) {
    return target;
  }
  if (rest.length === 0) {
    return { ...target, [head]: value };
  }
  const child = target[head];
  return { ...target, [head]: setAtPath(isPlainObject(child) ? child : {}, rest, value) };
}

/**
 * The file's `sandbox` block with every authored leaf merged in. Leaves the
 * override does not state keep the file's value, so authoring only
 * `userPolicy.filesystem.deniedPaths` never disturbs an `enabled` the user set
 * through `/sandbox`, and unmodeled keys (`allowTempStorage`, ...) stay.
 *
 * `proxy` merges field-wise while its `url` is unchanged, so the `username` /
 * `password` the file holds (a literal password is never imported) survive.
 * When the authored `url` differs, only the authored fields are written: the
 * stored credentials belong to the old proxy and must not be sent to a new
 * host. `droppedProxyCredentials` lists the fields left behind then.
 */
function mergeSandbox({
  existing,
  authored,
}: {
  existing: Record<string, unknown>;
  authored: CopilotcliSandbox;
}): { merged: Record<string, unknown>; droppedProxyCredentials: string[] } {
  let merged = existing;
  const droppedProxyCredentials: string[] = [];
  for (const { path } of SANDBOX_LEAVES) {
    const value = readSandboxPath({ sandbox: authored, path });
    if (value === undefined || value === UNREADABLE_SANDBOX_PATH) {
      continue;
    }
    if (path.at(-1) === PROXY_KEY && isPlainObject(value)) {
      const existingProxy = readSandboxPath({ sandbox: existing, path });
      if (isPlainObject(existingProxy) && existingProxy.url === value.url) {
        merged = setAtPath(merged, path, { ...existingProxy, ...value });
        continue;
      }
      if (isPlainObject(existingProxy)) {
        for (const field of PROXY_CREDENTIAL_FIELDS) {
          if (existingProxy[field] !== undefined && value[field] === undefined) {
            droppedProxyCredentials.push(field);
          }
        }
      }
    }
    merged = setAtPath(merged, path, value);
  }
  return { merged, droppedProxyCredentials };
}

/**
 * The authored `sandbox` keys that are neither a leaf in {@link SANDBOX_LEAVES}
 * nor a container on the way to one, as paths under `sandbox`.
 */
function findUnknownSandboxPaths(
  value: Record<string, unknown>,
  parent: readonly string[] = [],
): string[][] {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = [...parent, key];
    const known = SANDBOX_LEAVES.filter((leaf) =>
      path.every((segment, index) => leaf.path[index] === segment),
    );
    if (known.length === 0) return [path];
    const isLeaf = known.some((leaf) => leaf.path.length === path.length);
    return isLeaf || !isPlainObject(child) ? [] : findUnknownSandboxPaths(child, path);
  });
}

/** `sandbox` keys only an administrator can set, and where Copilot CLI reads them. */
const ADMINISTRATOR_ONLY_SANDBOX_KEYS: Readonly<Record<string, string>> = {
  failIfUnavailable: "enterprise managed settings",
  learningMode: "native MDM settings (Windows)",
};

/**
 * Why a `copilotcli.sandbox` with a key Rulesync does not know cannot be
 * generated, or `undefined` when every key is known. Whether the key is new or
 * misspelled, it may have been meant as a restriction. Writing the rest without
 * it would leave the sandbox looser than authored, so the target fails.
 */
function describeUnknownSandboxKeys(
  sandbox: Record<string, unknown> | undefined,
): string | undefined {
  if (sandbox === undefined) return undefined;
  const administratorOnly: string[] = [];
  const unknown: string[] = [];
  for (const path of findUnknownSandboxPaths(sandbox)) {
    const label = JSON.stringify(["copilotcli", SANDBOX_KEY, ...path].join("."));
    const [key = ""] = path;
    if (path.length === 1 && Object.hasOwn(ADMINISTRATOR_ONLY_SANDBOX_KEYS, key)) {
      administratorOnly.push(
        `${label} is administrator-only: Copilot CLI reads it from ${ADMINISTRATOR_ONLY_SANDBOX_KEYS[key]}, so remove it.`,
      );
    } else {
      unknown.push(label);
    }
  }
  const messages = [
    ...administratorOnly,
    ...(unknown.length > 0
      ? [
          `This Rulesync version does not know ${unknown.join(", ")}. Fix the spelling, or remove the key here and set it in ~/.copilot/settings.json by hand, where Rulesync keeps it.`,
        ]
      : []),
  ];
  return messages.length > 0 ? messages.join(" ") : undefined;
}

/**
 * Whether an authored leaf leaves the file's value as it is, so a loosening
 * value the file already held (e.g. after an import) is not announced again.
 * A proxy counts as unchanged while its `url` is: the merge then keeps the
 * file's credentials, and the url is what decides where traffic goes.
 */
function isUnchangedSandboxLeaf({
  existing,
  path,
  value,
}: {
  existing: Record<string, unknown>;
  path: readonly string[];
  value: unknown;
}): boolean {
  const before = readSandboxPath({ sandbox: existing, path });
  if (path.at(-1) === PROXY_KEY) {
    return isPlainObject(before) && isPlainObject(value) && before.url === value.url;
  }
  return isDeepStrictEqual(before, value);
}

/**
 * Every managed `sandbox` leaf the file holds in a shape the CLI documents,
 * lifted into a `copilotcli.sandbox` object. A literal proxy `password` is
 * never imported (see {@link withoutLiteralProxyPassword}).
 */
/**
 * A proxy leaf without a literal `password`: that is a secret, and
 * `.rulesync/` is usually committed. An environment variable reference is kept.
 * Generate merges the proxy field-wise, so the file's password survives.
 */
function withoutLiteralProxyPassword({
  path,
  leaf,
}: {
  path: readonly string[];
  leaf: unknown;
}): unknown {
  if (path.at(-1) !== PROXY_KEY || !isPlainObject(leaf) || leaf.password === undefined) {
    return leaf;
  }
  if (
    typeof leaf.password === "string" &&
    COPILOTCLI_ENV_VAR_REFERENCE_PATTERN.test(leaf.password)
  ) {
    return leaf;
  }
  const { password: _password, ...rest } = leaf;
  return rest;
}

/** The first part of `path` whose value in `sandbox` is not an object, as a path. */
function findBlockingContainer({
  sandbox,
  path,
}: {
  sandbox: Record<string, unknown>;
  path: readonly string[];
}): readonly string[] {
  const length = path.findIndex((_segment, index) => {
    const value = readSandboxPath({ sandbox, path: path.slice(0, index + 1) });
    return value !== undefined && !isPlainObject(value);
  });
  return path.slice(0, length + 1);
}

/**
 * Warn about the `sandbox` settings in the file an import leaves out: a key
 * Rulesync does not know, or a known key whose value does not have the shape
 * the CLI documents. Either may be a restriction. Values are not printed.
 */
function warnOnSandboxNotImported({
  settings,
  relativeFilePath,
  logger,
}: {
  settings: Record<string, unknown>;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  const sandbox = settings[SANDBOX_KEY];
  if (sandbox === undefined) return;
  const skipped = new Set<string>();
  if (isPlainObject(sandbox)) {
    for (const path of findUnknownSandboxPaths(sandbox)) {
      const [key = ""] = path;
      if (path.length === 1 && Object.hasOwn(ADMINISTRATOR_ONLY_SANDBOX_KEYS, key)) continue;
      skipped.add([SANDBOX_KEY, ...path].join("."));
    }
    for (const { path, schema } of SANDBOX_LEAVES) {
      const leaf = readSandboxPath({ sandbox, path });
      if (leaf === undefined) continue;
      if (leaf === UNREADABLE_SANDBOX_PATH) {
        skipped.add([SANDBOX_KEY, ...findBlockingContainer({ sandbox, path })].join("."));
      } else if (!v.safeParse(schema, withoutLiteralProxyPassword({ path, leaf })).success) {
        skipped.add([SANDBOX_KEY, ...path].join("."));
      }
    }
  } else {
    skipped.add(SANDBOX_KEY);
  }
  if (skipped.size === 0) return;
  logger?.warn(
    `Copilot CLI permissions: not importing ${[...skipped].map((label) => quoteValueForWarning(label)).join(", ")} from ${relativeFilePath}: Rulesync does not know the key, or its value does not have the shape ${TOOL_LABEL} documents. It may be a restriction. Generating keeps an unknown key in that file, but the imported permissions do not hold it for another machine.`,
  );
}

function readSandboxFromSettings(value: unknown): CopilotcliSandbox | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  let sandbox: Record<string, unknown> = {};
  for (const { path, schema } of SANDBOX_LEAVES) {
    const leaf = readSandboxPath({ sandbox: value, path });
    if (leaf === undefined || leaf === UNREADABLE_SANDBOX_PATH) {
      continue;
    }
    const parsed = v.safeParse(schema, withoutLiteralProxyPassword({ path, leaf }));
    if (!parsed.success) {
      continue;
    }
    sandbox = setAtPath(sandbox, path, parsed.data);
  }
  return Object.keys(sandbox).length > 0 ? sandbox : undefined;
}

/**
 * Keys of the loose `copilotcli` override that rulesync does not understand are
 * kept by the schema (so a config written for a newer rulesync still loads)
 * but would otherwise vanish without a word.
 */
function warnOnUnknownOverrideKeys({
  override,
  logger,
}: {
  override: Record<string, unknown>;
  logger?: Logger;
}): void {
  const known: readonly string[] = COPILOTCLI_PERMISSIONS_OVERRIDE_KEYS;
  const unknown = Object.keys(override).filter((key) => !known.includes(key));
  if (unknown.length === 0) {
    return;
  }
  logger?.warn(
    `Copilot CLI permissions: ignoring unknown "copilotcli" override key(s) ${unknown.map((key) => JSON.stringify(key)).join(", ")}; supported keys are ${known.map((key) => JSON.stringify(key)).join(", ")}.`,
  );
}

function toStringListOrUndefined(value: unknown): string[] | undefined {
  const parsed = v.safeParse(StringListSchema, value);
  return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

/** The given categories of a permission block, those it states. */
function pickOwnCategories(
  permission: PermissionsConfig["permission"],
  categories: readonly string[],
): PermissionsConfig["permission"] {
  const picked: PermissionsConfig["permission"] = {};
  for (const category of categories) {
    const rules = Object.hasOwn(permission, category) ? permission[category] : undefined;
    if (rules !== undefined) {
      picked[category] = rules;
    }
  }
  return picked;
}

function toUrlList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Split one canonical category's rules into the two URL lists. `ask` entries
 * are omitted: the CLI prompts for any URL that is in neither list, which is
 * exactly what `ask` means.
 */
function splitUrlRules(rules: Record<string, PermissionAction>): {
  allowedUrls: string[];
  deniedUrls: string[];
} {
  const allowedUrls: string[] = [];
  const deniedUrls: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    if (action === "allow") {
      allowedUrls.push(pattern);
    } else if (action === "deny") {
      deniedUrls.push(pattern);
    }
  }
  return { allowedUrls, deniedUrls };
}

/**
 * The `defaultPermissionMode` patch for an authored
 * `copilotcli.defaultPermissionMode`. Global scope only: the repository
 * settings file does not accept it.
 */
function buildDefaultPermissionModePatch({
  defaultPermissionMode,
  global,
  relativeFilePath,
  logger,
}: {
  defaultPermissionMode: CopilotcliDefaultPermissionMode | undefined;
  global: boolean;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  if (defaultPermissionMode === undefined) {
    return {};
  }
  if (!global) {
    logger?.warn(
      `Copilot CLI permissions: skipping "copilotcli.${DEFAULT_PERMISSION_MODE_KEY}" at project scope — ${relativeFilePath} does not accept "${DEFAULT_PERMISSION_MODE_KEY}" (it is a user setting). Author it in global scope (\`--global\`) instead.`,
    );
    return {};
  }
  if (defaultPermissionMode === "allow-all") {
    logger?.warn(
      `Copilot CLI permissions: writing "${DEFAULT_PERMISSION_MODE_KEY}": "allow-all" to ${relativeFilePath} — new interactive sessions will start with every tool, path and URL approved without prompting (equivalent to \`--allow-all\`). Deny rules and enterprise policy still apply.`,
    );
  }
  return { [DEFAULT_PERMISSION_MODE_KEY]: defaultPermissionMode };
}

/**
 * The `sandbox` patch for an authored `copilotcli.sandbox`, with its
 * trust-affecting values named in one warning. Global scope only: the
 * repository settings file does not accept `sandbox`.
 */
function buildSandboxPatch({
  sandbox,
  global,
  existingSettings,
  relativeFilePath,
  logger,
}: {
  sandbox: CopilotcliSandbox | undefined;
  global: boolean;
  existingSettings: () => Record<string, unknown>;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  if (sandbox === undefined) {
    return {};
  }
  if (!global) {
    if (Object.keys(sandbox).length > 0) {
      logger?.warn(
        `Copilot CLI permissions: skipping "copilotcli.${SANDBOX_KEY}" at project scope — ${relativeFilePath} does not accept "${SANDBOX_KEY}" (sandbox settings are user-level and not repository-overridable). Author it in global scope (\`--global\`) instead.`,
      );
    }
    return {};
  }
  const existingSandboxValue = existingSettings()[SANDBOX_KEY];
  const existingSandbox = isPlainObject(existingSandboxValue) ? existingSandboxValue : {};
  const { merged: mergedSandbox, droppedProxyCredentials } = mergeSandbox({
    existing: existingSandbox,
    authored: sandbox,
  });
  if (droppedProxyCredentials.length > 0) {
    logger?.warn(
      `Copilot CLI permissions: the authored "sandbox.userPolicy.network.proxy.url" differs from the one in ${relativeFilePath}, so the proxy ${droppedProxyCredentials.join(" and ")} stored there ${droppedProxyCredentials.length === 1 ? "was" : "were"} not carried over to the new proxy. Re-enter ${droppedProxyCredentials.length === 1 ? "it" : "them"} through \`/sandbox\`, or author them in "copilotcli.sandbox" (the password as a \${VAR} reference).`,
    );
  }
  const envVars = sandbox.credentials?.envVars;
  warnOnTrustAffectingEntries({
    toolLabel: TOOL_LABEL,
    noun: "sandbox change",
    entries: [
      ...(existingSandboxValue !== undefined && !isPlainObject(existingSandboxValue)
        ? [
            {
              label: SANDBOX_KEY,
              reason: `replaces a value already in the file that is not the object ${TOOL_LABEL} documents, so what it restricted cannot be read`,
            },
          ]
        : []),
      // The authored block, not the merged one: a loosening value the file
      // already held is the user's own.
      ...collectTrustAffectingSandboxPaths({
        sandbox,
        paths: COPILOTCLI_TRUST_AFFECTING_SANDBOX_PATHS.map((entry) => ({
          ...entry,
          widens: (value: unknown) =>
            entry.widens(value) &&
            !isUnchangedSandboxLeaf({ existing: existingSandbox, path: entry.path, value }),
        })),
      }).map((entry) =>
        entry.label === ENV_VARS_LABEL && envVars !== undefined
          ? { ...entry, reason: `${entry.reason}: ${describeEnvVars(envVars)}` }
          : entry,
      ),
      ...collectRestrictionLosingSandboxEntries({
        existing: existingSandbox,
        merged: mergedSandbox,
        paths: COPILOTCLI_RESTRICTION_LOSING_SANDBOX_PATHS,
        toolLabel: TOOL_LABEL,
      }),
    ],
    relativeFilePath,
    logger,
  });
  warnOnWildcardInjectHosts({ envVars, relativeFilePath, logger });
  return { [SANDBOX_KEY]: mergedSandbox };
}

/**
 * The `subagents` patch for an authored `copilotcli.disabledSubagents`: the
 * file's own `subagents` object with only the owned list replaced (or removed
 * when the authored list is empty). Global scope only.
 */
function buildDisabledSubagentsPatch({
  disabledSubagents,
  global,
  existingSettings,
  relativeFilePath,
  logger,
}: {
  disabledSubagents: string[] | undefined;
  global: boolean;
  existingSettings: () => Record<string, unknown>;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  if (disabledSubagents === undefined) {
    return {};
  }
  if (!global) {
    if (disabledSubagents.length > 0) {
      logger?.warn(
        `Copilot CLI permissions: skipping "copilotcli.${DISABLED_SUBAGENTS_KEY}" at project scope — ${relativeFilePath} does not accept "${SUBAGENTS_KEY}.${DISABLED_SUBAGENTS_KEY}" (it is a user setting). Author it in global scope (\`--global\`) instead.`,
      );
    }
    return {};
  }
  const existingSubagents = existingSettings()[SUBAGENTS_KEY];
  const subagents: Record<string, unknown> = isPlainObject(existingSubagents)
    ? { ...existingSubagents }
    : {};
  if (disabledSubagents.length > 0) {
    subagents[DISABLED_SUBAGENTS_KEY] = disabledSubagents;
    return { [SUBAGENTS_KEY]: subagents };
  }
  if (!isPlainObject(existingSubagents)) {
    return {};
  }
  // Retract only the owned list; sibling `subagents.*` keys stay.
  delete subagents[DISABLED_SUBAGENTS_KEY];
  return { [SUBAGENTS_KEY]: Object.keys(subagents).length > 0 ? subagents : undefined };
}

/**
 * Permissions generator for the GitHub Copilot CLI.
 *
 * The CLI keeps two persistent settings files: the user-scope
 * `~/.copilot/settings.json` and the repository-scope
 * `.github/copilot/settings.json` (shipped in v1.0.60). Both are shared,
 * hand-edited files carrying unrelated keys (`model`, `effortLevel`, `hooks`,
 * `sandbox.*`, ...), so writes go through the shared-config gateway, only the
 * URL keys are owned, and the file is never deleted.
 *
 * The canonical `webfetch` category maps onto the CLI's two URL lists:
 * `allow` → `allowedUrls`, `deny` → `deniedUrls`, `ask` → the pattern is
 * omitted so the CLI falls through to its approval prompt.
 *
 * Scope asymmetry: the repository-scope key table documents `deniedUrls`
 * (union — a repository may add entries, never remove them) but NOT
 * `allowedUrls`, so an allow rule is only enforceable at user scope. At project
 * scope allow rules are therefore dropped with a warning rather than written to
 * a key the CLI ignores. (v1.0.79 additionally warns on startup about unknown
 * top-level keys in the user `settings.json`, so only documented keys are ever
 * emitted there either.)
 *
 * The `copilotcli.defaultPermissionMode` override (`manual` | `assisted` |
 * `allow-all`) writes the user-scope `defaultPermissionMode` key in global mode
 * only; in project mode it is skipped with a warning, since the repository
 * settings file does not accept it. It is patched only when authored, so a mode
 * the user picked through `/settings` otherwise survives. Writing `allow-all`
 * warns, because it makes new sessions skip every approval prompt.
 *
 * The `copilotcli.sandbox` override writes the user-scope `sandbox` block in
 * global mode only (sandbox settings are not repository-overridable, so project
 * mode skips it with a warning). Only authored leaves are merged into the
 * file's existing block, and values that loosen the sandbox are named in one
 * warning. `copilotcli.disabledSkills` writes `disabledSkills` at both scopes,
 * and `copilotcli.disabledSubagents` writes the user-scope
 * `subagents.disabledSubagents` (skipped with a warning in project mode). Each
 * is patched only when authored. Unknown override keys are reported as ignored.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 * @see https://github.com/github/copilot-cli/blob/main/changelog.md
 */
export class CopilotcliPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return global
      ? { relativeDirPath: COPILOT_DIR, relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME }
      : {
          relativeDirPath: COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
          relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME,
        };
  }

  static describeSourceError({ config }: { config: PermissionsConfig }): string | undefined {
    return describeUnknownSandboxKeys(config.copilotcli?.sandbox);
  }

  /**
   * An import rebuilds the `copilotcli` block from the settings file, which
   * cannot hold a key generate refuses. Dropping that key here would hide the
   * error, so the import fails until it is fixed.
   */
  override getOverrideValuesNotRead({
    existingBlock,
  }: {
    existingBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    const { sandbox } = existingBlock;
    const problem = describeUnknownSandboxKeys(isPlainObject(sandbox) ? sandbox : undefined);
    if (problem !== undefined) {
      throw new Error(`Cannot merge the imported Copilot CLI permissions. ${problem}`);
    }
    return {};
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolPermissionsFromFileParams): Promise<CopilotcliPermissions> {
    const paths = CopilotcliPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "{}";
    const permissions = new CopilotcliPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
    // `sandbox` is a user setting, so a project-scope block is never read.
    if (global) {
      warnOnSandboxNotImported({
        settings: permissions.parseSettings(),
        relativeFilePath: join(paths.relativeDirPath, paths.relativeFilePath),
        logger,
      });
    }
    return permissions;
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<CopilotcliPermissions> {
    const paths = CopilotcliPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";

    const config = rulesyncPermissions.getJson();
    // The CLI prompts for a URL in neither list, which is how an `ask` is
    // honored — so an allow covering an ask, or covering a deny/ask under the
    // all-tools `*` category, is withheld rather than auto-approving it.
    const rules = withholdAllowsShadowedByAsks({
      permission: honorAllToolsRestrictions({
        permission: pickOwnCategories(config.permission, [
          ALL_TOOLS_PERMISSION_CATEGORY,
          WEBFETCH_CATEGORY,
        ]),
        toolLabel: "Copilot CLI",
        logger,
      }),
      toolLabel: "Copilot CLI",
      logger,
    })[WEBFETCH_CATEGORY];

    // A canonical config that does not state `webfetch` at all leaves both keys
    // exactly as the user left them. A stated category that yields no entries
    // still retracts its key, since rulesync owns it.
    const patch: Record<string, unknown> = {};
    if (rules !== undefined) {
      const { allowedUrls, deniedUrls } = splitUrlRules(rules);
      patch[DENIED_URLS_KEY] = deniedUrls.length > 0 ? deniedUrls : undefined;
      if (global) {
        patch[ALLOWED_URLS_KEY] = allowedUrls.length > 0 ? allowedUrls : undefined;
      } else if (allowedUrls.length > 0) {
        logger?.warn(
          `Copilot CLI permissions: dropping ${allowedUrls.length} "webfetch" allow rule(s) at project scope — ${join(paths.relativeDirPath, paths.relativeFilePath)} does not accept "${ALLOWED_URLS_KEY}" (repository settings may only add denials). Author allow rules in global scope (\`--global\`) instead.`,
        );
      }
    }

    const relativeFilePath = join(paths.relativeDirPath, paths.relativeFilePath);
    Object.assign(
      patch,
      buildDefaultPermissionModePatch({
        defaultPermissionMode: config.copilotcli?.defaultPermissionMode,
        global,
        relativeFilePath,
        logger,
      }),
    );
    const override = config.copilotcli;
    if (override !== undefined) {
      warnOnUnknownOverrideKeys({ override, logger });
    }
    let existingSettingsCache: Record<string, unknown> | undefined;
    const existingSettings = (): Record<string, unknown> => {
      existingSettingsCache ??= parseSharedConfig({
        format: "json",
        fileContent: existingContent,
        filePath,
        invalidRootPolicy: "error",
      });
      return existingSettingsCache;
    };

    Object.assign(
      patch,
      buildSandboxPatch({
        sandbox: override?.sandbox,
        global,
        existingSettings,
        relativeFilePath,
        logger,
      }),
    );

    // Patched only when authored, so a list maintained by hand otherwise
    // survives; an authored empty list retracts the key.
    const disabledSkills = override?.disabledSkills;
    if (disabledSkills !== undefined) {
      patch[DISABLED_SKILLS_KEY] = disabledSkills.length > 0 ? disabledSkills : undefined;
    }

    Object.assign(
      patch,
      buildDisabledSubagentsPatch({
        disabledSubagents: override?.disabledSubagents,
        global,
        existingSettings,
        relativeFilePath,
        logger,
      }),
    );

    return new CopilotcliPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        patch,
        filePath,
      }),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    const settings = this.parseSettings();

    const rules: Record<string, PermissionAction> = {};
    for (const pattern of toUrlList(settings[DENIED_URLS_KEY])) {
      rules[pattern] = "deny";
    }
    // A project-scope `allowedUrls` is not read by the CLI, so importing it
    // would turn a dead entry into an enforced allow rule elsewhere.
    if (this.global) {
      for (const pattern of toUrlList(settings[ALLOWED_URLS_KEY])) {
        // A pattern in both lists is a deny upstream (repository denials are
        // union-merged over the user allow list), so deny wins here too.
        if (!Object.hasOwn(rules, pattern)) {
          rules[pattern] = "allow";
        }
      }
    }

    const permission = Object.keys(rules).length > 0 ? { [WEBFETCH_CATEGORY]: rules } : {};
    // Only a user-scope mode the CLI honors is carried into the override; a
    // project-scope value is not read upstream.
    const defaultPermissionMode = this.global ? settings[DEFAULT_PERMISSION_MODE_KEY] : undefined;
    const override: Record<string, unknown> = {};
    if (isCopilotcliDefaultPermissionMode(defaultPermissionMode)) {
      override.defaultPermissionMode = defaultPermissionMode;
    }
    // `sandbox` and `subagents.disabledSubagents` are user settings; a
    // project-scope value is not read upstream, so it is not imported.
    const sandbox = this.global ? readSandboxFromSettings(settings[SANDBOX_KEY]) : undefined;
    if (sandbox !== undefined) {
      override.sandbox = sandbox;
    }
    const disabledSkills = toStringListOrUndefined(settings[DISABLED_SKILLS_KEY]);
    if (disabledSkills !== undefined) {
      override.disabledSkills = disabledSkills;
    }
    const subagents = this.global ? settings[SUBAGENTS_KEY] : undefined;
    const disabledSubagents = isPlainObject(subagents)
      ? toStringListOrUndefined(subagents[DISABLED_SUBAGENTS_KEY])
      : undefined;
    if (disabledSubagents !== undefined) {
      override.disabledSubagents = disabledSubagents;
    }
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(
        {
          permission,
          ...(Object.keys(override).length > 0 && { copilotcli: override }),
        },
        null,
        2,
      ),
    });
  }

  private parseSettings(): Record<string, unknown> {
    const relativePath = join(this.getRelativeDirPath(), this.getRelativeFilePath());
    try {
      // Fail-closed on a syntax error / non-mapping root, matching the write
      // path's shared-config declaration, so a broken file is surfaced rather
      // than partially imported.
      return parseSharedConfig({
        format: "json",
        fileContent: this.getFileContent() || "{}",
        filePath: relativePath,
        invalidRootPolicy: "error",
      });
    } catch (error) {
      throw new Error(
        `Failed to parse Copilot CLI settings in ${relativePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
  }
}
