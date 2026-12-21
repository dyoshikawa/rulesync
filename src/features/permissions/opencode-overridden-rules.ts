import type { PermissionAction } from "../../types/permissions.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { toOpencodeWildcardRegExp } from "./opencode-family-action-only.js";
import { isStricterAction } from "./single-action-collapse.js";

/** One rule of an OpenCode-style permission ruleset, in evaluation order. */
export type OpencodeRule = {
  /** The permission key, a wildcard matched against the tool's permission. */
  key: string;
  /** The pattern, a wildcard matched against the call's input. */
  pattern: string;
  action: PermissionAction;
};

/**
 * Whether the wildcard `broad` matches everything `narrow` matches, as
 * OpenCode's `Wildcard.match` reads both on Linux: `narrow`'s text matched
 * against `broad`, which holds when `broad` has no `?` (a `?` there could stand
 * for one character of a run `narrow`'s `*` matches) or `narrow` has no
 * wildcard. Answers "no" when unsure.
 */
function wildcardCovers({ broad, narrow }: { broad: string; narrow: string }): boolean {
  if (broad === narrow) return true;
  if (broad.includes("?") && /[*?]/.test(narrow)) return false;
  return toOpencodeWildcardRegExp(broad, { ignoreCase: false }).test(narrow.replaceAll("\\", "/"));
}

/**
 * The deny and ask rules that never take effect in an OpenCode-style ruleset,
 * each with the first later rule that overrides them. OpenCode applies the
 * last matching rule, so a rule is dead when a later, looser rule matches
 * every call it does: its key covers the rule's key and its pattern covers
 * the rule's pattern (`{"rm *": "deny", "*": "allow"}`, or a `bash` deny
 * followed by a `"*": "allow"` key). A later rule that is narrower is an
 * exception the author carved out (`{"*": "deny", "git *": "allow"}`) and is
 * not reported.
 */
export function findOverriddenOpencodeRestrictions(
  rules: readonly OpencodeRule[],
): Array<{ rule: OpencodeRule; overriddenBy: OpencodeRule }> {
  const overridden: Array<{ rule: OpencodeRule; overriddenBy: OpencodeRule }> = [];
  rules.forEach((rule, index) => {
    if (rule.action === "allow") return;
    const overriddenBy = rules
      .slice(index + 1)
      .find(
        (later) =>
          isStricterAction({ action: rule.action, existing: later.action }) &&
          wildcardCovers({ broad: later.key, narrow: rule.key }) &&
          wildcardCovers({ broad: later.pattern, narrow: rule.pattern }),
      );
    if (overriddenBy !== undefined) overridden.push({ rule, overriddenBy });
  });
  return overridden;
}

/** A rule as a warning names it: `"bash": "rm *" deny`. */
export function describeOpencodeRule(rule: OpencodeRule): string {
  return `${quoteValueForWarning(rule.key)}: ${quoteValueForWarning(rule.pattern)} ${rule.action}`;
}
