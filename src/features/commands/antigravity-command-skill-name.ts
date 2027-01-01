import { basename, join } from "node:path";

import {
  CURATED_COMMANDS_FEATURE_SUBDIR,
  CURATED_SKILLS_FEATURE_SUBDIR,
  SKILLS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { caseFoldIdentity } from "../../utils/case-fold-identity.js";
import { directoryExists, readFileContentOrNull } from "../../utils/file.js";
import { isRecord } from "../../utils/type-guards.js";
import { RulesyncSkill } from "../skills/rulesync-skill.js";
import { listEffectiveCommands, type OnCommandMatch } from "./command-skill-ownership.js";
import {
  type EffectiveCommand,
  loadCommandSource,
  withCanonicalFrontmatterOnly,
} from "./command-source-cache.js";
import type { RulesyncCommand } from "./rulesync-command.js";

/**
 * The slash-command trigger an Antigravity command answers to: the
 * `antigravity.trigger` override, then a root-level `trigger`, then a
 * `trigger: /name` line in the body, then `/<filename>`.
 */
function resolveAntigravityCommandTrigger(rulesyncCommand: RulesyncCommand): string {
  const rulesyncFrontmatter = rulesyncCommand.getFrontmatter();
  const antigravityConfig = isRecord(rulesyncFrontmatter.antigravity)
    ? rulesyncFrontmatter.antigravity
    : undefined;

  const antigravityTrigger =
    antigravityConfig && typeof antigravityConfig.trigger === "string"
      ? antigravityConfig.trigger
      : undefined;

  const rootTrigger =
    typeof rulesyncFrontmatter.trigger === "string" ? rulesyncFrontmatter.trigger : undefined;

  const bodyTriggerMatch = rulesyncCommand.getBody().match(/trigger:\s*(\/[\w-]+)/);

  const filenameTrigger = `/${basename(rulesyncCommand.getRelativeFilePath(), ".md")}`;

  return (
    antigravityTrigger ||
    rootTrigger ||
    (bodyTriggerMatch ? bodyTriggerMatch[1] : undefined) ||
    filenameTrigger
  );
}

/**
 * The skill directory name (and `/<name>` slash command) an Antigravity
 * command is emitted under: its resolved trigger, sanitized so it cannot
 * escape the skills directory (e.g. `/../evil`).
 */
export function resolveAntigravityCommandSkillName(rulesyncCommand: RulesyncCommand): string {
  return sanitizeTrigger(resolveAntigravityCommandTrigger(rulesyncCommand));
}

function sanitizeTrigger(trigger: string): string {
  const sanitized = trigger.replace(/[^a-zA-Z0-9-_]/g, "-").replace(/^-+|-+$/g, "");
  if (!sanitized) {
    throw new Error(`Invalid trigger: sanitization resulted in empty string from "${trigger}"`);
  }
  return sanitized;
}

const ANTIGRAVITY_COMMAND_TARGETS: readonly ToolTarget[] = ["antigravity-ide", "antigravity-cli"];

/**
 * Whether an Antigravity target among `runToolTargets` emits the command under
 * the skill name `skillName`, for a target that emits commands into the same
 * project `.agents/skills/` tree and defers to Antigravity there (Zed, Codex
 * CLI).
 */
export function isCommandEmittedByAntigravity({
  rulesyncCommand,
  skillName,
  runToolTargets,
}: {
  rulesyncCommand: RulesyncCommand;
  skillName: string;
  runToolTargets: readonly ToolTarget[];
}): boolean {
  const targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
  if (
    !ANTIGRAVITY_COMMAND_TARGETS.some(
      (target) =>
        runToolTargets.includes(target) && (targets.includes("*") || targets.includes(target)),
    )
  ) {
    return false;
  }
  try {
    return resolveAntigravityCommandSkillName(rulesyncCommand) === skillName;
  } catch {
    // Antigravity skips a command whose trigger sanitizes to nothing.
    return false;
  }
}

/**
 * Whether a rulesync skill named `dirName` takes precedence over an
 * Antigravity command of the same name emitted into `skillsRelativeDirPath`.
 *
 * That is the case when the skill is written to the very same directory: it
 * targets every tool (`*`), or a tool whose skills tree is
 * `skillsRelativeDirPath` in this scope (in the project, `.agents/skills/` is
 * shared by both Antigravity targets and several other tools). A skill aimed
 * only at tools writing elsewhere leaves the command alone. When both the
 * local and the curated tree, or several input roots, hold the skill, the
 * last one wins, as in the skills feature. A skill that cannot be read is
 * assumed to take precedence, so the command never overwrites it.
 */
export async function rulesyncSkillTakesPrecedence({
  inputRoots,
  dirName,
  skillsRelativeDirPath,
  global,
}: {
  inputRoots: readonly string[];
  dirName: string;
  skillsRelativeDirPath: string;
  global: boolean;
}): Promise<boolean> {
  let found: { root: string; relativeDirPath: string } | undefined;
  for (const root of inputRoots) {
    for (const relativeDirPath of [CURATED_SKILLS_FEATURE_SUBDIR, SKILLS_FEATURE_SUBDIR]) {
      if (await directoryExists(join(root, relativeDirPath, dirName))) {
        found = { root, relativeDirPath };
      }
    }
  }
  if (!found) {
    return false;
  }

  let targets: readonly string[];
  try {
    const rulesyncSkill = await RulesyncSkill.fromDir({
      outputRoot: found.root,
      relativeDirPath: found.relativeDirPath,
      dirName,
      global,
    });
    targets = rulesyncSkill.getFrontmatter().targets;
  } catch {
    return true;
  }
  if (targets.includes("*")) {
    return true;
  }

  // Loaded lazily: the skills processor imports the Antigravity skill classes,
  // which import this module.
  const { toolSkillFactories } = await import("../skills/skills-processor.js");
  return targets.some((target) => {
    const factory = toolSkillFactories.get(target as never);
    if (!factory) {
      return false;
    }
    try {
      return factory.class.getSettablePaths({ global }).relativeDirPath === skillsRelativeDirPath;
    } catch {
      // The tool has no skills tree in this scope.
      return false;
    }
  });
}

/**
 * The body an Antigravity command writes: without a frontmatter block of its
 * own, such as one kept from a legacy workflow.
 */
export function antigravityCommandBody(body: string): string {
  return body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
}

type CommandDescription = {
  targets: readonly string[];
  /**
   * The case-folded skill names under each flattening of a nested command: one,
   * or several that it may have when it cannot be read.
   */
  nameIdentities: Record<FlattenedCommandNaming, ReadonlySet<string>>;
  /** See `MatchingCommand`; Zed and Codex CLI write the body as it is. */
  bodies: readonly string[] | undefined;
};

const descriptions = new WeakMap<EffectiveCommand, Promise<CommandDescription>>();

/** What the ownership check needs of a command, worked out once per command object. */
async function describeEffectiveCommand(command: EffectiveCommand): Promise<CommandDescription> {
  let description = descriptions.get(command);
  if (description === undefined) {
    description = loadCommandDescription(command);
    descriptions.set(command, description);
  }
  return await description;
}

/** Longer than any directory name, so cutting a value here loses no trigger. */
const MAX_TRIGGER_VALUE_LENGTH = 1024;

/** `text` up to where `end` first matches. */
function cutAt(text: string, end: RegExp): string {
  const index = text.search(end);
  return index === -1 ? text : text.slice(0, index);
}

/**
 * Every trigger an unreadable command may have: what follows a `trigger:` key
 * anywhere in its text, as YAML that does not parse does not tell which one
 * counts. Empty when the file itself cannot be read.
 */
async function listPossibleTriggers(filePath: string): Promise<string[]> {
  const content = await readFileContentOrNull(filePath).catch(() => null);
  const lines = (content ?? "").split(/[\r\n]+/).filter((line) => line.trim() !== "");
  return lines.flatMap((line, index) =>
    [...line.matchAll(/\btrigger["']?\s*:/g)].flatMap((key) => {
      const start = key.index + key[0].length;
      const inline = cutAt(line.slice(start, start + MAX_TRIGGER_VALUE_LENGTH), /\s#/);
      // A block scalar (`trigger: >-`) or a lone key has its value on the next line.
      const value = /^\s*(?:$|[|>])/.test(inline)
        ? cutAt((lines[index + 1] ?? "").slice(0, MAX_TRIGGER_VALUE_LENGTH), /\s#/)
        : inline;
      // Sanitizing a trigger drops the quotes around it. A flow mapping such as
      // `{ trigger: /ship, description: Ship }` goes on after the value.
      return [value, cutAt(value, /[,}]/)];
    }),
  );
}

async function loadCommandDescription({
  root,
  relativeDirPath,
  relativeFilePath,
}: EffectiveCommand): Promise<CommandDescription> {
  const loadedCommand = await loadCommandSource({
    outputRoot: root,
    relativeDirPath,
    relativeFilePath,
  }).catch(() => undefined);
  const command =
    loadedCommand && relativeDirPath === CURATED_COMMANDS_FEATURE_SUBDIR
      ? withCanonicalFrontmatterOnly(loadedCommand)
      : loadedCommand;
  const possibleTriggers = command
    ? []
    : await listPossibleTriggers(join(root, relativeDirPath, relativeFilePath));
  const identitiesOf = (flatFilePath: string): ReadonlySet<string> => {
    const triggers = command
      ? [resolveAntigravityCommandTrigger(command.withRelativeFilePath(flatFilePath))]
      : [`/${basename(flatFilePath, ".md")}`, ...possibleTriggers];
    return new Set(
      triggers.flatMap((trigger) => {
        try {
          return [caseFoldIdentity(sanitizeTrigger(trigger))];
        } catch {
          // Antigravity skips a command whose trigger sanitizes to nothing.
          return [];
        }
      }),
    );
  };
  const body = command?.getBody();
  return {
    targets: command?.getFrontmatter().targets ?? ["*"],
    nameIdentities: {
      basename: identitiesOf(basename(relativeFilePath)),
      path: identitiesOf(relativeFilePath.split("/").join("-")),
    },
    bodies: body === undefined ? undefined : [antigravityCommandBody(body), body],
  };
}

/**
 * Whether the commands feature emits a skill directory named `dirName` into
 * `skillsRelativeDirPath` for one of `toolTargets`, i.e. a rulesync command
 * targeting them resolves to that name and no rulesync skill of the same name
 * takes precedence over it (see {@link rulesyncSkillTakesPrecedence}).
 *
 * Commands are merged across input roots by relative path with the last root
 * winning, as in the commands feature. Nested commands are flattened before
 * they are named, and count under the name `flattenedCommandNaming` gives them.
 */
export async function antigravityCommandSkillNameExists({
  inputRoots,
  dirName,
  toolTargets,
  skillsRelativeDirPath,
  global,
  flattenedCommandNaming,
  onCommandMatch,
}: {
  inputRoots: readonly string[];
  dirName: string;
  toolTargets: readonly ToolTarget[];
  skillsRelativeDirPath: string;
  global: boolean;
  flattenedCommandNaming: FlattenedCommandNaming;
  onCommandMatch?: OnCommandMatch;
}): Promise<boolean> {
  const dirIdentity = caseFoldIdentity(dirName);
  let exists = false;
  for (const effectiveCommand of await listEffectiveCommands(inputRoots)) {
    const { targets, nameIdentities, bodies } = await describeEffectiveCommand(effectiveCommand);
    if (!targets.includes("*") && !toolTargets.some((target) => targets.includes(target))) {
      continue;
    }
    const isOwner = nameIdentities[flattenedCommandNaming].has(dirIdentity);
    exists ||= isOwner;
    if (onCommandMatch === undefined) {
      if (exists) break;
      continue;
    }
    const otherNaming = flattenedCommandNaming === "path" ? "basename" : "path";
    if (!isOwner && !nameIdentities[otherNaming].has(dirIdentity)) {
      continue;
    }
    const { root, relativeDirPath, relativeFilePath } = effectiveCommand;
    onCommandMatch({
      filePath: join(root, relativeDirPath, relativeFilePath),
      bodies,
      ...(!isOwner && { byOtherNaming: true }),
    });
  }
  return (
    exists &&
    !(await rulesyncSkillTakesPrecedence({
      inputRoots,
      dirName,
      skillsRelativeDirPath,
      global,
    }))
  );
}
