import * as smolToml from "smol-toml";

import type { Config } from "../config/config.js";
import { AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS } from "../features/subagents/antigravity-shared-subagent.js";
import { RulesyncSubagent } from "../features/subagents/rulesync-subagent.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { ALL_TOOL_TARGETS, type ToolTarget } from "../types/tool-targets.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { ConsoleLogger, withFallbackLoggerTarget } from "../utils/logger.js";
import { isRecord, toRecord } from "../utils/type-guards.js";
import {
  configuredSubagentTargets,
  isSubagentReadByTarget,
  loadRulesyncSubagents,
} from "./doctor-subagent-skills.js";
import type { DoctorDiagnostic } from "./doctor.js";

/**
 * What a subagent field says about the tools the subagent may use:
 *
 * - `limit`: it takes tools away (an allowlist, a denylist, a read-only mode).
 * - `choice`: it makes a choice for the target without a limit doctor can be
 *   sure of, such as an explicit `tools: "*"` or a mode doctor does not know.
 *   It neither starts a report nor lets one be made about that target.
 * - `undefined`: it says nothing about limits (unset, blank, or a default).
 */
type Access = "limit" | "choice" | undefined;

const ALLOWLIST_KEYS = new Set(["tools", "allowed-tools", "enabled_tools", "tool_allowlist"]);

const DENYLIST_KEYS = new Set([
  "disallowedTools",
  "disallowed-tools",
  "disallowed_tools",
  "disabled_tools",
  "excludedTools",
]);

const MODE_KEYS = new Set([
  "permissionMode",
  "permission_mode",
  "approvalMode",
  "sandbox",
  "sandbox_mode",
]);

/** Modes that refuse some actions, or ask before them where the default would not. */
const LIMITING_MODES = new Set([
  "plan",
  "dontAsk",
  "read-only",
  "memory-write",
  "cross-agent",
  "ask",
  "always_confirm",
  "confirm_risky",
]);

/** Modes that take nothing away and that do not say all access is intended either. */
const NEUTRAL_MODES = new Set([
  "",
  "default",
  "manual",
  "inherit",
  "bubble",
  "acceptEdits",
  "auto-edit",
  "auto",
]);

/** Fields that limit the tools with one value; any other value is a choice. */
const LIMITING_VALUES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["readonly", true],
  ["read-only", true],
  // Codex's built-in read-only profile; a custom one may allow anything.
  ["default_permissions", ":read-only"],
]);

/** Fields that choose the access in terms doctor does not interpret. */
const CHOICE_KEYS = new Set([
  "approval_policy",
  "base_role",
  "role_hint",
  "commandExecutionPolicy",
  "toolsSettings",
  "toolSettings",
  "toolApprovals",
]);

const RESTRICTING_WORDS = new Set(["deny", "ask", "never", "read-only", "readonly", "read_only"]);

/** Keys of a rule table whose non-empty value takes tools away. */
const RESTRICTING_RULE_KEYS = new Set(["deny", "ask", "exclude", "include", "remove"]);

/** The tool groups that together leave a Roo-style mode unrestricted. */
const MODE_GROUPS = [["read"], ["edit"], ["command", "execute"], ["mcp"]];

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

function listEntries(value: unknown): string[] {
  const entries = typeof value === "string" ? value.split(/[\s,]+/) : value;
  return Array.isArray(entries)
    ? entries.filter((entry): entry is string => typeof entry === "string" && entry !== "")
    : [];
}

/**
 * Whether a rule table (`permission`, `permissions`, or a `tools` mapping)
 * holds a rule that takes something away: OpenCode's `{ bash: "deny" }` and
 * `{ write: false }`, Devin's `{ deny: [...] }`, Kiro's and OpenCode V2's
 * `effect: deny` rules, Codewhale's `posture: read-only`, Amp's `exclude`.
 */
function hasRestrictingRule(value: unknown): boolean {
  if (typeof value === "string") return RESTRICTING_WORDS.has(value);
  if (Array.isArray(value)) return value.some(hasRestrictingRule);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, entry]) =>
      entry === false ||
      (key === "approval_required" && entry === true) ||
      (RESTRICTING_RULE_KEYS.has(key) && !isEmptyValue(entry)) ||
      hasRestrictingRule(entry),
  );
}

/** Whether a rule table allows everything in so many words. */
function allowsEverything(value: unknown): boolean {
  if (value === "allow") return true;
  if (Array.isArray(value)) {
    return value.some(
      (rule) =>
        isRecord(rule) &&
        rule.action === "*" &&
        (rule.resource === undefined || rule.resource === "*") &&
        rule.effect === "allow",
    );
  }
  return isRecord(value) && value["*"] === "allow";
}

function ruleTableAccess(value: unknown): Access {
  if (hasRestrictingRule(value)) return "limit";
  return allowsEverything(value) ? "choice" : undefined;
}

function allowlistAccess(value: unknown): Access {
  if (isRecord(value)) {
    // Xum's `tools.add` lists what the agent gets on top of its base.
    return ruleTableAccess(value) ?? (isEmptyValue(value.add) ? undefined : "choice");
  }
  // An empty list means "no tools" to some tools and "unset" to others.
  if (Array.isArray(value) && value.length === 0) return "choice";
  const entries = listEntries(value);
  if (entries.length === 0) return undefined;
  const isEverything = entries.some((entry) => entry === "*" || entry === "all");
  // fx removes a tool from `*` with `!name`.
  return isEverything && !entries.some((entry) => entry.startsWith("!")) ? "choice" : "limit";
}

function modeAccess(value: unknown): Access {
  if (typeof value !== "string" || NEUTRAL_MODES.has(value)) return undefined;
  return LIMITING_MODES.has(value) ? "limit" : "choice";
}

function groupsAccess(value: unknown): Access {
  if (!Array.isArray(value)) return undefined;
  const isComplete = MODE_GROUPS.every((names) => names.some((name) => value.includes(name)));
  return isComplete ? "choice" : "limit";
}

function fieldAccess(key: string, value: unknown): Access {
  if (value === undefined || value === null) return undefined;
  if (ALLOWLIST_KEYS.has(key)) return allowlistAccess(value);
  if (DENYLIST_KEYS.has(key)) return listEntries(value).length > 0 ? "limit" : undefined;
  if (MODE_KEYS.has(key)) return modeAccess(value);
  if (key === "permission" || key === "permissions") return ruleTableAccess(value);
  const limitingValue = LIMITING_VALUES.get(key);
  if (limitingValue !== undefined) return value === limitingValue ? "limit" : "choice";
  if (key === "groups") return groupsAccess(value);
  if (key === "usePowerTools") return value === false ? "limit" : undefined;
  // Xum agents take their tools from the agent they build on; rulesync writes
  // `base: exec`, which has them all, when the subagent sets none.
  if (key === "base") return value === "exec" ? undefined : "choice";
  if (CHOICE_KEYS.has(key)) return isEmptyValue(value) ? undefined : "choice";
  return undefined;
}

/**
 * The sections the targets that do not read a section of their own take their
 * fields from. The own section of such a target has no effect.
 */
const SECTIONS_READ: Partial<Record<ToolTarget, readonly ToolTarget[]>> = {
  agentsmd: AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS,
  "claudecode-legacy": ["claudecode"],
  "claudecode-plugin": ["claudecode"],
  "copilotcli-plugin": ["copilotcli"],
  "devin-plugin": ["devin"],
  "kimi-code-plugin": ["kimi-code"],
  "kiro-cli": ["kiro"],
  qodercn: ["qoder"],
  rovo: ["rovodev"],
  "vibe-plugin": ["vibe"],
  "zcode-plugin": ["zcode"],
  zoocode: ["roo"],
};

/** Whether a subagent has no tools, or read-only ones, unless its file lists more. */
function isOptIn(target: ToolTarget, fields: Record<string, unknown>): boolean {
  // OpenBitFun's modes, unlike its subagents, default to a writable tool set.
  if (target === "openbitfun" && fields.kind === "mode") return false;
  return SubagentsProcessor.getFactory(target)?.meta.toolLimits === "opt-in";
}

/** The fields of a tool section that limit the subagent's tools. */
function limitingFields({
  section,
  sectionKey,
}: {
  section: Record<string, unknown>;
  sectionKey: ToolTarget;
}): string[] {
  if (SECTIONS_READ[sectionKey] !== undefined) return [];
  if (SubagentsProcessor.getFactory(sectionKey)?.meta.toolLimits === "unsupported") return [];
  const optIn = isOptIn(sectionKey, section);
  return Object.keys(section).filter(
    (key) => fieldAccess(key, section[key]) === "limit" && !(optIn && ALLOWLIST_KEYS.has(key)),
  );
}

/**
 * The targets that gather every subagent into one file. Their output is not one
 * subagent's data, so the section they read is checked instead.
 */
const AGGREGATING_TARGETS: ReadonlySet<ToolTarget> = new Set(["amp", "bob", "roo", "zoocode"]);

/**
 * The fields of the subagent `generate` writes for `target`, or `undefined`
 * when it writes none or they cannot be read. They are taken from the converted
 * file rather than from the `<target>:` section, for the reasons given at
 * `generatedSkillsValue`, and because a converter may drop a limit (a plugin
 * agent's `permissionMode`).
 */
async function generatedFields({
  config,
  target,
  subagent,
  logger,
}: {
  config: Config;
  target: ToolTarget;
  subagent: RulesyncSubagent;
  logger: ConsoleLogger;
}): Promise<Record<string, unknown> | undefined> {
  const factory = SubagentsProcessor.getFactory(target);
  if (factory === undefined || !isSubagentReadByTarget({ target, subagent })) return undefined;
  const params = {
    outputRoot: config.getOutputRoots(target)[0] ?? process.cwd(),
    global: config.getGlobal(),
    logger,
  };
  try {
    const converted =
      factory.class.fromRulesyncSubagents === undefined
        ? factory.class.fromRulesyncSubagent({
            ...params,
            relativeDirPath: RulesyncSubagent.getSettablePaths().relativeDirPath,
            rulesyncSubagent: subagent,
          })
        : await factory.class.fromRulesyncSubagents({ ...params, rulesyncSubagents: [subagent] });
    const files = [converted].flat();
    // A subagent the target cannot run (an Amp agent without a model) is
    // skipped by `generate`.
    if (files.length === 0) return undefined;
    if (factory.meta.toolLimits === "unsupported") return {};
    if (AGGREGATING_TARGETS.has(target)) {
      const [sectionKey = target] = SECTIONS_READ[target] ?? [];
      return toRecord(subagent.getFrontmatter()[sectionKey]);
    }
    for (const file of files) {
      if ("getFrontmatter" in file && typeof file.getFrontmatter === "function") {
        return toRecord(file.getFrontmatter());
      }
      const path = file.getRelativeFilePath();
      if (path.endsWith(".toml")) return smolToml.parse(file.getFileContent());
      if (path.endsWith(".json")) return toRecord(JSON.parse(file.getFileContent()));
    }
    return undefined;
  } catch {
    // A subagent that does not convert fails `generate` itself.
    return undefined;
  }
}

function quoteList(names: readonly string[]): string {
  return names.map((name) => `'${name}'`).join(", ");
}

/**
 * Report the targets a subagent runs on without a tool limit although it sets
 * one for another target (#4550). Tool limits (`tools`, `disallowedTools`,
 * `permissionMode` and the other tools' equivalents) are written per target and
 * never translated, so a subagent meant to be read-only may be generated for
 * another target with every tool.
 *
 * A limit counts in any tool section of the subagent, also one of a target the
 * config does not enable: `import --targets claudecode` leaves the limit in the
 * `claudecode` section, whatever is generated from it. Reported are the enabled
 * targets the subagent is generated for whose file carries no limit and makes
 * no choice of its own. A target counts as limited whatever its limit is: doctor
 * does not compare two limits.
 */
export async function checkSubagentToolLimits({
  config,
  toDisplayPath,
}: {
  config: Config;
  toDisplayPath: (absolutePath: string) => string;
}): Promise<DoctorDiagnostic[]> {
  const targets = configuredSubagentTargets(config);
  const [subagentTarget] = targets;
  if (subagentTarget === undefined) return [];
  const logger = new ConsoleLogger({ silent: true });

  const checkSubagent = async (subagent: RulesyncSubagent): Promise<DoctorDiagnostic[]> => {
    const frontmatter = subagent.getFrontmatter();
    const limits = ALL_TOOL_TARGETS.flatMap((sectionKey) => {
      const fields = limitingFields({ section: toRecord(frontmatter[sectionKey]), sectionKey });
      return fields.length > 0 ? [`'${sectionKey}' (${quoteList(fields)})`] : [];
    });
    if (limits.length === 0) return [];

    const diagnostics: DoctorDiagnostic[] = [];
    for (const target of targets) {
      const fields = await generatedFields({ config, target, subagent, logger });
      if (fields === undefined || isOptIn(target, fields)) continue;
      if (Object.entries(fields).some(([key, value]) => fieldAccess(key, value) !== undefined)) {
        continue;
      }
      const isUnsupported =
        SubagentsProcessor.getFactory(target)?.meta.toolLimits === "unsupported";
      const sections = quoteList(SECTIONS_READ[target] ?? [target]).replaceAll(", ", " or ");
      const gap = isUnsupported
        ? `the subagent format rulesync writes for '${target}' cannot hold a tool limit`
        : `the subagent rulesync generates for '${target}' carries none`;
      diagnostics.push({
        severity: "warning",
        code: "subagents/tool-limits-not-carried",
        file: toDisplayPath(subagent.getFilePath()),
        message: `Subagent '${stripControlCharacters(frontmatter.name)}' sets tool limits for ${limits.join(", ")}, but ${gap}, so on '${target}' it runs with the tool access that target gives any subagent.`,
        hint: isUnsupported
          ? `Leave '${target}' out of the subagent's 'targets', or enforce the limit outside the subagent file (the tool's own permission settings, a sandbox).`
          : `rulesync does not translate tool limits between targets. Set one for '${target}' in the ${sections} section of the subagent, or leave '${target}' out of the subagent's 'targets'. If full access is intended there, say so with that tool's own value, such as a '*' tool list.`,
      });
    }
    return diagnostics;
  };

  return await withFallbackLoggerTarget({
    logger,
    operation: async () => {
      let subagents: RulesyncSubagent[];
      try {
        subagents = await loadRulesyncSubagents({ config, subagentTarget, logger });
      } catch {
        // Source trees that fail to load are reported by `generate` itself.
        return [];
      }
      const diagnostics: DoctorDiagnostic[] = [];
      for (const subagent of subagents) diagnostics.push(...(await checkSubagent(subagent)));
      return diagnostics;
    },
  });
}
