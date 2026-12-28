import { basename, dirname, extname, join, resolve } from "node:path";

import {
  AIDERDESK_AGENT_CONFIG_FILE_NAME,
  AIDERDESK_AGENTS_DIR_PATH,
} from "../../constants/aiderdesk-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { warnWithFallback } from "../../utils/logger.js";
import { omitPrototypePollutionKeys } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

/**
 * The part of AiderDesk's `AgentProfile` rulesync maps; every other key
 * (`provider`, `model`, `toolApprovals`, `toolSettings`, `use*Tools`, ...) is
 * carried through the `aiderdesk:` section as is.
 * @see https://github.com/magiksoft/aider-desk/blob/main/resources/skills/create-agent/references/agent-profile-schema.md
 */
const AiderdeskSubagentConfigSchema = v.looseObject({
  id: v.optional(v.string()),
  name: v.optional(v.string()),
  subagent: v.optional(
    v.looseObject({
      enabled: v.optional(v.boolean()),
      description: v.optional(v.string()),
      systemPrompt: v.optional(v.string()),
    }),
  ),
});

type AiderdeskSubagentConfig = v.InferOutput<typeof AiderdeskSubagentConfigSchema>;

export type AiderdeskSubagentParams = {
  config: AiderdeskSubagentConfig;
} & Omit<AiFileParams, "fileContent">;

/**
 * Ids of AiderDesk's built-in profiles (Coder is `default`). A project profile
 * with one of these ids replaces the built-in profile in that project.
 * @see https://github.com/magiksoft/aider-desk/blob/main/packages/common/src/agent.ts
 */
const BUILT_IN_PROFILE_IDS = new Set(["default", "aider", "explorer", "reviewer"]);

/**
 * Values AiderDesk fills in for missing profile keys when it loads a profile
 * (`sanitizeAgentProfile`), plus the defaults rulesync writes itself. Import
 * drops a key that holds its default, so a profile AiderDesk has re-saved
 * does not bring every default into the `aiderdesk:` section. `provider` and
 * `model` are kept even when they match: AiderDesk's default model changes
 * between releases, so dropping them could switch the model silently.
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/agent/agent-profile-manager.ts
 */
const PROFILE_DEFAULTS: Record<string, unknown> = {
  maxIterations: 0,
  minTimeBetweenToolCalls: 0,
  enabledServers: [],
  disabledExtensionTools: [],
  customInstructions: "",
  toolApprovals: {},
  toolSettings: {},
  usePowerTools: true,
};
const SUBAGENT_DEFAULTS: Record<string, unknown> = {
  contextMemory: "off",
  color: "#3368a8",
  invocationMode: "automatic",
};
/** Keys AiderDesk sets at runtime and rulesync derives itself; never imported. */
const RUNTIME_PROFILE_KEYS = new Set(["projectDir", "ruleFiles", "isSubagent"]);

function omitDefaults(
  record: Record<string, unknown>,
  defaults: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) =>
        !Object.hasOwn(defaults, key) || JSON.stringify(value) !== JSON.stringify(defaults[key]),
    ),
  );
}

function parseConfig(fileContent: string, path: string): AiderdeskSubagentConfig {
  let json: unknown;
  try {
    json = JSON.parse(blankBom(fileContent));
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${formatError(error)}`, { cause: error });
  }
  const result = v.safeParse(AiderdeskSubagentConfigSchema, json);
  if (!result.success) {
    throw new Error(`Invalid AiderDesk agent profile in ${path}: ${formatError(result.error)}`);
  }
  // Only profiles enabled as subagents are subagents. Other profiles (the
  // user's own main-agent profiles) are left out of import and of the
  // orphan sweep (the factory's `skipInvalidFiles`).
  if (result.data.subagent?.enabled !== true) {
    throw new Error(`${path} is an AiderDesk agent profile that is not enabled as a subagent`);
  }
  return result.data;
}

/**
 * Subagent generator for **AiderDesk**. AiderDesk has no separate subagent
 * files: any agent profile (`.aider-desk/agents/<profile>/config.json`) with
 * `subagent.enabled: true` can be delegated to. rulesync writes one profile
 * per subagent, `<name>/config.json`, with:
 *
 * - `id`: the subagent file name (a project profile overrides a global profile
 *   with the same id, so the ids of AiderDesk's built-in profiles warn);
 * - `name`: the subagent `name`;
 * - `projectDir`: the absolute project path. AiderDesk treats a profile as a
 *   project profile only when `projectDir` matches the open project; without
 *   it, editing or deleting the profile in AiderDesk acts on the global
 *   `~/.aider-desk/agents/<dir>` instead;
 * - `usePowerTools: true`, so the subagent can read, search, edit and run
 *   commands (tool groups default to off, and every tool still asks for
 *   approval unless `toolApprovals` says otherwise);
 * - `subagent`: `enabled: true`, `invocationMode: "automatic"` (delegated to
 *   when the description matches, like other tools' subagents), the
 *   `description`, and the body as `systemPrompt`.
 *
 * The `aiderdesk:` section is merged on top (its `subagent` object key by
 * key), so `provider`, `model`, `toolApprovals` and the like can be set there.
 *
 * Only profiles with `subagent.enabled: true` are read back, so the orphan
 * sweep never touches the user's other profiles, `order.json` or a profile's
 * `rules/`.
 *
 * Project scope only: AiderDesk creates its built-in profiles in the global
 * `~/.aider-desk/agents/` only while that directory is empty, and an orphan
 * sweep there would delete them.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/subagents.md
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/agent/agent-profile-manager.ts
 */
export class AiderdeskSubagent extends ToolSubagent {
  private readonly config: AiderdeskSubagentConfig;

  constructor({ config, ...rest }: AiderdeskSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(AiderdeskSubagentConfigSchema, config);
      if (!result.success) {
        throw new Error(
          `Invalid AiderDesk agent profile in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }
    super({ ...rest, fileContent: `${JSON.stringify(config, null, 2)}\n` });
    this.config = config;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return { relativeDirPath: AIDERDESK_AGENTS_DIR_PATH };
  }

  getConfig(): AiderdeskSubagentConfig {
    return this.config;
  }

  /** The profile directory name, which is also the rulesync file name. */
  private getProfileDirName(): string {
    const dir = dirname(this.getRelativeFilePath());
    return dir && dir !== "." ? basename(dir) : basename(this.getRelativeFilePath(), ".json");
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const dirName = this.getProfileDirName();
    const { id, name, subagent, ...rest } = this.config;
    const { description, systemPrompt, enabled: _enabled, ...subagentRest } = subagent ?? {};

    const section: Record<string, unknown> = omitDefaults(
      Object.fromEntries(Object.entries(rest).filter(([key]) => !RUNTIME_PROFILE_KEYS.has(key))),
      PROFILE_DEFAULTS,
    );
    // AiderDesk reads a missing `usePowerTools` as off, while generation
    // writes it on, so a profile without it keeps it off across a round trip.
    if (!Object.hasOwn(rest, "usePowerTools")) section.usePowerTools = false;
    // `id` is the directory name unless the profile says otherwise.
    if (id !== undefined && id !== dirName) section.id = id;
    const subagentSection = omitDefaults(subagentRest, SUBAGENT_DEFAULTS);
    if (Object.keys(subagentSection).length > 0) section.subagent = subagentSection;

    const frontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"],
      name: name ?? dirName,
      ...(description !== undefined && description !== "" && { description }),
      ...(Object.keys(section).length > 0 && { aiderdesk: section }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter,
      body: systemPrompt ?? "",
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: `${dirName}.md`,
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
    const frontmatter = rulesyncSubagent.getFrontmatter();
    const section = omitPrototypePollutionKeys(
      this.getToolSectionForTarget({ rulesyncSubagent, toolTarget: "aiderdesk", logger }),
    );
    const { subagent: sectionSubagent, ...sectionRest } = section;
    const relativeFilePath = rulesyncSubagent.getRelativeFilePath();
    const dirName = basename(relativeFilePath, extname(relativeFilePath));

    const config: AiderdeskSubagentConfig = {
      id: dirName,
      name: frontmatter.name,
      usePowerTools: true,
      ...sectionRest,
      // Not overridable: AiderDesk compares it with the open project's path.
      ...(!global && { projectDir: resolve(outputRoot) }),
      subagent: {
        enabled: true,
        invocationMode: "automatic",
        ...(frontmatter.description !== undefined && { description: frontmatter.description }),
        systemPrompt: rulesyncSubagent.getBody(),
        ...(isPlainObject(sectionSubagent) && omitPrototypePollutionKeys(sectionSubagent)),
      },
    };

    if (config.id !== undefined && BUILT_IN_PROFILE_IDS.has(config.id)) {
      warnWithFallback(
        logger,
        `AiderDesk subagent ${relativeFilePath} has the id "${config.id}", which AiderDesk's built-in ` +
          "profile also uses; the generated project profile replaces it in this project. Rename the " +
          "subagent file or set another aiderdesk.id to keep the built-in profile.",
      );
    }

    return new AiderdeskSubagent({
      outputRoot,
      config,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: join(dirName, AIDERDESK_AGENT_CONFIG_FILE_NAME),
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    const result = v.safeParse(AiderdeskSubagentConfigSchema, this.config);
    return result.success
      ? { success: true, error: null }
      : { success: false, error: new Error(formatError(result.error)) };
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({ rulesyncSubagent, toolTarget: "aiderdesk" });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<AiderdeskSubagent> {
    const relativeDirPath = this.getSettablePaths({ global }).relativeDirPath;
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const config = parseConfig(await readFileContent(filePath), filePath);

    return new AiderdeskSubagent({
      outputRoot,
      config,
      relativeDirPath,
      relativeFilePath,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolSubagentForDeletionParams): AiderdeskSubagent {
    return new AiderdeskSubagent({
      outputRoot,
      config: {},
      relativeDirPath,
      relativeFilePath,
      validate: false,
    });
  }
}
