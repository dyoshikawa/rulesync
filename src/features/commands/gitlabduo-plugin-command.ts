import { GITLABDUO_PLUGIN_COMMANDS_DIR } from "../../constants/plugin-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { GitlabduoCommand } from "./gitlabduo-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Custom slash command inside a GitLab Duo CLI plugin
 * (`<plugin>/commands/<name>.md`). Duo scans the directory flat, names the
 * command after the file, and parses it like a project custom slash command,
 * so the `description`-only frontmatter of {@link GitlabduoCommand} is reused.
 *
 * @see https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
 */
export class GitlabduoPluginCommand extends GitlabduoCommand {
  static override getSettablePaths(): ToolCommandSettablePaths {
    return { relativeDirPath: GITLABDUO_PLUGIN_COMMANDS_DIR };
  }

  protected static override getToolTarget(): ToolTarget {
    return "gitlabduo-plugin";
  }
}
