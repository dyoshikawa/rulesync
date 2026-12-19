import { join } from "node:path";

import { ANTIGRAVITY_IDE_AGENTS_DIR } from "../../constants/antigravity-ide-paths.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { toKebabCaseFilename, toPosixPath } from "../../utils/file.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { nestedScanExclusionGlobs } from "./nested-scan-exclusions.js";
import { extractRulesDirSubprojectPath } from "./rules-dir-subproject-path.js";
import { AUTO_SUBPROJECT_PATH, type RulesyncRule } from "./rulesync-rule.js";
import type { ToolRuleNestedFilePatterns } from "./tool-rule.js";
import {
  TriggerRuleFrontmatter,
  TriggerRuleFrontmatterSchema,
  createTriggerStrategies,
} from "./trigger-rule-strategies.js";

export const AntigravityRuleFrontmatterSchema = TriggerRuleFrontmatterSchema;

export type AntigravityRuleFrontmatter = TriggerRuleFrontmatter;

/**
 * File name of a non-root rule in the shared global `~/.gemini/config/rules/`
 * directory. Antigravity reads only its top level, so a nested rulesync rule
 * (`frontend/style.md`) is flattened into a single file name
 * (`frontend-style.md`). The IDE and the CLI both use it so they write the
 * same file for the same rule.
 */
export function toGlobalRuleFileName(relativeFilePath: string): string {
  return relativeFilePath.split(/[\\/]/).join("-");
}

// --- Directory-scoped (nested) project rules ---

/** The project rules directory both Antigravity targets share, as a POSIX path. */
const PROJECT_RULES_DIR = `${ANTIGRAVITY_IDE_AGENTS_DIR}/rules`;

/**
 * The subproject directory a rule is scoped to, or `undefined` for an unscoped
 * rule. Project scope only: there is no workspace tree to scope to in global
 * scope.
 *
 * Antigravity loads rules from the workspace folder and its parents up to the
 * repository root, but not from subfolders below the workspace folder, so a
 * `<subprojectPath>/.agents/rules/` directory is ignored when the repository
 * root is opened. A subproject-scoped rule is therefore written to the
 * project-root `.agents/rules/` as a glob rule limited to that subproject (see
 * `scopeAntigravityFrontmatterToSubproject`).
 *
 * @see https://antigravity.google/docs/rules
 */
export function resolveAntigravitySubprojectPath({
  rulesyncRule,
  global,
}: {
  rulesyncRule: RulesyncRule;
  global: boolean;
}): string | undefined {
  const { root, agentsmd } = rulesyncRule.getFrontmatter();
  const subprojectPath = !global && root !== true ? agentsmd?.subprojectPath : undefined;
  if (!subprojectPath) {
    return undefined;
  }
  const normalized = toPosixSubprojectPath(subprojectPath);
  // `""` and `.` name the project root, which is not a subproject.
  return normalized === "" || normalized === "." ? undefined : normalized;
}

/** A subproject path as POSIX segments without a leading `./` or `/` or a trailing `/`. */
function toPosixSubprojectPath(subprojectPath: string): string {
  return subprojectPath
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * File name of a subproject-scoped rule in the project-root `.agents/rules/`:
 * the subproject path and the rule path flattened into one kebab-case name
 * (`packages/api` + `frontend/codeStyle.md` →
 * `packages-api-frontend-code-style.md`), so rules of different subprojects
 * do not collide. The name is a fixed point of both targets' naming of
 * project-root rules (both kebab-case it), so an imported file is written back
 * to the same place by either target.
 */
export function toSubprojectRuleFileName({
  subprojectPath,
  relativeFilePath,
}: {
  subprojectPath: string;
  relativeFilePath: string;
}): string {
  return toKebabCaseFilename(toGlobalRuleFileName(`${subprojectPath}/${relativeFilePath}`));
}

/**
 * File name of a non-root rule in the rules directory both Antigravity
 * targets share, so the IDE and the CLI write one file for one rule:
 *
 * - a subproject-scoped rule: {@link toSubprojectRuleFileName};
 * - global scope: {@link toGlobalRuleFileName} (`~/.gemini/config/rules/`);
 * - project scope: the rule path flattened into one kebab-case name
 *   (`frontend/react.md` → `frontend-react.md`), because Antigravity scans
 *   only the immediate `.md` children of `.agents/rules/` and ignores files in
 *   its subfolders unless `.agents/rules.json` registers them.
 *
 * @see https://antigravity.google/docs/rules
 */
export function toAntigravityRuleFileName({
  relativeFilePath,
  subprojectPath,
  global,
}: {
  relativeFilePath: string;
  subprojectPath: string | undefined;
  global: boolean;
}): string {
  if (subprojectPath !== undefined) {
    return toSubprojectRuleFileName({ subprojectPath, relativeFilePath });
  }
  return global ? toGlobalRuleFileName(relativeFilePath) : toKebabCaseFilename(relativeFilePath);
}

/**
 * Whether a rule's subproject was derived from its `globs` (the
 * `deriveSubprojectPathFromGlobs` option or `agentsmd.subprojectPath: "auto"`)
 * rather than named explicitly. A derived subproject is the directory every
 * glob already starts with, so those globs are relative to the project root;
 * globs next to an explicit subproject are relative to that subproject.
 */
export function isAntigravitySubprojectPathDerived(rulesyncRule: RulesyncRule): boolean {
  const authored = rulesyncRule.getAuthoredFrontmatter().agentsmd?.subprojectPath;
  return authored === undefined || authored === AUTO_SUBPROJECT_PATH;
}

/**
 * Anchor one glob to a subproject directory. With an explicit subproject the
 * glob is relative to it and is always prefixed (`src/**` →
 * `**\/packages/api/src/**`), even when it happens to start with the
 * subproject's own name. With a derived one the glob already starts with the
 * subproject and is only anchored (`packages/api/**` → `**\/packages/api/**`).
 *
 * The result starts with `**\/` because Antigravity matches globs against the
 * resolved file path (a bare `dir/file.md` does not match), and so that the
 * rule also applies when it is loaded from a parent folder of a workspace
 * opened inside the repository. The side effect is that the rule also matches
 * any other directory whose path ends with the subproject path (with
 * `subprojectPath: "api"`, `**\/api/**` matches `tools/api/` too).
 */
function anchorGlob({
  glob,
  subprojectPath,
  globsIncludeSubproject,
}: {
  glob: string;
  subprojectPath: string;
  globsIncludeSubproject: boolean;
}): string {
  const negated = glob.startsWith("!");
  const pattern = (negated ? glob.slice(1) : glob).replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  const startsWithSubproject =
    pattern === subprojectPath || pattern.startsWith(`${subprojectPath}/`);
  const anchored =
    globsIncludeSubproject && startsWithSubproject
      ? `**/${pattern}`
      : `**/${subprojectPath}/${pattern}`;
  return `${negated ? "!" : ""}${anchored}`;
}

/**
 * Limit the trigger frontmatter of a subproject-scoped rule to that
 * subproject, for writing it to the project-root `.agents/rules/`:
 *
 * - a `glob` rule keeps its trigger, with every glob anchored to the
 *   subproject (`src/**\/*.ts` → `**\/packages/api/src/**\/*.ts`, see
 *   `anchorGlob`); the list is split only on commas outside brace groups, so
 *   `*.{ts,tsx}` stays one glob;
 * - an `always_on` rule becomes a `glob` rule matching everything under the
 *   subproject (`**\/packages/api/**`);
 * - any other trigger (`model_decision`, `manual`, or an unknown one) cannot
 *   be limited to files, so it is kept as is and a warning says the rule now
 *   applies to the whole project.
 */
export function scopeAntigravityFrontmatterToSubproject({
  frontmatter,
  subprojectPath,
  globsIncludeSubproject,
  rulePath,
}: {
  frontmatter: AntigravityRuleFrontmatter;
  subprojectPath: string;
  globsIncludeSubproject: boolean;
  rulePath: string;
}): AntigravityRuleFrontmatter {
  if (frontmatter.trigger === "glob" || frontmatter.trigger === "always_on") {
    const globs =
      frontmatter.trigger === "glob" && frontmatter.globs
        ? splitBraceAwareList(frontmatter.globs)
        : [];
    const scoped =
      globs.length > 0
        ? globs.map((glob) => anchorGlob({ glob, subprojectPath, globsIncludeSubproject }))
        : [`**/${subprojectPath}/**`];
    return { ...frontmatter, trigger: "glob", globs: scoped.join(",") };
  }
  warnOnceWithFallback(
    undefined,
    `${rulePath}: Antigravity does not load rules from <subprojectPath>/.agents/rules/, so the rule scoped to "${subprojectPath}" is written to .agents/rules/ instead, and its trigger "${String(frontmatter.trigger)}" cannot be limited to that subproject; it applies to the whole project. Use trigger "glob" or "always_on" to keep the scope.`,
  );
  return frontmatter;
}

/**
 * Rewrite the globs of a rule imported from a legacy
 * `<subprojectPath>/.agents/rules/` folder relative to that subproject.
 * Earlier versions wrote a subproject derived from `globs` there with its
 * project-root-relative globs (`packages/api/**\/*.ts`); the import sets
 * `agentsmd.subprojectPath` explicitly, and globs next to an explicit
 * subproject are always prefixed on generate, so a leading
 * `<subprojectPath>/` is stripped here to avoid
 * `**\/packages/api/packages/api/**\/*.ts`.
 */
export function toSubprojectRelativeGlobs<T extends { globs?: string[] }>(
  data: T & { antigravity?: Record<string, unknown> },
  subprojectPath: string,
): T {
  const strip = (glob: string): string => {
    const negated = glob.startsWith("!");
    const raw = negated ? glob.slice(1) : glob;
    // Hand-written globs may spell the subproject as `./packages/api/...`,
    // `/packages/api/...` or `**/packages/api/...`; generate anchors every glob as
    // `**/<subprojectPath>/...` anyway, so these prefixes are dropped before
    // the subproject itself. Any other glob is kept as written.
    const withoutDotSlash = raw.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
    const withoutLeadingGlobstar = withoutDotSlash.startsWith("**/")
      ? withoutDotSlash.slice(3)
      : withoutDotSlash;
    const namesSubproject =
      withoutLeadingGlobstar === subprojectPath ||
      withoutLeadingGlobstar.startsWith(`${subprojectPath}/`);
    const pattern = namesSubproject ? withoutLeadingGlobstar : raw;
    const relative =
      pattern === subprojectPath
        ? "**"
        : pattern.startsWith(`${subprojectPath}/`)
          ? pattern.slice(subprojectPath.length + 1)
          : pattern;
    return `${negated ? "!" : ""}${relative}`;
  };
  const storedGlobs = data.antigravity?.globs;
  return {
    ...data,
    ...(data.globs && { globs: data.globs.map(strip) }),
    ...(data.antigravity && {
      antigravity: {
        ...data.antigravity,
        ...(Array.isArray(storedGlobs) && {
          globs: storedGlobs.map((glob) => (typeof glob === "string" ? strip(glob) : glob)),
        }),
      },
    }),
  };
}

/** The legacy `.agents/rules/` directory of a subproject, still read on import. */
export function toAntigravityNestedRulesDirPath(subprojectPath: string): string {
  return join(subprojectPath, ANTIGRAVITY_IDE_AGENTS_DIR, "rules");
}

/**
 * Split a nested rule directory such as `packages/api/.agents/rules/sub` into
 * the subproject (`packages/api`) and the folder inside its rules directory
 * (`sub`). Returns `undefined` for the project-root `.agents/rules/`, for a
 * path with no `.agents/rules` segment, and for one under a hidden directory —
 * another tool's output or a worktree, not a subproject.
 */
export function extractAntigravitySubprojectPath(
  relativeDirPath: string,
): { subprojectPath: string; innerDirPath: string } | undefined {
  return extractRulesDirSubprojectPath({ relativeDirPath, toolDir: ANTIGRAVITY_IDE_AGENTS_DIR });
}

/**
 * The `.agents/rules/` folders of project subdirectories. Only their direct
 * `.md` children are read, because Antigravity ignores files nested in
 * subfolders of a rules directory. The shared nested
 * scan ignores every hidden directory, which would skip `.agents` itself, so
 * only a `.agents/rules/` below another hidden directory is ignored here
 * (`extractAntigravitySubprojectPath` rejects one again on import). Import-only,
 * like every other nested scan: these files sit outside the rulesync-owned root
 * `.agents/rules/`, so `--delete` never sweeps them.
 */
export function getAntigravityNestedFilePatterns(): ToolRuleNestedFilePatterns {
  return {
    include: [`**/${PROJECT_RULES_DIR}/*.md`],
    ignore: [
      // The project-root rules directory is read as the `nonRoot` one.
      `${PROJECT_RULES_DIR}/**`,
      `**/.*/**/${PROJECT_RULES_DIR}/**`,
      ...nestedScanExclusionGlobs(),
    ],
    // `rulesync gitignore` ignores `**/.agents/rules/`, so the gitignore filter
    // stops at `<dir>/.agents` instead of testing the rules directory itself.
    ownedDirPath: PROJECT_RULES_DIR,
    ownedDirDirectChildrenOnly: true,
  };
}

/**
 * Resolve where a non-root project rule file read from disk lives. A file
 * discovered by `getNestedFilePatterns` arrives as its own directory plus its
 * basename; it is re-split into the subproject's rules directory and the path
 * inside it, matching how the root `.agents/rules/` is read.
 */
export function resolveAntigravityNonRootFile({
  relativeDirPath,
  relativeFilePath,
  defaultDirPath,
}: {
  relativeDirPath: string | undefined;
  relativeFilePath: string;
  defaultDirPath: string;
}): { relativeDirPath: string; relativeFilePath: string } {
  const nested =
    relativeDirPath === undefined ? undefined : extractAntigravitySubprojectPath(relativeDirPath);
  if (nested === undefined) {
    return { relativeDirPath: defaultDirPath, relativeFilePath };
  }
  return {
    relativeDirPath: toAntigravityNestedRulesDirPath(nested.subprojectPath),
    relativeFilePath: join(nested.innerDirPath, relativeFilePath),
  };
}

/**
 * The flattened project-root file name of a file found in a subfolder of the
 * project-root `.agents/rules/` (`frontend/react.md` → `frontend-react.md`), or
 * `undefined` for any other file. Legacy subproject rules directories are
 * resolved apart from this, so they never match.
 */
function toFlattenedNestedProjectRuleFileName({
  relativeDirPath,
  relativeFilePath,
}: {
  relativeDirPath: string;
  relativeFilePath: string;
}): string | undefined {
  const posixFilePath = toPosixPath(relativeFilePath);
  if (toPosixPath(relativeDirPath) !== PROJECT_RULES_DIR || !posixFilePath.includes("/")) {
    return undefined;
  }
  return toAntigravityRuleFileName({
    relativeFilePath: posixFilePath,
    subprojectPath: undefined,
    global: false,
  });
}

/**
 * Warn about a project rule read from a subfolder of the project-root
 * `.agents/rules/` (`.agents/rules/frontend/react.md`). Antigravity scans only
 * the immediate `.md` children of that directory and ignores nested files
 * unless `.agents/rules.json` registers them, and rulesync writes the rule
 * under a flattened name, so the original becomes a leftover. Takes the
 * location `resolveAntigravityNonRootFile` returned. The message does not name
 * the target, so reading one file for both Antigravity targets in one run
 * warns once.
 * @see https://antigravity.google/docs/rules
 */
export function warnAntigravityNestedProjectRule({
  relativeDirPath,
  relativeFilePath,
}: {
  relativeDirPath: string;
  relativeFilePath: string;
}): void {
  const flattened = toFlattenedNestedProjectRuleFileName({ relativeDirPath, relativeFilePath });
  if (flattened === undefined) {
    return;
  }
  const posixFilePath = toPosixPath(relativeFilePath);
  warnOnceWithFallback(
    undefined,
    `${stripControlCharacters(`${PROJECT_RULES_DIR}/${posixFilePath}`)}: Antigravity scans only the immediate .md files of ${PROJECT_RULES_DIR}/ and ignores this file unless .agents/rules.json registers it. rulesync reads it as the rule "${stripControlCharacters(posixFilePath)}" and writes that rule to ${stripControlCharacters(`${PROJECT_RULES_DIR}/${flattened}`)}; once that file exists, delete this one (generate --delete removes it) and update any .agents/rules.json entry for it.`,
  );
}

/**
 * The import skip warning for a file in a subfolder of the project-root
 * `.agents/rules/` whose flattened name already exists there, or `undefined`
 * to import it. Such a file is a leftover of an earlier version that wrote
 * nested rules (kept because generate ran without `--delete`): importing it
 * would overwrite the rulesync rule with the stale content, and the next
 * generate would write it over the flattened file Antigravity loads.
 * `scannedRelativeFilePaths` are the files found in the same directory,
 * compared case-insensitively as on macOS and Windows.
 */
export function getAntigravityNestedProjectRuleSkipWarning({
  relativeFilePath,
  nonRootRelativeDirPath,
  scannedRelativeFilePaths,
}: {
  relativeFilePath: string;
  nonRootRelativeDirPath: string;
  scannedRelativeFilePaths: string[];
}): string | undefined {
  const flattened = toFlattenedNestedProjectRuleFileName({
    relativeDirPath: nonRootRelativeDirPath,
    relativeFilePath,
  });
  if (flattened === undefined) {
    return undefined;
  }
  const flattenedKey = flattened.toLowerCase();
  const existing = scannedRelativeFilePaths.find(
    (scanned) => toPosixPath(scanned).toLowerCase() === flattenedKey,
  );
  if (existing === undefined) {
    return undefined;
  }
  const nestedPath = stripControlCharacters(
    `${PROJECT_RULES_DIR}/${toPosixPath(relativeFilePath)}`,
  );
  const flattenedPath = stripControlCharacters(`${PROJECT_RULES_DIR}/${toPosixPath(existing)}`);
  return `Not importing ${nestedPath}: ${flattenedPath} exists, which is where rulesync writes this rule and which Antigravity loads, so it is imported instead. Antigravity ignores ${nestedPath} unless .agents/rules.json registers it: merge any content only it has into ${flattenedPath} and delete it.`;
}

/** The targets a nested rule is imported with: the two that read the shared tree. */
export const ANTIGRAVITY_NESTED_RULE_TARGETS = ["antigravity-ide", "antigravity-cli"] as const;

/**
 * Trigger strategies for converting between RulesyncRule and the Antigravity
 * rule formats, which store their config under the `antigravity` key.
 */
export const STRATEGIES = createTriggerStrategies("antigravity");
