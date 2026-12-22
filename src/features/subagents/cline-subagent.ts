import { join } from "node:path";

import { CLINE_AGENTS_DIR_PATH } from "../../constants/cline-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// Cline agent config files are YAML documents (`.yaml`/`.yml`) made of a YAML
// frontmatter block (`name` required, `description` required) followed by the
// system prompt body. Cline's loaders parse the frontmatter and treat the body
// after the closing `---` as the agent system prompt.
// Confirmed against the Cline source:
//   - apps/vscode/src/core/task/tools/subagent/AgentConfigLoader.ts
//     (`isYamlFile`, `parseAgentConfigFromYaml` → body becomes `systemPrompt`)
//   - sdk/packages/shared/src/storage/paths.ts
//     (`resolveAgentConfigSearchPaths` → `.cline/agents` project +
//      `~/.cline/agents` global)
// looseObject preserves unknown keys so future fields round-trip cleanly.
const ClineSubagentFrontmatterSchema = v.looseObject({
  name: v.pipe(v.string(), v.minLength(1)),
  // Cline's ConfiguredAgentFrontmatterSchema requires a non-empty description
  // (cli-v3.0.23+): a missing or empty value makes parseConfiguredAgentConfig
  // throw and the agent is silently skipped, so the schema matches upstream.
  description: v.pipe(v.string(), v.minLength(1)),
  // Typed optional fields of the same upstream schema (unknown future keys
  // still pass through the looseObject).
  tools: v.optional(v.union([v.string(), v.array(v.string())])),
  skills: v.optional(v.union([v.string(), v.array(v.string())])),
  providerId: v.optional(v.string()),
  modelId: v.optional(v.string()),
  maxIterations: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
});

type ClineSubagentFrontmatter = v.InferOutput<typeof ClineSubagentFrontmatterSchema>;

type ClineSubagentParams = {
  frontmatter: ClineSubagentFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & { fileContent?: string };

/**
 * Cline subagents (file-based agent definitions).
 *
 * Agents live under `.cline/agents/` (workspace/project) and `~/.cline/agents/`
 * (user/global). Both scopes use the same relative path; the global variant is
 * resolved against the home directory by the caller. Each agent is a YAML file
 * (`<name>.yaml`) with a YAML frontmatter block and a system prompt body.
 *
 * @see https://github.com/cline/cline/blob/main/apps/vscode/src/core/task/tools/subagent/AgentConfigLoader.ts
 * @see https://github.com/cline/cline/blob/main/sdk/packages/shared/src/storage/paths.ts
 */
export class ClineSubagent extends ToolSubagent {
  private readonly frontmatter: ClineSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: ClineSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(ClineSubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: fileContent ?? stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: CLINE_AGENTS_DIR_PATH,
    };
  }

  getFrontmatter(): ClineSubagentFrontmatter {
    return this.frontmatter;
  }

  /**
   * `reviewer.yaml` and `reviewer.yml` both convert to the canonical
   * `reviewer.md`, so they must share one import identity — otherwise the pair
   * passes the duplicate check and the later one silently overwrites the
   * earlier in `.rulesync/subagents/` (mirrors KimiCodeSubagent).
   */
  override getImportIdentity(): string {
    return this.getRelativeFilePath().replace(/\.ya?ml$/, "");
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, ...rest } = this.frontmatter;

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name,
      description,
      // Round-trip any tool-specific/future fields through a cline section.
      ...(Object.keys(rest).length > 0 && { cline: rest }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      // Cline agents use a `.yaml` extension; rulesync subagents are `.md`.
      relativeFilePath: this.getRelativeFilePath().replace(/\.ya?ml$/, ".md"),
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
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const clineSection = this.getToolSectionForTarget({
      rulesyncSubagent,
      logger,
      toolTarget: "cline",
    });

    const clineFrontmatter: ClineSubagentFrontmatter = {
      name: rulesyncFrontmatter.name,
      // Cline refuses to load an agent without a non-empty description, so a
      // canonical subagent that omits one gets a minimal fallback rather than
      // a file Cline cannot load.
      description: rulesyncFrontmatter.description || `${rulesyncFrontmatter.name} subagent`,
      ...clineSection,
    };

    const body = rulesyncSubagent.getBody();
    const fileContent = stringifyFrontmatter(body, clineFrontmatter, {
      avoidBlockScalars: true,
    });
    const paths = this.getSettablePaths({ global });

    return new ClineSubagent({
      outputRoot,
      frontmatter: clineFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      // rulesync subagents are `.md`; Cline agents must be `.yaml`.
      relativeFilePath: rulesyncSubagent.getRelativeFilePath().replace(/\.md$/, ".yaml"),
      fileContent,
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: ClineSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "cline",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<ClineSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    // Import leniency: earlier rulesync versions emitted agents without a
    // description (Cline skips them, so nothing is lost by repairing). Filling
    // the same fallback the generate side uses keeps one legacy file from
    // aborting the whole import run, and the next generate writes a loadable
    // file. A missing/empty name is still a hard error - there is nothing to
    // repair it from.
    if (
      typeof frontmatter.name === "string" &&
      frontmatter.name.length > 0 &&
      (typeof frontmatter.description !== "string" || frontmatter.description.length === 0)
    ) {
      frontmatter.description = `${frontmatter.name} subagent`;
    }

    const result = v.safeParse(ClineSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new ClineSubagent({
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
  }: ToolSubagentForDeletionParams): ClineSubagent {
    return new ClineSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { name: "", description: "" },
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
