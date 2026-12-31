import { join } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiDir, AiDirFile, containsPathSeparator, ValidationResult } from "../../types/ai-dir.js";
import { resolveToolTargetAliasesInBlocks } from "../../types/tool-target-aliases.js";
import { RulesyncTargetsSchema } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContent } from "../../utils/file.js";
import { parseFrontmatterWithYamlRepair } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { type LoadedRulesyncSkill, loadRulesyncSkillOnce } from "./rulesync-skill-cache.js";

/**
 * Several targets use a skill's `name` verbatim as the directory name they write
 * (`roo`, `rovodev`, `junie`, `cline`), and `rulesync fetch` can pull a
 * skill from a third-party repository. `AiDir` also rejects the names that
 * `path.join` normalizes away, but it reports only the name, and it does not
 * reject the Windows-stripped spellings below; checking here catches the whole
 * set and names the offending skill's path.
 *
 * Rejected: names that `path.join` normalizes away (`"."`, `".."`, `""`), names
 * carrying a path separator, and names whose last character Windows strips from
 * a path component — a trailing dot or space would make the directory on disk
 * differ from the path the run claims, which turns it into an orphan.
 */
function isUnsafeSkillDirName(name: string): boolean {
  return (
    name === "" ||
    name === "." ||
    name === ".." ||
    containsPathSeparator(name) ||
    name.endsWith(".") ||
    name.endsWith(" ")
  );
}

const piSkillSectionSchema = v.looseObject({
  // Pi implements the Agent Skills spec: `allowed-tools` is a
  // space-delimited string and `compatibility` a 1-500 character string.
  // Both legacy rulesync forms stay accepted.
  // https://agentskills.io/specification
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  "disable-model-invocation": v.optional(v.boolean()),
  license: v.optional(v.string()),
  compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
  metadata: v.optional(v.looseObject({})),
});

const antigravitySkillSectionSchema = v.looseObject({
  "disable-slash-command": v.optional(v.boolean()),
  "disable-model-invocation": v.optional(v.boolean()),
  metadata: v.optional(v.looseObject({})),
});

export const RulesyncSkillFrontmatterSchema = v.looseObject({
  name: v.pipe(
    v.string(),
    v.check(
      (name) => !isUnsafeSkillDirName(name),
      'name is used as a directory name: it may not be empty, "." or "..", contain a path separator, or end with a dot or a space',
    ),
  ),
  description: v.string(),
  targets: v.optional(RulesyncTargetsSchema, ["*"]),
  // Default for tools that support the flag (claudecode, codebuddy, copilot, copilotcli, crush,
  // cursor, zed, pi, omp, gajaecode, qwencode, vibe, grokbuild, factorydroid, dsh, reasonix, commandcode,
  // lettacode, opencode, opencodev1, mimocode, xum, openclaw, freehand; kimchi in its user folder only).
  // A target-section value of the same key overrides this default.
  // `devin` also consumes this root value (mapping `true` onto a user-only
  // `triggers` list); it has no section key of the same name, but a
  // `devin.triggers` section value overrides it.
  // `codexcli` writes this root value into `SKILL.md` as-is and also maps
  // `true` onto `policy.allow_implicit_invocation: false` in `agents/openai.yaml`.
  // The Antigravity targets (antigravity-ide, antigravity-cli, antigravity-plugin)
  // also write this root value into `SKILL.md`; their section value overrides it.
  "disable-model-invocation": v.optional(v.boolean()),
  // Default for tools that support the flag (claudecode, codebuddy, copilot, copilotcli,
  // crush, cursor, qwencode, vibe, grokbuild, factorydroid, dsh, reasonix, commandcode, lettacode,
  // xum, openclaw).
  // A target-section value of the same key overrides this default.
  // `devin` also consumes this root value (mapping `false` onto a model-only
  // `triggers` list); it has no section key of the same name, but a
  // `devin.triggers` section value overrides it.
  // The Antigravity targets also consume this root value (mapping `false` onto
  // `disable-slash-command: true`); their section's `disable-slash-command`
  // overrides it.
  "user-invocable": v.optional(v.boolean()),
  // Globs that scope the skill to matching files. Default for the tools that
  // support the field (claudecode, cursor, qwencode, grokbuild, xum); the
  // others load the skill without it. A target-section value overrides it.
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
  // Shared defaults for the three Agent Skills standard packaging fields. Each
  // applies to every tool that models the field, and a target-section value of
  // the same key overrides it. The per-field tool lists live in
  // `docs/reference/file-formats.md` (the `.rulesync/skills/` frontmatter).
  // The Agent Skills spec types `compatibility` as a free-form string (1–500
  // chars) and `metadata` as a string→string map; the object form of
  // `compatibility` and non-string `metadata` values stay accepted for
  // back-compat and are normalized per target where the target requires it.
  license: v.optional(v.string()),
  compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
  metadata: v.optional(v.looseObject({})),
  claudecode: v.optional(
    v.looseObject({
      when_to_use: v.optional(v.string()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      "disallowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      model: v.optional(v.string()),
      effort: v.optional(v.string()),
      "argument-hint": v.optional(v.string()),
      arguments: v.optional(v.union([v.string(), v.array(v.string())])),
      context: v.optional(v.string()),
      agent: v.optional(v.string()),
      background: v.optional(v.boolean()),
      hooks: v.optional(v.looseObject({})),
      shell: v.optional(v.string()),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      "scheduled-task": v.optional(v.boolean()),
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  codexcli: v.optional(
    v.looseObject({
      "short-description": v.optional(v.string()),
      // Fields emitted to the `agents/openai.yaml` sidecar next to SKILL.md.
      // See https://developers.openai.com/codex/skills.md
      interface: v.optional(
        v.looseObject({
          display_name: v.optional(v.string()),
          short_description: v.optional(v.string()),
          icon_small: v.optional(v.string()),
          icon_large: v.optional(v.string()),
          brand_color: v.optional(v.string()),
          default_prompt: v.optional(v.string()),
        }),
      ),
      policy: v.optional(
        v.looseObject({
          allow_implicit_invocation: v.optional(v.boolean()),
        }),
      ),
      dependencies: v.optional(
        v.looseObject({
          tools: v.optional(
            v.array(
              v.looseObject({
                type: v.optional(v.string()),
                value: v.optional(v.string()),
                description: v.optional(v.string()),
                transport: v.optional(v.string()),
                url: v.optional(v.string()),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
  opencode: v.optional(
    v.looseObject({
      "allowed-tools": v.optional(v.array(v.string())),
      // OpenCode's actual `Frontmatter` schema (`packages/core/src/skill.ts`
      // in sst/opencode) does not define `license`, `compatibility`, or
      // `metadata` at all, so it never validates or rejects them. Left
      // untyped so rulesync never aborts on a value the tool itself
      // tolerates. See https://opencode.ai/docs/skills/
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  // OpenCode V1 reads the same SKILL.md fields as OpenCode (V2).
  opencodev1: v.optional(
    v.looseObject({
      "allowed-tools": v.optional(v.array(v.string())),
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  // Mirrors `opencode` so a skill round-trips through the shared OpenCode
  // adapter; MiMo Code itself ignores these extra SKILL.md fields, except
  // `disable-model-invocation`, which its skill loader reads.
  mimocode: v.optional(
    v.looseObject({
      "allowed-tools": v.optional(v.array(v.string())),
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  kilo: v.optional(
    v.looseObject({
      // `allowed-tools` is not part of Kilo's official SKILL.md frontmatter; it is
      // retained for backward compatibility with existing rulesync skill files.
      "allowed-tools": v.optional(v.array(v.string())),
      // Kilo Code's SKILL.md parser is forked from OpenCode's engine, whose
      // schema does not model `license`, `compatibility`, or `metadata` at
      // all, so it cannot reject any shape rulesync writes for them. Left
      // untyped so rulesync never aborts on a value the tool itself
      // tolerates.
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
    }),
  ),
  kiro: v.optional(
    v.looseObject({
      // Kiro's SKILL.md frontmatter beyond `name`/`description`: `license`,
      // `compatibility` (a free-form string per the Agent Skills spec), and
      // `metadata`. https://kiro.dev/docs/skills/
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  deepagents: v.optional(
    v.looseObject({
      "allowed-tools": v.optional(v.array(v.string())),
      // dcode's `_parse_skill_metadata` never hard-fails on an unexpected
      // shape for `license`, `compatibility`, or `metadata`: values are
      // coerced with `str()`, an overlong `compatibility` is truncated with a
      // logged warning, and non-dict `metadata` is replaced with `{}` and a
      // logged warning. Left untyped so rulesync never aborts on a value the
      // tool itself tolerates.
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
    }),
  ),
  copilot: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      "argument-hint": v.optional(v.string()),
      // The same two invocation gates the `copilotcli` section carries; both
      // targets write the same SKILL.md shape.
      "user-invocable": v.optional(v.boolean()),
      "disable-model-invocation": v.optional(v.boolean()),
      // VS Code's experimental execution context (`fork`).
      context: v.optional(v.string()),
    }),
  ),
  copilotcli: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      "argument-hint": v.optional(v.string()),
      // Copilot CLI's two invocation gates: `user-invocable` (default true)
      // controls `/SKILL-NAME`, `disable-model-invocation` (default false)
      // stops the agent from picking the skill up on its own.
      "user-invocable": v.optional(v.boolean()),
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  pi: v.optional(piSkillSectionSchema),
  // oh-my-pi keeps Pi's SKILL.md format, so its section mirrors `pi`.
  omp: v.optional(piSkillSectionSchema),
  // Gajae-Code keeps Pi's SKILL.md format too.
  gajaecode: v.optional(piSkillSectionSchema),
  zed: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  replit: v.optional(
    v.looseObject({
      // Replit conforms to the Agent Skills spec: `allowed-tools` is a
      // space-separated string and `compatibility` a 1-500 character string.
      // Both legacy rulesync forms stay accepted.
      // https://agentskills.io/specification
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  cline: v.optional(v.looseObject({})),
  roo: v.optional(v.looseObject({})),
  // IBM Bob reads Anthropic-style SKILL.md files and documents only
  // `name`/`description`, so this section carries any extra keys verbatim.
  // https://bob.ibm.com/docs/ide/features/skills
  bob: v.optional(v.looseObject({})),
  // Amp reads the open Agent Skills standard and documents no field beyond
  // `name`/`description`, so this section only carries keys a hand-written
  // SKILL.md happens to add.
  amp: v.optional(v.looseObject({})),
  // JetBrains Junie documents `skill-dependencies` (other skill names this
  // skill depends on) beside `name`/`description`; this section carries it and
  // any other key a hand-written SKILL.md adds.
  // https://junie.jetbrains.com/docs/agent-skills.html
  junie: v.optional(
    v.looseObject({
      "skill-dependencies": v.optional(v.array(v.string())),
    }),
  ),
  devin: v.optional(
    v.looseObject({
      "argument-hint": v.optional(v.string()),
      model: v.optional(v.string()),
      subagent: v.optional(v.union([v.string(), v.boolean()])),
      agent: v.optional(v.string()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      // Load-bearing for auto-approvals since Devin CLI v3000.1.23.
      permissions: v.optional(v.looseObject({})),
      // Omitted = both; the canonical disable-model-invocation/user-invocable
      // flags map onto this when the section does not state it outright.
      triggers: v.optional(v.array(v.picklist(["user", "model"]))),
    }),
  ),
  qwencode: v.optional(
    v.looseObject({
      priority: v.optional(v.number()),
      // Qwen Code's parser requires an array; a scalar is coerced on emit.
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
      "user-invocable": v.optional(v.boolean()),
      "disable-model-invocation": v.optional(v.boolean()),
      allowedTools: v.optional(v.array(v.string())),
      model: v.optional(v.string()),
      hooks: v.optional(v.looseObject({})),
      when_to_use: v.optional(v.string()),
      "argument-hint": v.optional(v.string()),
    }),
  ),
  rovodev: v.optional(
    v.looseObject({
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      license: v.optional(v.string()),
      // The Agent Skills spec defines `compatibility` as a free-form string
      // (1–500 chars); the object form stays accepted for back-compat.
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  cursor: v.optional(
    v.looseObject({
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      // Custom Modes badge; free-form strings since Cursor falls back to its
      // default badge for unrecognized values.
      icon: v.optional(v.string()),
      color: v.optional(v.string()),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  factorydroid: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      // `enabled: false` keeps the skill on disk but stops Droid loading it.
      enabled: v.optional(v.boolean()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      // Packaging metadata for shared or catalogued skills. Droid documents
      // these without a type and never validates them, so they are carried
      // through as-is rather than type-constrained — see `factorydroid-skill.ts`.
      // https://docs.factory.com/harness/skills
      license: v.optional(v.unknown()),
      compatibility: v.optional(v.unknown()),
      metadata: v.optional(v.unknown()),
      version: v.optional(v.unknown()),
    }),
  ),
  // Grok honours both flags: `user-invocable: false` hides a skill from the
  // skill tool, `disable-model-invocation: true` blocks auto-invocation.
  grokbuild: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      // Gitignore-style globs that keep the skill hidden until a tool touches
      // a matching file. Grok reads a YAML list or a comma-separated string.
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
      // The other optional fields Grok's skill parser reads, written verbatim.
      // `when-to-use` is the documented spelling; `when_to_use` is an alias.
      "when-to-use": v.optional(v.string()),
      when_to_use: v.optional(v.string()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      "argument-hint": v.optional(v.string()),
      model: v.optional(v.string()),
      effort: v.optional(v.string()),
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  // DeepSeek Harness reads `whenToUse` (extra trigger-timing context),
  // `metadata`, and both invocation flags from a skill's frontmatter.
  dsh: v.optional(
    v.looseObject({
      whenToUse: v.optional(v.string()),
      metadata: v.optional(v.looseObject({})),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
    }),
  ),
  // OpenClaw reads both invocation flags, `homepage`, the
  // `command-dispatch` / `command-tool` / `command-arg-mode` trio and a
  // `metadata.openclaw` gating block; any other key is carried verbatim.
  // https://docs.openclaw.ai/tools/skills
  openclaw: v.optional(
    v.looseObject({
      homepage: v.optional(v.string()),
      "user-invocable": v.optional(v.boolean()),
      "disable-model-invocation": v.optional(v.boolean()),
      "command-dispatch": v.optional(v.string()),
      "command-tool": v.optional(v.string()),
      "command-arg-mode": v.optional(v.string()),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  // Reasonix reads both invocation flags natively on the CLI v2 line; the
  // adapter also writes the v1 line's `invocation: manual` for a
  // `disable-model-invocation: true`. `invocation` (`auto` | `manual`) is
  // Reasonix's own catalog switch and is written verbatim when set.
  reasonix: v.optional(
    v.looseObject({
      invocation: v.optional(v.string()),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
    }),
  ),
  "kimi-code": v.optional(
    v.looseObject({
      type: v.optional(v.picklist(["prompt", "inline", "flow"])),
      whenToUse: v.optional(v.string()),
      disableModelInvocation: v.optional(v.boolean()),
      arguments: v.optional(v.union([v.string(), v.array(v.string())])),
    }),
  ),
  agentsskills: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      // The Agent Skills spec defines `compatibility` as a free-form string
      // (1–500 chars); the object form stays accepted for back-compat.
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
      // Opt-in: not part of the Agent Skills spec (`skills-ref validate`
      // rejects it), but honored by clients reading `.agents/skills/`.
      "disable-model-invocation": v.optional(v.boolean()),
    }),
  ),
  hermesagent: v.optional(v.looseObject({})),
  vibe: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
      "user-invocable": v.optional(v.boolean()),
      "disable-model-invocation": v.optional(v.boolean()),
      "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
    }),
  ),
  commandcode: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
    }),
  ),
  // Letta Code reads `when_to_use`, `argument-hint`, `category`, `tags` and
  // both invocation flags from a skill's frontmatter.
  lettacode: v.optional(
    v.looseObject({
      when_to_use: v.optional(v.string()),
      "argument-hint": v.optional(v.string()),
      category: v.optional(v.string()),
      tags: v.optional(v.union([v.string(), v.array(v.string())])),
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
    }),
  ),
  cortexcode: v.optional(v.looseObject({})),
  // CodeBuddy Code: every documented SKILL.md key (`allowed-tools`, `context`,
  // `agent`, `model`, `hooks`, ...) passes through this section.
  // https://www.codebuddy.ai/docs/cli/skills
  codebuddy: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
    }),
  ),
  codewhale: v.optional(v.looseObject({})),
  continue: v.optional(v.looseObject({})),
  tabnine: v.optional(v.looseObject({})),
  takt: v.optional(
    v.looseObject({
      // Rename the emitted file stem (e.g. "test-skill.md" → "{name}.md").
      name: v.optional(v.string()),
      // Facet inheritance: emit a leading `{extends:<parent>}` directive (Takt 0.39.0+).
      // Skills map to the `knowledge` facet, which supports inheritance.
      extends: v.optional(v.string()),
    }),
  ),
  // Crush's `Skill` struct (internal/skills/skills.go) fields beyond
  // `name`/`description`: both invocation gates plus the Agent Skills
  // packaging trio. Crush itself types `compatibility` as a free-form
  // string, but the section also accepts the legacy object form (mirrors
  // every other tool section that resolves this field) so an object-shaped
  // root default round-trips instead of failing validation.
  // https://github.com/charmbracelet/crush/blob/main/internal/skills/skills.go
  crush: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  // Meta Muse Code reads the Agent Skills packaging fields: `skills inspect`
  // reports `license` (1.4.0) and `metadata.display-name` renames the skill in
  // the UI (1.4.7). https://dev.meta.ai/docs/muse-code/changelog
  musecode: v.optional(
    v.looseObject({
      license: v.optional(v.string()),
      compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  // Xum reads these keys on top of the Agent Skills standard fields; the
  // section is written into SKILL.md verbatim. `advertise: false` is Xum's
  // alias for `disable-model-invocation: true`, and `paths` (a list or a
  // comma-separated string of globs) makes the skill path-scoped.
  // https://xum.cdr.dev/agents/agent-skills
  xum: v.optional(
    v.looseObject({
      "disable-model-invocation": v.optional(v.boolean()),
      advertise: v.optional(v.boolean()),
      "user-invocable": v.optional(v.boolean()),
      "argument-hint": v.optional(v.string()),
      when_to_use: v.optional(v.string()),
      "when-to-use": v.optional(v.string()),
      paths: v.optional(v.union([v.string(), v.array(v.string())])),
    }),
  ),
  // ZCode's "Skill SKILL.md Field Reference" allowlists exactly five keys:
  // required `name`/`description` plus optional `when_to_use`, `license` and
  // `metadata`. There is no `compatibility` field, so it is not offered here.
  // https://zcode.z.ai/en/docs/plugin
  zcode: v.optional(
    v.looseObject({
      when_to_use: v.optional(v.string()),
      license: v.optional(v.string()),
      metadata: v.optional(v.looseObject({})),
    }),
  ),
  // `antigravity-plugin` reads the `antigravity-ide` section.
  "antigravity-ide": v.optional(antigravitySkillSectionSchema),
  "antigravity-cli": v.optional(antigravitySkillSectionSchema),
});

// Type for input (targets is optional)
export type RulesyncSkillFrontmatterInput = v.InferInput<typeof RulesyncSkillFrontmatterSchema>;

// Type for output/validated data (targets is always present after validation)
export type RulesyncSkillFrontmatter = v.InferOutput<typeof RulesyncSkillFrontmatterSchema>;

/**
 * Type alias for AiDirFile, specific to skill files
 */
export type SkillFile = AiDirFile;

type RulesyncSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: RulesyncSkillFrontmatterInput;
  body: string;
  otherFiles?: AiDirFile[];
  validate?: boolean;
  global?: boolean;
};

type RulesyncSkillSettablePaths = {
  relativeDirPath: string;
};

type RulesyncSkillFromDirParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  global?: boolean;
  /**
   * With `false` the frontmatter is returned as written, for a caller that has
   * to filter it before it can be judged.
   */
  validate?: boolean;
};

/**
 * Represents a Rulesync skill directory with SKILL.md and optional additional files.
 * Extends AiDir to inherit directory management and security features.
 */
export class RulesyncSkill extends AiDir {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = RULESYNC_SKILLS_RELATIVE_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: RulesyncSkillParams) {
    super({
      outputRoot,
      relativeDirPath,
      dirName,
      mainFile: {
        name: SKILL_FILE_NAME,
        body,
        frontmatter: { ...frontmatter },
      },
      otherFiles,
      global,
    });

    if (validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(): RulesyncSkillSettablePaths {
    // Rulesync skills use the same relative path for both project and global modes
    // The actual location differs based on outputRoot:
    // - Project mode: {process.cwd()}/.rulesync/skills/
    // - Global mode: {getHomeDirectory()}/.rulesync/skills/
    return {
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
    };
  }

  getFrontmatter(): RulesyncSkillFrontmatter {
    if (!this.mainFile?.frontmatter) {
      throw new Error(`Frontmatter is not defined in ${join(this.relativeDirPath, this.dirName)}`);
    }
    const result = v.parse(RulesyncSkillFrontmatterSchema, this.mainFile.frontmatter);
    return result;
  }

  getBody(): string {
    return this.mainFile?.body ?? "";
  }

  validate(): ValidationResult {
    const result = v.safeParse(RulesyncSkillFrontmatterSchema, this.mainFile?.frontmatter);
    if (!result.success) {
      return {
        success: false,
        error: new Error(
          `Invalid frontmatter in ${this.getDirPath()}: ${formatError(result.error)}`,
        ),
      };
    }

    return { success: true, error: null };
  }

  static async fromDir({
    outputRoot = process.cwd(),
    relativeDirPath = RULESYNC_SKILLS_RELATIVE_DIR_PATH,
    dirName,
    global = false,
    validate = true,
  }: RulesyncSkillFromDirParams): Promise<RulesyncSkill> {
    const skillDirPath = join(outputRoot, relativeDirPath, dirName);
    const loaded = await loadRulesyncSkillOnce({
      skillDirPath,
      load: () => this.loadSkillDir({ outputRoot, relativeDirPath, dirName }),
    });

    // Each caller gets its own frontmatter and file list, so nothing one target
    // does with its skill can reach the copy another target reuses. The file
    // buffers themselves are shared: nothing in rulesync writes into one.
    let frontmatter = structuredClone(loaded.frontmatter);
    if (validate) {
      const result = v.safeParse(RulesyncSkillFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(skillDirPath, SKILL_FILE_NAME)}: ${formatError(result.error)}`,
        );
      }
      frontmatter = result.data;
    }
    return new RulesyncSkill({
      outputRoot,
      relativeDirPath,
      dirName,
      frontmatter: frontmatter as RulesyncSkillFrontmatter,
      body: loaded.body,
      otherFiles: loaded.otherFiles.map((file) => ({ ...file })),
      validate,
      global,
    });
  }

  private static async loadSkillDir({
    outputRoot,
    relativeDirPath,
    dirName,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
  }): Promise<LoadedRulesyncSkill> {
    const skillDirPath = join(outputRoot, relativeDirPath, dirName);
    const skillFilePath = join(skillDirPath, SKILL_FILE_NAME);

    if (!(await fileExists(skillFilePath))) {
      throw new Error(`${SKILL_FILE_NAME} not found in ${skillDirPath}`);
    }

    const fileContent = await readFileContent(skillFilePath);
    const {
      frontmatter: rawFrontmatter,
      body: content,
      hasFrontmatter,
    } = parseFrontmatterWithYamlRepair(fileContent, skillFilePath);
    // A section under a deprecated target alias (`grokcli:`) is read as its
    // replacement's section.
    const frontmatter = resolveToolTargetAliasesInBlocks({
      value: rawFrontmatter,
      label: skillFilePath,
    }) as Record<string, unknown>;

    if (!hasFrontmatter) {
      throw new Error(
        `Missing frontmatter in ${skillFilePath}. Rulesync files must begin with a YAML frontmatter block delimited by '---'.`,
      );
    }

    const otherFiles = await this.collectOtherFiles(
      outputRoot,
      relativeDirPath,
      dirName,
      SKILL_FILE_NAME,
    );

    return { frontmatter, body: content.trim(), otherFiles };
  }
}
