import { MIMOCODE_LAYOUT } from "../../constants/mimocode-paths.js";
import { OpencodePermissions } from "./opencode-permissions.js";

/**
 * Permissions generator for **MiMo Code**, Xiaomi's fork of OpenCode. MiMo
 * Code keeps OpenCode's `permission` key and schema in its own
 * `mimocode.jsonc`, so this target reuses {@link OpencodePermissions} with the
 * `.mimocode/` layout. Tool-only categories round-trip through the `mimocode`
 * override block.
 *
 * MiMo Code's `actor` tool launches subagents and asks for the `actor`
 * permission. Its `task` tool is a task list, but the list of agents the
 * model is offered still leaves out those a `task` rule denies, so a canonical
 * `agent` rule is written under both keys.
 *
 * @see https://github.com/XiaomiMiMo/MiMo-Code/blob/main/packages/cli/src/tool/actor.ts
 * @see https://github.com/XiaomiMiMo/MiMo-Code/blob/main/packages/cli/src/tool/registry.ts
 * @see https://github.com/XiaomiMiMo/MiMo-Code/blob/main/packages/cli/src/config/permission.ts
 */
export class MimocodePermissions extends OpencodePermissions {
  protected static override readonly layout = MIMOCODE_LAYOUT;
  protected static override readonly subagentKeys = ["actor", "task"] as const;
  /** Tool names are listed too: a catch-all deny on one hides the tool. */
  protected static override readonly underscoredBuiltinKeys: readonly string[] = [
    "external_directory",
    "doom_loop",
    "plan_enter",
    "plan_exit",
    "bash_delete",
    "workflow_tool_approval",
    "apply_patch",
    "notebook_edit",
    "read_audio",
    "read_image",
    "read_video",
    "view_image",
    "skill_search",
    "mcp_tool_search",
    "mcp_tool_use",
  ];
}
