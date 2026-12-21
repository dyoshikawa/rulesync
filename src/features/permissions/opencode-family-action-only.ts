import type { PermissionAction } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { collapseRulesToSingleAction, hasPatternSpecificRules } from "./single-action-collapse.js";

/**
 * A permission key's value in OpenCode and its forks (Kilo, MiMo Code): a
 * pattern map, or a bare action that applies to every input.
 */
export type OpencodeFamilyPermissionValue = PermissionAction | Record<string, PermissionAction>;

/**
 * Permission keys whose schema accepts only a single action in OpenCode 1.x
 * (and so MiMo Code) and in Kilo (`ConfigPermissionV1` in Kilo's
 * `packages/core/src/v1/config/permission.ts`). Unlike path/command-aware keys
 * such as `bash` and `read`, these keys cannot express per-pattern rules.
 *
 * @see https://opencode.ai/docs/agents/#permissions
 */
export const OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS: ReadonlySet<string> = new Set([
  "webfetch",
  "websearch",
  "todowrite",
  "question",
  "doom_loop",
]);

/**
 * A pattern as OpenCode's `Wildcard.match` reads it: `*` is any run, `?` one
 * character, a trailing ` *` is optional and every other character is
 * literal, with `\` read as `/`. Matched case-insensitively, as OpenCode does
 * on macOS and Windows, so the answer can only be "matches" more often.
 */
function toOpencodeWildcardRegExp(pattern: string): RegExp {
  let source = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  if (source.endsWith(" .*")) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, "si");
}

/**
 * A tool name as the model providers accept it: letters, digits, `_` and `-`,
 * plus `.` and `:` after the first character (Gemini). OpenCode sanitizes MCP
 * tool names to the first four.
 */
const TOOL_NAME_GLOB = /^[\w\-*?][\w\-.:*?]*$/;

const URL_SCHEMES = ["http://", "https://"];

/**
 * Whether an all-tools `*` restriction `pattern` can match an input that the
 * single-action key `key` is checked against, so restating it there can
 * change a decision. OpenCode asks `todowrite` for the input `*` (and turns
 * the `question` tool off for a deny on the pattern `*` only), `doom_loop` for
 * the name of the tool the model keeps calling, `webfetch` for a URL it has
 * checked starts with `http://` or `https://`, and `websearch` for the
 * free-text query. A pattern that cannot match such an input (`.env` for
 * `todowrite`) is never consulted for the key, and restating it would only
 * collapse the key's action to the stricter one. Every answer errs towards
 * "can match".
 *
 * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/tool/todo.ts
 * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/processor.ts
 * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/tool/webfetch.ts
 */
export function canRestrictActionOnlyKey({
  key,
  pattern,
}: {
  key: string;
  pattern: string;
}): boolean {
  switch (key) {
    case "todowrite":
    case "question":
      return toOpencodeWildcardRegExp(pattern).test("*");
    case "doom_loop":
      return TOOL_NAME_GLOB.test(pattern.endsWith(" *") ? pattern.slice(0, -2) : pattern);
    case "webfetch": {
      const literalPrefix = pattern.replaceAll("\\", "/").toLowerCase().split(/[*?]/, 1)[0] ?? "";
      return URL_SCHEMES.some(
        (scheme) => scheme.startsWith(literalPrefix) || literalPrefix.startsWith(scheme),
      );
    }
    default:
      return true;
  }
}

/**
 * A single-action key's value collapsed to one action when it is a pattern
 * map, using `deny` > `ask` > `allow` precedence. A map without a catch-all
 * adds an implicit `ask`, so a narrow allowlist never becomes a blanket
 * `allow`, and an empty map becomes `deny` rather than falling back to the
 * tool's default allow. Other keys and bare actions are returned unchanged.
 */
export function collapseActionOnlyPermission({
  toolName,
  category,
  value,
  logger,
}: {
  /** The tool's display name for the warnings, e.g. `OpenCode`. */
  toolName: string;
  category: string;
  value: OpencodeFamilyPermissionValue;
  logger?: Logger | undefined;
}): OpencodeFamilyPermissionValue {
  if (typeof value === "string" || !OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS.has(category)) {
    return value;
  }
  const action = collapseRulesToSingleAction({ rules: value });
  if (action === undefined) {
    logger?.warn(
      `${toolName}'s "${category}" permission accepts only a single action. Collapsed its empty pattern map to "deny" to avoid falling back to ${toolName}'s default allow behavior.`,
    );
    return "deny";
  }
  if (hasPatternSpecificRules(value)) {
    logger?.warn(
      `${toolName}'s "${category}" permission accepts only a single action. Collapsed its pattern rules to "${action}" using deny > ask > allow precedence.`,
    );
  }
  return action;
}
