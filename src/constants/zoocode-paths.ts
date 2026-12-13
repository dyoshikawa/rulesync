/**
 * Zoo Code is a VS Code extension, so its committable command allow/deny lists
 * are workspace settings rather than files in the `.roo/` agent-asset tree that
 * the other Zoo Code features write.
 *
 * `zoo-code.allowedCommands` / `zoo-code.deniedCommands` are contributed with
 * `"scope": "resource"`, so a workspace's `.vscode/settings.json` can set them.
 * In Zoo Code releases after v3.100.0 (Zoo-Code-Org/Zoo-Code#2056) the
 * workspace values take effect only while the user-level (application-scoped)
 * gate {@link ZOOCODE_WORKSPACE_COMMAND_LISTS_ENABLED_KEY} is on, and even then
 * a user-level entry decides any command it matches before the workspace
 * entries apply.
 *
 * Only the key names live here. The file location is shared with the archived
 * Roo lineage and comes from `roo-paths.ts`, since `ZoocodePermissions` extends
 * `RooPermissions`. The `zoo-code.*` namespace itself is Zoo-era (the v3.74.0
 * rebrand); the archived Roo Code lineage spelled the same settings
 * `roo-cline.*`, so the keys are deliberately not shared with the `roo` target,
 * which has its own pair in `roo-paths.ts`.
 *
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/package.json
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/core/auto-approval/commandScope.ts
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/pull/2056
 */
export const ZOOCODE_ALLOWED_COMMANDS_KEY = "zoo-code.allowedCommands";
export const ZOOCODE_DENIED_COMMANDS_KEY = "zoo-code.deniedCommands";

/**
 * The user-level setting that turns workspace command lists on. It is
 * contributed with `"scope": "application"` and defaults to `false`, so only
 * the user's own settings can enable it — rulesync, which writes the workspace
 * `.vscode/settings.json`, cannot, and only reports that it is needed.
 */
export const ZOOCODE_WORKSPACE_COMMAND_LISTS_ENABLED_KEY = "zoo-code.workspaceCommandListsEnabled";
