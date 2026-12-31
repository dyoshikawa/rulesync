import { basename, dirname, extname, join } from "node:path";

import {
  FX_AGENT_PROFILE_FILE_NAME,
  FX_AGENT_PROMPT_FILE_NAME,
  FX_AGENTS_DIR_PATH,
} from "../../constants/fx-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent, readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { omitPrototypePollutionKeys } from "../../utils/prototype-pollution.js";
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
 * The keys of fx's `profile.json`. fx ignores keys it does not know, so the
 * schema stays loose and every other key is carried through the `fx:` section.
 * @see https://fx.sh/docs/configure-fx/agent-profiles.md
 */
const FxProfileSchema = v.looseObject({
  description: v.optional(v.string()),
  tools: v.optional(v.array(v.string())),
  mcp_servers: v.optional(v.array(v.string())),
  permission_mode: v.optional(v.string()),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
  prompt: v.optional(v.string()),
});

type FxProfile = v.InferOutput<typeof FxProfileSchema>;

/** Profile names fx accepts: lowercase letters, digits, `-` and `_`, at most 64 characters. */
const FX_PROFILE_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;

/** fx always uses its own `main` profile and ignores a `main` folder. */
const FX_RESERVED_PROFILE_NAME = "main";

export type FxSubagentParams = {
  /** The parsed `profile.json`; `undefined` for the companion `prompt.md`. */
  profile?: FxProfile;
  /** The instructions from the sibling `prompt.md`, read on import. */
  prompt?: string;
} & AiFileParams;

function parseProfile(fileContent: string, path: string): FxProfile {
  let json: unknown;
  try {
    json = JSON.parse(blankBom(fileContent));
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${formatError(error)}`, { cause: error });
  }
  const result = v.safeParse(FxProfileSchema, json);
  if (!result.success) {
    throw new Error(`Invalid fx agent profile in ${path}: ${formatError(result.error)}`);
  }
  return result.data;
}

function profileDirName(rulesyncSubagent: RulesyncSubagent): string {
  const relativeFilePath = rulesyncSubagent.getRelativeFilePath();
  return basename(relativeFilePath, extname(relativeFilePath));
}

/**
 * Subagent generator for **fx**. Each subagent becomes an agent profile, a
 * folder named after the subagent file holding:
 *
 * - `profile.json`: the `description` (fx does not load a profile without
 *   one), with the `fx:` section merged on top, so `tools`, `mcp_servers`,
 *   `model`, `effort`, `prompt` and `permission_mode` can be set there;
 * - `prompt.md`: the body, which fx appends to its system prompt (or uses in
 *   its place with `prompt: "replace"`). It is written even for an empty
 *   body, so instructions from an earlier generation never linger.
 *
 * Project profiles live in `.fx/agents/<name>/` and user profiles in
 * `~/.fx/agents/<name>/`. fx ignores `permission_mode` in a project profile, so
 * it is dropped there with a warning. Rulesync treats every profile folder in
 * those directories as its own: `--delete` removes the `profile.json` and
 * `prompt.md` of any profile it did not generate, hand-written ones included.
 *
 * @see https://fx.sh/docs/configure-fx/agent-profiles.md
 */
export class FxSubagent extends ToolSubagent {
  private readonly profile: FxProfile | undefined;
  private readonly prompt: string | undefined;

  constructor({ profile, prompt, ...rest }: FxSubagentParams) {
    if (rest.validate !== false && profile !== undefined) {
      const result = v.safeParse(FxProfileSchema, profile);
      if (!result.success) {
        throw new Error(
          `Invalid fx agent profile in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }
    super(rest);
    this.profile = profile;
    this.prompt = prompt;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return { relativeDirPath: FX_AGENTS_DIR_PATH };
  }

  /** True for the companion `<name>/prompt.md` file. */
  isPromptFile(): boolean {
    return this.profile === undefined;
  }

  getProfile(): FxProfile | undefined {
    return this.profile;
  }

  private getProfileDirName(): string {
    return basename(dirname(this.getRelativeFilePath()));
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const dirName = this.getProfileDirName();
    const { description, ...section } = this.profile ?? {};

    const frontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"],
      name: dirName,
      ...(description !== undefined && description !== "" && { description }),
      ...(Object.keys(section).length > 0 && { fx: section }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter,
      body: this.prompt ?? "",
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
  }: ToolSubagentFromRulesyncSubagentParams): FxSubagent {
    const frontmatter = rulesyncSubagent.getFrontmatter();
    const relativeFilePath = rulesyncSubagent.getRelativeFilePath();
    const { permission_mode: permissionMode, ...section } = omitPrototypePollutionKeys(
      this.getToolSectionForTarget({ rulesyncSubagent, toolTarget: "fx", logger }),
    );
    if (!global && permissionMode !== undefined) {
      warnWithFallback(
        logger,
        `fx subagent ${relativeFilePath}: dropped "permission_mode", which fx ignores in a ` +
          "project profile. Generate it with --global to write it to ~/.fx/agents/.",
      );
    }

    const profile: FxProfile = {
      ...(frontmatter.description !== undefined && { description: frontmatter.description }),
      ...section,
      ...(global && permissionMode !== undefined && { permission_mode: permissionMode }),
    } as FxProfile;
    if (typeof profile.description !== "string" || profile.description === "") {
      warnWithFallback(
        logger,
        `fx subagent ${relativeFilePath} has no description, which fx requires to load a ` +
          `profile; using its name "${frontmatter.name}" instead.`,
      );
      profile.description = frontmatter.name;
    }

    return new FxSubagent({
      outputRoot,
      profile,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: join(profileDirName(rulesyncSubagent), FX_AGENT_PROFILE_FILE_NAME),
      fileContent: `${JSON.stringify(profile, null, 2)}\n`,
      validate,
      global,
    });
  }

  /**
   * Emits each profile's `profile.json` plus its `prompt.md` (empty for an
   * empty body). A subagent whose file name is not a valid fx profile name, or
   * is `main` (always fx's own profile), is skipped with a warning.
   */
  static fromRulesyncSubagents({
    outputRoot = process.cwd(),
    rulesyncSubagents,
    global = false,
    logger,
  }: {
    outputRoot?: string;
    rulesyncSubagents: RulesyncSubagent[];
    global?: boolean;
    logger?: Logger;
  }): FxSubagent[] {
    return rulesyncSubagents.flatMap((rulesyncSubagent) => {
      const sourcePath = rulesyncSubagent.getRelativeFilePath();
      const name = profileDirName(rulesyncSubagent);
      if (!FX_PROFILE_NAME_PATTERN.test(name)) {
        warnWithFallback(
          logger,
          `Skipping fx subagent ${sourcePath}: "${name}" is not a valid fx profile name ` +
            "(lowercase letters, digits, '-' and '_', at most 64 characters). Rename the subagent file.",
        );
        return [];
      }
      if (name === FX_RESERVED_PROFILE_NAME) {
        warnWithFallback(
          logger,
          `Skipping fx subagent ${sourcePath}: fx always uses its own "${FX_RESERVED_PROFILE_NAME}" ` +
            "profile and ignores a folder of that name. Rename the subagent file.",
        );
        return [];
      }

      const profileFile = FxSubagent.fromRulesyncSubagent({
        outputRoot,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        rulesyncSubagent,
        global,
        logger,
      });
      const body = rulesyncSubagent.getBody();
      return [
        profileFile,
        new FxSubagent({
          outputRoot,
          relativeDirPath: FxSubagent.getSettablePaths({ global }).relativeDirPath,
          relativeFilePath: join(name, FX_AGENT_PROMPT_FILE_NAME),
          fileContent: body === "" || body.endsWith("\n") ? body : `${body}\n`,
          validate: false,
          global,
        }),
      ];
    });
  }

  validate(): ValidationResult {
    if (this.profile === undefined) {
      return { success: true, error: null };
    }
    const result = v.safeParse(FxProfileSchema, this.profile);
    return result.success
      ? { success: true, error: null }
      : { success: false, error: new Error(formatError(result.error)) };
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({ rulesyncSubagent, toolTarget: "fx" });
  }

  /** Reads `<name>/profile.json` and the sibling `prompt.md`, when there is one. */
  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<FxSubagent> {
    const relativeDirPath = this.getSettablePaths({ global }).relativeDirPath;
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const profile = parseProfile(fileContent, filePath);
    const prompt = await readFileContentOrNull(join(dirname(filePath), FX_AGENT_PROMPT_FILE_NAME));

    return new FxSubagent({
      outputRoot,
      profile,
      ...(prompt !== null && { prompt: prompt.trim() }),
      relativeDirPath,
      relativeFilePath,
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
  }: ToolSubagentForDeletionParams): FxSubagent {
    return new FxSubagent({
      outputRoot,
      ...(basename(relativeFilePath) === FX_AGENT_PROFILE_FILE_NAME && { profile: {} }),
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
