import { CODEXCLI_PLUGIN_SKILLS_DIR } from "../../constants/plugin-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { CodexCliSkill } from "./codexcli-skill.js";
import type { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Skill inside a Codex Agent Plugins 1.0 bundle
 * (`<plugin>/skills/<name>/SKILL.md`). Codex discovers the root `skills/`
 * directory of an Agent Plugins plugin and parses its skills like
 * `.agents/skills/` (including the `agents/openai.yaml` sidecar), so the
 * `codexcli` section of a Rulesync skill still applies. Codex namespaces the
 * skills with the plugin name.
 *
 * @see https://developers.openai.com/plugins/build/plugins
 */
export class CodexcliPluginSkill extends CodexCliSkill {
  protected static override readonly toolTarget: ToolTarget = "codexcli-plugin";

  static override getSettablePaths(): ToolSkillSettablePaths {
    return { relativeDirPath: CODEXCLI_PLUGIN_SKILLS_DIR };
  }
}
