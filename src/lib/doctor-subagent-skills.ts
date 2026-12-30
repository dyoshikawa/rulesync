import { join, posix } from "node:path";

import type { Config } from "../config/config.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { RulesyncSkill } from "../features/skills/rulesync-skill.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { RulesyncSubagent } from "../features/subagents/rulesync-subagent.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { toPosixPath } from "../utils/file.js";
import { ConsoleLogger } from "../utils/logger.js";
import { resolveToolOutputRoot } from "../utils/tool-output-root.js";
import { isRecord } from "../utils/type-guards.js";
import type { DoctorDiagnostic } from "./doctor.js";

/**
 * Split a tool section's `skills` value into individual references. Tools take
 * either a YAML list or a comma-separated string (Claude Code, Letta Code,
 * CodeBuddy and others), so both forms are accepted; anything else is not a
 * reference list and yields nothing.
 */
export function parseSkillReferences(value: unknown): string[] {
  const entries =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
  return entries.map((entry) => entry.trim()).filter((entry) => entry !== "");
}

/**
 * Resolve a skill reference to the skill name it points at, or `undefined`
 * when the reference cannot be resolved against the project's skills:
 *
 * - Claude Code style names (`api-standards`) are the name itself.
 * - Path forms (`skills/api-standards`, `.agents/skills/api-standards/SKILL.md`,
 *   as Antigravity takes them) resolve to the skill directory's name.
 * - Absolute and home-relative paths (`/opt/...`, `~/...`), paths that climb
 *   out of the project (`../other/skills/x`) and namespaced
 *   references (`plugin:skill`, a plugin-provided skill in Claude Code) point
 *   outside the project and cannot be checked statically.
 */
export function resolveSkillReferenceName(reference: string): string | undefined {
  const normalized = reference.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("~") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.includes(":")
  ) {
    return undefined;
  }
  let path = posix.normalize(normalized).replace(/\/+$/, "");
  if (path === ".." || path.startsWith("../")) {
    return undefined;
  }
  if (posix.basename(path) === "SKILL.md") {
    path = posix.dirname(path);
  }
  const name = posix.basename(path);
  if (name === "" || name === "." || name === "..") {
    return undefined;
  }
  return name;
}

/**
 * The targets `generate` writes skills for, with the same simulated-target
 * switch it uses.
 */
function skillsSupportedTargets(config: Config): Set<ToolTarget> {
  return new Set(
    SkillsProcessor.getToolTargets({
      global: config.getGlobal(),
      includeSimulated: config.getSimulateSkills(),
    }),
  );
}

async function loadToolSkillNames({
  config,
  toolTarget,
  global,
  logger,
}: {
  config: Config;
  toolTarget: ToolTarget;
  global: boolean;
  logger: ConsoleLogger;
}): Promise<Set<string>> {
  const names = new Set<string>();
  for (const outputRoot of config.getOutputRoots(toolTarget)) {
    try {
      // Only the tool's own skill directory, by name: a skill found only in an
      // import-only or configured extra root may not be one the tool loads.
      const dirNames = await new SkillsProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "skills", global }),
        inputRoots: config.getInputRoots(),
        toolTarget,
        global,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        logger,
      }).listToolSkillNames();
      for (const name of dirNames) {
        names.add(name);
      }
    } catch {
      // A tool tree that cannot be read is not evidence either way; the
      // reference falls through to the "not found" diagnostic below.
    }
  }
  return names;
}

async function loadRulesyncSources({
  config,
  subagentTarget,
  logger,
}: {
  config: Config;
  subagentTarget: ToolTarget;
  logger: ConsoleLogger;
}): Promise<{ subagents: RulesyncSubagent[]; skills: RulesyncSkill[] } | undefined> {
  const global = config.getGlobal();
  try {
    const subagents = await loadRulesyncSubagents({ config, subagentTarget, logger });
    if (subagents.length === 0) return undefined;

    // Loading rulesync skills does not depend on the target; any target the
    // skills processor accepts will do.
    const skillsTargets = skillsSupportedTargets(config);
    const [skillLoaderTarget] = [
      ...config.getTargets().filter((target) => skillsTargets.has(target)),
      ...skillsTargets,
    ];
    if (skillLoaderTarget === undefined) return { subagents, skills: [] };
    const skills = (
      await new SkillsProcessor({
        inputRoots: config.getInputRoots(),
        toolTarget: skillLoaderTarget,
        global,
        logger,
      }).loadRulesyncDirs()
    ).filter((dir): dir is RulesyncSkill => dir instanceof RulesyncSkill);
    return { subagents, skills };
  } catch {
    // Source trees that fail to load are reported by `generate` itself.
    return undefined;
  }
}

/**
 * Index the rulesync skills by the names a reference may use: the directory
 * name (what `generate` names the tool's skill directory after) and the
 * frontmatter `name`, the directory name winning a clash. Matching is exact and
 * case-sensitive, like the tools' own lookups (Agent Skills names are
 * lowercase), even though `loadRulesyncDirs` folds case to merge one skill
 * across input roots: a reference spelled in another case is reported, since
 * the tool would not resolve it either.
 */
function indexSkillsByName(skills: RulesyncSkill[]): Map<string, RulesyncSkill> {
  const skillsByName = new Map<string, RulesyncSkill>();
  for (const skill of skills) {
    skillsByName.set(skill.getDirName(), skill);
    const frontmatterName = skill.getFrontmatter().name;
    if (!skillsByName.has(frontmatterName)) {
      skillsByName.set(frontmatterName, skill);
    }
  }
  return skillsByName;
}

/**
 * The targets `generate` writes subagents for, with the same scope and
 * simulated-target rules it uses.
 */
export function configuredSubagentTargets(config: Config): ToolTarget[] {
  const supported = new Set(
    SubagentsProcessor.getToolTargets({
      global: config.getGlobal(),
      includeSimulated: config.getSimulateSubagents(),
    }),
  );
  return config
    .getTargets()
    .filter((target) => supported.has(target) && config.getFeatures(target).includes("subagents"));
}

/**
 * Whether `generate` writes the subagent for the target: its `targets` include
 * it, and the target reads the subagent's (possibly nested) path.
 */
export function isSubagentReadByTarget({
  target,
  subagent,
}: {
  target: ToolTarget;
  subagent: RulesyncSubagent;
}): boolean {
  const factory = SubagentsProcessor.getFactory(target);
  return (
    factory !== undefined &&
    factory.class.isTargetedByRulesyncSubagent(subagent) &&
    SubagentsProcessor.getPathSkipWarning({
      toolTarget: target,
      meta: factory.meta,
      relativeFilePath: subagent.getRelativeFilePath(),
    }) === undefined
  );
}

/** The project's rulesync subagents; which target loads them makes no difference. */
export async function loadRulesyncSubagents({
  config,
  subagentTarget,
  logger,
}: {
  config: Config;
  subagentTarget: ToolTarget;
  logger: ConsoleLogger;
}): Promise<RulesyncSubagent[]> {
  const files = await new SubagentsProcessor({
    inputRoots: config.getInputRoots(),
    toolTarget: subagentTarget,
    global: config.getGlobal(),
    logger,
  }).loadRulesyncFiles();
  return files.filter((file): file is RulesyncSubagent => file instanceof RulesyncSubagent);
}

/**
 * The `skills` value the subagent file `generate` writes for `target` carries
 * (`{ value: undefined }` when the file has no `skills` key), or `undefined`
 * when the file cannot be checked.
 *
 * The value is read from the converted tool subagent rather than from the
 * `<target>:` section, because several targets read another section
 * (`claudecode-plugin` reads `claudecode`, `qodercn` reads `qoder`) and the
 * shared `.agents/agents/` file merges several sections with a precedence
 * order. Formats that aggregate every subagent into one file, and tools whose
 * output carries no frontmatter, are not checked.
 */
function generatedSkillsValue({
  config,
  target,
  subagent,
  logger,
}: {
  config: Config;
  target: ToolTarget;
  subagent: RulesyncSubagent;
  logger: ConsoleLogger;
}): { value: unknown } | undefined {
  const factory = SubagentsProcessor.getFactory(target);
  if (factory === undefined || factory.class.fromRulesyncSubagents !== undefined) return undefined;
  if (!isSubagentReadByTarget({ target, subagent })) return undefined;
  let toolSubagent: unknown;
  try {
    toolSubagent = factory.class.fromRulesyncSubagent({
      outputRoot: config.getOutputRoots(target)[0] ?? process.cwd(),
      relativeDirPath: RulesyncSubagent.getSettablePaths().relativeDirPath,
      rulesyncSubagent: subagent,
      global: config.getGlobal(),
      logger,
    });
  } catch {
    // A subagent that does not convert fails `generate` itself.
    return undefined;
  }
  if (!isRecord(toolSubagent) || typeof toolSubagent.getFrontmatter !== "function") {
    return undefined;
  }
  const frontmatter: unknown = toolSubagent.getFrontmatter();
  return isRecord(frontmatter) ? { value: frontmatter.skills } : undefined;
}

type ReferenceContext = {
  config: Config;
  target: ToolTarget;
  file: string;
  subagentName: string;
  skillsByName: Map<string, RulesyncSkill>;
  skillsTargets: Set<ToolTarget>;
  toDisplayPath: (absolutePath: string) => string;
  getToolSkillNames: (toolTarget: ToolTarget) => Promise<Set<string>>;
};

/**
 * Whether another configured target with the `skills` feature on shares
 * `target`'s skill directory (`.agents/skills/`, `.claude/skills/` and the
 * like are shared by several targets) without generating `skill` there. Such a
 * target's orphan sweep (`generate --delete`) removes a copy of the skill
 * placed there by hand, so that copy is no evidence the skill stays.
 */
function isSweptBySharingTarget({
  config,
  target,
  skill,
  isScheduledTask,
  skillsTargets,
}: {
  config: Config;
  target: ToolTarget;
  skill: RulesyncSkill;
  isScheduledTask: boolean;
  skillsTargets: Set<ToolTarget>;
}): boolean {
  const global = config.getGlobal();
  const skillDirOf = (toolTarget: ToolTarget): string | undefined =>
    SkillsProcessor.getFactory(toolTarget)?.class.getSettablePaths({ global }).relativeDirPath;
  const targetSkillDir = skillDirOf(target);
  if (targetSkillDir === undefined) return false;
  return config.getTargets().some((other) => {
    if (other === target || !skillsTargets.has(other)) return false;
    if (!config.getFeatures(other).includes("skills")) return false;
    const otherFactory = SkillsProcessor.getFactory(other);
    if (otherFactory === undefined || skillDirOf(other) !== targetSkillDir) return false;
    return isScheduledTask || !otherFactory.class.isTargetedByRulesyncSkill(skill);
  });
}

/**
 * Why a skill that exists in the rulesync sources is not generated for the
 * target, or `undefined` when it is.
 */
async function findGenerationGap({
  context,
  skill,
  skillName,
  where,
}: {
  context: ReferenceContext;
  skill: RulesyncSkill;
  skillName: string;
  where: string;
}): Promise<Omit<DoctorDiagnostic, "file" | "severity"> | undefined> {
  const { config, target, skillsTargets, toDisplayPath, getToolSkillNames } = context;
  const skillPath = toPosixPath(toDisplayPath(skill.getDirPath()));
  const skillFactory = skillsTargets.has(target) ? SkillsProcessor.getFactory(target) : undefined;
  if (skillFactory === undefined) {
    const scope = config.getGlobal() ? " in global mode" : "";
    return {
      code: "subagents/skill-target-unsupported",
      message: `${where}, but rulesync does not generate skills for '${target}'${scope}, so '${skillPath}' is not written for it.`,
      hint: `Remove the reference from '${target}.skills', or install the skill for '${target}' by other means.`,
    };
  }
  const isScheduledTask = skill.getFrontmatter().claudecode?.["scheduled-task"] === true;
  const featureDisabled = !config.getFeatures(target).includes("skills");
  if (
    featureDisabled &&
    (await getToolSkillNames(target)).has(skillName) &&
    !isSweptBySharingTarget({ config, target, skill, isScheduledTask, skillsTargets })
  ) {
    // With the feature off, `generate` neither writes nor sweeps the target's
    // skill directory, so a copy placed there by hand stays and is loaded.
    return undefined;
  }
  if (isScheduledTask) {
    // A scheduled task is written to Claude Code's scheduled-tasks directory
    // (global scope only), never to a skill directory, so no subagent can
    // preload it as a skill.
    return {
      code: "subagents/skill-scheduled-task",
      message: `${where}, but '${skillPath}' is a Claude Code scheduled task ('claudecode.scheduled-task: true'), which rulesync does not write to the '${target}' skill directory.`,
      hint: `Reference a regular skill instead, or remove the reference.`,
    };
  }
  if (featureDisabled) {
    return {
      code: "subagents/skill-feature-disabled",
      message: `${where}, but the 'skills' feature is not enabled for '${target}', so '${skillPath}' is not generated for it.`,
      hint: `Enable the 'skills' feature for '${target}' in rulesync.jsonc, or remove the reference.`,
    };
  }
  if (!skillFactory.class.isTargetedByRulesyncSkill(skill)) {
    return {
      code: "subagents/skill-excluded-from-target",
      message: `${where}, but the skill's 'targets' exclude '${target}', so '${skillPath}' is not generated for it.`,
      hint: `Add '${target}' to the 'targets' of '${skillPath}/SKILL.md', or remove the reference.`,
    };
  }
  return undefined;
}

async function diagnoseReference({
  context,
  reference,
}: {
  context: ReferenceContext;
  reference: string;
}): Promise<DoctorDiagnostic | undefined> {
  const { target, file, subagentName, skillsByName, getToolSkillNames } = context;
  const where = `Subagent '${subagentName}' references skill '${stripControlCharacters(reference)}' in '${target}.skills'`;
  const skillName = resolveSkillReferenceName(reference);
  if (skillName === undefined) {
    return {
      severity: "info",
      code: "subagents/skill-reference-external",
      file,
      message: `${where}, which points outside the project (an absolute path or a namespaced plugin skill), so doctor cannot check it.`,
    };
  }

  const skill = skillsByName.get(skillName);
  if (skill !== undefined) {
    // A rulesync skill is judged by what `generate` writes for it, not by a
    // copy an earlier run may have left in the tool directory: `generate
    // --delete` would remove that copy. The one exception is a target with the
    // `skills` feature off, which `generate` never sweeps.
    const gap = await findGenerationGap({ context, skill, skillName, where });
    return gap === undefined ? undefined : { severity: "warning", file, ...gap };
  }
  // A skill that is not a rulesync skill may still be hand-written in the
  // target's own skill directory.
  if ((await getToolSkillNames(target)).has(skillName)) return undefined;
  const newSkillPath = toPosixPath(join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, skillName, "SKILL.md"));
  return {
    severity: "warning",
    code: "subagents/skill-not-found",
    file,
    message: `${where}, but no skill named '${stripControlCharacters(skillName)}' exists in the rulesync skills or in the '${target}' skill directory.`,
    hint: `Add '${stripControlCharacters(newSkillPath)}', fix the reference, or remove it. A skill installed only outside the project (for example in your home directory) cannot be checked here.`,
  };
}

/**
 * Check the skills a subagent's tool sections reference (`claudecode.skills`,
 * `antigravity-cli.skills` and the like) against the project's rulesync skills,
 * so a reference that will dangle in the generated subagent is reported before
 * the tool silently ignores it (#4105).
 *
 * Only tool sections of targets `generate` writes subagents for are checked:
 * the config enables the target with the `subagents` feature, the target
 * supports subagents in the current scope (simulated ones only with
 * `simulateSubagents`), the subagent itself targets it, and the target reads
 * the subagent's (possibly nested) path. A reference to a rulesync skill is
 * reported when that skill is not generated for the target (the target has no
 * skills support, the `skills` feature is off for it and no copy sits in its
 * skill directory, the skill is a Claude Code scheduled task, or the skill's
 * `targets` leave it out). Any other name is reported unless the
 * target's own skill directory already holds it (hand-written, or in the
 * user's home directory in global mode). References that point outside the
 * project (absolute paths, `..` paths, plugin namespaces) are reported as
 * `info` only, since they cannot be checked statically.
 *
 * When a subagent lists skills for some targets, every other target whose
 * generated subagent carries no skills list gets an `info` diagnostic: there
 * the skills are at most discoverable, not attached to the subagent, so the
 * targets do not share the same semantics.
 *
 * This is a static audit of the source files: it says nothing about whether a
 * tool actually preloads the skill at runtime.
 */
export async function checkSubagentSkillReferences({
  config,
  toDisplayPath,
}: {
  config: Config;
  toDisplayPath: (absolutePath: string) => string;
}): Promise<DoctorDiagnostic[]> {
  const quietLogger = new ConsoleLogger({ silent: true });

  const global = config.getGlobal();
  const subagentTargets = configuredSubagentTargets(config);
  const [firstSubagentTarget] = subagentTargets;
  if (firstSubagentTarget === undefined) return [];

  const sources = await loadRulesyncSources({
    config,
    subagentTarget: firstSubagentTarget,
    logger: quietLogger,
  });
  if (sources === undefined) return [];

  const skillsByName = indexSkillsByName(sources.skills);
  const skillsTargets = skillsSupportedTargets(config);
  const toolSkillNamesCache = new Map<ToolTarget, Promise<Set<string>>>();
  const getToolSkillNames = (toolTarget: ToolTarget): Promise<Set<string>> => {
    let cached = toolSkillNamesCache.get(toolTarget);
    if (cached === undefined) {
      cached = skillsTargets.has(toolTarget)
        ? loadToolSkillNames({ config, toolTarget, global, logger: quietLogger })
        : Promise.resolve(new Set<string>());
      toolSkillNamesCache.set(toolTarget, cached);
    }
    return cached;
  };

  const diagnostics: DoctorDiagnostic[] = [];
  for (const subagent of sources.subagents) {
    const frontmatter = subagent.getFrontmatter();
    const file = toDisplayPath(subagent.getFilePath());
    const subagentName = stripControlCharacters(frontmatter.name);
    const targetsListingSkills: ToolTarget[] = [];
    const targetsWithoutSkills: ToolTarget[] = [];
    for (const target of subagentTargets) {
      const skillsValue = generatedSkillsValue({ config, target, subagent, logger: quietLogger });
      if (skillsValue === undefined) continue;
      if (skillsValue.value === undefined) {
        targetsWithoutSkills.push(target);
        continue;
      }
      const references = parseSkillReferences(skillsValue.value);
      if (references.length === 0) continue;
      targetsListingSkills.push(target);
      const context: ReferenceContext = {
        config,
        target,
        file,
        subagentName,
        skillsByName,
        skillsTargets,
        toDisplayPath,
        getToolSkillNames,
      };
      for (const reference of references) {
        const diagnostic = await diagnoseReference({ context, reference });
        if (diagnostic !== undefined) diagnostics.push(diagnostic);
      }
    }
    if (targetsListingSkills.length === 0) continue;
    // Target names rather than section keys: a target may read another
    // target's section (`claudecode-plugin` reads `claudecode`).
    const listedFor = targetsListingSkills.map((target) => `'${target}'`).join(", ");
    for (const target of targetsWithoutSkills) {
      diagnostics.push({
        severity: "info",
        code: "subagents/skills-not-attached",
        file,
        message: `Subagent '${subagentName}' lists skills for ${listedFor}, but the subagent rulesync generates for '${target}' carries no skills list, so on '${target}' those skills are not attached to this subagent: at most they are discoverable like any other skill, never preloaded.`,
        hint: `If '${target}' takes a per-subagent skills list, set '${target}.skills' in the subagent; otherwise name the skills in the subagent body. Nothing needs to change if the skills are optional on '${target}'.`,
      });
    }
  }
  return diagnostics;
}
