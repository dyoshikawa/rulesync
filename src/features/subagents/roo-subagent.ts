import { basename, join } from "node:path";

import { dump } from "js-yaml";

import { ROO_MODES_FILE_NAME } from "../../constants/roo-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { loadYaml } from "../../utils/yaml.js";
import { toAsciiSubagentId } from "./ascii-subagent-id.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import { warnAboutSharedSubagentIds } from "./shared-subagent-id.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

/**
 * Default tool groups assigned to a generated mode when the rulesync source
 * does not specify a `roo.groups` override. Mirrors Roo's built-in code mode
 * (full read/edit/command/mcp access; browser is opt-in).
 */
const DEFAULT_GROUPS = ["read", "edit", "command", "mcp"] as const;

/**
 * One entry of a mode's `groups` array. Either a bare toolset name
 * (`"read"`, `"edit"`, `"command"`, `"mcp"`, `"browser"`) or a tuple pairing a
 * toolset (in practice `"edit"`) with a file restriction object.
 * @see https://roocodeinc.github.io/Roo-Code/features/custom-modes
 */
const RooModeGroupSchema = v.union([v.string(), v.tuple([v.string(), v.looseObject({})])]);

/**
 * A single custom mode inside the `customModes` array of `.roomodes`.
 * @see https://roocodeinc.github.io/Roo-Code/features/custom-modes
 */
const RooModeSchema = v.looseObject({
  slug: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  roleDefinition: v.string(),
  whenToUse: v.optional(v.string()),
  groups: v.optional(v.array(RooModeGroupSchema)),
  customInstructions: v.optional(v.string()),
});

export type RooMode = v.InferOutput<typeof RooModeSchema>;

const RooModesFileSchema = v.looseObject({
  customModes: v.array(RooModeSchema),
});

export type RooSubagentParams = {
  modes: RooMode[];
} & Omit<AiFileParams, "fileContent">;

/**
 * Sanitize a string into a valid Roo mode slug (`^[a-zA-Z0-9-]+$`): lowercase,
 * non-alphanumeric runs collapsed to a single hyphen, leading/trailing hyphens
 * trimmed. Falls back to `"mode"` if nothing usable remains. A name with
 * non-ASCII characters also gets a short hash, see {@link toAsciiSubagentId}.
 */
export function sanitizeRooSlug(raw: string): string {
  return toAsciiSubagentId({
    name: raw,
    sanitize: (name) => {
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return slug.length > 0 ? slug : "mode";
    },
  });
}

function stringifyRooModes(modes: RooMode[]): string {
  return dump({ customModes: modes }, { lineWidth: -1, noRefs: true });
}

/**
 * Roo Code custom-modes adapter.
 *
 * Roo reads project-level custom modes from a single aggregated `.roomodes`
 * file at the workspace root (`docs.roocode.com` 301-redirects to the docs
 * below). Each rulesync subagent becomes one entry in the `customModes` array.
 * Because the native format aggregates N subagents into ONE file, every
 * `RooSubagent` instance carries the FULL `customModes` array and targets the
 * same `.roomodes` path; generation builds the aggregate once via
 * {@link RooSubagent.fromRulesyncSubagents}.
 *
 * @see https://roocodeinc.github.io/Roo-Code/features/custom-modes
 */
export class RooSubagent extends ToolSubagent {
  /** Name of the aggregated custom-modes file inside `getSettablePaths().relativeDirPath`. */
  protected static readonly modesFileName: string = ROO_MODES_FILE_NAME;

  /** Frontmatter section of a rulesync subagent that carries the mode fields. */
  protected static readonly modeSectionKey: string = "roo";

  /** Tool groups a generated mode gets when its section sets no `groups`. */
  protected static readonly defaultGroups: readonly string[] = DEFAULT_GROUPS;

  /** Tool target written into the frontmatter of imported subagents. */
  protected static readonly importTarget: ToolTarget = "roo";

  private readonly modes: RooMode[];

  constructor({ modes, ...rest }: RooSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(RooModesFileSchema, { customModes: modes });
      if (!result.success) {
        throw new Error(
          `Invalid custom modes in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: stringifyRooModes(modes),
    });

    this.modes = modes;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: ".",
    };
  }

  getModes(): RooMode[] {
    return this.modes;
  }

  getBody(): string {
    return this.fileContent;
  }

  /**
   * Map a single rulesync subagent to a Roo custom mode. The body becomes
   * `roleDefinition`; the optional `roo:` frontmatter section (the
   * {@link RooSubagent.modeSectionKey} section) supplies
   * `groups`, `whenToUse`, `customInstructions`, an explicit `slug`, and may
   * override `roleDefinition`. rulesync `name`/`description` are preferred,
   * while tool-specific `roo:` values take precedence where defined.
   */
  static toRooMode(rulesyncSubagent: RulesyncSubagent): RooMode {
    const frontmatter = rulesyncSubagent.getFrontmatter();
    const rawSection = ((frontmatter as Record<string, unknown>)[this.modeSectionKey] ??
      {}) as Record<string, unknown>;

    const slug =
      typeof rawSection.slug === "string" && rawSection.slug.length > 0
        ? sanitizeRooSlug(rawSection.slug)
        : sanitizeRooSlug(basename(rulesyncSubagent.getRelativeFilePath()).replace(/\.[^.]+$/, ""));

    const roleDefinition =
      typeof rawSection.roleDefinition === "string"
        ? rawSection.roleDefinition
        : rulesyncSubagent.getBody();

    const groups = Array.isArray(rawSection.groups)
      ? (rawSection.groups as RooMode["groups"])
      : [...this.defaultGroups];

    const mode: RooMode = {
      slug,
      name: frontmatter.name,
      roleDefinition,
      groups,
    };

    if (frontmatter.description) {
      mode.description = frontmatter.description;
    }
    if (typeof rawSection.whenToUse === "string") {
      mode.whenToUse = rawSection.whenToUse;
    }
    if (typeof rawSection.customInstructions === "string") {
      mode.customInstructions = rawSection.customInstructions;
    }

    return mode;
  }

  /**
   * Aggregate every targeted rulesync subagent into a single `.roomodes` file.
   * Modes are de-duplicated by `slug` (last one wins, with a warning) to keep
   * the array unique.
   */
  static fromRulesyncSubagents({
    outputRoot = process.cwd(),
    rulesyncSubagents,
    validate = true,
    global = false,
    logger,
  }: {
    outputRoot?: string;
    rulesyncSubagents: RulesyncSubagent[];
    validate?: boolean;
    global?: boolean;
    logger?: Logger;
  }): RooSubagent {
    const modes = rulesyncSubagents.map((rulesyncSubagent) => this.toRooMode(rulesyncSubagent));
    const bySlug = new Map(modes.map((mode) => [mode.slug, mode]));
    warnAboutSharedSubagentIds({
      subagents: modes.map(({ slug }, index) => ({
        id: slug,
        path: rulesyncSubagents[index]!.getRelativeFilePath(),
      })),
      describe: ({ id, earlier, later }) =>
        `Subagents ${earlier} and ${later} both get the mode slug "${id}" in ${this.modesFileName}, so only ${later} is written; rename one or set a distinct \`${this.modeSectionKey}.slug\` to keep both.`,
      logger,
    });

    return new this({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: this.modesFileName,
      modes: [...bySlug.values()],
      validate,
      global,
    });
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
  }: ToolSubagentFromRulesyncSubagentParams): RooSubagent {
    return this.fromRulesyncSubagents({
      outputRoot,
      rulesyncSubagents: [rulesyncSubagent],
      validate,
      global,
    });
  }

  /**
   * Convert every custom mode in the aggregated `.roomodes` file back into an
   * individual rulesync subagent. The processor calls this in the import
   * direction (one `.roomodes` tool file fans out to N rulesync files).
   */
  toRulesyncSubagents(): RulesyncSubagent[] {
    const { modeSectionKey, importTarget } = this.constructor as typeof RooSubagent;
    return this.modes.map((mode) => {
      const {
        slug,
        name,
        description,
        roleDefinition,
        whenToUse,
        groups,
        customInstructions,
        ...rest
      } = mode;

      const modeSection: Record<string, unknown> = {
        ...rest,
        slug,
        ...(groups ? { groups } : {}),
        ...(whenToUse !== undefined ? { whenToUse } : {}),
        ...(customInstructions !== undefined ? { customInstructions } : {}),
      };

      const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
        targets: [importTarget],
        name,
        ...(description !== undefined ? { description } : {}),
        [modeSectionKey]: modeSection,
      };

      return new RulesyncSubagent({
        outputRoot: ".",
        frontmatter: rulesyncFrontmatter,
        body: roleDefinition,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        // Re-sanitize the imported slug before using it as a filename so a
        // crafted `.roomodes` cannot produce a traversing path (defense in depth
        // on top of the central path-traversal guard).
        relativeFilePath: `${sanitizeRooSlug(slug)}.md`,
        validate: true,
      });
    });
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const subagents = this.toRulesyncSubagents();
    const first = subagents[0];
    if (!first) {
      throw new Error(
        `No custom modes found in ${join(this.relativeDirPath, this.relativeFilePath)} to convert.`,
      );
    }
    return first;
  }

  validate(): ValidationResult {
    const result = v.safeParse(RooModesFileSchema, { customModes: this.modes });
    if (result.success) {
      return { success: true, error: null };
    }
    return {
      success: false,
      error: new Error(
        `Invalid custom modes in ${join(this.relativeDirPath, this.relativeFilePath)}: ${formatError(result.error)}`,
      ),
    };
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "roo",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<RooSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);

    let parsed: unknown;
    try {
      parsed = loadYaml(fileContent);
    } catch (error) {
      throw new Error(`Failed to parse custom modes (${filePath}): ${formatError(error)}`, {
        cause: error,
      });
    }

    const result = v.safeParse(RooModesFileSchema, parsed ?? { customModes: [] });
    if (!result.success) {
      throw new Error(`Invalid custom modes in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: basename(relativeFilePath),
      modes: result.data.customModes,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolSubagentForDeletionParams): RooSubagent {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      modes: [],
      validate: false,
      global,
    });
  }
}
