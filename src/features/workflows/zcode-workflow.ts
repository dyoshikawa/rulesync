import { dump } from "js-yaml";

import {
  ZCODE_WORKFLOW_FILE_EXTENSION,
  ZCODE_WORKFLOW_METADATA_BLOCK_END,
  ZCODE_WORKFLOW_METADATA_BLOCK_START,
  ZCODE_WORKFLOWS_DIR_PATH,
} from "../../constants/zcode-paths.js";
import { loadYaml } from "../../utils/yaml.js";
import { ClaudecodeWorkflow } from "./claudecode-workflow.js";
import {
  extractWorkflowMetaEntries,
  type RulesyncWorkflow,
  WORKFLOW_FILE_EXTENSION,
} from "./rulesync-workflow.js";
import {
  replaceWorkflowFileExtension,
  type ToolWorkflowFromRulesyncWorkflowParams,
  type ToolWorkflowSettablePaths,
} from "./tool-workflow.js";

// ZCode lists a saved workflow only when its file name (without `.dwf.ts`) is
// 1 to 64 letters, digits, `-`, `_` and `.`, and not dots only; any other file
// is reported as "not a usable workflow name".
// @see https://zcode.z.ai/en/docs/workflow
const ZCODE_WORKFLOW_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const DOTS_ONLY_PATTERN = /^\.+$/;

// ZCode validates the script's `meta` literal with a strict schema: `name` and
// `description` are required, `phases` and `whenToUse` are optional, and any
// other key fails the run (observed in the v4.2.0 runtime,
// `resources/glm/zcode.cjs`).
const ZCODE_WORKFLOW_META_KEYS: readonly string[] = ["name", "description", "phases", "whenToUse"];

type ZcodeWorkflowMetadata = {
  description: string;
  whenToUse?: string;
};

type SplitSavedWorkflow = {
  /** The parsed metadata block, or `undefined` when it could not be read. */
  metadata: unknown;
  /** The script after the metadata block. */
  script: string;
};

/**
 * Split a saved workflow into its `/* zcode-workflow ... *\/` metadata block
 * and the script after it, the way ZCode reads it: blank lines may precede the
 * block, whose first and last lines are exactly the markers. Returns
 * `undefined` when the file does not start with a closed block.
 */
function splitSavedWorkflow(content: string): SplitSavedWorkflow | undefined {
  const lines = content.split("\n");
  let start = 0;
  while (start < lines.length && lines[start]?.trim() === "") start += 1;
  if (lines[start]?.trim() !== ZCODE_WORKFLOW_METADATA_BLOCK_START) return undefined;
  let end = start + 1;
  while (end < lines.length && lines[end]?.trim() !== ZCODE_WORKFLOW_METADATA_BLOCK_END) end += 1;
  if (end >= lines.length) return undefined;

  let metadata: unknown;
  try {
    metadata = loadYaml(lines.slice(start + 1, end).join("\n"));
  } catch {
    metadata = undefined;
  }
  return { metadata, script: lines.slice(end + 1).join("\n") };
}

/**
 * The metadata block ZCode needs for a script: `description` and `whenToUse`
 * from the script's own `meta` literal. `undefined` when `meta` has no plain
 * string `description`.
 */
function buildMetadata(content: string): ZcodeWorkflowMetadata | undefined {
  const entries = extractWorkflowMetaEntries(content) ?? [];
  const description = entries.find((entry) => entry.key === "description")?.value;
  if (description === undefined || description.trim() === "") return undefined;
  const whenToUse = entries.find((entry) => entry.key === "whenToUse")?.value;
  return whenToUse === undefined || whenToUse.trim() === ""
    ? { description }
    : { description, whenToUse };
}

/**
 * ZCode saved workflows: `.zcode/workflows/<name>.dwf.ts` in the project,
 * `~/.zcode/workflows/<name>.dwf.ts` for the user, named after the file. ZCode
 * runs the same script as Claude Code (`export const meta = {...}` and a body
 * using `agent()` / `parallel()` / `pipeline()` / `phase()`), but a saved file
 * must start with a `/* zcode-workflow` block of YAML metadata (`description`,
 * optional `whenToUse` and `args`) before the script. Rulesync writes that
 * block from the script's `meta` and drops it again on import.
 * @see https://zcode.z.ai/en/docs/workflow
 */
export class ZcodeWorkflow extends ClaudecodeWorkflow {
  static override getSettablePaths(_options: { global?: boolean } = {}): ToolWorkflowSettablePaths {
    return { relativeDirPath: ZCODE_WORKFLOWS_DIR_PATH };
  }

  static override getFileExtension(): string {
    return ZCODE_WORKFLOW_FILE_EXTENSION;
  }

  static override getUnsupportedReason(rulesyncWorkflow: RulesyncWorkflow): string | undefined {
    const fileName = rulesyncWorkflow.getRelativeFilePath();
    const name = fileName.endsWith(WORKFLOW_FILE_EXTENSION)
      ? fileName.slice(0, -WORKFLOW_FILE_EXTENSION.length)
      : fileName;
    if (!ZCODE_WORKFLOW_NAME_PATTERN.test(name) || DOTS_ONLY_PATTERN.test(name)) {
      return `ZCode names a saved workflow after its file, and "${name}" is not a usable name (1 to 64 letters, digits, "-", "_" and ".", not dots only).`;
    }

    const content = rulesyncWorkflow.getFileContent();
    const entries = extractWorkflowMetaEntries(content);
    if (entries === undefined) {
      return "ZCode needs the script to begin with an `export const meta = {...}` object literal.";
    }
    const unsupportedKeys = entries
      .map((entry) => entry.key)
      .filter((key) => !ZCODE_WORKFLOW_META_KEYS.includes(key));
    if (unsupportedKeys.length > 0) {
      return `ZCode accepts only ${ZCODE_WORKFLOW_META_KEYS.join(", ")} in \`meta\`, and this script also declares ${unsupportedKeys.join(", ")}.`;
    }
    const nameEntry = entries.find((entry) => entry.key === "name");
    if (nameEntry === undefined || nameEntry.value?.trim() === "") {
      return "ZCode needs a non-empty `meta.name`.";
    }
    if (entries.find((entry) => entry.key === "whenToUse")?.value === "") {
      return "ZCode rejects an empty `meta.whenToUse`; remove it or give it a value.";
    }
    const metadata = buildMetadata(content);
    if (metadata === undefined) {
      return "ZCode needs a non-empty `meta.description` written as a plain string literal.";
    }
    if (
      Object.values(metadata).some((value) => value.includes(ZCODE_WORKFLOW_METADATA_BLOCK_END))
    ) {
      return `\`meta.description\` and \`meta.whenToUse\` are copied into ZCode's \`${ZCODE_WORKFLOW_METADATA_BLOCK_START} ... ${ZCODE_WORKFLOW_METADATA_BLOCK_END}\` comment block, so they cannot contain \`${ZCODE_WORKFLOW_METADATA_BLOCK_END}\`.`;
    }
    return undefined;
  }

  static override fromRulesyncWorkflow({
    outputRoot = process.cwd(),
    rulesyncWorkflow,
    global = false,
  }: ToolWorkflowFromRulesyncWorkflowParams): ZcodeWorkflow {
    const script = rulesyncWorkflow.getFileContent();
    // The processor skips a script `getUnsupportedReason` rejects, so the
    // metadata is there; the fallback only keeps a direct call well-formed.
    const metadata = buildMetadata(script) ?? { description: "" };
    const fileContent = `${ZCODE_WORKFLOW_METADATA_BLOCK_START}\n${dump(metadata, { lineWidth: -1 })}${ZCODE_WORKFLOW_METADATA_BLOCK_END}\n${script}`;
    return new this({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: replaceWorkflowFileExtension({
        fileName: rulesyncWorkflow.getRelativeFilePath(),
        from: WORKFLOW_FILE_EXTENSION,
        to: ZCODE_WORKFLOW_FILE_EXTENSION,
      }),
      fileContent,
      global,
    });
  }

  protected override toRulesyncFileContent(): string {
    return splitSavedWorkflow(this.fileContent)?.script ?? this.fileContent;
  }

  override getImportLossWarning(): string | undefined {
    // A file without a metadata block is imported as is: nothing is lost.
    // That is also the shape `rulesync fetch` writes to its temp tree, where a
    // warning would only name a temporary path.
    const metadata = splitSavedWorkflow(this.fileContent)?.metadata;
    if (typeof metadata === "object" && metadata !== null && "args" in metadata) {
      return "its `args` declarations live only in the ZCode metadata block, which is not imported; the script is imported without them.";
    }
    return undefined;
  }
}
