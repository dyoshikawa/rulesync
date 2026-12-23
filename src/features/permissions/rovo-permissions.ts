import { ROVO_DIR } from "../../constants/rovodev-paths.js";
import { RovodevPermissions } from "./rovodev-permissions.js";

/**
 * Permissions for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI. Rovo
 * CLI keeps Rovo Dev's `toolPermissions` block (and the `rovodev` override
 * block of `.rulesync/permissions.*`), so this reuses {@link RovodevPermissions}
 * with the `.rovo` folder: the user file is `~/.rovo/config.yml`, which `rovo`
 * opens by default (`--config-file`). The block is merged into that file
 * through the same shared-config gateway entry as the `mcp` block, so neither
 * feature drops the other's keys or the user's settings. The target is
 * global-only.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoPermissions extends RovodevPermissions {
  protected static override readonly configDir = ROVO_DIR;
  protected static override readonly productName = "Rovo CLI";
}
