import { basename, extname, join, resolve } from "node:path";

import {
  OPENHANDS_AGENTS_DIR_PATH,
  OPENHANDS_PERSISTENCE_DIR_ENV,
} from "../../constants/openhands-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolSubagent } from "./frontmatter-markdown-subagent.js";
import type {
  ToolSubagent,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// OpenHands file-based agent frontmatter. `name` falls back to the file name
// upstream; rulesync always writes it and fills it from the file name on
// import. The remaining keys are the documented optional fields; unknown keys
// pass through so newer OpenHands releases keep round-tripping.
// `permission_mode` is checked here because OpenHands refuses to load an agent
// whose value is not one of the three modes.
// @see https://docs.openhands.dev/sdk/guides/agent-file-based
// @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/subagent/schema.py
const OpenhandsSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  model: v.optional(v.string()),
  color: v.optional(v.string()),
  tools: v.optional(v.union([v.string(), v.array(v.string())])),
  skills: v.optional(v.union([v.string(), v.array(v.string())])),
  max_iteration_per_run: v.optional(v.number()),
  max_budget_per_run: v.optional(v.number()),
  permission_mode: v.optional(v.picklist(["always_confirm", "never_confirm", "confirm_risky"])),
  profile_store_dir: v.optional(v.string()),
});

type OpenhandsSubagentFrontmatter = v.InferOutput<typeof OpenhandsSubagentFrontmatterSchema>;

/** Loggers already told about `OH_PERSISTENCE_DIR`, so one run warns once. */
const warnedRelocationLoggers = new WeakSet<Logger>();

/**
 * OpenHands file-based agent: a Markdown file with YAML frontmatter under
 * `.openhands/agents/` (project) or `~/.openhands/agents/` (user). Keys under
 * the `openhands:` section of a rulesync subagent (`tools`, `model`, `skills`,
 * `max_iteration_per_run`, `permission_mode`, ...) are copied into the
 * frontmatter verbatim. Like OpenHands, `README.md` in the directory is not
 * an agent: it is neither imported nor deleted.
 */
export class OpenhandsSubagent extends FrontmatterMarkdownToolSubagent<OpenhandsSubagentFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // Same relative path in both scopes; global mode resolves it under the
    // home directory (`~/.openhands/agents/`).
    return {
      relativeDirPath: OPENHANDS_AGENTS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "openhands";
  }

  protected static override getFrontmatterSchema() {
    return OpenhandsSubagentFrontmatterSchema;
  }

  /** OpenHands skips `README.md` (any case) in its agents directories. */
  static async isFileOwned({ relativeFilePath }: { relativeFilePath: string }): Promise<boolean> {
    return basename(relativeFilePath).toLowerCase() !== "readme.md";
  }

  static override fromRulesyncSubagent(
    params: ToolSubagentFromRulesyncSubagentParams,
  ): ToolSubagent {
    const { global = false, outputRoot = process.cwd(), logger } = params;
    if (global) {
      warnRelocatedUserAgents({
        agentsDir: join(outputRoot, OPENHANDS_AGENTS_DIR_PATH),
        logger,
      });
    }
    return super.fromRulesyncSubagent(params);
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<OpenhandsSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);

    // OpenHands names an agent without `name` after its file.
    const rawName = isRecord(frontmatter) ? frontmatter.name : undefined;
    const withName = {
      ...frontmatter,
      name:
        rawName === undefined || rawName === null || rawName === ""
          ? basename(relativeFilePath, extname(relativeFilePath))
          : rawName,
    };
    const result = v.safeParse(OpenhandsSubagentFrontmatterSchema, withName);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new OpenhandsSubagent({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: body.trim(),
      fileContent,
      validate,
      global,
    });
  }
}

/**
 * Warn once in global mode when `OH_PERSISTENCE_DIR` points OpenHands at
 * another user directory than the `~/.openhands/agents/` rulesync writes.
 */
function warnRelocatedUserAgents({
  agentsDir,
  logger,
}: {
  agentsDir: string;
  logger: Logger | undefined;
}): void {
  const persistenceDir = process.env[OPENHANDS_PERSISTENCE_DIR_ENV];
  if (!persistenceDir || logger === undefined || warnedRelocationLoggers.has(logger)) {
    return;
  }
  const userAgentsDir = join(persistenceDir, "agents");
  if (resolve(userAgentsDir) === resolve(agentsDir)) {
    return;
  }
  warnedRelocationLoggers.add(logger);
  logger.warn(
    `${OPENHANDS_PERSISTENCE_DIR_ENV} is set, so OpenHands reads user-level agents from ` +
      `${quoteForLog(userAgentsDir)}, not from the generated ${quoteForLog(agentsDir)}. ` +
      "Copy or link the generated files there.",
  );
}
