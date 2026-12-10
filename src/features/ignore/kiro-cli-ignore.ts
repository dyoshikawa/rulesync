import { ToolTarget } from "../../types/tool-targets.js";
import { KiroIgnore } from "./kiro-ignore.js";

/**
 * Ignore file generator for the **Kiro CLI**: the same `.kiroignore` /
 * `~/.kiro/settings/kiroignore` as {@link KiroIgnore}, except that the global
 * file follows `KIRO_HOME`, which only the Kiro CLI documents.
 */
export class KiroCliIgnore extends KiroIgnore {
  protected static override getToolTarget(): ToolTarget {
    return "kiro-cli";
  }
}
