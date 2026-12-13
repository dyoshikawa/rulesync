import {
  ZOOCODE_ALLOWED_COMMANDS_KEY,
  ZOOCODE_DENIED_COMMANDS_KEY,
  ZOOCODE_WORKSPACE_COMMAND_LISTS_ENABLED_KEY,
} from "../../constants/zoocode-paths.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { RooPermissions } from "./roo-permissions.js";

/**
 * Permissions generator for **Zoo Code**, the community continuation of Roo
 * Code.
 *
 * The command allow/deny lists, the `.vscode/settings.json` location, the
 * prefix-matching semantics and the import direction are all inherited from
 * {@link RooPermissions} verbatim: the fork's `findLongestPrefixMatch()` is the
 * same code.
 *
 * How the workspace lists are enforced did change after v3.100.0
 * (Zoo-Code-Org/Zoo-Code#2056). Zoo Code ignores them — the deny list included —
 * unless the user sets the application-scoped
 * `zoo-code.workspaceCommandListsEnabled` to `true` in their user settings, and
 * once it is on, a user-level entry decides any command it matches and the
 * workspace entries apply only to the commands no user-level entry matches.
 * rulesync cannot set an application-scoped setting from a workspace file, so
 * it keeps writing the workspace lists and reports the gate at generate time.
 *
 * What did change is the namespace. The `zoo-code.*` spelling arrived with the
 * v3.74.0 rebrand, while the archived Roo lineage reads `roo-cline.*`, so the
 * two targets deliberately write different keys into the same file rather than
 * sharing one pair — emitting `zoo-code.*` for a `--targets roo` generate would
 * write settings Roo itself never reads, and vice versa. A project that enables
 * both targets ends up with all four keys, each adapter leaving the other's
 * pair untouched.
 *
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/package.json
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/core/auto-approval/commandScope.ts
 * @see https://github.com/Zoo-Code-Org/Zoo-Code/pull/2056
 */
export class ZoocodePermissions extends RooPermissions {
  protected static override getAllowedCommandsKey(): string {
    return ZOOCODE_ALLOWED_COMMANDS_KEY;
  }

  protected static override getDeniedCommandsKey(): string {
    return ZOOCODE_DENIED_COMMANDS_KEY;
  }

  protected static override getToolLabel(): string {
    return "Zoo Code";
  }

  /**
   * A non-empty list would otherwise look enforced while Zoo Code, by default,
   * ignores it. Empty lists are not reported: `[]` allows nothing extra and a
   * retracted deny list denies nothing, so there is nothing the gate changes.
   */
  protected static override reportWrittenCommandLists({
    allowed,
    denied,
    logger,
  }: {
    allowed: string[];
    denied: string[] | undefined;
    logger?: Logger | undefined;
  }): void {
    const deniedCount = denied?.length ?? 0;
    if (allowed.length === 0 && deniedCount === 0) {
      return;
    }
    const denyNote =
      deniedCount > 0
        ? ` This includes the ${deniedCount} denied command(s): until the gate is on, they are not blocked.`
        : "";
    warnWithFallback(
      logger,
      `Zoo Code ignores the workspace ${ZOOCODE_ALLOWED_COMMANDS_KEY}/${ZOOCODE_DENIED_COMMANDS_KEY} in .vscode/settings.json unless "${ZOOCODE_WORKSPACE_COMMAND_LISTS_ENABLED_KEY}": true is set in your VS Code user settings (Zoo Code releases after v3.100.0).${denyNote} When the gate is on, user-level entries decide any command they match first, so a user-level allow can approve a command the workspace deny list names.`,
    );
  }
}
