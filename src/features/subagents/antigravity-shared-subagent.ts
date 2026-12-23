import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  ANTIGRAVITY_AGENTS_DIR_PATH,
  ANTIGRAVITY_GLOBAL_AGENTS_DIR_PATH,
} from "../../constants/antigravity-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  parseGeneratedSubagentFrontmatter,
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

/**
 * Frontmatter of an Antigravity custom agent (Markdown format, CLI v1.1.6+).
 *
 * `name` and `description` are required upstream; the rest are optional and
 * documented with defaults (`tools: []`, `mainAgent: true`, `subagent: true`,
 * `model: inherit`, `commandExecutionPolicy: sandbox`, `mcpServers: []`,
 * `skills`/`plugins`: `[]`). Keys that appear only in release notes — `hidden`,
 * the per-kind `inheritMcp` (v1.1.6, replaced by the single
 * `inheritCustomizations` switch in CLI v1.1.14), `rules`, `agents`, `hooks`,
 * `excludeDefaultComponents` — are accepted as verbatim passthrough without any
 * behavior modeled around them. `looseObject` keeps unknown future fields
 * round-tripping.
 *
 * @see https://antigravity.google/docs/subagents
 */
const AntigravitySubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.pipe(v.string(), v.minLength(1)),
  tools: v.optional(v.array(v.string())),
  mainAgent: v.optional(v.boolean()),
  subagent: v.optional(v.boolean()),
  model: v.optional(v.string()),
  commandExecutionPolicy: v.optional(v.string()),
  mcpServers: v.optional(v.array(v.unknown())),
  skills: v.optional(v.array(v.string())),
  plugins: v.optional(v.array(v.string())),
  hidden: v.optional(v.boolean()),
  inheritMcp: v.optional(v.boolean()),
});

export type AntigravitySubagentFrontmatter = v.InferOutput<
  typeof AntigravitySubagentFrontmatterSchema
>;

/**
 * Tool-specific rulesync sections every writer of the shared
 * `.agents/agents/<name>.md` file merges, in increasing precedence order.
 */
export const ANTIGRAVITY_SHARED_SUBAGENT_SECTION_KEYS = [
  "antigravity-ide",
  "antigravity-cli",
] as const satisfies readonly ToolTarget[];

/**
 * Tool-specific rulesync sections every writer of the project
 * `.agents/agents/<name>.md` file merges, in increasing precedence order.
 *
 * Muse Code loads its project agents from the same directory, so its section
 * is merged into the shared file too, below the Antigravity blocks: a key both
 * set keeps the Antigravity value the file carried before Muse Code joined.
 * GitLab Duo workspace subagents load from the same directory as well; its
 * section joined last, so it sits lowest and every value the file carried
 * before is kept. Global agents live in per-tool directories, so this list
 * applies to the project file only.
 */
export const AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS = [
  "gitlabduo",
  "musecode",
  ...ANTIGRAVITY_SHARED_SUBAGENT_SECTION_KEYS,
] as const satisfies readonly ToolTarget[];

/**
 * The section of the shared `.agents/agents/` merge whose value for `key` ends
 * up in the file: the highest-precedence section of
 * {@link AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS} that sets it.
 */
export function findWinningSharedSubagentSection({
  rulesyncFrontmatter,
  key,
}: {
  rulesyncFrontmatter: Record<string, unknown>;
  key: string;
}): ToolTarget | undefined {
  return AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS.toReversed().find((sectionKey) => {
    const section = rulesyncFrontmatter[sectionKey];
    return isPlainObject(section) && section[key] !== undefined;
  });
}

/**
 * Warn for every key of the `toolTarget` block that a higher-precedence block
 * of the shared `.agents/agents/` merge overrides with a different value, so
 * the file on disk does not carry what that block asked for. `name` and
 * `description` are skipped: the rulesync values of those are always written.
 */
export function warnAboutOverriddenSharedSubagentKeys({
  rulesyncFrontmatter,
  toolTarget,
  toolLabel,
  relativeFilePath,
  logger,
}: {
  rulesyncFrontmatter: Record<string, unknown>;
  toolTarget: ToolTarget;
  toolLabel: string;
  relativeFilePath: string;
  logger?: Logger;
}): void {
  const ownSection = rulesyncFrontmatter[toolTarget];
  if (!isPlainObject(ownSection)) {
    return;
  }
  for (const key of Object.keys(ownSection)) {
    if (key === "name" || key === "description") {
      continue;
    }
    const winningSection = findWinningSharedSubagentSection({ rulesyncFrontmatter, key });
    if (winningSection === undefined || winningSection === toolTarget) {
      continue;
    }
    const winningValue = (rulesyncFrontmatter[winningSection] as Record<string, unknown>)[key];
    if (!isDeepStrictEqual(winningValue, ownSection[key])) {
      logger?.warn(
        `${toolLabel} subagent ${relativeFilePath}: '${key}' from the ${toolTarget} block is ` +
          `overridden by the ${winningSection} block in the shared .agents/agents/ file.`,
      );
    }
  }
}

export type AntigravitySharedSubagentParams = {
  frontmatter: AntigravitySubagentFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & { fileContent?: string };

/**
 * Build the frontmatter an `.agents/agents/<name>.md` file carries.
 *
 * That path is shared: every Antigravity target writes it, and so does the
 * simulated `agentsmd` target, which has no format of its own. Exporting the
 * construction — rather than letting each writer assemble its own — is what
 * keeps the file identical whichever target runs last, the same arrangement
 * `toSpecConformantAgentSkillFields` already gives `.agents/skills/`.
 *
 * `sectionKeys` are the rulesync frontmatter sections to merge, in increasing
 * precedence order; `toolTarget` only names the writer in the error message.
 *
 * The `Antigravity` in the name is deliberate rather than vendor-neutral: unlike
 * `.agents/skills/`, which has a published cross-vendor spec that
 * `toSpecConformantAgentSkillFields` is named after, `.agents/agents/` has no
 * spec of its own. The frontmatter written here *is* Antigravity's schema, and
 * `agentsmd` emits it precisely because it has no format of its own to emit.
 */
export function toAntigravitySubagentFrontmatter({
  rulesyncSubagent,
  sectionKeys,
  toolTarget,
}: {
  rulesyncSubagent: RulesyncSubagent;
  sectionKeys: readonly ToolTarget[];
  toolTarget: ToolTarget;
}): AntigravitySubagentFrontmatter {
  const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
  const sections = sectionKeys.map((key) => ({ key, value: rulesyncFrontmatter[key] }));
  // A scalar section would be spread into index keys by `Object.assign`
  // (`"abc"` becoming `'0': a, '1': b, '2': c`) and, the schema being loose,
  // reach the generated file as junk frontmatter. Reject it instead, on the same
  // fail-closed path an invalid section value takes below. `null` -- what a key
  // written with no value parses to -- is "unspecified", not junk, and keeps
  // being absorbed by the `?? {}` below, as it is for every other target.
  const invalidSection = sections.find(
    ({ value }) => value !== undefined && value !== null && !isPlainObject(value),
  );
  if (invalidSection) {
    throw new Error(
      `Invalid ${toolTarget} subagent frontmatter in ${rulesyncSubagent.getRelativeFilePath()}: ` +
        `'${invalidSection.key}' must be a table of frontmatter keys.`,
    );
  }

  const mergedSection = Object.assign({}, ...sections.map(({ value }) => value ?? {})) as Record<
    string,
    unknown
  >;
  const { name: _name, description: _description, ...toolSection } = mergedSection;

  const rawFrontmatter = {
    name: rulesyncFrontmatter.name,
    // Antigravity refuses to load an agent without a description, so a
    // canonical file that omits it gets a minimal generated one rather than
    // an inert output file. Trimmed because an empty `name` would otherwise
    // leave a leading space in the generated description.
    description: rulesyncFrontmatter.description || `${rulesyncFrontmatter.name} subagent`.trim(),
    ...toolSection,
  };

  return parseGeneratedSubagentFrontmatter({
    schema: AntigravitySubagentFrontmatterSchema,
    frontmatter: rawFrontmatter,
    toolTarget,
    rulesyncSubagent,
  });
}

/**
 * Render the bytes an `.agents/agents/<name>.md` file carries.
 *
 * Frontmatter construction alone is not enough to keep the shared file
 * identical between writers — the serialization has to match too, so it lives
 * here rather than being hand-copied at each call site.
 */
export function stringifyAntigravitySubagentFile({
  body,
  frontmatter,
}: {
  body: string;
  frontmatter: AntigravitySubagentFrontmatter;
}): string {
  return stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });
}

/**
 * Shared custom-agent (subagent) implementation for Google Antigravity 2.0,
 * used by the IDE, the CLI and plugin bundles.
 *
 * Antigravity discovers agents at `.agents/agents/<name>.md` (project) and
 * `~/.gemini/config/agents/<name>.md` (global, shared by the IDE and the CLI
 * exactly like `~/.gemini/config/hooks.json`). The directory form
 * (`<name>/agent.md`) is an equivalent alternative upstream; rulesync emits and
 * imports the flat file form. The body after the frontmatter is the agent's
 * system prompt.
 *
 * Concrete subclasses only supply the rulesync target name they answer to via
 * {@link AntigravitySharedSubagent.getToolTarget} and, where the shared file is
 * not involved, the sections they read via
 * {@link AntigravitySharedSubagent.getReadSectionKeys}.
 *
 * @see https://antigravity.google/docs/subagents
 */
export class AntigravitySharedSubagent extends ToolSubagent {
  private readonly frontmatter: AntigravitySubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: AntigravitySharedSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(AntigravitySubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: fileContent ?? stringifyAntigravitySubagentFile({ body, frontmatter }),
    });
    this.frontmatter = frontmatter;
    this.body = body;
  }

  /** The rulesync target name this subagent answers to. */
  protected static getToolTarget(): ToolTarget {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Tool-specific sections this target reads, in increasing precedence order.
   *
   * `antigravity-ide` and `antigravity-cli` write the very same file, so a
   * target that read only its own section would silently drop the other's keys
   * — and which one survived would depend on `--targets` order. Every target
   * therefore merges the shared `antigravity-ide` → `antigravity-cli` sections
   * (the CLI block wins, matching the fixed order the MCP feature already uses
   * for the same shared-output reason), and the plugin target layers its own
   * section on top of that. The project file is also read by Muse Code and
   * GitLab Duo, so in project scope the `gitlabduo` and `musecode` sections
   * are merged underneath (see
   * {@link AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS}). Only `getToolTarget()`
   * decides which section an import writes back into.
   */
  protected static getReadSectionKeys({ global = false }: { global?: boolean } = {}): ToolTarget[] {
    return global
      ? [...ANTIGRAVITY_SHARED_SUBAGENT_SECTION_KEYS]
      : [...AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS];
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: global ? ANTIGRAVITY_GLOBAL_AGENTS_DIR_PATH : ANTIGRAVITY_AGENTS_DIR_PATH,
    };
  }

  getFrontmatter(): AntigravitySubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, ...restFields } = this.frontmatter;

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name,
      description,
      // `tools` / `model` and every tool-specific key round-trip through the
      // section named after the target that read the file; every Antigravity
      // target reads that section back (see getReadSectionKeys), so importing
      // through one target and generating for another loses nothing.
      ...(Object.keys(restFields).length > 0 && {
        [(this.constructor as typeof AntigravitySharedSubagent).getToolTarget()]: restFields,
      }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const sectionKeys = this.getReadSectionKeys({ global });
    const frontmatter = toAntigravitySubagentFrontmatter({
      rulesyncSubagent,
      sectionKeys,
      toolTarget: this.getToolTarget(),
    });
    if (this.getToolTarget() !== "gitlabduo" && sectionKeys.includes("gitlabduo")) {
      this.warnAboutKeysFromGitlabduoSection({ rulesyncSubagent, logger });
    }
    const body = rulesyncSubagent.getBody();
    const paths = this.getSettablePaths({ global });

    return new this({
      outputRoot,
      frontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      fileContent: stringifyAntigravitySubagentFile({ body, frontmatter }),
      validate,
      global,
    });
  }

  /**
   * The `gitlabduo` block sits lowest in the shared `.agents/agents/` merge, so
   * a key only it sets (typically `tools`, named after GitLab Duo's Developer
   * Flow tools) reaches the file every other writer of that path produces too.
   * Say so on those writers, where the value may not name tools they know.
   *
   * Which block wins a key does not depend on the writer, so the message names
   * no writer and is emitted once per run, not once per enabled writer.
   */
  private static warnAboutKeysFromGitlabduoSection({
    rulesyncSubagent,
    logger,
  }: {
    rulesyncSubagent: RulesyncSubagent;
    logger?: Logger;
  }): void {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const gitlabduoSection = rulesyncFrontmatter.gitlabduo;
    if (!isPlainObject(gitlabduoSection)) {
      return;
    }
    const keysFromGitlabduo = Object.keys(gitlabduoSection).filter(
      (key) =>
        key !== "name" &&
        key !== "description" &&
        findWinningSharedSubagentSection({ rulesyncFrontmatter, key }) === "gitlabduo",
    );
    if (keysFromGitlabduo.length === 0) {
      return;
    }
    const single = keysFromGitlabduo.length === 1;
    const otherReaders = AGENTS_DIR_SHARED_SUBAGENT_SECTION_KEYS.filter(
      (sectionKey) => sectionKey !== "gitlabduo",
    );
    warnOnceWithFallback(
      logger,
      `Subagent ${rulesyncSubagent.getRelativeFilePath()}: ` +
        `${keysFromGitlabduo.map((key) => `'${key}'`).join(", ")} in the shared .agents/agents/ ` +
        `file ${single ? "comes" : "come"} from the gitlabduo block, so ` +
        `${otherReaders.join(", ")} read GitLab Duo's value too (setting ` +
        `${single ? "it" : "them"} in one of their blocks replaces the value for every ` +
        "reader of that file).",
    );
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: AntigravitySubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: this.getToolTarget(),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<AntigravitySharedSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(AntigravitySubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolSubagentForDeletionParams): AntigravitySharedSubagent {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { name: "", description: "" },
      body: "",
      fileContent: "",
      validate: false,
      global,
    });
  }
}
