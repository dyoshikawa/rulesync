import { basename, join } from "node:path";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import type { OrderedKeyPaths } from "../../utils/content-equivalence.js";
import { formatError } from "../../utils/error.js";
import { validateFrontmatterSchema } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { PERMISSION_MAP_ORDERED_KEYS } from "../shared/shared-config-gateway.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import { ToolSubagent } from "./tool-subagent.js";

const OpenCodeStyleSubagentFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  mode: v.optional(v.string(), "subagent"),
  name: v.optional(v.string()),
});

export type OpenCodeStyleSubagentFrontmatter = v.InferOutput<
  typeof OpenCodeStyleSubagentFrontmatterSchema
>;

export type OpenCodeStyleSubagentParams = {
  frontmatter: OpenCodeStyleSubagentFrontmatter;
  body: string;
} & AiFileParams;

export abstract class OpenCodeStyleSubagent extends ToolSubagent {
  protected readonly frontmatter: OpenCodeStyleSubagentFrontmatter;
  protected readonly body: string;

  constructor({ frontmatter, body, ...rest }: OpenCodeStyleSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(OpenCodeStyleSubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  protected abstract getToolTarget(): Extract<
    ToolTarget,
    "opencode" | "opencodev1" | "kilo" | "mimocode"
  >;

  getFrontmatter(): OpenCodeStyleSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  /**
   * OpenCode 1.x and its forks (MiMo Code, Kilo) apply an agent's last
   * matching `permission` rule, in key order across keys and within each key,
   * after turning each legacy `tools` entry into a rule in its key order, so
   * the same frontmatter in another key order is not up to date. The agent is
   * written as authored, so `--check` reports a file on disk whose order
   * drifted from it. OpenCode 2.x writes an ordered `permissions` array,
   * compared in order anyway.
   *
   * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/core/src/v1/config/agent.ts
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return [...PERMISSION_MAP_ORDERED_KEYS.map((key) => [key]), ["tools"]];
  }

  /**
   * The frontmatter whose fields `toRulesyncSubagent` carries into the
   * rulesync tool section. Subclasses may respell it for their tool version.
   */
  protected getImportFrontmatter(): OpenCodeStyleSubagentFrontmatter {
    return this.frontmatter;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { description, mode, name, ...toolSection } = this.getImportFrontmatter();
    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name: name ?? basename(this.getRelativeFilePath(), ".md"),
      description,
      [this.getToolTarget()]: { mode, ...toolSection },
    };

    return new RulesyncSubagent({
      outputRoot: ".", // RulesyncSubagent outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  validate(): ValidationResult {
    return validateFrontmatterSchema({
      schema: OpenCodeStyleSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }
}
