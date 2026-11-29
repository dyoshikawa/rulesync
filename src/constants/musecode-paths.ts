import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH, AGENTSMD_SUBAGENTS_DIR_PATH } from "./agentsmd-paths.js";

// Meta Muse Code (terminal coding agent, beta since 2026-08-05).
// https://research.meta.ai/blog/introducing-muse-code-and-muse-spark-1-2
// https://dev.meta.ai/docs/muse-code

// Muse Code walks up from the working directory to the `.git` boundary and
// loads one instruction file per directory level, preferring `AGENTS.md` over
// `CLAUDE.md` when both exist. rulesync emits only the project-root `AGENTS.md`
// (shared with the agentsmd/codexcli targets). Muse Code also loads a user
// rules file: since 1.4.23 the changelog names `~/.claude/CLAUDE.md` (or an
// unnamed rules file in Muse's own config directory). That file is the
// `claudecode` target's global rules output, so musecode emits no global rules
// location of its own: writing it from both targets would collide.
// https://dev.meta.ai/docs/muse-code/configuration
// https://dev.meta.ai/docs/muse-code/changelog
export const MUSECODE_RULE_FILE_NAME = "AGENTS.md";

// Project skills follow the Agent Skills layout at
// `.agents/skills/<skill-id>/SKILL.md`. Muse Code also scans repo-local
// `.codex/skills` and `.claude/skills` for compatibility, but those belong to
// other tools and are deliberately not emitted for musecode.
// https://dev.meta.ai/docs/muse-code/extending.md
export const MUSECODE_SKILLS_DIR_PATH = AGENTSMD_SKILLS_DIR_PATH;

// Muse Code's global config directory. User skills load from
// `$XDG_CONFIG_HOME/muse/skills` (and `~/.agents/skills`); rulesync emits only
// the XDG-default `~/.config/muse/skills` so a skill is written exactly once.
// https://dev.meta.ai/docs/muse-code/extending.md
export const MUSECODE_GLOBAL_CONFIG_DIR_PATH = join(".config", "muse");
export const MUSECODE_GLOBAL_SKILLS_DIR_PATH = join(MUSECODE_GLOBAL_CONFIG_DIR_PATH, "skills");

// Custom agents (subagents) are Markdown files with YAML frontmatter whose
// body is the agent's prompt. Project agents load from `.agents/agents/` once
// the workspace is trusted -- the same cross-vendor directory the Antigravity
// and simulated `agentsmd` writers already own, so the file is rendered by the
// shared writer. User agents load from `$XDG_CONFIG_HOME/muse/agents/`;
// rulesync emits only the XDG-default `~/.config/muse/agents`, as for skills.
// https://dev.meta.ai/docs/muse-code/agents
export const MUSECODE_SUBAGENTS_DIR_PATH = AGENTSMD_SUBAGENTS_DIR_PATH;
export const MUSECODE_GLOBAL_SUBAGENTS_DIR_PATH = join(MUSECODE_GLOBAL_CONFIG_DIR_PATH, "agents");

// Deliberately NOT emitted: committed project memory at `<repo>/.agents/memory/`
// (an `MEMORY.md` index plus one Markdown file per topic). It is agent-maintained
// durable memory rather than an author-written instruction file, and rulesync has
// no canonical memory dimension to map onto, so it stays out of scope. If it is
// ever brought in scope, note that Muse Code injects `MEMORY.md` even in an
// untrusted workspace — unlike rules, skills and hooks — so anything written there
// reaches the model context before any trust decision.
// https://dev.meta.ai/docs/muse-code/configuration.md

// `<repo>/.muse/` is where Muse Code keeps its own harness state — the docs call
// it "`.muse/` for harness state such as the saved approval policy" — and
// rulesync writes none of it today:
//   - `worktrees/` — the per-child git worktrees `--subagent-worktree-isolation`
//     creates, repo-relative and documented by path. Gitignored as a
//     third-party by-product (see `HAND_MAINTAINED_GITIGNORE_ENTRIES`), since
//     the documented `cleanup_policy: remove_if_clean` removes a worktree only
//     while it is clean.
//   - `approval-policy.json` — persisted argv-prefix allow rules keyed to the
//     workspace canonical root, with a documented three-effect precedence
//     (a deny overrides a prompt, a prompt overrides an allow, regardless of
//     specificity) and interpreter/wrapper prefixes barred from persistent
//     grants. This is why the `permissions` feature stays `unsupported` on a
//     *narrower* basis than earlier passes recorded: an allow/deny file does
//     exist. Only its basename and the `.muse/` parent are published, though —
//     not its exact path or entry schema — and it is unclear whether it is
//     committable project config or machine-local user state. Pin both from a
//     real file before authoring an adapter, and do not re-derive "Muse Code
//     has no allow/deny file" from `permissions.md`, which documents only CLI
//     flags.
//   - `trust.json` — the per-workspace-root record of your own trust decision,
//     i.e. machine-local user state that rulesync should never author. Not
//     gitignored: the docs say only that the decision is "recorded per
//     workspace root", which does not establish that the file itself lives
//     inside the repo. Ignore it once a real path is confirmed.
//   - `hooks.json` — "committed to the repo at `<project-root>/.muse/hooks.json`",
//     and the reason `.muse/` as a whole is not gitignored. It is one of three
//     documented hook sources: the others are a `hooks` block in the user
//     settings file (below) and a managed file named by the `managed_hooks_path`
//     setting. A rulesync adapter for any of them is blocked on the unpublished
//     per-hook entry schema (no matcher format, command shape, timeout key or
//     exit-code/decision semantics, and no `muse hooks` command to introspect
//     one). When it lands, target the user `hooks` block first: `MusecodeMcp`
//     already merges that settings file.
// https://dev.meta.ai/docs/cookbook/subagent-fanout
// https://dev.meta.ai/docs/cookbook/staged-approvals
// https://dev.meta.ai/docs/cookbook/immutable-guardrails
// https://dev.meta.ai/docs/muse-code/extending.md

// User settings file. Holds the `mcp_servers` block and MUST carry
// `"schema_version": 1` — a settings.json without that key fails every command
// at startup with `malformed settings file`.
// https://dev.meta.ai/docs/muse-code/configuration.md
//
// Since 1.4.0 Muse Code also loads MCP servers from a trusted project
// `.mcp.json` (Claude Code's format, overriding user settings), but only the
// changelog says so — extending.md still documents the settings block alone.
// rulesync does not emit it for musecode: the `claudecode` target already owns
// that file, and two targets writing one path needs its own design.
// https://dev.meta.ai/docs/muse-code/changelog
export const MUSECODE_SETTINGS_FILE_NAME = "settings.json";
export const MUSECODE_SETTINGS_LOCK_FILE_NAME = ".settings.json.lock";
export const MUSECODE_SETTINGS_SCHEMA_VERSION = 1;
