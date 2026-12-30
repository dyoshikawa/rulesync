import { join } from "node:path";

import { QWENCODE_MAX_OUTPUT_STYLE_NAME_LENGTH } from "../../constants/qwencode-paths.js";
import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { type ValidationResult } from "../../types/ai-file.js";
import {
  RulesyncFile,
  RulesyncFileFromFileParams,
  type RulesyncFileParams,
} from "../../types/rulesync-file.js";
import { RulesyncTargetsSchema } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { getGlobsStaticPrefix } from "../../utils/glob-static-prefix.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";

/**
 * The `agentsmd.subprojectPath` value that asks for the path to be derived from
 * the rule's `globs` (see {@link resolveSubprojectPath}). It is a request, not a
 * path: the constructor replaces it with the derived directory, or drops it,
 * before any consumer reads the frontmatter.
 */
export const AUTO_SUBPROJECT_PATH = "auto";

/** The rules' paths, comma-separated, for messages. */
export const formatRulePaths = (rules: RulesyncRule[]): string =>
  rules.map((r) => join(r.getRelativeDirPath(), r.getRelativeFilePath())).join(", ");

// oh-my-pi skips the whole file over a glob that is empty or has surrounding
// spaces, and over an empty list.
const OmpModelGlobSchema = v.pipe(v.string(), v.trim(), v.minLength(1));
const OmpModelGlobsSchema = v.union([
  OmpModelGlobSchema,
  v.pipe(v.array(OmpModelGlobSchema), v.minLength(1)),
]);

export const RulesyncRuleFrontmatterSchema = v.object({
  root: v.optional(v.boolean()),
  localRoot: v.optional(v.boolean()),
  targets: v.optional(RulesyncTargetsSchema, ["*"]),
  description: v.optional(v.string()),
  globs: v.optional(v.array(v.string())),
  agentsmd: v.optional(
    v.looseObject({
      // The directory whose nested `AGENTS.md` this non-root rule becomes, or
      // "auto" to derive it from `globs` (`["packages/api/**/*"]` → `packages/api`)
      // for this rule alone, regardless of the `deriveSubprojectPathFromGlobs`
      // config option. An explicit "" keeps the rule at its default placement
      // even when that option is on. `getFrontmatter()` only ever carries the
      // resolved directory; `getAuthoredFrontmatter()` keeps what was written.
      // @example "path/to/subproject"
      subprojectPath: v.optional(v.string()),
    }),
  ),
  claudecode: v.optional(
    v.looseObject({
      // Glob patterns for conditional rules (takes precedence over globs)
      // @example ["src/**/*.ts", "tests/**/*.test.ts"]
      paths: v.optional(v.array(v.string())),
      // Route this non-root rule to a Claude Code surface of its own instead
      // of `.claude/rules/`, at project and global scope alike: `loop` →
      // `.claude/loop.md` (the default prompt of a bare `/loop`; several
      // opted-in rules concatenate), `output-style` → a custom output style,
      // `.claude/output-styles/<rule file name>.md`.
      // @see https://code.claude.com/docs/en/scheduled-tasks#customize-the-default-prompt-with-loop-md
      // @see https://code.claude.com/docs/en/output-styles
      channel: v.optional(v.picklist(["loop", "output-style"])),
      // The output style's `name` frontmatter. Only read with
      // `channel: output-style`; Claude Code defaults it to the file name.
      name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
      // The output style's `keep-coding-instructions` frontmatter: `true`
      // keeps Claude Code's built-in software-engineering instructions
      // alongside the style. Only read with `channel: output-style`.
      "keep-coding-instructions": v.optional(v.boolean()),
    }),
  ),
  codebuddy: v.optional(
    v.looseObject({
      // Glob patterns for conditional rules, matched with `matchBase` enabled
      // (takes precedence over globs). CodeBuddy documents both the scalar and
      // the list form. @see https://www.codebuddy.ai/docs/cli/memory
      // @example ["src/**/*.ts", "tests/**/*.test.ts"]
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
      // Defaults to `true` upstream: `paths` only scopes a rule when
      // `alwaysApply: false` is set alongside it.
      alwaysApply: v.optional(v.boolean()),
      // `false` stops CodeBuddy from loading the rule at all.
      enabled: v.optional(v.boolean()),
      description: v.optional(v.string()),
    }),
  ),
  cline: v.optional(
    v.looseObject({
      // Cline's own on/off toggle for a non-root rule. Since Cline v4.1.26
      // switching a rule off in the UI writes `disabled: true` into the rule
      // file, and Cline treats `enabled: false` the same way. Both must be
      // booleans: Cline rejects the whole rule file otherwise. Any other key in
      // this section is written into the rule's frontmatter verbatim, except
      // `paths` / `alwaysApply` / `description`, which come from the canonical
      // `globs` and `description`.
      disabled: v.optional(v.boolean()),
      enabled: v.optional(v.boolean()),
    }),
  ),
  continue: v.optional(
    v.looseObject({
      // Forces the rule on (`true`) or makes it depend on `globs` / `regex`
      // alone (`false`). Unset means "always-on unless `globs` are given".
      // @see https://docs.continue.dev/customize/deep-dives/rules
      alwaysApply: v.optional(v.boolean()),
      description: v.optional(v.string()),
      // Continue accepts a single pattern or a list (takes precedence over globs).
      globs: v.optional(v.union([v.string(), v.array(v.string())])),
      // Display name shown by Continue; defaults to the file name upstream.
      name: v.optional(v.string()),
      // Content regex(es): the rule is pulled in when a context file matches.
      regex: v.optional(v.union([v.string(), v.array(v.string())])),
    }),
  ),
  cursor: v.optional(
    v.looseObject({
      alwaysApply: v.optional(v.boolean()),
      description: v.optional(v.string()),
      globs: v.optional(v.array(v.string())),
    }),
  ),
  trae: v.optional(
    v.looseObject({
      // Overrides the `alwaysApply` value derived from `globs` / `description`
      // (e.g. `false` with neither set makes a rule apply only when referenced
      // with `#Rule`). @see https://docs.trae.ai/ide/rules?_lang=en
      alwaysApply: v.optional(v.boolean()),
      // Trae's `scene` field; `git_message` makes the rule also apply when
      // Trae generates a Git commit message.
      scene: v.optional(v.string()),
    }),
  ),
  copilot: v.optional(
    v.looseObject({
      // `cloud-agent` is the current documented value; `coding-agent` is a deprecated alias.
      excludeAgent: v.optional(
        v.union([v.literal("code-review"), v.literal("cloud-agent"), v.literal("coding-agent")]),
      ),
      // Display name shown in the VS Code UI for an `*.instructions.md` file.
      // https://code.visualstudio.com/docs/agent-customization/custom-instructions
      name: v.optional(v.string()),
    }),
  ),
  antigravity: v.optional(
    v.looseObject({
      trigger: v.optional(v.string()),
      globs: v.optional(v.array(v.string())),
    }),
  ),
  aiassistant: v.optional(
    v.looseObject({
      // Rule type written to the `apply:` metadata line of
      // `.aiassistant/rules/*.md`: always | manually | by model decision |
      // by file patterns | off. Unset means "derive it from `globs` and
      // `description`"; any other string is written verbatim (forward compat).
      apply: v.optional(v.string()),
    }),
  ),
  devin: v.optional(
    v.looseObject({
      // Activation mode: always_on | glob | manual | model_decision
      trigger: v.optional(v.string()),
      globs: v.optional(v.array(v.string())),
      description: v.optional(v.string()),
    }),
  ),
  qoder: v.optional(
    v.looseObject({
      // Activation mode: always_on | glob | manual | model_decision (string
      // for forward compatibility). Unset means "derive it from `globs`".
      // @see https://docs.qoder.com/en/cli/04-extending-qoder-cli/memory
      trigger: v.optional(v.string()),
      // Glob patterns for `trigger: glob` (takes precedence over globs).
      glob: v.optional(v.union([v.string(), v.array(v.string())])),
      description: v.optional(v.string()),
      // `output-style` writes this non-root rule as a custom output style,
      // `.qoder/output-styles/<rule file name>.md`, at project and global
      // scope, instead of a `.qoder/rules/` topic rule.
      // @see https://docs.qoder.com/cli/output-styles
      channel: v.optional(v.picklist(["output-style"])),
      // The output style's `name` frontmatter. Only read with
      // `channel: output-style`; Qoder defaults it to the file name.
      name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
    }),
  ),
  qwencode: v.optional(
    v.looseObject({
      // `output-style` writes this non-root rule as a custom output style,
      // `.qwen/output-styles/<rule file name>.md`, at project and global
      // scope, instead of a `.qwen/rules/` context rule.
      // @see https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/output-styles.md
      channel: v.optional(v.picklist(["output-style"])),
      // The output style's `name` frontmatter. Only read with
      // `channel: output-style`; Qwen Code defaults it to the file name and
      // skips a name longer than 64 characters.
      name: v.optional(
        v.pipe(
          v.string(),
          v.trim(),
          v.minLength(1),
          v.maxLength(QWENCODE_MAX_OUTPUT_STYLE_NAME_LENGTH),
        ),
      ),
      // The output style's `keep-coding-instructions` frontmatter: `true`
      // keeps the built-in software-engineering guidance alongside the style.
      // Only read with `channel: output-style`.
      "keep-coding-instructions": v.optional(v.boolean()),
    }),
  ),
  augmentcode: v.optional(
    v.looseObject({
      type: v.optional(v.string()),
      description: v.optional(v.string()),
    }),
  ),
  kiro: v.optional(
    v.looseObject({
      // Steering inclusion mode: always | fileMatch | manual | auto (string for forward compat).
      inclusion: v.optional(v.string()),
      // Glob(s) used when `inclusion: fileMatch`. Kiro accepts a single string or
      // a YAML array of globs.
      fileMatchPattern: v.optional(v.union([v.string(), v.array(v.string())])),
      // Companion fields required by `inclusion: auto`: Kiro auto-includes the
      // steering file when a request matches `description` (skill-like), keyed by `name`.
      name: v.optional(v.string()),
      description: v.optional(v.string()),
    }),
  ),
  pi: v.optional(
    v.looseObject({
      // Route this rule's body to Pi's *append* system-prompt file
      // (`.pi/APPEND_SYSTEM.md`, global `~/.pi/agent/APPEND_SYSTEM.md`) instead of
      // folding it into `AGENTS.md`. Only "append" is supported: Pi's other
      // system-prompt file, `SYSTEM.md`, *replaces* the built-in system prompt
      // entirely (silently disabling Pi's own tool instructions), which is a
      // hazard rulesync deliberately does not emit and leaves hand-authored.
      // See docs/reference/file-formats.md.
      systemPrompt: v.optional(v.picklist(["append"])),
      // Emit the root context file as `AGENTS.override.md` instead of
      // `AGENTS.md`. Pi tries `AGENTS.override.md` first in every directory it
      // scans, so it deterministically wins over a sibling `AGENTS.md` or
      // `CLAUDE.md` written by another target. Set it on the `root: true` rule:
      // the root decides for the whole Pi output, and the flag on a non-root
      // rule alone is ignored with a warning (folded bodies must land in the
      // file Pi actually reads).
      contextFile: v.optional(v.picklist(["override"])),
    }),
  ),
  omp: v.optional(
    v.looseObject({
      // Write this non-root rule as a per-model instruction file,
      // `.omp/model-instructions/<rule file name>.md` (global
      // `~/.omp/agent/model-instructions/`), instead of `.omp/rules/`, so it
      // reaches only the models the globs select.
      // @see https://github.com/can1357/oh-my-pi/blob/v19.8.14/docs/system-prompt-customization.md#per-model-instructions
      modelInstructions: v.optional(
        v.looseObject({
          // Matched against `provider/model-id` and the bare model id.
          models: OmpModelGlobsSchema,
          exclude: v.optional(OmpModelGlobsSchema),
          // The prompt section the body is added to; oh-my-pi defaults to
          // `append`. A string, so sections added upstream need no release.
          at: v.optional(OmpModelGlobSchema),
        }),
      ),
    }),
  ),
  roo: v.optional(
    v.looseObject({
      // Route this rule to a mode-specific directory (`.roo/rules-{mode}/`,
      // global `~/.roo/rules-{mode}/`) instead of the mode-agnostic
      // `.roo/rules/`. Roo Code and Zoo Code load a mode's directory INSTEAD of
      // the generic one while that mode is active, so this is how a rule is
      // scoped to a single custom mode. Shared by the `roo` and `zoocode`
      // targets, which write the same `.roo/` tree.
      // https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/core/prompts/sections/custom-instructions.ts
      mode: v.optional(v.string()),
    }),
  ),
  takt: v.optional(
    v.looseObject({
      // Rename the emitted file stem (e.g. "coder.md" → "{name}.md").
      name: v.optional(v.string()),
      // Facet inheritance: emit a leading `{extends:<parent>}` directive (Takt 0.39.0+).
      // Rules map to the `policies` facet, which supports inheritance.
      extends: v.optional(v.string()),
      // Redirect the rule to a different writable Takt facet. Rules default to the
      // `policies` facet; set `facet: "output-contracts"` to author an output-contract
      // facet (output structure / report templates) instead. Both facets support
      // `{extends:...}` inheritance. `facet: "workflow-rules"` writes a
      // workflow-wide rule file under `.takt/workflows/rules/` (Takt 0.59.0+),
      // which a workflow applies to every agent step via `all_steps.rules`.
      // See docs/reference/file-formats.md.
      facet: v.optional(v.picklist(["policies", "output-contracts", "workflow-rules"])),
    }),
  ),
  factorydroid: v.optional(
    v.looseObject({
      // Route this non-root rule's body to one of Factory Droid's fixed-file
      // channels instead of folding it into the coding-guidelines `AGENTS.md`
      // / `.factory/rules/*.md`: `design` → `DESIGN.md` ("Always-on
      // design-system, UX, visual, and interaction guidance", loaded
      // separately from `AGENTS.md`), `threat-model` →
      // `.factory/threat-model.md` (the attack-surface map Factory's Security
      // Review reads). Both are project scope only. `output-style` instead
      // writes the rule as its own custom output style,
      // `.factory/output-styles/<rule file name>.md`, at project and global
      // scope. See docs/reference/file-formats.md.
      channel: v.optional(v.picklist(["design", "threat-model", "output-style"])),
      // The output style's picker name (`name` in the emitted frontmatter).
      // Only read with `channel: output-style`; Droid defaults it to the file
      // name without `.md`. Trimmed first, so a blank name is refused.
      name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
    }),
  ),
});

// Input type allows targets to be omitted (will use default value)
export type RulesyncRuleFrontmatterInput = v.InferInput<typeof RulesyncRuleFrontmatterSchema>;
// Output type has targets always present after parsing
export type RulesyncRuleFrontmatter = v.InferOutput<typeof RulesyncRuleFrontmatterSchema>;

type DeriveSubprojectPathOption = {
  /**
   * Derive `agentsmd.subprojectPath` from `globs` for every non-root rule that
   * does not set one explicitly (the `deriveSubprojectPathFromGlobs` config
   * option). A rule can ask for the same on its own with
   * `agentsmd.subprojectPath: "auto"`.
   */
  deriveSubprojectPathFromGlobs?: boolean;
};

export type RulesyncRuleParams = Omit<RulesyncFileParams, "fileContent"> &
  DeriveSubprojectPathOption & {
    frontmatter: RulesyncRuleFrontmatterInput;
    body: string;
  };

export type RulesyncRuleFromFileParams = RulesyncFileFromFileParams &
  DeriveSubprojectPathOption & {
    /** Applied to the frontmatter as written, before it is validated. */
    filterFrontmatter?: (frontmatter: Record<string, unknown>) => Record<string, unknown>;
  };

/**
 * The `agentsmd.subprojectPath` every consumer should act on, resolved once so
 * that no target has to know how it came about:
 *
 * 1. an explicit directory in the frontmatter wins, and an explicit `""` is an
 *    opt-out: the rule keeps its default placement and nothing is derived;
 * 2. otherwise, when the rule says `"auto"` or `deriveFromGlobs` is on, the
 *    directory the rule's `globs` share (see `getGlobsStaticPrefix`);
 * 3. otherwise none, which keeps the rule in the target's modular directory.
 *
 * A root rule never nests, so it never derives. When a derivation yields
 * nothing the rule falls back to step 3, and only a rule that asked with
 * `"auto"` is told, once: it named a placement it did not get, so a warning
 * names the file to fix (an error would stop every other rule from
 * generating). The config option applies to every non-root rule, most of
 * which are general guidance whose globs, if any, were written as activation
 * hints (`["src/**\/*.ts", "test/**\/*.ts"]`) rather than as a directory;
 * warning about each of those on every generate would drown out real ones,
 * so config-driven derivation falls back silently.
 */
function resolveSubprojectPath({
  frontmatter,
  deriveFromGlobs,
  rulePath,
}: {
  frontmatter: RulesyncRuleFrontmatter;
  deriveFromGlobs: boolean;
  rulePath: string;
}): string | undefined {
  const authored = frontmatter.agentsmd?.subprojectPath;
  if (authored === "") {
    return undefined;
  }
  if (typeof authored === "string" && authored !== AUTO_SUBPROJECT_PATH) {
    return authored;
  }
  const requested = authored === AUTO_SUBPROJECT_PATH;
  if (!requested && !deriveFromGlobs) {
    return undefined;
  }
  if (frontmatter.root) {
    if (requested) {
      warnOnceWithFallback(
        undefined,
        `Ignoring agentsmd.subprojectPath: "${AUTO_SUBPROJECT_PATH}" on the root rule ${rulePath}: a root rule is never written as a nested AGENTS.md.`,
      );
    }
    return undefined;
  }

  const globs = Array.isArray(frontmatter.globs) ? frontmatter.globs : [];
  const derived = getGlobsStaticPrefix(globs);
  if (derived === undefined && requested) {
    warnOnceWithFallback(
      undefined,
      `Could not derive agentsmd.subprojectPath for ${rulePath} from globs ${JSON.stringify(globs)}: every glob must start with the same wildcard-free directory (e.g. "packages/api/**/*"). The rule is generated without a nested AGENTS.md; set agentsmd.subprojectPath explicitly to nest it.`,
    );
  }
  return derived;
}

/**
 * `frontmatter` with `agentsmd.subprojectPath` replaced by its resolved value,
 * or removed when there is none, so the `"auto"` request never reaches a
 * consumer as if it were a directory name. An `agentsmd` block that held
 * nothing but the request goes with it, so a consumer sees the same shape it
 * would for a rule that never mentioned `agentsmd`. An authored `""` is left
 * as written: every consumer already reads it as "no nesting".
 */
function withResolvedSubprojectPath({
  frontmatter,
  deriveFromGlobs,
  rulePath,
}: {
  frontmatter: RulesyncRuleFrontmatter;
  deriveFromGlobs: boolean;
  rulePath: string;
}): RulesyncRuleFrontmatter {
  const authored = frontmatter.agentsmd?.subprojectPath;
  const resolved = resolveSubprojectPath({ frontmatter, deriveFromGlobs, rulePath });
  if (resolved === authored || (resolved === undefined && authored !== AUTO_SUBPROJECT_PATH)) {
    return frontmatter;
  }
  const { subprojectPath: _authored, ...agentsmd } = frontmatter.agentsmd ?? {};
  if (resolved !== undefined) {
    return { ...frontmatter, agentsmd: { ...agentsmd, subprojectPath: resolved } };
  }
  if (Object.keys(agentsmd).length === 0) {
    const { agentsmd: _empty, ...rest } = frontmatter;
    return rest;
  }
  return { ...frontmatter, agentsmd };
}

export type RulesyncRuleSettablePaths = {
  recommended: {
    relativeDirPath: string;
  };
  legacy: {
    relativeDirPath: string;
  };
};

export class RulesyncRule extends RulesyncFile {
  /**
   * The frontmatter consumers read. It differs from what the file says in one
   * place: `agentsmd.subprojectPath` holds the resolved directory (see
   * `resolveSubprojectPath`), while `authoredFrontmatter` and
   * `getFileContent()` keep the authored value, so a rule written back out
   * still says `"auto"`.
   */
  private readonly frontmatter: RulesyncRuleFrontmatter;
  /**
   * The frontmatter as written, after schema defaults but before
   * `agentsmd.subprojectPath` resolution: what `getFileContent()` serializes.
   */
  private readonly authoredFrontmatter: RulesyncRuleFrontmatter;
  private readonly body: string;

  constructor({
    frontmatter,
    body,
    deriveSubprojectPathFromGlobs = false,
    ...rest
  }: RulesyncRuleParams) {
    // Parse frontmatter to apply defaults and validate
    const parseResult = v.safeParse(RulesyncRuleFrontmatterSchema, frontmatter);
    if (!parseResult.success && rest.validate !== false) {
      throw new Error(
        `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(parseResult.error)}`,
      );
    }
    // Apply defaults manually when validation is disabled but parsing failed
    const parsedFrontmatter: RulesyncRuleFrontmatter = parseResult.success
      ? parseResult.data
      : { ...frontmatter, targets: frontmatter.targets ?? ["*"] };

    super({
      ...rest,
      fileContent: stringifyFrontmatter(body, parsedFrontmatter),
    });

    this.authoredFrontmatter = parsedFrontmatter;
    this.frontmatter = withResolvedSubprojectPath({
      frontmatter: parsedFrontmatter,
      deriveFromGlobs: deriveSubprojectPathFromGlobs,
      rulePath: join(rest.relativeDirPath, rest.relativeFilePath),
    });
    this.body = body;
  }

  static getSettablePaths(): RulesyncRuleSettablePaths {
    return {
      recommended: {
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      },
      legacy: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      },
    };
  }

  /**
   * The frontmatter to act on: `agentsmd.subprojectPath` is the resolved
   * placement, never `"auto"`.
   */
  getFrontmatter(): RulesyncRuleFrontmatter {
    return this.frontmatter;
  }

  /**
   * The frontmatter as the file states it, `agentsmd.subprojectPath: "auto"`
   * included. This is the view to hand back to whoever edits the file (the
   * MCP rule tools): returning the resolved placement instead would make a
   * get → edit → put round trip hardcode the derived directory, or drop the
   * request when nothing could be derived.
   */
  getAuthoredFrontmatter(): RulesyncRuleFrontmatter {
    return this.authoredFrontmatter;
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: RulesyncRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    deriveSubprojectPathFromGlobs = false,
    filterFrontmatter = (frontmatter) => frontmatter,
  }: RulesyncRuleFromFileParams): Promise<RulesyncRule> {
    // `relativeDirPath` overrides the class-level default when the caller
    // (a processor loading from a non-default source tree such as
    // `.rulesync.local/rules`) needs to point at a tree whose basename
    // differs from `.rulesync`. See the `inputRoots` design note.
    const dirPath = relativeDirPath ?? this.getSettablePaths().recommended.relativeDirPath;
    const filePath = join(outputRoot, dirPath, relativeFilePath);

    // Read file content
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content, hasFrontmatter } = parseFrontmatter(fileContent, filePath);

    // Check that the file actually contains a YAML frontmatter block.
    // Without this check, a file without frontmatter would be silently accepted
    // with default values (targets: ["*"], root: false, etc.), which is almost
    // certainly not what the user intended. See issue #316.
    if (!hasFrontmatter) {
      throw new Error(
        `Missing frontmatter in ${filePath}. Rulesync files must begin with a YAML frontmatter block delimited by '---'.`,
      );
    }

    // Validate frontmatter using RuleFrontmatterSchema
    const result = v.safeParse(RulesyncRuleFrontmatterSchema, filterFrontmatter(frontmatter));
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    const validatedFrontmatter: RulesyncRuleFrontmatter = {
      ...result.data,
      root: result.data.root ?? false,
      localRoot: result.data.localRoot ?? false,
      globs: result.data.globs ?? [],
    };

    return new RulesyncRule({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      frontmatter: validatedFrontmatter,
      body: content.trim(),
      validate,
      deriveSubprojectPathFromGlobs,
    });
  }

  getBody(): string {
    return this.body;
  }
}
