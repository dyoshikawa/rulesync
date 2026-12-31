import { join } from "node:path";

import { QWENCODE_DIR, QWENCODE_SETTINGS_FILE_NAME } from "../../constants/qwencode-paths.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type {
  PermissionAction,
  PermissionsConfig,
  QwencodePermissionsOverride,
} from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { fallbackLogger, type Logger, warnWithFallback } from "../../utils/logger.js";
import { getOrCreateOwn, invertRecord, lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { skipsReservedPermissionName } from "./reserved-permission-name.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  honorAllToolsRestrictions,
  RESTATED_ABSENT_CATEGORIES,
  restatesAsCategoryRule,
} from "./shadowed-allows.js";
import { buildToolPatternEntry } from "./tool-pattern-entry.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * Qwen Code uses a settings.json file in `.qwen/` (project) or `~/.qwen/` (global).
 * The shape mirrors Claude Code's `permissions.allow/ask/deny` arrays with
 * entries like `Bash(<pattern>)`, `Read(<pattern>)`, etc.
 */

const QwenSettingsPermissionsSchema = v.looseObject({
  allow: v.optional(v.array(v.string())),
  ask: v.optional(v.array(v.string())),
  deny: v.optional(v.array(v.string())),
});

const QwenSettingsSchema = v.looseObject({
  permissions: v.optional(QwenSettingsPermissionsSchema),
});

type QwenSettings = v.InferOutput<typeof QwenSettingsSchema>;

// Shared fallback logger used by the importing direction (toRulesyncPermissions), where the
// instance method has no `logger` parameter. The exporting direction (fromRulesyncPermissions)
// forwards the caller-supplied logger explicitly. Unlike a private ConsoleLogger instance,
// `fallbackLogger` is configured from CLI flags and the resolved config, so `silent` is honored.
const moduleLogger: Logger = fallbackLogger;

/**
 * Mapping from rulesync canonical tool category names (lowercase) to Qwen Code tool names (PascalCase).
 * Unknown names pass through as-is (e.g., mcp__server__tool).
 */
const CANONICAL_TO_QWEN_TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Write",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  grep: "Grep",
  glob: "Glob",
  agent: "Agent",
};

const QWEN_TO_CANONICAL_TOOL_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_QWEN_TOOL_NAMES,
);

function toQwenToolName(canonical: string): string {
  return lookupOwn({ record: CANONICAL_TO_QWEN_TOOL_NAMES, key: canonical }) ?? canonical;
}

function toCanonicalToolName(qwenName: string): string {
  return lookupOwn({ record: QWEN_TO_CANONICAL_TOOL_NAMES, key: qwenName }) ?? qwenName;
}

type ParsedQwenEntry =
  | { ok: true; toolName: string; pattern: string }
  | { ok: false; toolName: string; raw: string };

function parseQwenPermissionEntry(
  entry: string,
  options: { logger?: Logger } = {},
): ParsedQwenEntry {
  const parenIndex = entry.indexOf("(");
  if (parenIndex === -1) {
    return { ok: true, toolName: entry, pattern: "*" };
  }
  const toolName = entry.slice(0, parenIndex);
  // Use `lastIndexOf(')')` so patterns containing nested parentheses (e.g. `Bash(echo (a))`) round-trip
  // without truncating the inner content. If no closing paren is found, the entry is malformed.
  const lastParenIndex = entry.lastIndexOf(")");
  if (lastParenIndex < parenIndex) {
    options.logger?.warn(
      `Qwen permissions: malformed entry '${entry}' is missing a closing parenthesis.`,
    );
    return { ok: false, toolName, raw: entry };
  }
  // The entry MUST end with the last `)` — anything trailing it (e.g. `Bash(...)x`) is malformed.
  if (lastParenIndex !== entry.length - 1) {
    options.logger?.warn(
      `Qwen permissions: malformed entry '${entry}' has trailing characters after the closing parenthesis.`,
    );
    return { ok: false, toolName, raw: entry };
  }
  const pattern = entry.slice(parenIndex + 1, lastParenIndex);
  return { ok: true, toolName, pattern: pattern || "*" };
}

// The `tools`/`security` sub-keys that the `qwencode` override authors and that
// round-trip back into it on import. Kept explicit so unrelated `tools`/
// `security` keys are not pulled into the canonical model on import. The
// deprecated `tools.exclude` is intentionally excluded — Qwen recommends
// expressing those denials via `permissions.deny`, which the shared block owns.
const QWEN_OVERRIDE_TOOLS_KEYS = [
  "approvalMode",
  "autoAccept",
  "sandbox",
  "sandboxImage",
  "disabled",
  // Deferred tool names made visible at startup without tool_search (union
  // merge across scopes) — the counterpart of the `disabled` registry control.
  // Added in Qwen Code v0.19.7. https://github.com/QwenLM/qwen-code/pull/6372
  "visible",
  // Allowlist of eager-by-default built-in tool names whose schemas stay in the
  // initial model request; every other non-exempt one is demoted to deferred.
  // The demoted tools stay registered and callable through `tool_search`, so
  // this shapes the prompt rather than the registry — the opposite direction of
  // `visible`, which pulls a deferred tool back up. Unlike `visible` and
  // `disabled`, it carries no `mergeStrategy` in Qwen Code's settings schema, so
  // it takes the default replace rather than a union across scopes: a
  // workspace list stands in for a user one rather than adding to it. An
  // explicit `[]` defers every non-exempt eager-by-default tool, while omitting
  // the key means no restriction at all — the two are not interchangeable.
  // Added in Qwen Code v0.22.3. https://github.com/QwenLM/qwen-code/pull/10098
  "eager",
  // `{ enabled: boolean }` toggle for the built-in `list_directory` tool, off by
  // default because `glob` covers the same ground. Added in Qwen Code v0.22.0.
  "listDirectory",
  // `{ enabled: boolean }` toggle for the built-in `todo_write` tool and its
  // system-prompt guidance, off by default; `experimental.todoStopGuard` needs
  // it on. Added in Qwen Code v0.23.1.
  // https://github.com/QwenLM/qwen-code/pull/10645
  "todoWrite",
  // Experimental Code Mode: ordinary tools are exposed only through the
  // isolated `exec` JavaScript tool. Boolean, off by default, needs a restart,
  // and is ignored in safe and bare modes. Added in Qwen Code v0.23.4.
  // https://github.com/QwenLM/qwen-code/pull/10607
  // Since v0.24.7 the deferred tools' schemas load on demand through
  // `tool_search`. https://github.com/QwenLM/qwen-code/pull/12898
  "codeModeOnly",
  // Sends Code Mode's `exec` input as raw text on OpenAI Responses models.
  // Boolean, off by default, and effective only with `codeModeOnly: true` and a
  // model using `wireApi: "responses"`. Added in Qwen Code v0.25.0.
  // https://github.com/QwenLM/qwen-code/pull/13150
  "freeform",
  // Enables the Workflow tool and the `/workflows` command. Added in Qwen Code
  // v0.23.0 and honored in user/system settings only — see
  // `QWEN_SCOPED_TOOLS_KEYS`. `QWEN_CODE_ENABLE_WORKFLOWS` and
  // `QWEN_CODE_DISABLE_WORKFLOWS` override it either way (disable wins), and a
  // provisional workspace forces it off whatever the settings say
  // (`Config.isWorkflowsEnabled`), so a value written here is not the last word.
  // https://github.com/QwenLM/qwen-code/pull/9098
  "workflowsEnabled",
  // Restricts the Workflow tool to named workflows (`Workflow({ name, args })`),
  // so every run the model starts can be matched by a `Workflow(name:...)`
  // permission rule. A workspace may only turn it on — see
  // `QWEN_SCOPED_TOOLS_KEYS`. `QWEN_CODE_WORKFLOW_NAME_ONLY=1` turns it on too.
  // Added in Qwen Code v0.24.1. https://github.com/QwenLM/qwen-code/pull/12078
  "workflowNameOnly",
  // The Linux tool-execution sandbox policy, `{ filesystem, network, backend? }`.
  // Honored in user/system settings only (a System value replaces the whole
  // object), and changing it requires a restart. Added in Qwen Code v0.24.4.
  // https://github.com/QwenLM/qwen-code/pull/12267
  "executionSandbox",
  // Experimental LSP code intelligence without the `--experimental-lsp` flag.
  // Boolean, off by default, needs a restart, and honored in user/system
  // settings only — see `QWEN_SCOPED_TOOLS_KEYS`. Added in Qwen Code v0.27.1.
  // https://github.com/QwenLM/qwen-code/pull/14613
  "lspEnabled",
] as const;
// `allowedHttpHookUrls` (URL patterns allowed as `type: "http"` hook targets; an
// empty list means allow-all) and `allowPrivateNetworkHooks` (relaxes the SSRF
// private-IP check) gate the HTTP hooks rulesync emits. Both are authored through
// the override's `security` group, as is `allowedInsecureVoiceBaseUrls` — the
// base URLs a voice provider may be reached at over cleartext HTTP or a private
// address, which also carries the provider API key in its `Authorization` header.
const QWEN_OVERRIDE_SECURITY_KEYS = [
  "folderTrust",
  "allowedHttpHookUrls",
  "allowPrivateNetworkHooks",
  // Added in Qwen Code v0.21.7.
  "allowedInsecureVoiceBaseUrls",
] as const;

// The `skills` sub-keys the `qwencode` override authors: the skill kill-switches
// (precedence `disabled` > `enabled` > `defaultDisabled`, with `disabledLevels`
// skipping whole discovery levels). Each is a list of literal names matched
// case-insensitively and union-merged across settings scopes. `skills.directories`
// is a discovery path rather than a kill-switch, so it stays in `settings.json`
// and is not lifted into the override on import.
// https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/
const QWEN_OVERRIDE_SKILLS_KEYS = [
  // Added in Qwen Code v0.18.0. https://github.com/QwenLM/qwen-code/pull/4533
  "disabled",
  // Added in Qwen Code v0.21.1. https://github.com/QwenLM/qwen-code/pull/7357
  "defaultDisabled",
  "enabled",
  // Added in Qwen Code v0.21.3. https://github.com/QwenLM/qwen-code/pull/8057
  "disabledLevels",
] as const;

// The `general` sub-key the `qwencode` override authors: the output style, a
// built-in (`Concise`, `Proactive`, `Explanatory`, `Learning`), `default`, or
// the name of a custom style in `.qwen/output-styles/`. The rest of `general`
// (editor, vim mode, update checks, ...) is a personal preference rather than
// agent behavior, so it stays in `settings.json` and is not lifted into the
// override on import.
// https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/
// https://qwenlm.github.io/qwen-code-docs/en/users/features/output-styles/
const QWEN_OVERRIDE_GENERAL_KEYS = ["outputStyle"] as const;

/**
 * How upstream Qwen Code treats an override key that a Workspace (project)
 * settings file sets, for the keys where that differs from "the workspace value
 * simply wins".
 *
 * - `workspace-stripped` — named in `WORKSPACE_RESTRICTED_SETTINGS`
 *   (`packages/cli/src/config/settingsUtils.ts`) and removed from workspace
 *   settings before the merge, so a project-scoped value is dead configuration.
 *   That list also names keys in settings groups the `qwencode` override does
 *   not author at all (`goals.modelProposed`, for instance).
 *   `WORKSPACE_TIGHTEN_ONLY_SETTINGS`, where a workspace value may only tighten
 *   the user's, has no rule of its own: its one `tools` entry,
 *   `workflowNameOnly`, is modeled as `global-machine-wide` with notes that say
 *   only a project `true` takes effect.
 * - `workspace-non-overriding` — named in `WORKSPACE_NON_OVERRIDING_SETTINGS`.
 *   A workspace value survives only while no user, system, or system-defaults
 *   scope sets the key: a repository may narrow where its own hooks send data,
 *   but never replace a whitelist the user configured, because an empty list
 *   means allow-all.
 * - `user-scope-trust-check` — read once before the merge runs at all. Qwen Code
 *   makes the initial trust decision from system + user settings only
 *   (`loadSettings`' `initialTrustCheckSettings`), so a project-scoped value
 *   cannot decide whether its own workspace is trusted. It is not stripped,
 *   though: once the workspace is trusted the merged value still drives the
 *   folder-trust feature itself.
 * - `global-machine-wide` — not scope-restricted at all; Qwen Code honors it
 *   wherever it is written. It is listed because writing it into the global file
 *   settles how much the agent may do on its own for every project on the
 *   machine, which is worth naming even though no scope forbids it.
 * - `unmodeled` — the fallback for any other key the override carries. The
 *   `tools`/`security`/`skills`/`general` schemas are `v.looseObject`s so a key Qwen Code adds
 *   works before rulesync knows about it, and some of those keys are as
 *   powerful as the modeled ones (`tools.discoveryCommand`, for instance, is
 *   spawned at startup). Rulesync cannot describe what it does not model, so it
 *   writes the key and names it rather than staying silent.
 */
type QwenScopeRule =
  | "workspace-stripped"
  | "workspace-non-overriding"
  | "user-scope-trust-check"
  | "global-machine-wide"
  | "unmodeled";

/**
 * The scope rule that governs one key. `globalNote` and `projectNote` override
 * the rule's own sentence for a key the rule's wording does not fit — the rules
 * say what a scope does with a key, and only the key knows what it means.
 *
 * `grants` overrides how the key reads a value as a grant. The default is Qwen
 * Code's own reading, plain truthiness, because that is how it reads the
 * booleans: `1` and the string `"false"` turn them on, and so does an empty
 * array. A key whose value is a list Qwen Code matches against reads the empty
 * list as granting nothing instead, and says so here.
 */
type QwenScopedKeyRule = {
  readonly rule: QwenScopeRule;
  readonly globalNote?: string;
  readonly projectNote?: (options: QwenScopeNoteOptions) => string;
  readonly grants?: (value: unknown) => boolean;
};

/** What a note about one written key is given to describe it. */
type QwenScopeNoteOptions = { qualifiedKey: string; quotedValue: string; filePath: string };

/** Every key of a settings group, each with the rule that governs it. */
type QwenScopedKeys<Key extends string> = Readonly<Record<Key, QwenScopedKeyRule>>;

/**
 * What each rule means for the two directions, so a key's behavior is declared
 * once beside its rule rather than spelled out at every branch.
 *
 * `stripInProjectScope` separates the keys a project file cannot use at all from
 * the ones whose project value still does something, just not unconditionally —
 * only the former are dropped. `announceOnlyGrants` marks the rule whose risk is
 * a value that turns something on; for the others the dangerous value is often
 * the falsy one (an empty allow-all list, folder trust switched off, a sandbox
 * turned off), so every change is announced instead. `announceOnImport` marks
 * the keys whose meaning depends on the scope they are written in — importing
 * one and regenerating globally turns a value a workspace could not decide for
 * itself into one Qwen Code enforces everywhere. `global-machine-wide` keys are
 * honored identically in either scope, so import neither promotes nor weakens
 * them and the announcement on the generate side is the control point.
 * `projectNote` is `null` for a rule that has nothing to say about the project
 * scope. A `globalNote` here is the rule's default; a key whose meaning the
 * default does not describe carries its own.
 */
const QWEN_SCOPE_RULES: Record<
  QwenScopeRule,
  {
    stripInProjectScope: boolean;
    announceOnlyGrants: boolean;
    announceOnImport: boolean;
    projectNote: ((options: QwenScopeNoteOptions) => string) | null;
    globalNote: string;
  }
> = {
  "workspace-stripped": {
    stripInProjectScope: true,
    announceOnlyGrants: true,
    announceOnImport: true,
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} is only honored in user/system settings, so it is skipped for the project-scoped ${filePath} (a value already in that file is left as it is). Check it if the override arrived with a repository you cloned, and author it in the global scope only if that is a value you want every project on this machine to run under.`,
    globalNote:
      "Qwen Code ignores this key in workspace settings so a repository cannot grant it per project; in the global scope it applies to every project on this machine.",
  },
  "workspace-non-overriding": {
    stripInProjectScope: false,
    announceOnlyGrants: false,
    announceOnImport: true,
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, but Qwen Code honors a workspace value for it only while no user, system, or system-defaults scope sets the key — a repository cannot replace the list a user configured in a higher scope. It does replace one written by hand in this same file, and an empty list is Qwen Code's allow-all, so check what it now says. Author it in the global scope if it has to apply unconditionally.`,
    globalNote:
      "A global value outranks every repository's own list for this key, and an empty list means allow-all, so this decides where HTTP hooks may send data for every project on this machine.",
  },
  "user-scope-trust-check": {
    stripInProjectScope: false,
    announceOnlyGrants: false,
    announceOnImport: true,
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, but Qwen Code makes the initial trust decision from user and system settings alone, before a workspace file is merged, so a project value cannot decide whether this workspace is trusted (it still drives folder trust once the workspace is trusted). Check it if the override arrived with a repository you cloned, and author it in the global scope only if that is a value you want every project on this machine to run under.`,
    globalNote:
      "Qwen Code reads this key from the global scope when it decides whether a workspace is trusted, so this changes which projects on this machine it trusts.",
  },
  "global-machine-wide": {
    stripInProjectScope: false,
    announceOnlyGrants: false,
    announceOnImport: false,
    // Qwen Code honors these in a workspace file too, so the project write is
    // real rather than dead configuration — and the `.rulesync/permissions.jsonc`
    // that carried it may have arrived with a cloned repository just as easily as
    // the one a global write comes from.
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}. Qwen Code honors this key in a workspace file, so it takes effect while you work in this repository. Check it if the override arrived with a repository you cloned.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope it settles how much the agent may do unattended — how far approvals are skipped, and whether tool calls are contained at all — for every project on this machine.",
  },
  unmodeled: {
    stripInProjectScope: false,
    announceOnlyGrants: false,
    announceOnImport: false,
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}. This is not a key rulesync models, so it cannot say what Qwen Code does with it — and some settings in these groups are potent (\`tools.discoveryCommand\` and \`tools.callCommand\` are spawned as commands when Qwen Code starts). Check it if the override arrived with a repository you cloned.`,
    globalNote:
      "This is not a key rulesync models, so it cannot say what Qwen Code does with it — and some settings in these groups are potent (`tools.discoveryCommand` and `tools.callCommand` are spawned as commands when Qwen Code starts). Check what it now says for every project on this machine.",
  },
};

// Which keys each rule covers, transcribed from Qwen Code's own
// `WORKSPACE_RESTRICTED_SETTINGS`, `WORKSPACE_NON_OVERRIDING_SETTINGS` and
// `WORKSPACE_TIGHTEN_ONLY_SETTINGS` in
// `packages/cli/src/config/settingsUtils.ts`, verified against v0.25.1. Upstream
// may add entries; an addition rulesync has not picked up means it writes a key
// Qwen Code now ignores, so re-check these lists when supporting a new version.
const QWEN_SCOPED_TOOLS_KEYS = {
  workflowsEnabled: { rule: "workspace-stripped" },
  executionSandbox: {
    rule: "workspace-stripped",
    // A containment policy rather than a grant, so every global change is worth
    // announcing, falsy values included: Qwen Code treats only an absent key as
    // "no policy" and rejects `null` or a malformed object as invalid config.
    grants: () => true,
    globalNote:
      "Qwen Code ignores this key in workspace settings so a repository cannot choose its own sandbox; in the global scope it sets the filesystem and network policy every tool command runs under for every project on this machine (a System value still replaces it, and Qwen Code needs a restart to pick it up).",
  },
  // On `WORKSPACE_RESTRICTED_SETTINGS` since Qwen Code v0.27.1 (verified
  // against v0.28.0).
  lspEnabled: {
    rule: "workspace-stripped",
    // Qwen Code turns LSP on only for a literal `true` (`isLspOptedIn` in
    // `packages/cli/src/config/lsp-opt-in.ts`), unlike the booleans it reads
    // for truth, so only `true` is a grant worth announcing.
    grants: (value) => value === true,
    globalNote:
      "Qwen Code ignores this key in workspace settings so a repository cannot start language servers on its own behalf; in the global scope it turns on LSP code intelligence for every project on this machine, and the servers run with your permissions. A server declared in a workspace `.lsp.json` still needs an explicitly trusted folder, LSP is refused at startup when `tools.executionSandbox` is set, and the `QWEN_CODE_ENABLE_LSP` / `QWEN_CODE_DISABLE_LSP` environment variables override this setting (disable wins).",
  },
  workflowNameOnly: {
    // On `WORKSPACE_TIGHTEN_ONLY_SETTINGS`: a workspace `true` is honored, a
    // workspace value that would loosen a higher scope's `true` is dropped, and
    // a System value overrides both. Honored in either scope otherwise, so it
    // shares the rule with the keys that are not scope-restricted at all.
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}. Qwen Code lets a workspace only turn this key on: \`true\` restricts the model to named workflows in this repository, while any other value cannot lift a restriction set in user or system settings.`,
    globalNote:
      "Qwen Code honors this key in the global scope for every project on this machine, and a repository can only add the restriction, never lift it, so this decides whether the model may run inline or path-based workflow scripts anywhere a workspace does not turn the restriction on itself.",
  },
  // The autonomy and containment controls. Qwen Code accepts them in any scope,
  // but `approvalMode: "yolo"`, `autoAccept`, a disabled `sandbox` or a
  // `sandboxImage` naming someone else's image are exactly the settings a global
  // write should not slip past — the same relaxations the deepagents adapter
  // announces at startup.
  approvalMode: { rule: "global-machine-wide", projectNote: autonomyProjectNote },
  autoAccept: { rule: "global-machine-wide", projectNote: autonomyProjectNote },
  sandbox: { rule: "global-machine-wide", projectNote: autonomyProjectNote },
  sandboxImage: {
    rule: "global-machine-wide",
    // Not about whether tool calls are contained, but about what contains them.
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so a sandboxed run in this repository executes inside the named image — check that it is one you trust to run your code.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope every sandboxed run on this machine executes inside the named image — check that it is one you trust to run your code.",
  },
  disabled: {
    rule: "global-machine-wide",
    // Stronger than `permissions.deny`: a disabled tool is never registered, so
    // the model cannot discover it at all. Qwen Code unions the lists across
    // scopes, but the override replaces the one in this file.
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, replacing the list in that file rather than adding to it, so a name that is gone is a tool the model can call again in this repository unless another scope still disables it.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, and the override replaces the list in this file rather than adding to it, so in the global scope this decides which tools stay out of the registry for every project on this machine — dropping a name hands that tool back to the model unless another scope still disables it.",
  },
  visible: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it decides which deferred tools are visible at startup in this repository.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope this decides which deferred tools are visible at startup for every project on this machine.",
  },
  eager: {
    rule: "global-machine-wide",
    // Both directions are worth naming. Restricting: unlike `disabled`, a name
    // missing from this list is not taken away, only demoted to deferred and
    // still reachable through `tool_search` — except in a session where
    // `tool_search` is not registered, where the demotion is final. Widening: the
    // list replaces rather than unions across scopes, so an override can hand
    // back the schemas a narrower list had been keeping out of the prompt.
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, replacing the list in that file rather than adding to it, so in this repository every non-exempt eager-by-default tool it does not name is demoted to deferred — still callable, but only after \`tool_search\` loads it, and out of reach for the session if \`tool_search\` is not registered. A name added back is a tool whose schema is in the initial request again.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, and the override replaces the list in this file rather than adding to it, so in the global scope it decides which eager-by-default tools keep their schemas in the initial request for every project on this machine — the ones it does not name are demoted to deferred, reachable only through `tool_search`, and out of reach entirely for a session where `tool_search` is not registered, while a name it adds back is a tool declared up front again.",
  },
  listDirectory: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it decides whether the built-in \`list_directory\` tool is registered in this repository.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope this decides whether the built-in `list_directory` tool is registered for every project on this machine.",
  },
  todoWrite: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it decides whether the built-in \`todo_write\` tool is registered in this repository.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope this decides whether the built-in `todo_write` tool is registered for every project on this machine.",
  },
  // Neither Code Mode key is on any of Qwen Code's `WORKSPACE_*` lists at
  // v0.25.1, so both are honored in either scope.
  codeModeOnly: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it decides whether ordinary tools are reached only through Code Mode's \`exec\` tool in this repository.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope this decides whether ordinary tools are reached only through Code Mode's `exec` tool for every project on this machine.",
  },
  freeform: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it decides whether Code Mode's \`exec\` tool takes raw text input on OpenAI Responses models in this repository.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope this decides whether Code Mode's `exec` tool takes raw text input on OpenAI Responses models for every project on this machine.",
  },
} as const satisfies QwenScopedKeys<(typeof QWEN_OVERRIDE_TOOLS_KEYS)[number]>;
/**
 * The notes for a skills list that hides something. Qwen Code unions the list
 * across scopes, but the override replaces the one in the file it writes, so
 * the consequence worth naming is what dropping an entry hands back.
 */
function skillsHidingListNotes(
  hides: string,
): Pick<QwenScopedKeyRule, "projectNote" | "globalNote"> {
  return {
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, replacing the list in that file rather than adding to it, so it decides which ${hides} in this repository — an entry that is gone is one the model can load again unless another scope still names it.`,
    globalNote: `Qwen Code honors this key wherever it is written and unions it across scopes, but the override replaces the list in this file rather than adding to it, so in the global scope this decides which ${hides} for every project on this machine — an entry that is gone is one the model can load again unless another scope still names it.`,
  };
}

// None of the skill kill-switches is on any of Qwen Code's workspace lists, so
// each is honored in every scope (verified against v0.25.0).
const QWEN_SCOPED_SKILLS_KEYS = {
  disabled: { rule: "global-machine-wide", ...skillsHidingListNotes("skills are hidden") },
  defaultDisabled: {
    rule: "global-machine-wide",
    ...skillsHidingListNotes("skills start disabled until `skills.enabled` opts into them"),
  },
  disabledLevels: {
    rule: "global-machine-wide",
    ...skillsHidingListNotes(
      "skill discovery levels (`project`, `user`, `extension`, `bundled`) are skipped",
    ),
  },
  enabled: {
    // The granting direction: it opts into a skill another scope starts
    // disabled, though it can never beat `skills.disabled` or a skipped level.
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so in this repository it opts the model into the skills it names that \`skills.defaultDisabled\` would otherwise keep off in any scope (it cannot override \`skills.disabled\` or a skipped \`skills.disabledLevels\` level). Check it if the override arrived with a repository you cloned.`,
    globalNote:
      "Qwen Code honors this key wherever it is written and unions it across scopes, so in the global scope it opts the model into the skills it names that `skills.defaultDisabled` would otherwise keep off, for every project on this machine (it cannot override `skills.disabled` or a skipped `skills.disabledLevels` level).",
  },
} as const satisfies QwenScopedKeys<(typeof QWEN_OVERRIDE_SKILLS_KEYS)[number]>;

// `general.outputStyle` is on none of Qwen Code's workspace lists, so it is
// honored in every scope (verified against v0.25.0). A style layers the
// instructions of its style file onto the system prompt, and can drop the
// built-in coding guidance, so a write is worth naming in either scope.
const QWEN_SCOPED_GENERAL_KEYS = {
  outputStyle: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, so it picks the output style for this repository. A custom style adds the instructions in its style file to the system prompt and can drop the built-in coding guidance (\`keep-coding-instructions\`) — a project style file is read only when the workspace is trusted. Check it if the override arrived with a repository you cloned.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, so in the global scope it picks the output style for every project on this machine that does not choose its own. A custom style adds the instructions in its style file to the system prompt and can drop the built-in coding guidance (`keep-coding-instructions`).",
  },
} as const satisfies QwenScopedKeys<(typeof QWEN_OVERRIDE_GENERAL_KEYS)[number]>;
const QWEN_SCOPED_SECURITY_KEYS = {
  allowPrivateNetworkHooks: { rule: "workspace-stripped" },
  // The one key under `announceOnlyGrants` whose empty value grants nothing:
  // Qwen Code matches the URL it is about to call against this list and refuses
  // when nothing matches, so an empty list is fail-closed rather than allow-all.
  allowedInsecureVoiceBaseUrls: { rule: "workspace-stripped", grants: isNonEmptyArray },
  allowedHttpHookUrls: { rule: "workspace-non-overriding" },
  folderTrust: { rule: "user-scope-trust-check" },
} as const satisfies QwenScopedKeys<(typeof QWEN_OVERRIDE_SECURITY_KEYS)[number]>;

// The `tools`, `security`, `skills` and `general` groups the override patches, paired with the keys
// it owns there and the ones whose scope behavior needs a note (an empty list is
// fine for a group that has none). Both directions read it — the generate-side
// scope gate and the import-side extraction and promotion warning — so a key
// cannot be wired into one of them and forgotten in the other. The override's
// third surface, `permissions.autoMode`, is not a settings group of its own and
// is handled separately at each call site.
const QWEN_OVERRIDE_GROUPS = [
  {
    groupName: "tools",
    overrideKeys: QWEN_OVERRIDE_TOOLS_KEYS,
    scopedKeys: QWEN_SCOPED_TOOLS_KEYS,
  },
  {
    groupName: "security",
    overrideKeys: QWEN_OVERRIDE_SECURITY_KEYS,
    scopedKeys: QWEN_SCOPED_SECURITY_KEYS,
  },
  {
    groupName: "skills",
    overrideKeys: QWEN_OVERRIDE_SKILLS_KEYS,
    scopedKeys: QWEN_SCOPED_SKILLS_KEYS,
  },
  {
    groupName: "general",
    overrideKeys: QWEN_OVERRIDE_GENERAL_KEYS,
    scopedKeys: QWEN_SCOPED_GENERAL_KEYS,
  },
] as const;
type QwenOverrideGroupName = (typeof QWEN_OVERRIDE_GROUPS)[number]["groupName"];
/** The settings groups the scope gate names in a warning. */
type QwenSettingsGroupName = QwenOverrideGroupName | "permissions";
// The `permissions` sub-keys the `qwencode` override authors. `autoMode` (the
// Auto Mode classifier config) is a sibling of `allow`/`ask`/`deny` under
// `permissions` with no canonical category, so it round-trips through the
// override rather than the shared allow/ask/deny arrays.
const QWEN_OVERRIDE_PERMISSIONS_KEYS = ["autoMode"] as const;
// `permissions` is not one of the override's settings groups — the shared
// allow/ask/deny arrays live there too — but its one override-managed key goes
// through the same gate, because `autoMode.hints` is natural-language text that
// Qwen Code feeds to the classifier deciding what Auto Mode approves by itself.
const QWEN_SCOPED_PERMISSIONS_KEYS = {
  autoMode: {
    rule: "global-machine-wide",
    projectNote: ({ qualifiedKey, quotedValue, filePath }) =>
      `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}, replacing the whole block rather than merging into it, so it rewrites the instructions Auto Mode's classifier follows in this repository — including any deny hint you had configured.`,
    globalNote:
      "Qwen Code honors this key wherever it is written, and the override replaces the whole block rather than merging into it, so in the global scope this rewrites the instructions Auto Mode's classifier follows — including any deny hint you had configured — for every project on this machine.",
  },
} as const satisfies QwenScopedKeys<(typeof QWEN_OVERRIDE_PERMISSIONS_KEYS)[number]>;

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Pick the override-managed keys out of a settings group into a fresh record. */
function pickQwenOverrideKeys(group: unknown, keys: readonly string[]): Record<string, unknown> {
  const source = asPlainRecord(group);
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

/**
 * Whether a value written for a scoped key actually grants something. Qwen Code
 * reads the boolean ones with a plain truthiness check, so anything truthy turns
 * the capability on — `1` and the string `"false"` included, which is why this is
 * not a `=== true` test. Not all of them are booleans either:
 * `security.allowedInsecureVoiceBaseUrls` is a list of base URLs, and an empty
 * list grants nothing.
 *
 * Only the rules whose `announceOnlyGrants` is set consult this, because "empty"
 * does not mean the same thing for every list: an empty
 * `security.allowedHttpHookUrls` is Qwen Code's allow-all, the widest value there
 * is, so that key is announced whatever it says.
 */
function isNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/**
 * Whether a value turns something on, read the way Qwen Code reads it.
 *
 * Plain truthiness by default, because that is what Qwen Code applies to these
 * settings: `1` and the string `"false"` enable them, and so does an empty array
 * — which is why an empty list cannot be treated as harmless everywhere. A key
 * whose list Qwen Code matches against, rather than tests for truth, carries its
 * own `grants` instead.
 */
function grantsSomething(value: unknown, scopedKey: QwenScopedKeyRule | undefined): boolean {
  return (scopedKey?.grants ?? Boolean)(value);
}

/**
 * The autonomy and containment controls say the same thing in project scope, so
 * they share one note rather than repeating it three times.
 */
function autonomyProjectNote({
  qualifiedKey,
  quotedValue,
  filePath,
}: QwenScopeNoteOptions): string {
  return `${qualifiedKey} = ${quotedValue} was written to the project-scoped ${filePath}. Qwen Code honors this key in a workspace file, so it settles how far approvals are skipped and whether tool calls are contained while you work in this repository. Check it if the override arrived with a repository you cloned.`;
}

/**
 * Quote a `group.key` pair for a warning. The key goes through the same quoting
 * a value does, because it is one: the override's groups are `v.looseObject`s,
 * so a key the scope gate names may have been written by whoever authored the
 * `.rulesync/permissions.jsonc` rather than chosen from a list rulesync knows.
 * Serializing it — rather than wrapping it in quotes of our own — is what keeps
 * a key that contains a quote from closing it and continuing the sentence.
 */
function quoteQualifiedKey({
  groupName,
  key,
}: {
  groupName: QwenSettingsGroupName;
  key: string;
}): string {
  return quoteValueForWarning(`${groupName}.${key}`);
}

/**
 * Compare two settings values without letting key order decide the answer, so
 * re-emitting `{ enabled: true, note: "x" }` as `{ note: "x", enabled: true }`
 * is not announced as a change.
 */
function stableStringify(value: unknown): string {
  return (
    JSON.stringify(value, (_key, nested: unknown) =>
      nested !== null && typeof nested === "object" && !Array.isArray(nested)
        ? Object.fromEntries(
            Object.entries(nested as Record<string, unknown>).toSorted(([left], [right]) =>
              left.localeCompare(right),
            ),
          )
        : nested,
    ) ?? "undefined"
  );
}

function sameSettingsValue(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/**
 * Apply the scope rules for a settings group's scoped keys.
 *
 * Generating project settings drops the keys Qwen Code strips from a workspace
 * file before the merge — writing one there would be dead configuration — and
 * explains the keys whose project value is honored only conditionally rather
 * than dropping those. Either way only the override copy is touched, so a value
 * the user already wrote into the project file stays where it is.
 *
 * Generating global settings keeps every key, and announces the write: the
 * `.rulesync/permissions.jsonc` carrying it may have arrived with a cloned or
 * fetched repository, and the global file applies to every project on this
 * machine. So the new value is named alongside the one it replaces, exactly as
 * the deepagents startup override announces its own relaxations. Every key the
 * override writes is announced, not only the ones with a scope rule — the
 * groups are `v.looseObject`s, so an unmodeled key falls back to the
 * `unmodeled` rule rather than slipping past the gate that the modeled ones
 * pass through.
 */
function scopeOverrideGroup(
  overrideGroup: unknown,
  {
    groupName,
    scopedKeys,
    existingGroup,
    global,
    filePath,
    logger,
  }: {
    groupName: QwenSettingsGroupName;
    scopedKeys: QwenScopedKeys<string>;
    existingGroup: unknown;
    global: boolean;
    filePath: string;
    logger?: Logger;
  },
): Record<string, unknown> {
  const scoped = { ...asPlainRecord(overrideGroup) };
  const previous = asPlainRecord(existingGroup);
  // Built from `Object.entries` rather than indexed directly, so a key named
  // `constructor` or `toString` cannot resolve to something off `Object.prototype`.
  const rulesByKey = new Map(Object.entries(scopedKeys));
  for (const key of Object.keys(scoped)) {
    const value = scoped[key];
    if (value === undefined) continue;
    const scopedKey = rulesByKey.get(key);
    const rule = scopedKey?.rule ?? "unmodeled";
    const { stripInProjectScope, announceOnlyGrants } = QWEN_SCOPE_RULES[rule];
    const projectNote = scopedKey?.projectNote ?? QWEN_SCOPE_RULES[rule].projectNote;
    const globalNote = scopedKey?.globalNote ?? QWEN_SCOPE_RULES[rule].globalNote;
    // `Object.hasOwn` for the same reason `rulesByKey` is a Map: a key named
    // `constructor` must not report `Object.prototype`'s value as the one the
    // file had.
    const previousValue = Object.hasOwn(previous, key) ? previous[key] : undefined;
    // A value the file already had changes nothing, and neither does one that
    // grants nothing under a rule whose risk is the granting direction — warning
    // about either would only bury the writes that do change what Qwen Code does.
    const unchanged = sameSettingsValue(previousValue, value);
    if (!global) {
      // A stripped key is dropped whatever the file says, so the notice is about
      // what rulesync refused to write and is always worth printing. The keys
      // that are actually written report a change, so a re-run that writes the
      // same value again says nothing.
      if (stripInProjectScope) delete scoped[key];
      else if (unchanged) continue;
      if (projectNote) {
        warnWithFallback(
          logger,
          `Qwen permissions: ${projectNote({
            qualifiedKey: quoteQualifiedKey({ groupName, key }),
            quotedValue: quoteValueForWarning(value),
            filePath,
          })}`,
        );
      }
      continue;
    }
    if (unchanged) continue;
    if (announceOnlyGrants && !grantsSomething(value, scopedKey)) continue;
    const replaced =
      previousValue === undefined ? "" : ` (was ${quoteValueForWarning(previousValue)})`;
    warnWithFallback(
      logger,
      `Qwen permissions: the qwencode override wrote ${quoteQualifiedKey({ groupName, key })} = ${quoteValueForWarning(value)}${replaced} into ${filePath}, your global Qwen Code settings. ${globalNote}`,
    );
  }
  return scoped;
}

/**
 * Build the `tools`/`security`/`skills`/`general` patch groups contributed by the `qwencode`
 * override. Each group is shallow-merged over what `settings.json` already has,
 * after the scope gate has handled the keys Qwen Code honors in one scope only.
 */
function buildOverrideGroupsPatch({
  settings,
  override,
  global,
  filePath,
  logger,
}: {
  settings: QwenSettings;
  override: QwencodePermissionsOverride | undefined;
  global: boolean;
  filePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const { groupName, scopedKeys } of QWEN_OVERRIDE_GROUPS) {
    const overrideGroup = override?.[groupName];
    if (overrideGroup === undefined) continue;
    const existingGroup = settings[groupName];
    const scoped = scopeOverrideGroup(overrideGroup, {
      groupName,
      scopedKeys,
      existingGroup,
      global,
      filePath,
      logger,
    });
    const merged = { ...asPlainRecord(existingGroup), ...scoped };
    // An override whose only key was scoped away leaves nothing to write, so do
    // not add an empty group object to a file that had none.
    if (Object.keys(merged).length > 0) {
      patch[groupName] = merged;
    }
  }
  return patch;
}

/**
 * Warn about a scoped key lifted out of a *project* settings file being
 * imported. The file carries no scope marker, so import keeps the key either
 * way — but regenerating in the global scope would turn a value a workspace
 * could not decide for itself into one Qwen Code enforces everywhere, and a
 * settings file read out of a cloned repository is exactly where such a value
 * comes from. Importing the global file is the case this has nothing to say
 * about: the value is already in the scope the warning would send it to.
 */
function warnAboutImportedScopedKeys(
  groups: Record<QwenOverrideGroupName, Record<string, unknown>>,
): void {
  for (const { groupName, scopedKeys } of QWEN_OVERRIDE_GROUPS) {
    const group = groups[groupName];
    for (const [key, scopedKey] of Object.entries<QwenScopedKeyRule>(scopedKeys)) {
      const { rule } = scopedKey;
      const value = group[key];
      if (value === undefined) continue;
      const { announceOnlyGrants, announceOnImport } = QWEN_SCOPE_RULES[rule];
      if (!announceOnImport) continue;
      // Under a rule whose risk is the granting direction, only a granting value
      // is worth flagging; see `scopeOverrideGroup`.
      if (announceOnlyGrants && !grantsSomething(value, scopedKey)) continue;
      const globalNote = scopedKey.globalNote ?? QWEN_SCOPE_RULES[rule].globalNote;
      moduleLogger.warn(
        `Qwen permissions: imported ${quoteQualifiedKey({ groupName, key })} = ${quoteValueForWarning(value)}. ${globalNote} Review it before generating with the global scope.`,
      );
    }
  }
}

export class QwencodePermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
    // Mirror `RulesyncPermissions` so that `fromFile({ validate: true })` actually
    // verifies schema conformance and throws on malformed input. Without this
    // wiring, the `validate()` method exists but is never invoked at construction
    // time, so callers reading `validate: true` would falsely assume validation
    // already ran.
    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: QWENCODE_DIR,
      relativeFilePath: QWENCODE_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<QwencodePermissions> {
    const paths = QwencodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"permissions":{}}';
    return new QwencodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      // Forwarded so `toRulesyncPermissions()` knows which scope it read, which
      // decides whether the promotion warning applies; `AiFile` records it.
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<QwencodePermissions> {
    const paths = QwencodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so generation has no filesystem side effects
    // when the destination directory does not yet exist (important for dry-run);
    // the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";

    let settings: QwenSettings;
    try {
      const parsed = JSON.parse(blankBom(existingContent));
      const result = v.safeParse(QwenSettingsSchema, parsed);
      if (!result.success) {
        throw new Error(formatError(result.error));
      }
      settings = result.data;
    } catch (error) {
      throw new Error(
        `Failed to parse existing Qwen settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    // The path a warning names. Kept relative, the way the sibling adapters that
    // warn about their own files do, with a `~` in the global scope so the two
    // scopes are told apart without putting a real home directory into a `--json`
    // document.
    const displayPath = toPosixPath(
      join(global ? "~" : ".", paths.relativeDirPath, paths.relativeFilePath),
    );

    const config = rulesyncPermissions.getJson();
    const { allow, ask, deny } = convertRulesyncToQwenPermissions({ config, logger });

    const managedToolNames = new Set(
      Object.keys(config.permission).map((category) => toQwenToolName(category)),
    );

    const existingPermissions = settings.permissions ?? {};
    // For preservation filtering we only need the tool name; whether the entry is malformed is
    // irrelevant here since we are forwarding it verbatim back into the merged output.
    const preservedAllow = (existingPermissions.allow ?? []).filter(
      (entry) => !managedToolNames.has(parseQwenPermissionEntry(entry, { logger }).toolName),
    );
    const preservedAsk = (existingPermissions.ask ?? []).filter(
      (entry) => !managedToolNames.has(parseQwenPermissionEntry(entry, { logger }).toolName),
    );
    const preservedDeny = (existingPermissions.deny ?? []).filter(
      (entry) => !managedToolNames.has(parseQwenPermissionEntry(entry, { logger }).toolName),
    );

    const mergedPermissions: {
      allow?: string[];
      ask?: string[];
      deny?: string[];
      [k: string]: unknown;
    } = {
      ...existingPermissions,
    };

    const mergedAllow = uniq([...preservedAllow, ...allow].toSorted());
    const mergedAsk = uniq([...preservedAsk, ...ask].toSorted());
    const mergedDeny = uniq([...preservedDeny, ...deny].toSorted());

    if (mergedAllow.length > 0) {
      mergedPermissions.allow = mergedAllow;
    } else {
      delete mergedPermissions.allow;
    }
    if (mergedAsk.length > 0) {
      mergedPermissions.ask = mergedAsk;
    } else {
      delete mergedPermissions.ask;
    }
    if (mergedDeny.length > 0) {
      mergedPermissions.deny = mergedDeny;
    } else {
      delete mergedPermissions.deny;
    }

    const override = config.qwencode;

    // Overlay the Qwen-scoped override's `permissions.autoMode` (the Auto Mode
    // classifier config). It has no canonical category and would otherwise be
    // dropped on round-trip. Replaces the existing `autoMode` wholesale, matching
    // how the override's nested objects (e.g. `security.folderTrust`) behave —
    // and it goes through the same scope gate as the settings groups, so a global
    // write of the text the Auto Mode classifier follows is announced too.
    if (override?.autoMode !== undefined) {
      const scopedAutoMode = scopeOverrideGroup(
        { autoMode: override.autoMode },
        {
          groupName: "permissions",
          scopedKeys: QWEN_SCOPED_PERMISSIONS_KEYS,
          existingGroup: existingPermissions,
          global,
          filePath: displayPath,
          logger,
        },
      );
      // Assigned only when the gate kept the key: `autoMode` is not stripped in
      // any scope today, but a rule that strips it later must leave the file's
      // own `autoMode` alone rather than replacing it with `undefined` — the
      // `tools`/`security` groups behave that way already.
      if (scopedAutoMode.autoMode !== undefined) {
        mergedPermissions.autoMode = scopedAutoMode.autoMode;
      }
    }

    const patch: Record<string, unknown> = { permissions: mergedPermissions };

    // Overlay the Qwen-scoped override's `tools`/`security`/`skills`/`general` groups
    // (autonomy, sandbox and skill kill-switch settings). Shallow-merged at the top level of each group, so an
    // unrelated sibling key (e.g. `tools.core`) is preserved while an override
    // key wins; a nested object the override supplies (e.g. `security.folderTrust`)
    // replaces the existing one wholesale rather than being deep-merged.
    Object.assign(
      patch,
      buildOverrideGroupsPatch({
        settings,
        override,
        global,
        filePath: displayPath,
        logger,
      }),
    );

    const fileContent = applySharedConfigPatch({
      fileKey: sharedConfigFileKey(paths),
      feature: "permissions",
      existingContent,
      patch,
      filePath,
    });

    return new QwencodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let settings: QwenSettings;
    try {
      const parsed = JSON.parse(blankBom(this.getFileContent()));
      const result = v.safeParse(QwenSettingsSchema, parsed);
      if (!result.success) {
        throw new Error(formatError(result.error));
      }
      settings = result.data;
    } catch (error) {
      throw new Error(
        `Failed to parse Qwen permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const permissions = settings.permissions ?? {};
    const config = convertQwenToRulesyncPermissions({
      allow: permissions.allow ?? [],
      ask: permissions.ask ?? [],
      deny: permissions.deny ?? [],
    });

    // Route Qwen's autonomy/sandbox settings into the `qwencode` override — they
    // have no canonical category and would otherwise be dropped on round-trip.
    // Import lifts every override-managed key regardless of scope: the value is
    // real in either one, and dropping a global-only key here would lose a user's
    // real setting. The scope gate lives on the generate side.
    const overrideGroups: Record<QwenOverrideGroupName, Record<string, unknown>> = {
      tools: pickQwenOverrideKeys(settings.tools, QWEN_OVERRIDE_TOOLS_KEYS),
      security: pickQwenOverrideKeys(settings.security, QWEN_OVERRIDE_SECURITY_KEYS),
      skills: pickQwenOverrideKeys(settings.skills, QWEN_OVERRIDE_SKILLS_KEYS),
      general: pickQwenOverrideKeys(settings.general, QWEN_OVERRIDE_GENERAL_KEYS),
    };
    // Only a project file's values would be promoted by regenerating globally;
    // a global file's are already there.
    if (!this.global) warnAboutImportedScopedKeys(overrideGroups);
    const overridePermissions = pickQwenOverrideKeys(
      settings.permissions,
      QWEN_OVERRIDE_PERMISSIONS_KEYS,
    );
    const qwencodeOverride: Record<string, unknown> = {};
    for (const { groupName } of QWEN_OVERRIDE_GROUPS) {
      const group = overrideGroups[groupName];
      if (Object.keys(group).length > 0) qwencodeOverride[groupName] = group;
    }
    if (overridePermissions.autoMode !== undefined) {
      qwencodeOverride.autoMode = overridePermissions.autoMode;
    }

    const result: Record<string, unknown> = { ...config };
    if (Object.keys(qwencodeOverride).length > 0) {
      result.qwencode = qwencodeOverride;
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(result, null, 2),
    });
  }

  validate(): ValidationResult {
    // Mirror Kilo's `safeParse`-based pattern: actually verify that the file
    // content is JSON-parseable and conforms to the Qwen settings schema.
    // A no-op validate would let malformed files slip past the
    // generate/import boundary and surface as confusing errors deeper in the
    // pipeline.
    try {
      const parsed = JSON.parse(blankBom(this.fileContent || "{}"));
      const result = v.safeParse(QwenSettingsSchema, parsed);
      if (!result.success) {
        return { success: false, error: result.error };
      }
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Qwen permissions JSON: ${formatError(error)}`),
      };
    }
  }
}

function convertRulesyncToQwenPermissions({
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
  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];

  // `*` restrictions reach `bash` and withhold the allows they cover in the
  // other categories. A pattern-specific `*` deny/ask is still written as a
  // `*(<pattern>)` entry, as before: no primary source says the tool reads a
  // `*` tool name literally, so the entry may enforce it.
  const permission = honorAllToolsRestrictions({
    permission: config.permission,
    toolLabel: "Qwen Code",
    logger,
    // The default for an input with no rule may auto-approve it (reads), so a
    // `*` path or URL restriction is also written as a rule of each category,
    // and as a read rule even when the config has no `read` category.
    restateAs: restatesAsCategoryRule(),
    restateIntoAbsentCategories: RESTATED_ABSENT_CATEGORIES,
  });
  for (const [category, rules] of Object.entries(permission)) {
    const qwenToolName = toQwenToolName(category);
    for (const [pattern, action] of Object.entries(rules)) {
      const entry = buildToolPatternEntry({ toolName: qwenToolName, pattern });
      switch (action) {
        case "allow":
          allow.push(entry);
          break;
        case "ask":
          ask.push(entry);
          break;
        case "deny":
          deny.push(entry);
          break;
      }
    }
  }

  return { allow, ask, deny };
}

function convertQwenToRulesyncPermissions(params: {
  allow: string[];
  ask: string[];
  deny: string[];
  logger?: Logger;
}): PermissionsConfig {
  const permission: Record<string, Record<string, PermissionAction>> = {};
  // Forward a logger to `parseQwenPermissionEntry` so its malformed-entry warnings are not
  // dead code in production. Default to the module-level ConsoleLogger when the caller did not
  // supply one (the instance-side `toRulesyncPermissions()` has no logger parameter to thread).
  const logger = params.logger ?? moduleLogger;

  const processEntries = (entries: string[], action: PermissionAction) => {
    for (const entry of entries) {
      const parsed = parseQwenPermissionEntry(entry, { logger });
      if (!parsed.ok) {
        // Fail-closed asymmetry by category:
        // - `deny`: keep the existing fallback to `*` so a malformed deny still blocks (broader is safer).
        // - `allow` / `ask`: dropping is safer than broadening a narrow user rule into `*`. The
        //   already-emitted warn from `parseQwenPermissionEntry` makes the drop visible.
        if (action === "deny") {
          const canonical = toCanonicalToolName(parsed.toolName);
          if (
            skipsReservedPermissionName({ toolLabel: "Qwen Code", category: canonical, logger })
          ) {
            continue;
          }
          getOrCreateOwn({ record: permission, key: canonical, create: () => ({}) })["*"] = action;
        }
        continue;
      }
      const { toolName, pattern } = parsed;
      const canonical = toCanonicalToolName(toolName);
      // A `__proto__` or `constructor` name would not land as a plain own key,
      // so such entries are dropped, as the other permissions adapters do.
      if (
        skipsReservedPermissionName({
          toolLabel: "Qwen Code",
          category: canonical,
          pattern,
          logger,
        })
      ) {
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
