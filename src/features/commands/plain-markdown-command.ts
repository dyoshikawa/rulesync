import { join } from "node:path";

import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContent, toPosixPath } from "../../utils/file.js";
import {
  hasNonBlankFrontmatterBlock,
  inspectFrontmatterFence,
  parseFrontmatter,
} from "../../utils/frontmatter.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import {
  ToolCommand,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

/**
 * How a plain-Markdown command target words its import warnings about a
 * leading `---` block, which the tool sends as prompt text.
 */
export type PlainMarkdownCommandImportNotice = {
  /** What the warning starts with, such as `Crush commands`. */
  label: string;
  /** Why a block that is not valid YAML stays in the body. */
  keptReason: string;
  /** Why a valid block is dropped. */
  droppedReason: string;
};

/**
 * The static side a `PlainMarkdownCommand` subclass offers to the shared
 * factory methods below: a concrete constructor, its own settable paths and
 * the wording of its import warnings.
 */
export type PlainMarkdownCommandClass<T extends PlainMarkdownCommand> = {
  new (params: AiFileParams): T;
  getSettablePaths(options?: { global?: boolean }): ToolCommandSettablePaths;
  readonly importNotice: PlainMarkdownCommandImportNotice;
};

/**
 * A custom command of a tool that reads no frontmatter: the whole Markdown
 * file is the prompt, so rulesync writes the bare body of the rulesync
 * command. Subclasses declare `getSettablePaths`, `importNotice` and
 * `isTargetedByRulesyncCommand`.
 *
 * On import a hand-written leading `---` block (which the tool would send as
 * prompt text) is handled by {@link importPlainMarkdownCommandBody}.
 */
export abstract class PlainMarkdownCommand extends ToolCommand {
  toRulesyncCommand(): RulesyncCommand {
    const rulesyncFrontmatter: RulesyncCommandFrontmatter = {
      targets: ["*"],
    };

    return new RulesyncCommand({
      outputRoot: process.cwd(),
      frontmatter: rulesyncFrontmatter,
      body: this.getFileContent(),
      relativeDirPath: RulesyncCommand.getSettablePaths().relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      validate: true,
    });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  getBody(): string {
    return this.getFileContent();
  }

  static fromRulesyncCommand<T extends PlainMarkdownCommand>(
    this: PlainMarkdownCommandClass<T>,
    {
      outputRoot = process.cwd(),
      rulesyncCommand,
      validate = true,
      global = false,
    }: ToolCommandFromRulesyncCommandParams,
  ): T {
    const paths = this.getSettablePaths({ global });

    return new this({
      outputRoot,
      fileContent: rulesyncCommand.getBody(),
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncCommand.getRelativeFilePath(),
      validate,
    });
  }

  static async fromFile<T extends PlainMarkdownCommand>(
    this: PlainMarkdownCommandClass<T>,
    {
      outputRoot = process.cwd(),
      relativeFilePath,
      validate = true,
      global = false,
    }: ToolCommandFromFileParams,
  ): Promise<T> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);

    const fileContent = await readFileContent(filePath);

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent: importPlainMarkdownCommandBody({
        fileContent,
        displayPath: toPosixPath(join(paths.relativeDirPath, relativeFilePath)),
        notice: this.importNotice,
      }),
      validate,
    });
  }

  static forDeletion<T extends PlainMarkdownCommand>(
    this: PlainMarkdownCommandClass<T>,
    { outputRoot = process.cwd(), relativeDirPath, relativeFilePath }: ToolCommandForDeletionParams,
  ): T {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}

/**
 * The body an imported plain-Markdown command keeps. The tool parses no
 * frontmatter, so a leading `---` block is prompt text to it: a valid YAML
 * block is dropped with a warning (the rulesync command carries its own
 * frontmatter), and a block that cannot be read is kept as part of the body
 * with a warning instead of failing the whole import over a file the tool
 * reads fine. A leading `---` line that nothing closes is no block at all
 * (the parser would take the whole file for one and leave the body empty), so
 * the file is kept whole, with a warning. So is a closed block YAML reads no
 * keys from that is not blank (comments, or a scalar): it is Markdown, such as
 * a heading between two `---` horizontal rules.
 */
function importPlainMarkdownCommandBody({
  fileContent,
  displayPath,
  notice,
}: {
  fileContent: string;
  displayPath: string;
  notice: PlainMarkdownCommandImportNotice;
}): string {
  const fence = inspectFrontmatterFence(fileContent);
  if (fence !== undefined && !fence.closed) {
    warnOnceWithFallback(
      undefined,
      `${notice.label}: ${quoteForLog(displayPath)} opens with a \`---\` line that no \`---\` line closes, so it is imported whole as the command body. ${notice.keptReason}`,
    );
    return fileContent.trim();
  }

  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(fileContent);
  } catch (error) {
    warnOnceWithFallback(
      undefined,
      `${notice.label}: the frontmatter block of ${quoteForLog(displayPath)} ${describeUnreadableBlock({ error, fence })}, so it is imported as part of the command body. ${notice.keptReason}`,
    );
    return fileContent.trim();
  }

  // A block YAML reads no keys from, such as `---`, `# Review`, `---` (a
  // heading between two horizontal rules), is Markdown rather than
  // frontmatter: dropping it would cut the top of the prompt off.
  if (
    parsed.hasFrontmatter &&
    Object.keys(parsed.frontmatter).length === 0 &&
    hasNonBlankFrontmatterBlock(fileContent)
  ) {
    warnOnceWithFallback(
      undefined,
      `${notice.label}: the leading \`---\` block of ${quoteForLog(displayPath)} holds no frontmatter keys, so it is read as Markdown (such as a horizontal rule) and imported as part of the command body. ${notice.keptReason}`,
    );
    return fileContent.trim();
  }

  const body = parsed.body.trim();
  if (parsed.hasFrontmatter && body !== fileContent.trim()) {
    warnOnceWithFallback(
      undefined,
      `${notice.label}: dropping the frontmatter block of ${quoteForLog(displayPath)} on import. ${notice.droppedReason}`,
    );
  }
  return body;
}

/**
 * Why a closed frontmatter block could not be read, as a message clause: a
 * YAML error, a fence naming another language (`---json`), or a block over the
 * parser's size, value or depth limits. The parser's own message is not
 * repeated, since a YAML error quotes part of the block.
 */
function describeUnreadableBlock({
  error,
  fence,
}: {
  error: unknown;
  fence: ReturnType<typeof inspectFrontmatterFence>;
}): string {
  if (fence !== undefined && !fence.yaml) {
    return `is fenced as ${quoteForLog(`---${fence.language.slice(0, 40)}`)}, not as YAML`;
  }
  if (error instanceof Error && error.name === "YAMLException") return "is not valid YAML";
  return "is too large or too deeply nested to read";
}
