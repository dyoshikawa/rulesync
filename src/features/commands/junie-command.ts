import { basename } from "node:path";

import {
  JUNIE_COMMANDS_DIR_PATH,
  JUNIE_DERIVED_DESCRIPTION_MAX_LENGTH,
} from "../../constants/junie-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { subdirectoryDepthOf } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { deriveDescriptionFromBody, isMissingText } from "../../utils/markdown-paragraph.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import { RulesyncCommand, type RulesyncCommandFrontmatter } from "./rulesync-command.js";
import type {
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

// looseObject preserves unknown keys during parsing
const JunieCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  allowPromptArgument: v.optional(v.boolean()),
});

/**
 * Translate rulesync universal command syntax (Claude Code compatible) into
 * JetBrains Junie's native syntax. See docs/reference/command-syntax.md.
 *
 * Junie treats every `$name` in a command template as a named argument and
 * only runs the command once all of them are provided, so a literal
 * `$ARGUMENTS` would become a required argument called `ARGUMENTS`. The
 * free-form counterpart is the `$prompt` argument, exposed when the command
 * sets `allowPromptArgument: true`; the caller sets that flag whenever this
 * rewrite changed the body.
 *
 * `` !`cmd` `` is left verbatim: Junie documents no shell expansion.
 *
 * `$ARGUMENTS\b` uses a trailing word boundary so `$ARGUMENTSx` and
 * `$ARGUMENTS_FOO` (other named arguments) are left alone, while
 * `$ARGUMENTS-foo` and `$ARGUMENTS[0]` are rewritten (`-` and `[` are not
 * word characters), matching the Tabnine translation.
 * @see https://junie.jetbrains.com/docs/custom-slash-commands.html
 */
function translateRulesyncBodyToJunie(body: string): string {
  return body.replace(/\$ARGUMENTS\b/g, "$prompt");
}

/**
 * Inverse of {@link translateRulesyncBodyToJunie}, used on import. Only call it
 * when the command sets `allowPromptArgument: true`: without that flag
 * `$prompt` is an ordinary named argument called `prompt`.
 */
function translateJunieBodyToRulesync(body: string): string {
  return body.replace(/\$prompt\b/g, "$ARGUMENTS");
}

export type JunieCommandFrontmatter = v.InferOutput<typeof JunieCommandFrontmatterSchema>;

export class JunieCommand extends FrontmatterMarkdownToolCommand<JunieCommandFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCommandSettablePaths {
    // JetBrains Junie stores commands under `.junie/commands` for both project
    // and user scope. The relative path is identical in either mode; in global
    // mode the same path is resolved under the user home (`~/.junie/commands`).
    return {
      relativeDirPath: JUNIE_COMMANDS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "junie";
  }

  protected static override getFrontmatterSchema() {
    return JunieCommandFrontmatterSchema;
  }

  /**
   * Warn when two targeted commands share a file name. Junie reads one
   * subdirectory level of `.junie/commands/` and "the file name supplies the
   * command name", with no namespacing by directory, so `commit.md` and
   * `git/commit.md` are both `/commit`. Both files are still written, so this
   * warns instead of failing the run. Commands nested deeper than Junie reads
   * are skipped by the processor and left out here.
   * @see https://junie.jetbrains.com/docs/custom-slash-commands.html
   */
  static validateRulesyncCommands({
    rulesyncCommands,
    logger,
  }: {
    rulesyncCommands: RulesyncCommand[];
    logger: Logger;
  }): void {
    const pathsByName = new Map<string, string[]>();
    for (const command of rulesyncCommands) {
      if (!this.isTargetedByRulesyncCommand(command)) continue;
      const relativeFilePath = command.getRelativeFilePath();
      if (subdirectoryDepthOf(relativeFilePath) > 1) continue;
      const name = basename(relativeFilePath, ".md");
      pathsByName.set(name, [...(pathsByName.get(name) ?? []), relativeFilePath]);
    }
    for (const [name, paths] of pathsByName) {
      if (paths.length < 2) continue;
      logger.warn(
        `Junie names commands after their file, so ${paths
          .map((path) => quoteForLog(path))
          .join(
            ", ",
          )} are all /${stripControlCharacters(name)} and only one of them is reachable. ` +
          `Rename them to make each invocable.`,
      );
    }
  }

  override toRulesyncCommand(): RulesyncCommand {
    const { description, ...junieFields } = this.frontmatter;

    // `$prompt` is the free-form argument only when `allowPromptArgument` is
    // set. In that case rewrite it back to the universal `$ARGUMENTS` and drop
    // the flag, since generation re-derives it from the placeholder. A flag
    // set without any `$prompt` reference is kept: it still makes Junie append
    // free text as `User Input: ...`.
    // A body that already holds a literal `$ARGUMENTS` (a named argument, or
    // one generation left untouched) is kept as-is, mirroring the skip in
    // `fromRulesyncCommand`, so the two cannot merge.
    const translatedBody =
      junieFields.allowPromptArgument === true && !/\$ARGUMENTS\b/.test(this.body)
        ? translateJunieBodyToRulesync(this.body)
        : this.body;
    const { allowPromptArgument: _allowPromptArgument, ...fieldsWithoutFlag } = junieFields;
    const restFields = translatedBody !== this.body ? fieldsWithoutFlag : junieFields;

    // Junie's frontmatter is optional: without it, Junie shows the first
    // non-heading paragraph of the body, truncated to 1,024 characters. The
    // docs do not say it for frontmatter without a `description`; the same is
    // assumed there, as they state it for agents. Import takes the same fallback so other targets get the
    // description Junie shows; it is derived from the body as written, before
    // the `$prompt` rewrite. A body with no such paragraph leaves it unset, even
    // when the frontmatter held a blank one.
    // https://junie.jetbrains.com/docs/custom-slash-commands.html
    const importedDescription = isMissingText(description)
      ? deriveDescriptionFromBody({
          body: this.body,
          maxLength: JUNIE_DERIVED_DESCRIPTION_MAX_LENGTH,
        })
      : description;

    const rulesyncFrontmatter: RulesyncCommandFrontmatter = {
      targets: ["*"],
      description: importedDescription,
      // Preserve extra fields in junie section
      ...(Object.keys(restFields).length > 0 && { junie: restFields }),
    };

    // Generate proper file content with Rulesync specific frontmatter
    return new RulesyncCommand({
      outputRoot: process.cwd(), // RulesyncCommand outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: translatedBody,
      relativeDirPath: RulesyncCommand.getSettablePaths().relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      validate: true,
    });
  }

  static override fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): JunieCommand {
    const rulesyncFrontmatter = rulesyncCommand.getFrontmatter();

    // Merge junie-specific fields from rulesync frontmatter
    const junieFields = rulesyncFrontmatter.junie ?? {};

    // Rewrite `$ARGUMENTS` to Junie's free-form `$prompt` argument and enable
    // it. The rewrite is skipped when the body already references `$prompt`
    // (a hand-written named argument that would otherwise merge with
    // `$ARGUMENTS` and not round-trip) or when `junie.allowPromptArgument` is
    // explicitly `false` (the `$prompt` would then be a named argument too).
    // An explicit `junie.allowPromptArgument` always wins, as the
    // tool-specific block is spread last.
    const originalBody = rulesyncCommand.getBody();
    const canTranslate =
      junieFields.allowPromptArgument !== false && !/\$prompt\b/.test(originalBody);
    const body = canTranslate ? translateRulesyncBodyToJunie(originalBody) : originalBody;
    const usesPromptArgument = body !== originalBody;

    const junieFrontmatter: JunieCommandFrontmatter = {
      description: rulesyncFrontmatter.description,
      ...(usesPromptArgument && { allowPromptArgument: true }),
      ...junieFields,
    };

    const paths = this.getSettablePaths({ global });

    return new this({
      outputRoot: outputRoot,
      frontmatter: junieFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncCommand.getRelativeFilePath(),
      validate,
    });
  }
}
