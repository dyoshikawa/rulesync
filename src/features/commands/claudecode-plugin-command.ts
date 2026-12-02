import { CLAUDECODE_PLUGIN_COMMANDS_DIR } from "../../constants/plugin-paths.js";
import { ClaudecodeCommand } from "./claudecode-command.js";
import type { RulesyncCommand } from "./rulesync-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

export class ClaudecodePluginCommand extends ClaudecodeCommand {
  static override isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "claudecode-plugin",
    });
  }

  // Plugin commands load as `plugin:command`, so a reserved bare name never clashes.
  protected static override warnsOnReservedNames(): boolean {
    return false;
  }

  static override getSettablePaths(): ToolCommandSettablePaths {
    return { relativeDirPath: CLAUDECODE_PLUGIN_COMMANDS_DIR };
  }
}
