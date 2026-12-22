import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { RulesyncCommandFrontmatter } from "./rulesync-command.js";

const SimulatedCommandFrontmatterSchema = v.object({
  description: v.optional(v.string()),
});

export type SimulatedCommandFrontmatter = v.InferOutput<typeof SimulatedCommandFrontmatterSchema>;

export abstract class SimulatedCommand extends FrontmatterMarkdownToolCommand<SimulatedCommandFrontmatter> {
  protected static override getFrontmatterSchema() {
    return SimulatedCommandFrontmatterSchema;
  }

  protected static override toToolFrontmatter(
    rulesyncFrontmatter: RulesyncCommandFrontmatter,
  ): SimulatedCommandFrontmatter {
    return {
      description: rulesyncFrontmatter.description,
    };
  }

  protected override toRulesyncFrontmatter(): RulesyncCommandFrontmatter {
    throw new Error("Not implemented because it is a SIMULATED file.");
  }
}
