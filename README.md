<p align="center">
  <img src="images/logo.png" alt="Rulesync Logo" width="600">
</p>

# Rulesync

[![CI](https://github.com/dyoshikawa/rulesync/actions/workflows/ci.yml/badge.svg)](https://github.com/dyoshikawa/rulesync/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/rulesync)](https://www.npmjs.com/package/rulesync)
[![npm downloads](https://img.shields.io/npm/dt/rulesync)](https://www.npmjs.com/package/rulesync)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-blue)](https://deepwiki.com/dyoshikawa/rulesync)
[![Mentioned in Awesome Claude Code](https://awesome.re/mentioned-badge.svg)](https://github.com/hesreallyhim/awesome-claude-code)
[![Mentioned in Awesome Gemini CLI](https://awesome.re/mentioned-badge.svg)](https://github.com/Piebald-AI/awesome-gemini-cli)
<a href="https://flatt.tech/oss/gmo/trampoline" target="_blank"><img src="https://flatt.tech/assets/images/badges/gmo-oss.svg" height="24px"/></a>

**[Documentation](https://rulesync.dyoshikawa.com/)** | **[npm](https://www.npmjs.com/package/rulesync)** | **[Privacy Policy](https://github.com/dyoshikawa/rulesync/blob/main/PRIVACY.md)**

A Node.js CLI tool that automatically generates configuration files for various AI development tools from unified AI rule files. Features selective generation, comprehensive import/export capabilities, and supports major AI development tools with rules, commands, MCP, ignore files, subagents and skills.

> [!NOTE]
> If you are interested in Rulesync latest news, please follow the maintainer's X(Twitter) account:
> [@dyoshikawa1993](https://x.com/dyoshikawa1993)

## Installation

```bash
npm install -g rulesync
```

The npm package requires Node.js 22.22.2 or later on 22.x, 24.15.0 or later on 24.x, or 26.0.0 or later (`^22.22.2 || ^24.15.0 || >=26.0.0`). The Homebrew formula and the single binary do not need Node.js.

Or install from our Homebrew tap (macOS and Linux):

```bash
brew tap dyoshikawa/rulesync https://github.com/dyoshikawa/rulesync
brew install rulesync
```

The tap lives inside this repository, so it does not have a `homebrew-` prefix.
The two-argument `brew tap <name> <url>` form is therefore required — the
shorthand `brew install dyoshikawa/rulesync/rulesync` without tapping first does
not work.

### Single Binary

```bash
curl -fsSL https://github.com/dyoshikawa/rulesync/releases/latest/download/install.sh | bash
```

See [Installation docs](https://rulesync.dyoshikawa.com/getting-started/installation) for manual install and platform-specific instructions.

## Getting Started

```bash
# Create necessary directories, sample rule files, and configuration file
rulesync init

# Install official skills (recommended)
rulesync fetch dyoshikawa/rulesync

# Generate unified configurations with all features
rulesync generate --targets "*" --features "*"
```

If you already have AI tool configurations:

```bash
# Import existing files (to .rulesync/**/*)
rulesync import --targets claudecode    # From CLAUDE.md
rulesync import --targets cursor        # From .cursorrules
rulesync import --targets copilot       # From .github/copilot-instructions.md
```

Want to convert configuration from one AI tool to another directly, without
adopting the `.rulesync/` source-of-truth workflow?

```bash
# Convert Cursor rules to Copilot and Claude Code in one shot (no .rulesync/ files written)
rulesync convert --from cursor --to copilot,claudecode
```

See [Quick Start guide](https://rulesync.dyoshikawa.com/getting-started/quick-start) for more details.

## Supported Tools and Features

The tables below show whether each tool supports a given feature (✅ = supported, blank = not supported). A ✅ means the feature is supported in at least one mode (project, global, or simulated) — for example, Kimi Code `hooks` is global-only. For each tool's `--targets` value and full mode breakdown (project / global / simulated / MCP tool config), see the [Supported Tools reference](https://rulesync.dyoshikawa.com/reference/supported-tools).

### AI Coding Tools

<!-- SUPPORTED_TOOLS_AI:BEGIN -->

| Tool                      | rules | ignore | mcp | models | commands | subagents | skills | hooks | permissions | checks | workflows |
| ------------------------- | :---: | :----: | :-: | :----: | :------: | :-------: | :----: | :---: | :---------: | :----: | :-------: |
| Amp                       |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| IBM Bob                   |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Claude Code               |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |    ✅     |
| Claude Code plugin        |       |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |    ✅     |
| CodeBuddy Code            |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Codewhale                 |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Codex CLI                 |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Codex CLI plugin          |       |        | ✅  |        |          |           |   ✅   |  ✅   |             |        |           |
| Command Code              |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Command Code plugin       |       |        | ✅  |        |          |           |   ✅   |       |             |        |           |
| GitHub Copilot            |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| GitHub Copilot CLI        |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| GitHub Copilot CLI plugin |       |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Crush                     |  ✅   |   ✅   | ✅  |        |    ✅    |           |   ✅   |  ✅   |     ✅      |        |           |
| Goose                     |  ✅   |        | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Hermes Agent              |  ✅   |   ✅   | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| jcode                     |  ✅   |        | ✅  |        |          |           |   ✅   |  ✅   |             |        |           |
| Maki                      |  ✅   |        | ✅  |        |    ✅    |           |   ✅   |       |     ✅      |        |           |
| Grok Build                |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Cursor                    |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| deepagents-cli            |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Factory Droid             |  ✅   |        | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Freehand                  |  ✅   |        | ✅  |        |    ✅    |           |   ✅   |  ✅   |             |        |           |
| fx                        |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| OpenCode                  |  ✅   |        | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| OpenCode V1               |  ✅   |        | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| OpenClaw                  |  ✅   |        | ✅  |        |          |           |   ✅   |       |             |        |           |
| OpenBitFun                |       |        |     |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| OpenHands                 |  ✅   |        | ✅  |        |          |    ✅     |        |  ✅   |             |        |           |
| AiderDesk                 |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |       |             |        |           |
| MiMo Code                 |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| GitLab Duo CLI            |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| GitLab Duo CLI plugin     |       |        | ✅  |        |    ✅    |           |   ✅   |       |             |        |           |
| bb                        |  ✅   |        | ✅  |        |          |           |   ✅   |       |             |        |           |
| Cline                     |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Kilo Code                 |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Kimchi                    |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Kimi Code                 |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Kimi Code plugin          |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Roo Code ⚠️               |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |       |     ✅      |        |           |
| Zoo Code                  |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |       |     ✅      |        |           |
| Rovo CLI (Atlassian)      |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |       |     ✅      |        |           |
| Rovodev (Atlassian) ⚠️    |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |       |     ✅      |   ✅   |           |
| Takt                      |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |       |     ✅      |   ✅   |           |
| Theia AI                  |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |       |             |        |           |
| Trae                      |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Trae CN                   |  ✅   |        |     |        |          |           |        |       |             |        |           |
| Continue ⚠️               |  ✅   |   ✅   | ✅  |        |    ✅    |           |   ✅   |  ✅   |     ✅      |        |           |
| Snowflake Cortex Code     |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Vibe Code                 |  ✅   |   ✅   | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Vibe Code plugin          |       |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Qoder                     |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Qoder CN                  |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Qwen Code                 |  ✅   |   ✅   | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Meta Muse Code            |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |       |             |        |           |
| Reasonix                  |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Codebuff (Freebuff)       |  ✅   |   ✅   | ✅  |        |          |           |        |  ✅   |             |        |           |
| Kiro ⚠️                   |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Kiro CLI                  |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Kiro IDE                  |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| Letta Code                |       |   ✅   |     |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Google Antigravity IDE    |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Google Antigravity CLI    |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Google Antigravity plugin |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| JetBrains AI Assistant    |  ✅   |   ✅   | ✅  |        |          |           |   ✅   |       |             |        |           |
| Gemini in Android Studio  |       |   ✅   |     |        |          |           |   ✅   |       |             |        |           |
| JetBrains Junie           |  ✅   |   ✅   | ✅  |   ✅   |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| AugmentCode               |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |   ✅   |           |
| AugmentCode plugin        |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Devin Desktop             |  ✅   |   ✅   | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Devin plugin              |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Warp                      |  ✅   |   ✅   | ✅  |        |    ✅    |           |   ✅   |       |     ✅      |        |           |
| Warp Agent CLI            |       |        | ✅  |        |          |           |        |       |     ✅      |        |           |
| Warp Factories            |       |        | ✅  |        |          |    ✅     |   ✅   |       |             |        |           |
| Xum                       |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |       |             |        |           |
| Replit                    |  ✅   |        |     |        |          |           |   ✅   |       |             |        |           |
| Pi Coding Agent           |  ✅   |        | ✅  |   ✅   |    ✅    |           |   ✅   |  ✅   |     ✅      |        |           |
| oh-my-pi                  |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Gajae-Code                |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Zed                       |  ✅   |   ✅   | ✅  |        |    ✅    |           |   ✅   |       |     ✅      |        |           |
| ZCode (Z.ai)              |  ✅   |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |    ✅     |
| ZCode plugin              |       |        | ✅  |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Zero                      |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Pool (Poolside)           |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| DeepSeek Harness          |  ✅   |        | ✅  |        |          |           |   ✅   |  ✅   |             |        |           |
| DeepCode                  |  ✅   |        | ✅  |        |          |    ✅     |   ✅   |  ✅   |     ✅      |        |           |

<!-- SUPPORTED_TOOLS_AI:END -->

### Open Standards

<!-- SUPPORTED_TOOLS_STANDARD:BEGIN -->

| Tool         | rules | ignore | mcp | models | commands | subagents | skills | hooks | permissions | checks | workflows |
| ------------ | :---: | :----: | :-: | :----: | :------: | :-------: | :----: | :---: | :---------: | :----: | :-------: |
| AGENTS.md    |  ✅   |        |     |        |    ✅    |    ✅     |   ✅   |       |             |        |           |
| AgentsSkills |       |        |     |        |          |           |   ✅   |       |             |        |           |

<!-- SUPPORTED_TOOLS_STANDARD:END -->

- ⚠️: Deprecated — still supported, but see the note below

### Target and deprecation notes

- **Ignore feature** — The `ignore` feature is deprecated in favor of the more expressive `permissions` feature. Existing ignore configurations remain supported throughout Rulesync 14.x; removal, if any, will be decided separately and will not occur before a future major release. New `rulesync init` projects scaffold permissions without enabling or creating ignore files. See the [migration guide](https://rulesync.dyoshikawa.com/reference/file-formats#rulesync-aiignore-or-rulesyncignore-deprecated).
- **Google Antigravity (`antigravity-ide` / `antigravity-cli`)** — Antigravity 2.0 splits into two products with separate global config trees: the desktop **`antigravity-ide`** and the **`antigravity-cli`** (`agy`). For project-scope rules, **both `antigravity-ide` and `antigravity-cli`** emit the root rule as a plain cross-tool **`AGENTS.md`** at the project root (the Gemini-lineage discovery order is `AGENTS.md`, `CONTEXT.md`, `GEMINI.md`; the IDE has read `AGENTS.md` since v1.20.3) and non-root rules under `.agents/rules/`. In `--global` mode, both targets write the root rule to `~/.gemini/GEMINI.md` and each non-root rule to its own file in the shared `~/.gemini/config/rules/` (with trigger frontmatter, identical for the two targets), so each rule gets Antigravity's 24,000-byte per-file limit to itself; `generate --delete` never removes files from that shared directory.
- **Plugin packaging (`claudecode-plugin` / `antigravity-plugin` / `augmentcode-plugin` / `zcode-plugin` / `vibe-plugin` / `devin-plugin` / `kimi-code-plugin` / `copilotcli-plugin` / `gitlabduo-plugin` / `commandcode-plugin` / `codexcli-plugin`)** — These project-only targets generate and import Rulesync-managed components inside an existing plugin directory selected with `--output-roots` (generate) or `--output-root` (import). They are excluded from `--targets "*"` to avoid writing package-level `skills/`, `rules/`, or `commands/` directories into ordinary projects. Rulesync preserves plugin manifests, marketplace metadata, scripts, and other non-component assets; the only manifest writes are a missing Antigravity `plugin.json`, a missing Copilot CLI Agent Plugins `plugin.json` and a missing Command Code Agent Plugins `plugin.json`, which the tools need to load the plugin at all, and the `mcpServers` and `hooks` keys of a Kimi Code `kimi.plugin.json`, where Kimi declares plugin MCP servers and hooks inline. See the [Plugin Packaging guide](https://rulesync.dyoshikawa.com/guide/plugin-packaging).
- **Cline (`cline`)** — [Cline is joining Replit](https://docs.cline.bot/joining-replit): new account sign-ups closed on 2026-12-16, and Cline credits and ClinePass end on 2027-01-15. The open-source VS Code extension, JetBrains plugin, CLI and desktop app keep working with any model provider you connect, so the `cline` target is not deprecated and stays supported. Since CLI v3.0.77 / VS Code extension v4.1.29, Cline loads a folder's rules, skills and hooks only after you trust that folder, and a non-interactive CLI run in an untrusted folder exits 1 unless `CLINE_TRUST_WORKSPACE=1` is set. See [Supported tools > Cline workspace trust](https://rulesync.dyoshikawa.com/reference/supported-tools#cline-workspace-trust).
- **Warp Factories (`warpfactory`)** — This project-only target writes a [Warp Factories](https://docs.warp.dev/factories/factory-as-code/) definition into `factory/`: subagents as workers (`factory/workers/<name>/worker.md`), skills as factory-wide skills (`factory/skills/<name>/SKILL.md`), and MCP servers into the `mcpServers` map of an existing `factory/factory.yaml`. Warp reads the definition from the committed repository, so these outputs are not gitignored and `--delete` does not sweep them. The target is excluded from `--targets "*"`, so it writes nothing until it is named explicitly. See [File Formats](https://rulesync.dyoshikawa.com/reference/file-formats).
- **Continue (`continue`)** — Continue is end of life: it joined Cursor on 2026-06-18, the [continuedev/continue](https://github.com/continuedev/continue) repository is read-only with a final v2.0.0 release (2026-06-19), and its last commit is from 2026-07-21. The `continue` target stays supported as a frozen-compatibility target verified against that final source tree, so existing output keeps working — it just will not track anything new. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).
- **Firebender (`firebender`, removed)** — Firebender has shut down: its [transition notice](https://firebender.com/shutdown) says the plugin coding agent ended on 2026-10-31. The `firebender` target, deprecated in Rulesync 43.15.0, is removed in Rulesync 44.0.0: `--targets firebender` generates nothing, while `firebender` in the `targets` of `rulesync.jsonc` (array or object form) makes the configuration fail to load and `targets: [firebender]` in frontmatter is rejected as invalid, so remove those entries before upgrading. Rulesync no longer writes, imports or deletes `.firebender/` and `firebender.json` (`import --targets firebender` reads nothing on 44.x). To move existing Firebender files into `.rulesync/`, run the last 43.x release (`npx rulesync@43 import --targets firebender`, plus `--global` for `~/.firebender/`), then remove the leftover files by hand. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).
- **Kiro (`kiro`)** — Kiro's IDE and CLI use diverging config formats (IDE: Markdown subagents `.kiro/agents/*.md`; CLI: JSON agent-config subagents `.kiro/agents/*.json`), so `kiro` is split into **`kiro-cli`** and **`kiro-ide`**. The legacy `kiro` target remains as a **deprecated alias** with its current behavior unchanged. The two targets share every surface except **subagents** (Markdown vs JSON); both emit hooks as a single `.kiro/hooks/rulesync.json` (`{ "version": "v1", "hooks": [ ... ] }`) in project (`.kiro/hooks/`) and global (`~/.kiro/hooks/`) scope, the format Kiro CLI 3.0 [migrated to](https://kiro.dev/docs/cli/v3/hooks-migration/). Only the deprecated `kiro` alias still writes hooks into `.kiro/agents/default.json`, which the CLI no longer reads. Global skills (`~/.kiro/skills/`), global ignore (`~/.kiro/settings/kiroignore`; Kiro's [capability matrix](https://kiro.dev/docs/kiroignore/) lists only CLI V3 for it), and global Kiro IDE subagents (`~/.kiro/agents/`) are supported too, as are global Kiro CLI commands (`~/.kiro/prompts/`) and subagents (`~/.kiro/agents/`), and global permissions for `kiro-cli`/`kiro-ide` as capability rules in `~/.kiro/settings/permissions.yaml` (project permissions stay in `.kiro/agents/default.json`). Kiro MCP generation preserves per-server `disabledTools`, and for every Kiro target (including the deprecated `kiro` alias) global MCP generation keeps the other top-level keys of `~/.kiro/settings/mcp.json`, such as `identityProvider`, and the deprecated `kiro` alias's hook caching maps `cacheTtl` to `cache_ttl_seconds`.
- **Tabnine CLI (`tabnine`, removed)** — The file-based Tabnine CLI ("Tabnine CLI (Legacy)", `tabnine-legacy`) is in maintenance mode: [Tabnine's page](https://docs.tabnine.com/main/getting-started/tabnine-cli) says it "will receive only critical updates through December 31, 2026" and "After that, we will fully deprecate it". The `tabnine` target is removed in Rulesync 60.0.0: `--targets tabnine` generates nothing, while `tabnine` in the `targets` of `rulesync.jsonc` (array or object form) makes the configuration fail to load and `targets: [tabnine]` in frontmatter is rejected as invalid, so remove those entries before upgrading. Rulesync no longer writes, imports or deletes `TABNINE.md`, `.tabnineignore` and `.tabnine/`. Before you upgrade, use the last 59.x release (`npx rulesync@59`): run `import --targets tabnine` with `--features` if `.rulesync/` does not hold the content yet, replace `tabnine` with `opencodev1` in `rulesync.jsonc`, then delete the old output with `generate --retire-targets tabnine` and the same `--features`, previewed with `--dry-run`. The linked notes below list the steps and the other places that may name `tabnine`. The new `tabnine` command is Tabnine's distribution of OpenCode and reads standard OpenCode files. It bundles OpenCode 1.x (1.19.5 in Tabnine CLI 1.4.0 and in 1.3.1, which Tabnine 6.7.34 ships; the older 1.1.x line bundles 1.18.9), so target it with `--targets opencodev1`, not `--targets opencode`, which writes for OpenCode 2.x. From Tabnine CLI 1.3.0 (and the 1.2.0 build re-published on 2026-11-22) the global config lives under `~/.tabnine/opencode/config/` and `~/.config/opencode/` is no longer read, so `--global` output is not picked up there; use project scope, or copy the global files other than `opencode.json` into `~/.tabnine/opencode/config/` and merge `opencode.json` keys into Tabnine's own file by hand. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).
- **Reasonix (`reasonix`)** — Upstream is no longer maintained: v2.61.0 (2026-11-12) is announced as the last release and the [DeepSeek-Reasonix](https://github.com/esengine/DeepSeek-Reasonix) repository is archived. The `reasonix` target is not deprecated and stays supported, so existing output keeps working with released builds — it just will not track anything new. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).
- **Roo Code (`roo`)** — Roo Code is end of life: its final release was **v3.54.0 (2026-05-15)** and its repository is archived. New projects should target **`zoocode`** ([Zoo Code](https://github.com/Zoo-Code-Org/Zoo-Code)), the community continuation named by the Roo shutdown notice. The `roo` target stays supported because Zoo Code still reads the same `.roo/` project tree and `~/.roo` global tree, so existing output keeps working — it just no longer tracks anything Zoo Code added after the fork. Enable one of the two targets per project, not both. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).
- **Rovo Dev (`rovodev`)** — Rovo Dev CLI is becoming **Rovo CLI** (Beta, `rovo`), and Atlassian has published a [migration guide](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta) that moves the personal settings folder from `~/.rovodev` to `~/.rovo` and puts Rovo Dev CLI's end of life in early 2027. The `rovodev` target stays supported and keeps emitting the Rovo Dev CLI files; its `--global` output still goes to `~/.rovodev/**`, which Rovo CLI does not read. For Rovo CLI, `generate --global --targets rovo` writes rules, MCP, skills, subagents, saved prompts and permissions to `~/.rovo/`. Target filters are not aliased: to reach `rovo`, name it explicitly or use `*` — `targets: ["rovodev"]` does not reach `rovo`. Generation replaces the `mcpServers` map in `~/.rovo/mcp.json` (preserving other top-level keys) and overwrites existing rules in `~/.rovo/AGENTS.md`, so run `rulesync import --global --targets rovo` first to capture existing servers and rules. See [Supported tools > Deprecation notes](https://rulesync.dyoshikawa.com/reference/supported-tools#deprecation-notes).

Some features accept per-feature options. See [Configuration > Per-feature options](https://rulesync.dyoshikawa.com/guide/configuration#per-feature-options) for details.

## Documentation

For full documentation including configuration, CLI reference, file formats, programmatic API, and more, visit the **[documentation site](https://rulesync.dyoshikawa.com/)**.

## License

MIT License
