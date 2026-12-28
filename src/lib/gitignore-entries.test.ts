import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { ALL_TOOL_TARGETS, PACKAGING_TOOL_TARGETS } from "../types/tool-targets.js";
import {
  deriveAllGitignoreEntries,
  deriveAllGitignoreEntriesUnfiltered,
  DERIVED_PATHS_NOT_GITIGNORED,
} from "./gitignore-derive.js";
import {
  ALL_GITIGNORE_ENTRIES,
  GITIGNORE_ENTRY_REGISTRY,
  HAND_MAINTAINED_GITIGNORE_ENTRIES,
  resolveGitignoreEntries,
} from "./gitignore-entries.js";

const filterGitignoreEntries = (params?: Parameters<typeof resolveGitignoreEntries>[0]): string[] =>
  resolveGitignoreEntries(params).map((entry) => entry.entry);

const logger = createMockLogger();

// These targets intentionally have no gitignore entries because they either
// don't generate files (e.g., agentsskills), share paths with their
// non-legacy counterparts (e.g., augmentcode-legacy → augmentcode), or write
// only into a user-owned shared settings file that rulesync must not gitignore.
// Note: `amp` now has a `skills` entry (`.agents/skills/`); its MCP output still
// lands in the user-owned `.amp/settings.{json,jsonc}`, which is not gitignored.
// `warpcli` is global-only: its MCP and permissions files live in the Warp
// Agent CLI's config root under the home directory, never in a project.
const TARGETS_WITHOUT_GITIGNORE_ENTRIES = new Set([
  "agentsskills",
  "augmentcode-legacy",
  "claudecode-legacy",
  "warpcli",
  // Warp reads the factory definition from the committed repository, so
  // every warpfactory output is a committed output.
  "warpfactory",
  // Global-only: Rovo CLI output goes to `~/.rovo/`, never into a project.
  "rovo",
]);

describe("GITIGNORE_ENTRY_REGISTRY", () => {
  it("should have no duplicate entries within a single feature tag", () => {
    // The registry intentionally allows the SAME entry to be registered under
    // different feature tags. The `resolveGitignoreEntries` writer dedupes the
    // final output. What we want to forbid is the same (target, feature, entry)
    // triple appearing twice.
    const seen = new Set<string>();
    const collisions: string[] = [];
    for (const tag of GITIGNORE_ENTRY_REGISTRY) {
      const targets = Array.isArray(tag.target) ? tag.target : [tag.target];
      for (const target of targets) {
        const key = `${target}::${tag.feature}::${tag.entry}`;
        if (seen.has(key)) {
          collisions.push(key);
        }
        seen.add(key);
      }
    }
    expect(collisions).toEqual([]);
  });

  it("should cover all tool targets except intentionally excluded ones", () => {
    const registeredTargets = new Set(
      GITIGNORE_ENTRY_REGISTRY.flatMap((tag) =>
        Array.isArray(tag.target) ? tag.target : [tag.target],
      ),
    );
    for (const target of ALL_TOOL_TARGETS) {
      if (TARGETS_WITHOUT_GITIGNORE_ENTRIES.has(target)) {
        expect(registeredTargets).not.toContain(target);
      } else {
        expect(registeredTargets).toContain(target);
      }
    }
  });
});

const entryKey = (tag: { target: unknown; feature: string; entry: string }): string =>
  `${tag.target}::${tag.feature}::${tag.entry}`;

describe("registry derivation", () => {
  it("registry is the hand-maintained entries plus the derived ones", () => {
    const derived = deriveAllGitignoreEntries();
    const derivedKeys = new Set(derived.map(entryKey));
    const registryKeys = GITIGNORE_ENTRY_REGISTRY.map(entryKey);
    for (const tag of derived) {
      expect(registryKeys, `derived entry missing from registry: ${entryKey(tag)}`).toContain(
        entryKey(tag),
      );
    }
    expect(derivedKeys.size).toBeGreaterThan(0);
  });

  it("every derived entry that rulesync owns is gitignored, not in the exclusion set", () => {
    for (const tag of deriveAllGitignoreEntries()) {
      expect(DERIVED_PATHS_NOT_GITIGNORED.has(tag.entry)).toBe(false);
    }
  });

  // Reverse guard: a typo in DERIVED_PATHS_NOT_GITIGNORED, or a tool path that
  // is later renamed or dropped, would leave a stale exclusion that silently
  // stops excluding anything. Every exclusion-set path must keep matching a
  // path some tool actually emits — except the hand-listed variants a tool
  // emits only under non-default feature options, which default derivation
  // cannot see.
  it("every exclusion-set path matches a real derived output path", () => {
    const conditionallyEmittedExclusions = new Set([
      // Runtime probe twin of `.amp/settings.json` (used when the user already
      // keeps a settings.jsonc).
      "**/.amp/settings.jsonc",
      // claudecode ignore feature with `fileMode: "local"`.
      "**/.claude/settings.local.json",
      // Preferred over `opencode.json` when neither file exists yet, so it is
      // chosen at write time rather than declared by getSettablePaths.
      "**/opencode.jsonc",
      // Same write-time preference for MiMo Code's `.mimocode/mimocode.jsonc`.
      "**/.mimocode/mimocode.jsonc",
      // Runtime twin of `crush.json`: written instead of it when the project
      // already keeps a `.crush.json`, so getSettablePaths never declares it.
      "**/.crush.json",
      // Kimi Code's alternative plugin manifest: written only when it is the
      // manifest already on disk, so getSettablePaths never declares it.
      "**/.kimi-plugin/plugin.json",
      // Crush user config: emitted in GLOBAL scope only (project scope writes
      // `crush.json` instead), so project derivation never yields it.
      "**/.config/crush/crush.json",
      // Copilot CLI user settings: emitted in GLOBAL scope only (project scope
      // writes `.github/copilot/settings.json` instead), so project derivation
      // never yields it. It stays listed as a shared user-managed config so a
      // global generate with nothing to contribute does not create `{}` in the
      // user's home directory.
      "**/.copilot/settings.json",
      // ZCode user config: emitted in GLOBAL scope only (project scope writes
      // `.zcode/config.json` instead), so project derivation never yields it.
      "**/.zcode/cli/config.json",
      // Qoder CN user settings: emitted in GLOBAL scope only (project scope
      // writes Qoder's `.qoder/settings.json`), kept listed so a global generate
      // with nothing to contribute does not create `{}` in the home directory.
      "**/.qoder-cn/settings.json",
      // Pool user settings: emitted in GLOBAL scope only (project scope writes
      // `.poolside/settings.yaml` instead), so project derivation never yields
      // it. It stays listed as a shared user-managed config so a global
      // generate with nothing to contribute does not create a bare
      // `mcp_servers: {}` in the user's home directory.
      "**/.config/poolside/settings.yaml",
      // oh-my-pi user config: emitted in GLOBAL scope only (project scope
      // writes `.omp/config.yml` instead), so project derivation never yields it.
      "**/.omp/agent/config.yml",
      // IBM Bob user settings: emitted in GLOBAL scope only (project scope
      // writes `.bob/settings.json` instead), so project derivation never
      // yields it.
      "**/.bob/settings/settings.json",
      // Snowflake Cortex Code user hooks: emitted in GLOBAL scope only (project
      // scope writes `.cortex/settings.json` instead), so project derivation
      // never yields it.
      "**/.snowflake/cortex/hooks.json",
      // Kimchi user files: emitted in GLOBAL scope only (project scope writes
      // to `.kimchi/` instead), so project derivation never yields them.
      "**/.config/kimchi/harness/mcp.json",
      "**/.config/kimchi/harness/permissions.json",
      // Rovo CLI user files: the rovo target is GLOBAL-only, so project
      // derivation never yields them. They stay listed so a global generate
      // with no servers does not create an empty `~/.rovo/mcp.json`.
      "**/.rovo/config.yml",
      "**/.rovo/mcp.json",
      // DeepSeek Harness home patch layer: the dsh MCP target is GLOBAL-only,
      // so project derivation never yields it. It stays listed as a shared
      // user-managed config so a global generate with no servers does not
      // create an empty `[]` patch file in the user's home directory.
      "**/.dsh/cordis.patch.yml",
      // Codewhale config: the hooks writer emits it in GLOBAL scope only
      // (project scope writes hooks to `.codewhale/hooks.toml`), and project
      // permissions only set `allow_shell` in the user-managed overlay, so it
      // stays committable.
      "**/.codewhale/config.toml",
      // Qoder user settings: the MCP writer emits it in GLOBAL scope only
      // (project scope writes `.mcp.json` instead), so project derivation never
      // yields it.
      "**/.qoder/settings.json",
      // Zero user config and hooks: emitted in GLOBAL scope only (project
      // scope writes `.zero/config.json` and `.zero/hooks.json` instead), so
      // project derivation never yields them.
      "**/.config/zero/config.json",
      "**/.config/zero/hooks.json",
    ]);
    const rawEntries = new Set(deriveAllGitignoreEntriesUnfiltered().map((tag) => tag.entry));
    const stale = [...DERIVED_PATHS_NOT_GITIGNORED].filter(
      (entry) => !rawEntries.has(entry) && !conditionallyEmittedExclusions.has(entry),
    );
    expect(stale).toEqual([]);
  });

  // Lock in that user-managed merge-into settings files stay committable: they
  // must never re-appear in the emitted gitignore entries.
  it("user-managed tool config files are not gitignored", () => {
    for (const entry of [
      "**/.codex/config.toml",
      "**/.grok/config.toml",
      "**/.vibe/config.toml",
      "**/reasonix.toml",
      "**/.codewhale/config.toml",
    ]) {
      expect(ALL_GITIGNORE_ENTRIES).not.toContain(entry);
    }
  });

  it("no hand-maintained entry duplicates a derived one — the list can't silently rot", () => {
    const derivedKeys = new Set(deriveAllGitignoreEntries().map(entryKey));
    const redundant = HAND_MAINTAINED_GITIGNORE_ENTRIES.filter((tag) =>
      derivedKeys.has(entryKey(tag)),
    ).map(entryKey);
    expect(redundant).toEqual([]);
  });

  // Replaces the old reverse-coverage guard for the hand-maintained list: every
  // non-common entry must stay an explicitly-justified exception, so a renamed or
  // dropped tool path can't leave a stale hand-written entry behind unnoticed.
  // `justified` is deliberately a hand-listed snapshot, not derived from
  // HAND_MAINTAINED_GITIGNORE_ENTRIES — deriving it would make the check a
  // tautology. Adding a hand-maintained entry must be a conscious edit here.
  it("every hand-maintained tool entry is an explicitly justified exception", () => {
    const justified = new Set([
      // rulesync meta files and local-root files (not in any getSettablePaths).
      "claudecode::rules::**/CLAUDE.local.md",
      // Qwen Code's personal project context file, emitted for localRoot rules
      // but never committable (issue #2507).
      "qwencode::rules::**/.qwen/QWEN.local.md",
      "claudecode::rules::**/.claude/CLAUDE.local.md",
      // CodeBuddy Code's personal project memory file, mirroring Claude
      // Code's CLAUDE.local.md convention (issue #2760).
      "codebuddy::rules::**/CODEBUDDY.local.md",
      "codebuddy::rules::**/.codebuddy/CODEBUDDY.local.md",
      // Crush's personal project context file: Crush reads `CRUSH.local.md`
      // but, unlike CodeBuddy Code, does not gitignore it itself (issue #2954).
      "crush::rules::**/CRUSH.local.md",
      // Reasonix loads `REASONIX.local.md` beside each `REASONIX.md` in the
      // workspace chain as the personal, uncommitted variant.
      "reasonix::rules::**/REASONIX.local.md",
      "claudecode::general::**/.claude/*.lock",
      "claudecode::general::**/.claude/settings.local.json",
      "claudecode::general::**/.claude/memories/",
      // Memory of a `memory: local` subagent (issue #2664).
      "claudecode::general::**/.claude/agent-memory-local/",
      "opencode::general::**/.opencode/package-lock.json",
      "opencodev1::general::**/.opencode/package-lock.json",
      "rovodev::general::**/.rovodev/.rulesync/",
      // Qwen Code's `/review` cache, reports and scratch worktrees, and its
      // fixed worktree root (issue #2668).
      "qwencode::general::**/.qwen/review-cache/",
      "qwencode::general::**/.qwen/reviews/",
      "qwencode::general::**/.qwen/tmp/",
      "qwencode::general::**/.qwen/worktrees/",
      "takt::general::**/.takt/runs/",
      "takt::general::**/.takt/tasks/",
      "takt::general::**/.takt/.cache/",
      // `takt make` run artifacts, never removed by Takt (issue #2421).
      "takt::general::**/.takt/make/",
      "takt::general::**/.takt/config.yaml",
      "takt::rules::**/.takt/workflows/rules/",
      // Machine-check definitions under rulesync's own `.takt/checks/` namespace.
      "takt::checks::**/.takt/checks/rulesync/",
      // Muse Code's `--subagent-worktree-isolation` worktrees, which the
      // runtime removes only when they are clean (issue #2727).
      "musecode::general::**/.muse/worktrees/",
      // Vibe Code's plugin data root: knowledge documents and vendored
      // `libraries/` dependencies that a project plugin under `.vibe/plugins/`
      // materializes at session open (issue #2958).
      "vibe::general::**/.vibe/plugin-data/",
      // Legacy/aggregate/ghost outputs not produced via getSettablePaths.
      "augmentcode::rules::**/.augment-guidelines",
      "devin::commands::**/.devin/workflows/",
      // Antigravity commands are emitted as skills while their settable paths
      // still name the retired workflows directory (issue #2666).
      "antigravity-ide::commands::**/.agents/skills/",
      "antigravity-cli::commands::**/.agents/skills/",
      // Devin's personal MCP override, documented as gitignored and never
      // emitted by rulesync (issue #2510).
      "devin::mcp::**/.devin/mcp_config.local.json",
      // Factory Droid's personal settings overlay: read on import, documented
      // upstream as machine-local, never written by rulesync (issue #2765).
      "factorydroid::general::**/.factory/settings.local.json",
      "augmentcode::general::**/.augment/settings.local.json",
      // Command Code's personal settings overlay, documented as gitignored
      // and never written by rulesync (issue #3075).
      "commandcode::general::**/.commandcode/settings.local.json",
      // Letta Code's personal project settings, documented as gitignored and
      // never written by rulesync (issue #3175).
      "lettacode::general::**/.letta/settings.local.json",
      "junie::rules::**/.junie/memories/",
      // Legacy outputs of earlier versions (issue #2404): the retired
      // .gooseignore and the inert sub-recipe subagents directory.
      "goose::ignore::**/.gooseignore",
      "goose::subagents::**/.goose/recipes/subagents/",
      // AGENTS.md subagents moved to the cross-vendor `.agents/agents/` root;
      // the old `.agents/subagents/` outputs are no longer generated.
      "agentsmd::subagents::**/.agents/subagents/",
      // Cline's hook scripts come from getAuxiliaryFiles, not getSettablePaths,
      // and are listed individually so a hand-authored hook stays tracked.
      "cline::hooks::**/.clinerules/hooks/Notification",
      "cline::hooks::**/.clinerules/hooks/Notification.ps1",
      "cline::hooks::**/.clinerules/hooks/PostToolUse",
      "cline::hooks::**/.clinerules/hooks/PostToolUse.ps1",
      "cline::hooks::**/.clinerules/hooks/PreCompact",
      "cline::hooks::**/.clinerules/hooks/PreCompact.ps1",
      "cline::hooks::**/.clinerules/hooks/PreToolUse",
      "cline::hooks::**/.clinerules/hooks/PreToolUse.ps1",
      "cline::hooks::**/.clinerules/hooks/SessionShutdown",
      "cline::hooks::**/.clinerules/hooks/SessionShutdown.ps1",
      "cline::hooks::**/.clinerules/hooks/TaskCancel",
      "cline::hooks::**/.clinerules/hooks/TaskCancel.ps1",
      "cline::hooks::**/.clinerules/hooks/TaskComplete",
      "cline::hooks::**/.clinerules/hooks/TaskComplete.ps1",
      "cline::hooks::**/.clinerules/hooks/TaskError",
      "cline::hooks::**/.clinerules/hooks/TaskError.ps1",
      "cline::hooks::**/.clinerules/hooks/TaskStart",
      "cline::hooks::**/.clinerules/hooks/TaskStart.ps1",
      "cline::hooks::**/.clinerules/hooks/UserPromptSubmit",
      "cline::hooks::**/.clinerules/hooks/UserPromptSubmit.ps1",
      // Antigravity's hook adapter comes from getAuxiliaryFiles as well.
      "antigravity-ide::hooks::**/.agents/rulesync-antigravity-hook.mjs",
      "antigravity-ide::hooks::**/.agents/rulesync-antigravity-hook-deny.json",
      "antigravity-cli::hooks::**/.agents/rulesync-antigravity-hook.mjs",
      "antigravity-cli::hooks::**/.agents/rulesync-antigravity-hook-deny.json",
      "antigravity-plugin::hooks::**/rulesync-antigravity-hook.mjs",
      "antigravity-plugin::hooks::**/rulesync-antigravity-hook-deny.json",
      // DeepSeek Harness hooks are GLOBAL-only, so project derivation never
      // yields the generated plugin. Listed as a file so the user's own plugins
      // beside it stay tracked.
      "dsh::hooks::**/.dsh/plugins/rulesync-hooks.mjs",
      // The allowlist is user-scope only; earlier versions wrote a project
      // `.junie/allowlist.json` Junie never reads (issue #2411).
      "junie::permissions::**/.junie/allowlist.json",
      // Copilot project MCP moved to the root `.mcp.json`; earlier versions
      // wrote `.vscode/mcp.json` (issue #4180).
      "copilot::mcp::**/.vscode/mcp.json",
      // Vibe subagent system prompts live in `.vibe/prompts/`, outside the
      // `.vibe/agents/` path `getSettablePaths` names (issue #2423).
      "vibe::subagents::**/.vibe/prompts/",
      "roo::subagents::**/.roomodes",
      "codexcli::ignore::**/.codexignore",
      // Codex CLI's `.codex/rules/rulesync.rules` bash-permission file is written
      // by createCodexcliBashRulesFile, outside getSettablePaths. Only the
      // rulesync-owned file is ignored, not the whole user-authorable directory.
      "codexcli::permissions::**/.codex/rules/rulesync.rules",
      // Amp's `.amp/plugins/rulesync-permissions.ts` plugin is written by
      // AmpPermissions.getAuxiliaryFiles, outside getSettablePaths (which names
      // the shared settings file). Only the rulesync-owned plugin is ignored.
      "amp::permissions::**/.amp/plugins/rulesync-permissions.ts",
      // Pi's opt-in `.pi/extensions/rulesync-permissions.ts` extension is
      // written by PiPermissions.getAuxiliaryFiles, outside getSettablePaths.
      "pi::permissions::**/.pi/extensions/rulesync-permissions.ts",
      // Shared trees and global-scope outputs (emitted under the home dir).
      "rovodev::skills::**/.agents/skills/",
      "rovodev::commands::**/.rovodev/prompts.yml",
      "devin::skills::**/.config/devin/skills/",
      "copilotcli::subagents::**/.copilot/agents/",
      "copilotcli::mcp::**/.copilot/mcp-config.json",
      "copilotcli::hooks::**/.copilot/hooks/",
      "hermesagent::ignore::**/.hermes/plugins/rulesync-ignore/",
      "hermesagent::checks::**/.hermes/plugins/rulesync-checks/",
      "hermesagent::commands::**/.hermes/plugins/rulesync-commands/",
    ]);
    const unjustified = HAND_MAINTAINED_GITIGNORE_ENTRIES.filter((tag) => {
      const targets = Array.isArray(tag.target) ? tag.target : [tag.target];
      if (targets.includes("common")) return false;
      return !justified.has(entryKey(tag));
    }).map(entryKey);
    expect(unjustified).toEqual([]);
  });
});

describe("ALL_GITIGNORE_ENTRIES", () => {
  it("should contain every distinct non-packaging entry from the registry", () => {
    // The registry can register the same entry under multiple feature tags;
    // `ALL_GITIGNORE_ENTRIES` is the default, deduplicated view and excludes
    // package-root paths that must be explicitly requested.
    const defaultRegistryEntries = new Set(
      GITIGNORE_ENTRY_REGISTRY.filter((tag) => {
        const targets = Array.isArray(tag.target) ? tag.target : [tag.target];
        return targets.some(
          (target) =>
            !PACKAGING_TOOL_TARGETS.includes(target as (typeof PACKAGING_TOOL_TARGETS)[number]),
        );
      }).map((tag) => tag.entry),
    );
    expect(ALL_GITIGNORE_ENTRIES.length).toBe(defaultRegistryEntries.size);
    for (const entry of defaultRegistryEntries) {
      expect(ALL_GITIGNORE_ENTRIES).toContain(entry);
    }
  });
});

describe("filterGitignoreEntries", () => {
  it("should return all entries when no filters are specified", () => {
    const result = filterGitignoreEntries();
    expect(result).toEqual([...ALL_GITIGNORE_ENTRIES]);
  });

  it("should return all entries when empty params are passed", () => {
    const result = filterGitignoreEntries({});
    expect(result).toEqual([...ALL_GITIGNORE_ENTRIES]);
  });

  describe("target filtering", () => {
    it("should return only matching target entries plus common entries", () => {
      const result = filterGitignoreEntries({ logger, targets: ["claudecode"] });

      // Should include common entries
      expect(result).toContain(".rulesync/skills/.curated/");
      expect(result).toContain(".rulesync/rules/*.local.md");

      // Should include claudecode entries
      expect(result).toContain("**/CLAUDE.md");
      expect(result).toContain("**/.claude/rules/");
      expect(result).toContain("**/.claude/commands/");
      expect(result).toContain("**/.mcp.json");

      // Should NOT include other target entries
      expect(result).not.toContain("**/.cursor/");
      expect(result).not.toContain("**/.clinerules/");
      expect(result).not.toContain("**/.github/instructions/");
    });

    it("should support multiple targets", () => {
      const result = filterGitignoreEntries({ logger, targets: ["claudecode", "copilot"] });

      expect(result).toContain("**/CLAUDE.md");
      expect(result).toContain("**/.github/instructions/");
      expect(result).not.toContain("**/.cursor/");
    });

    it("should never gitignore the hand-written Kimi Code plugin manifest", () => {
      const result = filterGitignoreEntries({ logger, targets: ["kimi-code-plugin"] });

      expect(result).not.toContain("**/kimi.plugin.json");
      expect(result).not.toContain("**/.kimi-plugin/plugin.json");
    });

    it("should include shared copilot rule entries for copilotcli target", () => {
      const result = filterGitignoreEntries({ logger, targets: ["copilotcli"] });

      expect(result).toContain("**/.github/copilot-instructions.md");
      expect(result).toContain("**/.github/instructions/");
      expect(result).toContain("**/.copilot/mcp-config.json");
      expect(result).not.toContain("**/.github/prompts/");
    });

    it("should include the root AGENTS.md and .agents/rules entries for antigravity-ide", () => {
      const result = filterGitignoreEntries({ logger, targets: ["antigravity-ide"] });

      // antigravity-ide emits the root rule as a project-root AGENTS.md plus
      // non-root rules under .agents/rules/.
      expect(result).toContain("**/AGENTS.md");
      expect(result).toContain("**/.agents/rules/");
      // GEMINI.md must NOT be included for this target.
      expect(result).not.toContain("**/GEMINI.md");
    });

    it("should include the root AGENTS.md and .agents/rules entries for antigravity-cli", () => {
      const result = filterGitignoreEntries({ logger, targets: ["antigravity-cli"] });

      // antigravity-cli now emits the project root rule as AGENTS.md (matching
      // antigravity-ide), not GEMINI.md, plus non-root rules under .agents/rules/.
      expect(result).toContain("**/AGENTS.md");
      expect(result).toContain("**/.agents/rules/");
      // The project root is AGENTS.md, not GEMINI.md.
      expect(result).not.toContain("**/GEMINI.md");
    });

    it("should return all entries when target is wildcard", () => {
      const result = filterGitignoreEntries({ logger, targets: ["*"] });
      const nonPackagingEntries = new Set(
        GITIGNORE_ENTRY_REGISTRY.filter((tag) => {
          const targets = Array.isArray(tag.target) ? tag.target : [tag.target];
          return targets.some(
            (target) =>
              !PACKAGING_TOOL_TARGETS.includes(target as (typeof PACKAGING_TOOL_TARGETS)[number]),
          );
        }).map((tag) => tag.entry),
      );
      const packagingEntries = GITIGNORE_ENTRY_REGISTRY.filter((tag) => {
        const targets = Array.isArray(tag.target) ? tag.target : [tag.target];
        return targets.some((target) =>
          PACKAGING_TOOL_TARGETS.includes(target as (typeof PACKAGING_TOOL_TARGETS)[number]),
        );
      })
        .map((tag) => tag.entry)
        .filter((entry) => !nonPackagingEntries.has(entry));

      for (const entry of packagingEntries) {
        expect(result).not.toContain(entry);
      }
      expect(result.length).toBeGreaterThan(0);
    });

    it("should include plugin package paths only when explicitly targeted", () => {
      const defaults = filterGitignoreEntries({ logger });
      const wildcard = filterGitignoreEntries({ logger, targets: ["*"] });
      const claudePlugin = filterGitignoreEntries({
        logger,
        targets: ["claudecode-plugin"],
      });
      const antigravityPlugin = filterGitignoreEntries({
        logger,
        targets: ["antigravity-plugin"],
      });
      const augmentcodePlugin = filterGitignoreEntries({
        logger,
        targets: ["augmentcode-plugin"],
      });
      const wildcardAndClaudePlugin = filterGitignoreEntries({
        logger,
        targets: ["*", "claudecode-plugin"],
      });

      expect(defaults).not.toContain("**/commands/");
      expect(defaults).not.toContain("**/rules/");
      expect(wildcard).not.toContain("**/commands/");
      expect(wildcard).not.toContain("**/rules/");
      expect(claudePlugin).toContain("**/commands/");
      expect(antigravityPlugin).toContain("**/rules/");
      expect(augmentcodePlugin).toContain("**/rules/");
      expect(augmentcodePlugin).toContain("**/commands/");
      expect(wildcardAndClaudePlugin).toContain("**/commands/");
      expect(wildcardAndClaudePlugin).not.toContain("**/rules/");
    });

    it("should not ignore the plugin-root workflows directory, which would hide .github/workflows/", () => {
      const claudePlugin = filterGitignoreEntries({
        logger,
        targets: ["claudecode", "claudecode-plugin"],
      });

      expect(claudePlugin).toContain("**/.claude/workflows/");
      expect(claudePlugin).not.toContain("**/workflows/");
    });
  });

  describe("feature filtering", () => {
    it("should return only matching feature entries plus general entries", () => {
      const result = filterGitignoreEntries({ logger, features: ["rules"] });

      // Should include common/general entries
      expect(result).toContain(".rulesync/skills/.curated/");

      // Should include general entries for all targets
      expect(result).toContain("**/.claude/memories/");

      // codexcli no longer emits .codex/memories/ (non-root rules are folded
      // into the root AGENTS.md — see issue #1765)
      expect(result).not.toContain("**/.codex/memories/");

      // Should include rules entries
      expect(result).toContain("**/CLAUDE.md");
      expect(result).toContain("**/.cursor/rules/");
      expect(result).toContain("**/.github/instructions/");

      // Should NOT include non-rules, non-general entries
      expect(result).not.toContain("**/.claude/commands/");
      expect(result).not.toContain("**/.cursorignore");
      expect(result).not.toContain("**/.github/prompts/");
    });

    it("should support multiple features", () => {
      const result = filterGitignoreEntries({ logger, features: ["rules", "commands"] });

      expect(result).toContain("**/CLAUDE.md");
      expect(result).toContain("**/.claude/commands/");
      expect(result).toContain("**/.github/prompts/");
      expect(result).not.toContain("**/.cursorignore");
    });

    it("should return all entries when feature is wildcard", () => {
      const result = filterGitignoreEntries({ logger, features: ["*"] });
      expect(result).toEqual([...ALL_GITIGNORE_ENTRIES]);
    });
  });

  describe("combined target + feature filtering", () => {
    it("should apply both filters", () => {
      const result = filterGitignoreEntries({
        targets: ["claudecode"],
        features: ["rules"],
      });

      // Common entries always included
      expect(result).toContain(".rulesync/skills/.curated/");

      // claudecode rules
      expect(result).toContain("**/CLAUDE.md");
      expect(result).toContain("**/.claude/rules/");

      // claudecode general (always included for selected target)
      expect(result).toContain("**/.claude/memories/");
      expect(result).toContain("**/.claude/agent-memory-local/");
      expect(result).not.toContain("**/.claude/agent-memory/");

      // claudecode non-rules features should NOT be included
      expect(result).not.toContain("**/.claude/commands/");
      expect(result).not.toContain("**/.mcp.json");

      // Other targets should NOT be included
      expect(result).not.toContain("**/.cursor/");
      expect(result).not.toContain("**/.github/instructions/");
    });

    it("should filter copilot with rules and commands", () => {
      const result = filterGitignoreEntries({
        targets: ["copilot"],
        features: ["rules", "commands"],
      });

      expect(result).toContain("**/.github/copilot-instructions.md");
      expect(result).toContain("**/.github/instructions/");
      expect(result).toContain("**/.github/prompts/");
      expect(result).not.toContain("**/.github/agents/");
      // `.vscode/mcp.json` is a legacy copilot MCP output, so the mcp feature owns it.
      expect(result).not.toContain("**/.vscode/mcp.json");
      expect(result).not.toContain("**/CLAUDE.md");
    });
  });

  describe("validation warnings", () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(logger, "warn");
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it("should warn when an invalid target is provided", () => {
      filterGitignoreEntries({ logger, targets: ["unknown-target"] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Unknown target 'unknown-target'"),
      );
    });

    it("should warn for each invalid target", () => {
      filterGitignoreEntries({ logger, targets: ["claudecode", "foo", "bar"] });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown target 'foo'"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown target 'bar'"));
    });

    it("should not warn for valid targets", () => {
      filterGitignoreEntries({ logger, targets: ["claudecode", "copilot", "*"] });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should warn when an invalid feature is provided (array format)", () => {
      filterGitignoreEntries({ logger, features: ["rules", "unknown-feat" as any] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Unknown feature 'unknown-feat'"),
      );
    });

    it("should not warn for valid features", () => {
      filterGitignoreEntries({ logger, features: ["rules", "commands", "*"] });
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe("deduplication", () => {
    it("should not contain duplicate entries in the result", () => {
      const result = filterGitignoreEntries();
      const unique = new Set(result);
      expect(result.length).toBe(unique.size);
    });
  });
});

describe("committedOutput check outputs", () => {
  it("never derives gitignore entries for outputs upstream reads from the committed repo", async () => {
    const derive = await import("./gitignore-derive.js");
    const entries = derive.deriveAllGitignoreEntries().map((tag) => tag.entry);
    // Bugbot / Rovo Dev's reviewer only see these files when committed;
    // ignoring them would disable the checks feature (#2487).
    expect(entries).not.toContain("**/.cursor/BUGBOT.md");
    expect(entries).not.toContain("**/.rovodev/.review-agent.md");
    expect(entries).not.toContain("**/.qwen/review-rules.md");
    expect(entries).not.toContain("**/.gitlab/duo/mr-review-instructions.yaml");
  });

  it("never ignores Letta Code's committed root .commands directory", () => {
    const entries = deriveAllGitignoreEntries()
      .filter((tag) => tag.target === "lettacode")
      .map((tag) => tag.entry);
    // Letta Code reads project commands from the repository-root `.commands/`,
    // a generic directory whose prompts belong in version control.
    expect(entries).not.toContain("**/.commands/");
    expect(filterGitignoreEntries()).not.toContain("**/.commands/");
  });

  it("keeps the committedOutput flag meaningful for commands (lettacode sets it)", async () => {
    const { toolCommandFactories } = await import("../features/commands/commands-processor.js");
    expect(toolCommandFactories.get("lettacode")?.meta.committedOutput).toBe(true);
  });

  it("never ignores GitLab Duo's import-only root skills directory", () => {
    const entries = deriveAllGitignoreEntries()
      .filter((tag) => tag.target === "gitlabduo")
      .map((tag) => tag.entry);
    // GitLab Duo also reads project skills from the repository-root `skills/`,
    // which rulesync only imports from; a recursive entry for it would swallow
    // unrelated `skills` directories such as rulesync's own distributed skills.
    // Its checks file is committed too, so only the shared `.agents/` trees and
    // its local-only files remain.
    expect(entries.toSorted()).toEqual([
      "**/.agents/agents/",
      "**/.agents/commands/",
      "**/.agents/skills/",
      "**/.gitlab/duo/chat-rules.md",
      "**/.gitlab/duo/hooks.json",
      "**/.gitlab/duo/mcp.json",
    ]);
    expect(filterGitignoreEntries()).not.toContain("**/skills/");
  });

  it("re-includes a committed output nested inside another feature's ignored directory", () => {
    const entries = deriveAllGitignoreEntries().map((tag) => tag.entry);
    // The skills feature ignores `**/.factory/skills/`, but Factory Droid reads
    // its review guidelines out of that tree and only sees them when committed
    // (#2765). git cannot un-ignore a path inside an ignored directory, so the
    // directory entry is widened to `/**` and the file re-included after it.
    expect(entries).not.toContain("**/.factory/skills/");
    const dirIndex = entries.indexOf("**/.factory/skills/**");
    expect(dirIndex).toBeGreaterThanOrEqual(0);
    // Last match wins, so both negations must follow the widened entry.
    expect(entries.indexOf("!**/.factory/skills/review-guidelines/")).toBeGreaterThan(dirIndex);
    expect(entries.indexOf("!**/.factory/skills/review-guidelines/SKILL.md")).toBeGreaterThan(
      dirIndex,
    );
  });

  it("derives no entry for an import-only extra file such as Factory Droid's output styles", () => {
    const entries = deriveAllGitignoreEntries().map((tag) => tag.entry);
    // `.factory/output-styles/` also holds hand-written styles a team commits,
    // so it is neither a deletion target nor gitignored; the fixed channel
    // files next to it still are.
    expect(entries.some((entry) => entry.includes(".factory/output-styles"))).toBe(false);
    expect(entries).toContain("**/.factory/threat-model.md");
  });

  it("derives no rules entry for a global-only target such as Codebuff's ~/.AGENTS.md", () => {
    const entries = deriveAllGitignoreEntries().filter(
      (tag) => tag.feature === "rules" && tag.target === "codebuff",
    );
    expect(entries).toEqual([]);
  });

  it("keeps the committedOutput flag meaningful (at least one checks factory sets it)", async () => {
    const { toolCheckFactories } = await import("../features/checks/checks-processor.js");
    const flagged = [...toolCheckFactories.values()].filter(
      (factory) => factory.meta.committedOutput === true,
    );
    expect(flagged.length).toBeGreaterThan(0);
  });
});
