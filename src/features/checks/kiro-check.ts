import { join } from "node:path";

import { dump } from "js-yaml";
import { z } from "zod/mini";

import { KIRO_REVIEW_RULES_FILE_NAME } from "../../constants/kiro-paths.js";
import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { isTargetedByTargets } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContentOrNull } from "../../utils/file.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { checkStem, parseCheckOverride, slugifyCheckName, uniqueCheckName } from "./check-slug.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { SingleFileToolCheck } from "./single-file-tool-check.js";
import {
  type ToolCheckFromRulesyncChecksParams,
  type ToolCheckSettablePaths,
} from "./tool-check.js";

/** Kiro's rule-id rule: letters, digits, `-` and `_`, at most 64 characters. */
const KIRO_RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KIRO_RULE_ID_MAX_LENGTH = 64;
/** Kiro rejects a `rule` text longer than this. */
const KIRO_RULE_MAX_LENGTH = 4000;

/**
 * The frontmatter block every Kiro target reads. `kiro-cli` and `kiro-ide`
 * write the very same `REVIEW_RULES.yaml`, so per-target blocks would make the
 * file depend on which target was generated last — the same reason the Kiro
 * hooks, MCP and permissions wiring share the `kiro` key.
 */
const KIRO_CHECK_OVERRIDE_KEY = "kiro";
const KIRO_CHECK_IGNORED_OVERRIDE_KEYS = ["kiro-cli", "kiro-ide"] as const;
const KIRO_CHECK_TARGETS = ["kiro-cli", "kiro-ide"] as const;

/**
 * The `kiro` block of a check's frontmatter: the rule `id` (defaults to the
 * check's file stem), `blocking` (defaults from `severity`), and
 * `filePatterns`, written as Kiro's `file-patterns`.
 */
const KiroCheckOverrideSchema = z.looseObject({
  id: z.optional(
    z
      .string()
      .check(
        z.refine(
          (value) => KIRO_RULE_ID_PATTERN.test(value),
          "id must be 1-64 letters, digits, '-' or '_'",
        ),
      ),
  ),
  blocking: z.optional(z.boolean()),
  filePatterns: z.optional(z.array(z.string().check(z.minLength(1)))),
});

type KiroCustomRule = {
  id: string;
  rule: string;
  blocking?: boolean;
  "file-patterns"?: string[];
};

/** A check's file stem made into an id Kiro accepts. */
function toRuleId(rulesyncCheck: RulesyncCheck): string {
  return (
    checkStem(rulesyncCheck)
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, KIRO_RULE_ID_MAX_LENGTH)
      .replace(/-+$/, "") || "check"
  );
}

/**
 * The check body is the rule text; the frontmatter `description` is only a
 * fallback, and the check name the last resort so a rule is never empty.
 */
function toRuleText(rulesyncCheck: RulesyncCheck): string {
  const body = rulesyncCheck.getBody().trim();
  if (body.length > 0) {
    return body;
  }
  return rulesyncCheck.getFrontmatter().description?.trim() || checkStem(rulesyncCheck);
}

function parseRulesFile(fileContent: string, filePath: string): Record<string, unknown> {
  if (fileContent.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = loadYaml(fileContent);
  } catch (error) {
    throw new Error(`Failed to parse Kiro review rules at ${filePath}: ${formatError(error)}`, {
      cause: error,
    });
  }
  if (parsed === undefined || parsed === null) {
    return {};
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Failed to parse Kiro review rules at ${filePath}: expected a mapping at the document root.`,
    );
  }
  return parsed;
}

/** An entry missing `id` or `rule` is not one Kiro reads, so it is skipped on import. */
function readCustomRule(raw: unknown): KiroCustomRule | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const rule = typeof raw.rule === "string" ? raw.rule : undefined;
  if (!id || !rule) return undefined;
  const filePatterns = Array.isArray(raw["file-patterns"])
    ? raw["file-patterns"].filter((pattern): pattern is string => typeof pattern === "string")
    : undefined;
  return {
    id,
    rule,
    ...(typeof raw.blocking === "boolean" && { blocking: raw.blocking }),
    ...(filePatterns && filePatterns.length > 0 && { "file-patterns": filePatterns }),
  };
}

/**
 * Checks adapter for Kiro reviewer's enforced rules (repository-root
 * `REVIEW_RULES.yaml`), shared by the `kiro-cli` and `kiro-ide` targets.
 *
 * Kiro reads the file's `custom-rules` list, each entry an `id`, the `rule`
 * text, `blocking` and optional `file-patterns` globs. One
 * `.rulesync/checks/*.md` becomes one rule: `id` is the check's file stem
 * (override with `kiro.id`), the body is `rule`, `blocking` comes from
 * `kiro.blocking` or else is `true` for `severity: high | critical`, and
 * `file-patterns` comes from `kiro.filePatterns`. `description` is used only
 * when the body is empty, and `tools` has no equivalent.
 *
 * **Generation merges rather than replaces.** The file is meant to be
 * hand-written, and Kiro fails the whole review on a field it does not know, so
 * only the rules whose `id` the current check set claims are rewritten (in
 * place); every other rule and the `default-rule` / `file-exclusions` keys are
 * left as they are. For the same reason an existing file is never deleted.
 *
 * Only `REVIEW_RULES.yaml` is written. The free-prose `REVIEW.md` Kiro also
 * reads is the file the `kilo` checks target already writes at the same path.
 *
 * Project scope only: Kiro reads the file from the repository at the merge
 * base, and there is no user-level file.
 *
 * @see https://github.com/kirodotdev/kiro-reviewer-action#give-kiro-repository-specific-guidance
 */
export class KiroCheck extends SingleFileToolCheck {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: KIRO_REVIEW_RULES_FILE_NAME };
  }

  /**
   * A check aimed at either Kiro target lands in the one shared file, so both
   * targets read the same set; otherwise generating `kiro-cli` and `kiro-ide`
   * in turn would leave whichever ran last.
   */
  static isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean {
    const targets = rulesyncCheck.getFrontmatter().targets;
    return KIRO_CHECK_TARGETS.some((toolTarget) => isTargetedByTargets({ targets, toolTarget }));
  }

  /**
   * YAML carries no marker saying which rules are rulesync's, so an existing
   * file may hold hand-written rules and is never deleted.
   */
  static async canDeleteAuxiliaryFiles({ outputRoot }: { outputRoot: string }): Promise<boolean> {
    const { filePath } = this.getSingleFilePath({ outputRoot });
    return !(await fileExists(filePath));
  }

  protected static override getDisplayName(): string {
    return "Kiro";
  }

  static async fromRulesyncChecks({
    outputRoot = process.cwd(),
    rulesyncChecks,
    global = false,
    logger,
  }: ToolCheckFromRulesyncChecksParams): Promise<KiroCheck[]> {
    const { relativeDirPath, relativeFilePath, filePath } = this.getSingleFilePath({
      outputRoot,
      global,
    });
    const existing = parseRulesFile((await readFileContentOrNull(filePath)) ?? "", filePath);
    const existingRules = Array.isArray(existing["custom-rules"]) ? existing["custom-rules"] : [];

    if (rulesyncChecks.length === 0) {
      if (existingRules.length > 0) {
        logger?.warn(
          `Kiro checks: no check targets Kiro, but ${filePath} still holds custom rules. ` +
            `They are left in place — rulesync cannot tell the ones it generated from ones ` +
            `you wrote, so removing them is a manual edit.`,
        );
      }
      return [];
    }

    const usedIds = new Set<string>();
    const generated: KiroCustomRule[] = rulesyncChecks.map((rulesyncCheck) => {
      const checkPath = join(
        RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncCheck.getRelativeFilePath(),
      );
      const frontmatter = rulesyncCheck.getFrontmatter();
      for (const ignoredKey of KIRO_CHECK_IGNORED_OVERRIDE_KEYS) {
        if (frontmatter[ignoredKey] !== undefined) {
          logger?.warn(
            `Ignoring the \`${ignoredKey}\` block in ${checkPath}: both Kiro targets write the ` +
              `same ${KIRO_REVIEW_RULES_FILE_NAME}, so they read the shared ` +
              `\`${KIRO_CHECK_OVERRIDE_KEY}\` block. Move it there.`,
          );
        }
      }
      const override = parseCheckOverride({
        raw: frontmatter[KIRO_CHECK_OVERRIDE_KEY],
        filePath: checkPath,
        section: KIRO_CHECK_OVERRIDE_KEY,
        schema: KiroCheckOverrideSchema,
        logger,
      });
      const rule = toRuleText(rulesyncCheck);
      if (rule.length > KIRO_RULE_MAX_LENGTH) {
        logger?.warn(
          `Kiro checks: the rule from ${checkPath} is ${rule.length} characters long, and Kiro ` +
            `accepts at most ${KIRO_RULE_MAX_LENGTH}. Shorten the check body.`,
        );
      }
      const blocking =
        override.blocking ??
        (frontmatter.severity === "high" || frontmatter.severity === "critical" ? true : undefined);
      return {
        id: uniqueCheckName({ preferred: override.id ?? toRuleId(rulesyncCheck), used: usedIds }),
        rule,
        ...(blocking !== undefined && { blocking }),
        ...(override.filePatterns &&
          override.filePatterns.length > 0 && { "file-patterns": override.filePatterns }),
      };
    });

    // Replace claimed rules in place, keep every other entry verbatim, and
    // append rules that are new.
    const byId = new Map(generated.map((rule) => [rule.id, rule]));
    const merged: unknown[] = existingRules.map((raw) => {
      const id = isPlainObject(raw) && typeof raw.id === "string" ? raw.id : undefined;
      const replacement = id !== undefined ? byId.get(id) : undefined;
      if (replacement && id !== undefined) {
        byId.delete(id);
        return replacement;
      }
      return raw;
    });
    merged.push(...byId.values());

    const fileContent = dump(
      { ...existing, "custom-rules": merged },
      { lineWidth: -1, noRefs: true },
    );

    return [
      new KiroCheck({
        outputRoot,
        relativeDirPath,
        relativeFilePath,
        fileContent,
        global,
      }),
    ];
  }

  toRulesyncCheck(): RulesyncCheck {
    const first = this.toRulesyncChecks()[0];
    if (!first) {
      throw new Error(
        `No custom rules found in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}.`,
      );
    }
    return first;
  }

  /** One check per custom rule; its id, blocking flag and patterns ride along in `kiro`. */
  override toRulesyncChecks(): RulesyncCheck[] {
    const filePath = join(this.getRelativeDirPath(), this.getRelativeFilePath());
    const parsed = parseRulesFile(this.getFileContent(), filePath);
    const rawRules = Array.isArray(parsed["custom-rules"]) ? parsed["custom-rules"] : [];

    const checks: RulesyncCheck[] = [];
    const usedFileNames = new Set<string>();
    for (const raw of rawRules) {
      const rule = readCustomRule(raw);
      if (!rule) continue;
      const fileName = uniqueCheckName({
        preferred: slugifyCheckName(rule.id) || "check",
        used: usedFileNames,
      });
      checks.push(
        new RulesyncCheck({
          outputRoot: ".",
          relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
          relativeFilePath: `${fileName}.md`,
          frontmatter: {
            targets: ["*"],
            [KIRO_CHECK_OVERRIDE_KEY]: {
              id: rule.id,
              ...(rule.blocking !== undefined && { blocking: rule.blocking }),
              ...(rule["file-patterns"] && { filePatterns: rule["file-patterns"] }),
            },
          },
          body: rule.rule.trim(),
        }),
      );
    }
    return checks;
  }
}
