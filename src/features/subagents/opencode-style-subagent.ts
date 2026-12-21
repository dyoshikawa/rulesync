import { basename, join } from "node:path";

import { z } from "zod/mini";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import type { OrderedKeyPaths } from "../../utils/content-equivalence.js";
import { formatError } from "../../utils/error.js";
import { validateFrontmatterSchema } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { orderOpencodeAgentPermission } from "../permissions/opencode-agent-permission-order.js";
import {
  describeOpencodeRule,
  findOverriddenOpencodeRestrictions,
  type OpencodeRule,
} from "../permissions/opencode-overridden-rules.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import { ToolSubagent } from "./tool-subagent.js";

const OpenCodeStyleSubagentFrontmatterSchema = z.looseObject({
  description: z.optional(z.string()),
  mode: z._default(z.string(), "subagent"),
  name: z.optional(z.string()),
});

export type OpenCodeStyleSubagentFrontmatter = z.infer<
  typeof OpenCodeStyleSubagentFrontmatterSchema
>;

export type OpenCodeStyleSubagentParams = {
  frontmatter: OpenCodeStyleSubagentFrontmatter;
  body: string;
} & AiFileParams;

/** An agent, as the warnings about its permission rules name it. */
function agentSource({
  toolTarget,
  relativeFilePath,
}: {
  toolTarget: string;
  relativeFilePath: string;
}): string {
  return `${toolTarget} subagent ${quoteValueForWarning(relativeFilePath)}`;
}

/**
 * The agent's tool section with its `tools` and `permission` written in the
 * order where the strictest rule wins, as the permissions feature writes
 * OpenCode's `permission` (see `orderOpencodeAgentPermission`), each in the
 * place it had. Canonically the stricter rule wins whatever its order, and
 * OpenCode applies the last matching rule, so an agent written as authored
 * could let a later allow override the deny before it (`{"rm *": "deny", "*":
 * "allow"}`).
 */
export function withSafeAgentPermissionOrder({
  section,
  toolTarget,
  relativeFilePath,
  raisedToV2,
  logger,
}: {
  section: Record<string, unknown>;
  toolTarget: string;
  relativeFilePath: string;
  /** Whether the section is raised into an OpenCode 2.x agent. */
  raisedToV2: boolean;
  logger?: Logger | undefined;
}): Record<string, unknown> {
  const hasPermission = Object.hasOwn(section, "permission");
  if (!Object.hasOwn(section, "tools") && !hasPermission) return section;
  const ordered = orderOpencodeAgentPermission({
    tools: section.tools,
    permission: section.permission,
    toolTarget,
    source: agentSource({ toolTarget, relativeFilePath }),
    raisedToV2,
    logger,
  });
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(section)) {
    if (key === "tools") {
      if (ordered.tools !== undefined) entries.push(["tools", ordered.tools]);
      // Toggles written into a `permission` the agent did not have take their place.
      if (!hasPermission && ordered.permission !== undefined) {
        entries.push(["permission", ordered.permission]);
      }
    } else if (key === "permission") {
      if (ordered.permission !== undefined) entries.push(["permission", ordered.permission]);
    } else {
      entries.push([key, value]);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * Warns about the deny and ask rules of an OpenCode 2.x agent's `permissions`
 * array that a later, looser rule overrides (see
 * `findOverriddenOpencodeRestrictions`). The rules raised from `tools` and
 * `permission` are ordered already; the `permissions` rules the agent states
 * itself follow them in the order written, which is the author's to choose,
 * as in OpenCode's own array.
 */
export function warnAboutOverriddenAgentRules({
  rules,
  toolTarget,
  relativeFilePath,
  logger,
}: {
  rules: readonly OpencodeRule[];
  toolTarget: string;
  relativeFilePath: string;
  logger?: Logger | undefined;
}): void {
  const overridden = findOverriddenOpencodeRestrictions(rules);
  if (overridden.length === 0) return;
  const described = overridden
    .map(
      ({ rule, overriddenBy }) =>
        `${describeOpencodeRule(rule)} (overridden by ${describeOpencodeRule(overriddenBy)})`,
    )
    .join(", ");
  logger?.warn(
    `${agentSource({ toolTarget, relativeFilePath })}: ${toolTarget} applies the last matching permission rule, so these deny/ask rules never take effect: ${described}. The agent's "permissions" rules are written as authored; write each stricter rule after the looser rule that covers it to let it win.`,
  );
}

export abstract class OpenCodeStyleSubagent extends ToolSubagent {
  protected readonly frontmatter: OpenCodeStyleSubagentFrontmatter;
  protected readonly body: string;

  constructor({ frontmatter, body, ...rest }: OpenCodeStyleSubagentParams) {
    if (rest.validate !== false) {
      const result = OpenCodeStyleSubagentFrontmatterSchema.safeParse(frontmatter);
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
   * the same frontmatter in another key order is not up to date. OpenCode 2.x
   * writes an ordered `permissions` array, compared in order anyway.
   *
   * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/core/src/v1/config/agent.ts
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return [["permission"], ["tools"]];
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
