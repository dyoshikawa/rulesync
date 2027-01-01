# Supported Tools and Features

Rulesync supports both **generation** and **import** for All of the major AI coding tools:

<!-- SUPPORTED_TOOLS_DOCS:BEGIN -->

| Tool                      | --targets          | rules | ignore |   mcp    | models | commands | subagents | skills | hooks | permissions | checks | workflows |
| ------------------------- | ------------------ | :---: | :----: | :------: | :----: | :------: | :-------: | :----: | :---: | :---------: | :----: | :-------: |
| AGENTS.md                 | agentsmd           |  ✅   |        |          |        |    🎮    |    🎮     |   🎮   |       |             |        |           |
| AgentsSkills              | agentsskills       |       |        |          |        |          |           | ✅ 🌏  |       |             |        |           |
| Amp                       | amp                | ✅ 🌏 |        |  ✅ 🌏   |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    | ✅ 🌏  |           |
| IBM Bob                   | bob                | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     🌏      |        |           |
| Claude Code               | claudecode         | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |   ✅ 🌏   |
| Claude Code plugin        | claudecode-plugin  |       |        |    ✅    |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |    ✅     |
| CodeBuddy Code            | codebuddy          | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Codewhale                 | codewhale          | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Codex CLI                 | codexcli           | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Codex CLI plugin          | codexcli-plugin    |       |        |    ✅    |        |          |           |   ✅   |  ✅   |             |        |           |
| Command Code              | commandcode        | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Command Code plugin       | commandcode-plugin |       |        |    ✅    |        |          |           |   ✅   |       |             |        |           |
| GitHub Copilot            | copilot            | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     ✅      |        |           |
| GitHub Copilot CLI        | copilotcli         | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| GitHub Copilot CLI plugin | copilotcli-plugin  |       |        |    ✅    |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Crush                     | crush              | ✅ 🌏 |   ✅   | ✅ 🌏 🔧 |        |  ✅ 🌏   |           | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Goose                     | goose              | ✅ 🌏 |        |  ✅ 🌏   |   🌏   |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     🌏      |   🌏   |           |
| Hermes Agent              | hermesagent        |  ✅   |   ✅   |  🌏 🔧   |   🌏   |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |  🌏   |     🌏      |   ✅   |           |
| jcode                     | jcode              | ✅ 🌏 |        |  ✅ 🌏   |        |          |           | ✅ 🌏  |  🌏   |             |        |           |
| Maki                      | maki               | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |           | ✅ 🌏  |       |    ✅ 🌏    |        |           |
| Grok Build                | grokbuild          | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Cursor                    | cursor             |  ✅   |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| deepagents-cli            | deepagents         | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     🌏      |        |           |
| Factory Droid             | factorydroid       | ✅ 🌏 |        | ✅ 🌏 🔧 | ✅ 🌏  |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Freehand                  | freehand           |  🌏   |        |    🌏    |        |  ✅ 🌏   |           |   🌏   |  🌏   |             |        |           |
| fx                        | fx                 |  🌏   |        |    🌏    |        |          |   ✅ 🌏   |   🌏   | ✅ 🌏 |     🌏      |        |           |
| OpenCode                  | opencode           | ✅ 🌏 |        | ✅ 🌏 🔧 | ✅ 🌏  |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| OpenCode V1               | opencodev1         | ✅ 🌏 |        | ✅ 🌏 🔧 | ✅ 🌏  |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| OpenClaw                  | openclaw           | ✅ 🌏 |        |  🌏 🔧   |        |          |           | ✅ 🌏  |       |             |        |           |
| OpenBitFun                | openbitfun         |       |        |          |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |             |        |           |
| OpenHands                 | openhands          |  ✅   |        |    🌏    |        |          |   ✅ 🌏   |        | ✅ 🌏 |             |        |           |
| AiderDesk                 | aiderdesk          | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |    ✅     | ✅ 🌏  |       |             |        |           |
| MiMo Code                 | mimocode           | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| GitLab Duo CLI            | gitlabduo          | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |    ✅     | ✅ 🌏  | ✅ 🌏 |     🌏      |   ✅   |           |
| GitLab Duo CLI plugin     | gitlabduo-plugin   |       |        |    ✅    |        |    ✅    |           |   ✅   |       |             |        |           |
| bb                        | bb                 | ✅ 🌏 |        |    ✅    |        |          |           | ✅ 🌏  |       |             |        |           |
| Cline                     | cline              | ✅ 🌏 |   ✅   |    🌏    |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     ✅      |        |           |
| Kilo Code                 | kilo               | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Kimchi                    | kimchi             | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  |  ✅   |    ✅ 🌏    |        |           |
| Kimi Code                 | kimi-code          | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |  🌏   |    ✅ 🌏    |        |           |
| Kimi Code plugin          | kimi-code-plugin   |  ✅   |        |  ✅ 🔧   |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Roo Code ⚠️               | roo                | ✅ 🌏 |   ✅   |  ✅ 🔧   |        |  ✅ 🌏   |    ✅     | ✅ 🌏  |       |     ✅      |        |           |
| Zoo Code                  | zoocode            | ✅ 🌏 |   ✅   |  ✅ 🔧   |        |  ✅ 🌏   |    ✅     | ✅ 🌏  |       |     ✅      |        |           |
| Rovo CLI (Atlassian)      | rovo               |  🌏   |        |    🌏    |        |    🌏    |    🌏     |   🌏   |       |     🌏      |        |           |
| Rovodev (Atlassian) ⚠️    | rovodev            | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |       |    ✅ 🌏    |   ✅   |           |
| Takt                      | takt               | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |       |    ✅ 🌏    | ✅ 🌏  |           |
| Theia AI                  | theia              |  ✅   |        |    ✅    |        |    ✅    |    ✅     | ✅ 🌏  |       |             |        |           |
| Trae                      | trae               | ✅ 🌏 |   ✅   |    ✅    |        |  ✅ 🌏   |    ✅     | ✅ 🌏  | ✅ 🌏 |     🌏      |        |           |
| Trae CN                   | traecn             | ✅ 🌏 |        |          |        |          |           |        |       |             |        |           |
| Continue ⚠️               | continue           | ✅ 🌏 | ✅ 🌏  |  ✅ 🌏   |        |  ✅ 🌏   |           | ✅ 🌏  | ✅ 🌏 |     🌏      |        |           |
| Snowflake Cortex Code     | cortexcode         |  ✅   |        |    🌏    |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |             |        |           |
| Vibe Code                 | vibe               | ✅ 🌏 |   ✅   | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Vibe Code plugin          | vibe-plugin        |       |        |    ✅    |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Qoder                     | qoder              | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Qoder CN                  | qodercn            | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Qwen Code                 | qwencode           | ✅ 🌏 |   ✅   | ✅ 🌏 🔧 | ✅ 🌏  |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Meta Muse Code            | musecode           |  ✅   |        |    🌏    |        |          |   ✅ 🌏   | ✅ 🌏  |       |             |        |           |
| Reasonix                  | reasonix           | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Codebuff (Freebuff)       | codebuff           |  🌏   |   ✅   |  ✅ 🌏   |        |          |           |        |  🌏   |             |        |           |
| Kiro ⚠️                   | kiro               | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |    ✅    |    ✅     |   ✅   |  ✅   |     ✅      |        |           |
| Kiro CLI                  | kiro-cli           | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Kiro IDE                  | kiro-ide           | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |    ✅    |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| Letta Code                | lettacode          |       |   ✅   |          |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Google Antigravity IDE    | antigravity-ide    | ✅ 🌏 |        | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     ✅      |        |           |
| Google Antigravity CLI    | antigravity-cli    | ✅ 🌏 |   ✅   | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |     🌏      |        |           |
| Google Antigravity plugin | antigravity-plugin |  ✅   |        |  ✅ 🔧   |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| JetBrains AI Assistant    | aiassistant        |  ✅   |   ✅   |  ✅ 🌏   |        |          |           |   ✅   |       |             |        |           |
| Gemini in Android Studio  | androidstudio      |       |   ✅   |          |        |          |           | ✅ 🌏  |       |             |        |           |
| JetBrains Junie           | junie              | ✅ 🌏 |   ✅   |  ✅ 🌏   | ✅ 🌏  |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |  🌏   |     🌏      |        |           |
| AugmentCode               | augmentcode        | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |   ✅   |           |
| AugmentCode plugin        | augmentcode-plugin |  ✅   |        |    ✅    |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Devin Desktop             | devin              | ✅ 🌏 | ✅ 🌏  | ✅ 🌏 🔧 |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Devin plugin              | devin-plugin       |  ✅   |        |  ✅ 🔧   |        |          |    ✅     |   ✅   |  ✅   |             |        |           |
| Warp                      | warp               | ✅ 🌏 |   ✅   |  ✅ 🌏   |        |  ✅ 🌏   |           | ✅ 🌏  |       |     🌏      |        |           |
| Warp Agent CLI            | warpcli            |       |        |    🌏    |        |          |           |        |       |     🌏      |        |           |
| Warp Factories            | warpfactory        |       |        |    ✅    |        |          |    ✅     |   ✅   |       |             |        |           |
| Xum                       | xum                | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  |       |             |        |           |
| Replit                    | replit             |  ✅   |        |          |        |          |           | ✅ 🌏  |       |             |        |           |
| Pi Coding Agent           | pi                 | ✅ 🌏 |        |  ✅ 🌏   |   🌏   |  ✅ 🌏   |           | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| oh-my-pi                  | omp                | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| Gajae-Code                | gajaecode          | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  |  🌏   |             |        |           |
| Zed                       | zed                | ✅ 🌏 | ✅ 🌏  |  ✅ 🌏   |        |  ✅ 🌏   |           | ✅ 🌏  |       |     🌏      |        |           |
| ZCode (Z.ai)              | zcode              | ✅ 🌏 |        |  ✅ 🌏   |        |  ✅ 🌏   |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |   ✅ 🌏   |
| ZCode plugin              | zcode-plugin       |       |        |    ✅    |        |    ✅    |    ✅     |   ✅   |  ✅   |             |        |           |
| Zero                      | zero               | ✅ 🌏 |        |  ✅ 🌏   |        |          |   ✅ 🌏   |   🌏   | ✅ 🌏 |             |        |           |
| Pool (Poolside)           | pool               | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  | ✅ 🌏 |    ✅ 🌏    |        |           |
| DeepSeek Harness          | dsh                | ✅ 🌏 |        |    🌏    |        |          |           | ✅ 🌏  |  🌏   |             |        |           |
| DeepCode                  | deepcode           | ✅ 🌏 |        | ✅ 🌏 🔧 |        |          |   ✅ 🌏   | ✅ 🌏  |  🌏   |    ✅ 🌏    |        |           |

<!-- SUPPORTED_TOOLS_DOCS:END -->

- ✅: Supports project mode
- 🌏: Supports global mode
- 🎮: Supports simulated commands/subagents/skills (Project mode only)
- 🔧: Supports MCP tool config (`enabledTools`/`disabledTools`)
- ⚠️: Deprecated — still supported, but see the note below

## Amp and Claude Code rules

Amp also reads Claude Code's modular rules from `.claude/rules/` at the
workspace root. When the same `generate` run writes rules with `claudecode` into
the project root, and no other target that writes `AGENTS.md` or
`.agents/memories/` (such as `agentsmd`) generates rules there, the `amp` target
leaves each non-root rule claudecode writes to `.claude/rules/` out of
`.agents/memories/` and the root `AGENTS.md`, so Amp loads it once. See the
[Amp notes under File Formats > `rulesync/rules/*.md`](./file-formats.md#rulesyncrulesmd)
for which rules stay in Amp's own output.

## Hermes Agent compatibility

The `hermesagent` target is validated against Hermes Agent v1.1.1 (release
`v1.1.1`). The supported contract covers project rules, ignore patterns,
commands, subagents, skills, and checks, plus global MCP servers, commands,
subagents, skills, hooks, and permissions. Generation, `--check`, and import round-trips are
covered for both advertised scopes.

Rulesync honors Hermes profiles through `HERMES_HOME`. When it is set, its value
is the profile root itself: global configuration is read and written directly
under `$HERMES_HOME` (`config.yaml`, `skills/`, `plugins/`, and `rulesync/`),
without appending `.hermes`. When it is unset, Rulesync follows Hermes's own
platform default: `~/.hermes` everywhere except Windows, where it is
`%LOCALAPPDATA%\hermes`. Because `HERMES_HOME` names where Hermes itself reads
the profile, it also takes precedence over `--output-roots` in global scope.
Project-scoped paths remain rooted in the project.

Changing which profile root Rulesync resolves strands whatever it generated
under the previous one. `--delete` reconciles only the root resolved for the
current run, so files under a root it no longer resolves are invisible to it and
must be removed by hand once you are sure Hermes no longer reads them. This
applies whenever you set or change `HERMES_HOME`, and to two upgrades that moved
the resolved root on their own: before v16.0.0 global files went to `~/.hermes`
even when `HERMES_HOME` was set, and before v16.2.0 they went there on Windows
too, rather than to `%LOCALAPPDATA%\hermes`.

Project plugins are registered by adding their names to
`$HERMES_HOME/config.yaml`, but Rulesync does not persist Hermes's global
project-plugin trust gate. Run Hermes from a trusted project root with
`HERMES_ENABLE_PROJECT_PLUGINS=true` for an explicit, session-scoped opt-in.
Hermes resolves a plugin name collision in favor of the project copy, so in a
project that has its own generated `rulesync-commands` or `rulesync-subagents`
plugin, those project plugins replace the global ones of the same name.

Project skills are written to `.hermes/skills/<name>/SKILL.md`, the
Hermes-native project skill root (Hermes v0.20.3 and later). Hermes loads them
only after you trust the repository with `hermes skills trust`, which records
the decision in `skills.trusted_project_dirs` of your profile's `config.yaml`;
Rulesync never writes that trust decision for you. Until then Hermes reports the
skills as found but not loaded.

Rules are written to the project-root `.hermes.md`. Hermes loads only one
project context type per session, and `.hermes.md` has the highest priority, so
it replaces any `AGENTS.override.md`, `AGENTS.md` (including the merged
git-root-to-working-directory `AGENTS.md` chain), `CLAUDE.md`, or `.cursorrules`
in the repository, for the main agent and for delegated subagents. Non-root
Rulesync rules are folded into that single file. If you rely on an `AGENTS.md`
chain for Hermes, leave `hermesagent` out of the `rules` feature (for example,
generate rules with the `agentsmd` target instead).

A future Hermes release that changes its loaders, schemas, or plugin API requires
a new compatibility validation.

## Kiro CLI profile directory (`KIRO_HOME`)

The `kiro-cli` target honors `KIRO_HOME`, which the Kiro CLI's V3 harness reads
to relocate its global directory ([Kiro docs](https://kiro.dev/docs/configuration/)).
When it names a usable directory, every global Kiro CLI file is read and written
directly under it, without the `.kiro` segment (`$KIRO_HOME/steering/`,
`$KIRO_HOME/settings/mcp.json`, `$KIRO_HOME/agents/`, and so on), and it takes
precedence over `--output-roots` in global scope. A value Kiro ignores (a
relative path, a filesystem root, the home directory or one of its ancestors)
falls back to `~/.kiro`, as Kiro does. Rulesync also falls back, and warns,
for a value that reaches the home directory only through a symbolic link, or
whose links cannot be resolved, which Kiro would still use. `kiro-ide` and the deprecated `kiro`
alias keep `~/.kiro`. See [Tool home overrides](./cli-commands.md#tool-home-overrides-win-over-the-output-root-in-global-scope)
for the full rules.

Changing which directory Rulesync resolves strands whatever it generated under
the previous one. `--delete` reconciles only the directory resolved for the
current run, so files written to `~/.kiro` before you set `KIRO_HOME`, or to an
earlier `KIRO_HOME`, are invisible to it and must be removed by hand once you
are sure Kiro no longer reads them.

## Claude Code configuration directory (`CLAUDE_CONFIG_DIR`) and Xcode

The `claudecode` target (and the deprecated `claudecode-legacy` alias) honors
`CLAUDE_CONFIG_DIR`, which Claude Code reads to relocate its user configuration
directory. In global scope every Claude Code file is read and written directly
under it, without the `.claude` segment, and it takes precedence over
`--output-roots`:

- Documented by Claude Code ([env vars](https://code.claude.com/docs/en/env-vars),
  [Claude directory](https://code.claude.com/docs/en/claude-directory#directory-locations),
  [workflows](https://code.claude.com/docs/en/workflows),
  [scheduled tasks](https://code.claude.com/docs/en/desktop-scheduled-tasks)):
  `settings.json`, `.claude.json`, `workflows/` and `scheduled-tasks/`.
- Following Claude Code's behavior of reading its whole user configuration from
  that directory (not spelled out in the docs): `CLAUDE.md`, `rules/`, `skills/`,
  `agents/`, `commands/`, `output-styles/` and `loop.md`.

The home directory, its ancestors and a directory that overlaps the `.rulesync/`
sources are refused. See [Tool home overrides](./cli-commands.md#tool-home-overrides-win-over-the-output-root-in-global-scope)
for the full rules.

Apple documents `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig` as
the folder for Claude Agent configuration in Xcode, used only by agents launched
from Xcode instead of your usual global configuration
([Apple docs](https://developer.apple.com/documentation/xcode/extending-and-customizing-agents)).
Community reports ([example](https://fatbobman.com/en/posts/xcode-263-claude/))
describe Xcode launching its Claude Agent with `CLAUDE_CONFIG_DIR` pointing at that
folder; Apple's page does not name the variable. To give the Xcode Claude Agent
your global rules, skills, commands, subagents and MCP servers, run the global
generate with the variable pointing there:

```bash
CLAUDE_CONFIG_DIR="$HOME/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig" \
  rulesync generate --global --targets claudecode
```

Project-scope output (`CLAUDE.md`, `.claude/`, `.mcp.json`) needs nothing extra:
Xcode's agents run on the opened project and read it as usual.

Changing which directory Rulesync resolves strands whatever it generated under
the previous one. `--delete` reconciles only the directory resolved for the
current run, so files written to `~/.claude` before you set `CLAUDE_CONFIG_DIR`,
or to an earlier value, are invisible to it and must be removed by hand once you
are sure Claude Code no longer reads them.

## Codex CLI home (`CODEX_HOME`) and Xcode

The `codexcli` target honors `CODEX_HOME`, which Codex reads to relocate its
[user configuration directory](https://learn.chatgpt.com/docs/config-file/environment-variables).
In global scope these files are read and written directly under it, without the
`.codex` segment, and it takes precedence over `--output-roots`: `AGENTS.md`,
`config.toml`, `hooks.json`, `rules/rulesync.rules` and `agents/*.toml`. Skills and
commands stay in `~/.agents/skills/`, which Codex always resolves from the home
directory.

If you already have `CODEX_HOME` set, `generate --global` writes there and no longer
to `~/.codex`. The directory must exist, as Codex requires. The home directory, its
ancestors and a directory that overlaps the `.rulesync/` sources are refused. See
[Tool home overrides](./cli-commands.md#tool-home-overrides-win-over-the-output-root-in-global-scope)
for the full rules, and for what the first run replaces in a directory that already has
hand-written `mcp_servers`, hooks or an `AGENTS.md`: back it up or import it first.

Apple documents `~/Library/Developer/Xcode/CodingAssistant/codex` as the folder for
Codex configuration in Xcode, used only by agents launched from Xcode
([Apple docs](https://developer.apple.com/documentation/xcode/extending-and-customizing-agents)).
Apple's page neither lists the files nor names the variable, so this assumes the
folder is an ordinary Codex home; it has not been checked against an Xcode install:

```bash
CODEX_HOME="$HOME/Library/Developer/Xcode/CodingAssistant/codex" \
  rulesync generate --global --targets codexcli
```

As with the other home overrides, files written to `~/.codex` before you set
`CODEX_HOME`, or to an earlier value, are left there and must be removed by hand.

## AugmentCode (Auggie 1.x) compatibility

Auggie 1.x, a rewrite documented at [docs.augmentcode.com/cli](https://docs.augmentcode.com/cli/whats-new),
is the stable Auggie CLI since [1.2.0](https://www.augmentcode.com/changelog)
(2026-11-09, npm `latest`), and 0.x installs with auto-update enabled upgrade
to it on their own. Auggie 0.x (0.37.x) remains available only on npm's
`v0-release` tag with `"autoUpdate": false`, and its documentation lives under
`/cli/v0/`. Rulesync's output stays loadable by both lines: permissions keep the
legacy tool names both accept, and subagents keep writing `name`, which only 0.x
requires. Import also reads the 1.x spellings (`bash` shell rules, agents
without `name`). Two outputs still reach pinned 0.x users only, and generate
warns about each: `augmentcode-plugin` rules (1.x no longer loads `rules/` from
plugins) and the `recommendedMarketplaces` permissions override (1.x no longer
reads the key).

## Kilo Code v2 preview

[Kilo v2](https://kilo.ai/docs/v2) runs on the OpenCode v2 runtime. It is still
a preview, separate from the default releases: the npm `kilo-v2` tag
(`@kilocode/cli@kilo-v2`, `0.0.0-v2-393` as of 2026-12-18, executable `kilo2`)
and the **Kilo Code (v2 preview)** VS Code extension. The default release is
v1 (npm `latest` 7.11.3 as of 2026-12-26), and the JetBrains plugin stays on v1.
From v7.11.2 the v1 CLI and extensions refuse to start on a machine that has
moved to v2 (`v2-install.json` in Kilo's data directory), so v1-only output such
as the hooks plugin is no longer used there. The `kilo`
target writes the v1 layout that the default release reads. Under v2, most of
that output still loads through v2's v1 compatibility, as
[What changed](https://kilo.ai/docs/v2/whats-changed) describes. That covers
`AGENTS.md`, the v1 keys in `kilo.jsonc` (`permission`, `mcp`, `agent`,
`command`) and `.kilo/{agents,commands,skills,rules}`. `instructions` is not a
v1-compatibility key but a native v2 key, so v2 reads it as is. v2 also reads
`.kilo/rules/*.md` directly, so a rule that Rulesync registers in
`instructions` may load twice under v2. That has not been verified. Three gaps
remain:

- **Hooks do not run.** `.kilo/plugins/rulesync-hooks.js` (global:
  `~/.config/kilo/plugins/`) is a v1 plugin (`export default { id, server }`).
  v2 only runs plugins written for its new plugin API. The `0.0.0-v2-393`
  preview finds the file but refuses to load it ("Plugin must export a default
  definition with an id and an effect or setup function"). It reports this only
  as a warning in its server log, so every Kilo hook is skipped without notice.
- **Global skills and global non-root rules are not read.** In `--global` mode
  Rulesync writes them to `~/.kilo/skills/` and `~/.kilo/rules/*.md`. v2 scans
  skills in its global directory (`~/.config/kilo/`), `~/.claude/skills/` and
  `~/.agents/skills/`. It reads the v1 `rules/*.md` files only from `.kilo/` in
  the active local directory. While you try v2, you can also generate the
  `agentsskills` target with `--global` (`~/.agents/skills/`) so that v2 sees
  your global skills. Add it only for that trial, because Kilo v1 may then list
  each skill twice. Rulesync does not yet write global non-root rules anywhere
  v2 reads. On a build that uses the documented v2 names, put what v2 must see
  in the root rule (`~/.config/kilo/AGENTS.md`). This does not help with the
  npm preview, which reads `~/.config/kilo2/AGENTS.md`, a file Rulesync does
  not write.
- **The npm preview uses its own names.** `0.0.0-v2-393` reads `kilo2.json(c)`,
  `.kilo2/` and `~/.config/kilo2/` instead of the `kilo` names in the v2 docs.
  With `KILO_USE_RELEASE_CONFIG=1` it reads `kilo.json(c)` and `.kilo/`, but its
  global directory stays `~/.config/kilo2/`. So it reads Rulesync's project
  output only with that variable set, and it reads none of the `--global`
  output except the shared `~/.agents/skills/` and `~/.claude/skills/`.

Rulesync will follow v2 once it becomes Kilo's default release, as it did for
OpenCode (`opencode` for 2.x, `opencodev1` for 1.x). Until then, stay on the
default v1 release to use Rulesync's Kilo hooks.

## OpenHands coverage

The `openhands` target covers the OpenHands surfaces that are not shared with
other tools: non-root rules as path-triggered or always-loaded skills
(`.openhands/skills/rules/`, project only), file-based subagents
(`.openhands/agents/` and `~/.openhands/agents/`), hooks (`.openhands/hooks.json`
and the user-level `~/.openhands/hooks.json`, which a project file replaces) and
global MCP servers (`~/.openhands/mcp.json`). OpenHands reads the root rule from
`AGENTS.md` and skills from `.agents/skills/`, so use the `agentsmd` and
`agentsskills` targets alongside it for those; the `openhands` target does not
write them again. See [File Formats](./file-formats.md) for the rule, subagent,
hook and MCP details.

## Cline workspace trust

Since Cline [CLI v3.0.77](https://github.com/cline/cline/releases/tag/cli-v3.0.77),
VS Code extension [v4.1.29](https://github.com/cline/cline/releases/tag/v4.1.29)
and desktop app [v0.0.52](https://github.com/cline/cline/releases/tag/desktop-v0.0.52)
(all 2026-12-16), Cline asks before it starts in a folder that is not on its
trusted list, because a folder's rules, skills, hooks and plugins load
automatically ([cline/cline#15857](https://github.com/cline/cline/pull/15857)).
The project-scope output Rulesync generates for the `cline` target (`AGENTS.md`,
`.clinerules/*.md`, `.clinerules/workflows/`, `.clinerules/hooks/`,
`.cline/skills/`, `.cline/agents/` and `.clineignore`) is therefore not used on a fresh clone
until each user trusts the folder:

- Trust is per exact folder. Trusting a parent folder, such as the home
  directory, does not trust the folders inside it, and only the folder Cline is
  started in is checked. The decision is stored on the machine in
  `~/.cline/data/settings/trusted-workspaces.json`, shared by the CLI, the
  desktop app and the VS Code extension.
- In a VS Code multi-root window, Cline asks about each folder, and hooks from an
  untrusted folder are not loaded.
- A non-interactive CLI run (CI, scripts, piped input) in an untrusted folder
  exits with code 1. Set `CLINE_TRUST_WORKSPACE=1` in the job's environment to
  allow it ([CLI reference](https://docs.cline.bot/cli/cli-reference)); the
  variable does not add the folder to the trusted list, and the released CLI
  does not read it from the project's `.env` file.

Rulesync does not write the trusted list: it is a per-machine security decision
keyed by an absolute path. Global output (`--global`) lives outside any project
folder and needs no per-folder trust decision.

## Warp Factories (`warpfactory`)

The `warpfactory` target writes a [Warp Factories](https://docs.warp.dev/factories/factory-as-code/)
definition (schema `v1alpha1`) into the factory root `factory/`: subagents as
workers (`factory/workers/<name>/worker.md`), skills as factory-wide skills
(`factory/skills/<name>/SKILL.md`), and MCP servers into the `mcpServers` map of
an existing `factory/factory.yaml`. It is separate from the `warp` target, which
covers the Warp terminal agent. A factory is a team resource read from the
committed repository, so the target is project-only, its outputs are not
gitignored, and `--delete` does not sweep `factory/workers/` or
`factory/skills/`. It is excluded from `--targets "*"`: name it explicitly. See
[File Formats](./file-formats.md) for the worker, skill and MCP details.

## Deprecation notes

- **Google Antigravity (`antigravity-ide` / `antigravity-cli`)** — Antigravity 2.0 splits into two products: the desktop **`antigravity-ide`** and the **`antigravity-cli`** (`agy`). As of Antigravity 2.0 the IDE reads its global MCP config and skills from the shared `~/.gemini/config/` tree — `~/.gemini/config/mcp_config.json` and `~/.gemini/config/skills/`, matching the current [MCP](https://antigravity.google/docs/mcp) and [Skills](https://antigravity.google/docs/skills) docs. The `antigravity-cli` global MCP config also lives in the shared `~/.gemini/config/mcp_config.json`, while the CLI keeps its own global skills tree at `~/.gemini/antigravity-cli/skills/`. Both targets also intentionally **share** the global rule file `~/.gemini/GEMINI.md` and the global hooks file `~/.gemini/config/hooks.json` — enabling both targets in `--global` mode writes those shared files once. For project-scope rules, **both `antigravity-ide` and `antigravity-cli`** emit the root rule as a plain cross-tool **`AGENTS.md`** at the project root (the Gemini-lineage discovery order is `AGENTS.md`, `CONTEXT.md`, `GEMINI.md`; the IDE has read `AGENTS.md` since v1.20.3) and non-root rules under `.agents/rules/` (both add trigger frontmatter to non-root rules, because Antigravity silently discards any `.md` file under a `rules/` directory that lacks a valid `trigger`, so the two targets write identical files there). In `--global` mode, both targets keep the root rule in `~/.gemini/GEMINI.md` and write each non-root rule to its own file in `~/.gemini/config/rules/` with trigger frontmatter (`always_on` unless the rule's globs or its `antigravity.trigger` say otherwise), because Antigravity truncates every rule file at 24,000 bytes and loads that directory as separate global rules (see the [Antigravity rules docs](https://antigravity.google/docs/rules)). A nested rule is flattened to a top-level name there (`frontend/style.md` → `frontend-style.md`), since Antigravity reads only that directory's top level. The two targets write identical files there. The directory holds global rules created outside rulesync too, so `generate --delete` never removes files there: after deleting or renaming a rulesync rule, remove its old file by hand. The per-file limit is not the only cap: always-on and global rules also share a 20,000-token budget, over which rules are demoted to path pointers. For **commands**, Antigravity retires workflows on October 19, 2026 and documents [skills as their replacement](https://antigravity.google/docs/migration/workflows-to-skills) (a skill is invoked as `/<skill-name>` exactly like a workflow, and wins over a workflow of the same name), so both targets emit each command as a skill: `.agents/skills/<name>/SKILL.md` in the project, and `~/.gemini/config/skills/<name>/SKILL.md` (IDE) or `~/.gemini/antigravity-cli/skills/<name>/SKILL.md` (CLI) in `--global` mode — the same directories the skills feature writes. `<name>` is the command's trigger (`antigravity.trigger`, then a root `trigger`, then a `trigger: /name` line in the body, defaulting to the filename), and the skill gets `name`/`description` frontmatter. A rulesync skill with the same name that is written to the same skills directory (it targets `*` or a tool sharing that directory) takes precedence: the command is skipped with a warning, whichever targets and features a given run includes, so a partial run never overwrites the skill. The commands feature does not sweep the shared skills tree, so the skill of a deleted command is removed by `generate --delete` with the skills feature enabled. `rulesync import` still reads legacy workflows from `.agents/workflows/` (project) and, in `--global` mode, from `~/.gemini/config/workflows/` (IDE; the Antigravity 2.0 global workflows directory named by the migration guide) or `~/.gemini/antigravity-cli/global_workflows/` (CLI), and `generate --delete` removes every `*.md` file left in those workflow directories, including hand-written ones (import them first to keep them). In `--global` mode, `antigravity-ide` import also reads the pre-2.0 `~/.gemini/antigravity/global_workflows/` directory, where earlier rulesync versions wrote IDE global commands; a workflow with the same file name in `~/.gemini/config/workflows/` wins, and `generate --delete` never sweeps the pre-2.0 directory.
- **Cline (`cline`)** — [Cline is joining Replit](https://docs.cline.bot/joining-replit), and its hosted service is winding down: new Cline account sign-ups closed and Cline Cloud tasks were deprecated on 2026-12-16, and Cline credits and ClinePass end on 2027-01-15, when sign-in and the account dashboard also stop working. The local clients — the VS Code extension, the JetBrains plugin, the CLI and the desktop app — keep working with any model provider you connect, and the source and documentation remain on [GitHub](https://github.com/cline/cline) under Apache 2.0; the clients shipped new releases on 2026-12-16 ([v4.1.30](https://github.com/cline/cline/releases/tag/v4.1.30), [CLI v3.0.77](https://github.com/cline/cline/releases/tag/cli-v3.0.77)). The `cline` target is not deprecated and stays supported for every feature: none of the files it writes depend on a Cline account. See also [Cline workspace trust](#cline-workspace-trust).
- **Continue (`continue`)** — Continue is end of life: Continue [joined Cursor](https://continue.dev) on 2026-06-18, the [continuedev/continue repository](https://github.com/continuedev/continue) is read-only with a final **v2.0.0** VS Code release (2026-06-19) and its last commit on 2026-07-21, and the in-product deprecation banner expired on 2026-09-09. The `continue` target stays supported as a frozen-compatibility target: every adapter was verified against that final source tree (commit [`5522c6f4`](https://github.com/continuedev/continue/tree/5522c6f44ca0ac3528b37244818fbfa39b5af470), which the source links in the code and docs are pinned to), and nothing about the file formats will move again, so existing output keeps working for anyone still running the last release. Do not expect new Continue capabilities to be tracked; new projects should pick an actively maintained tool instead.
- **Firebender (`firebender`, removed)** — Firebender has shut down: the [transition notice](https://firebender.com/shutdown) (first archived [2026-10-31](https://web.archive.org/web/20261031001100/https://firebender.com/shutdown)) says "Firebender's plugin coding agent product ends October 31, 2026", and no plugin release followed v1.0.12 (2026-07-17). The `firebender` target was deprecated in Rulesync 43.15.0 and is removed in Rulesync 44.0.0. `firebender` is no longer a known target: `--targets firebender` generates nothing (each feature warns that the target does not support it), while `firebender` in the `targets` of `rulesync.jsonc` (array or object form; the array form fails with a schema error that does not name the target) makes the configuration fail to load, `--retire-targets firebender` is rejected as an unknown target, and `targets: [firebender]` in frontmatter is rejected, so remove those entries before upgrading; a leftover `firebender:` section in skill frontmatter or a `firebender` block in `mcp.jsonc` / `hooks.jsonc` is ignored. Rulesync no longer writes, imports or deletes `.firebender/` and `firebender.json` (`import --targets firebender` reads nothing on 44.x, and `rulesync gitignore` drops the old `.firebender/` entries from its managed block), so `generate --delete` and `--retire-targets` leave them in place. To migrate, run the last 43.x release (`npx rulesync@43 import --targets firebender`, plus `--global` for `~/.firebender/`) to copy the content into `.rulesync/`, then delete the Firebender files by hand and pick an actively maintained target.
- **Grok CLI (`grokcli`)** — The target for xAI's Grok Build is now named **`grokbuild`**, after the product. `grokcli` is kept as a **deprecated alias** and will be removed in a future major release. Wherever a target name is read, `grokcli` resolves to `grokbuild` with a deprecation warning, printed once per command. That covers `--targets` (including `gitignore --targets`), `--retire-targets`, `convert --from` / `--to`, `fetch --target`, `targets` and `outputRoots` in `rulesync.jsonc`, the `targets` frontmatter of rule, command, subagent, skill and check files, the per-server `targets` of `mcp.jsonc`, and the programmatic API. A tool-scoped `grokcli` block in `mcp.jsonc`, `hooks.jsonc` or `permissions.jsonc`, and a `grokcli:` section in a command, subagent or skill file's frontmatter, is read as the `grokbuild` one. When both are present, the `grokbuild` one wins and the `grokcli` one is ignored with a warning. The generated files are unchanged. `rulesync import` writes `grokbuild` keys, and when it merges into an existing `.rulesync/permissions.jsonc` it rewrites a `grokcli` block there as `grokbuild`. `rulesync doctor` reports a `grokcli` left in the `targets` or `outputRoots` of the configuration file as `config/deprecated-target`. Rename it to `grokbuild` at your convenience.
- **Kiro (`kiro`)** — Kiro ships as two products with diverging config formats: the **Kiro IDE** reads Markdown subagents (`.kiro/agents/*.md`) and structured JSON hooks (`.kiro/hooks/*.json`, format `{ "version": "v1", "hooks": [ ... ] }`), while the **Kiro CLI** reads JSON agent-config subagents (`.kiro/agents/*.json`). A single target cannot emit both subagent shapes faithfully, so `kiro` is split into **`kiro-cli`** and **`kiro-ide`**. The legacy `kiro` target is kept as a **deprecated alias** (its current mixed output is unchanged for backward compatibility). Shared surfaces (steering rules with `inclusion`, `.kiro/settings/mcp.json`, `.kiro/prompts/` commands, `.kiro/skills/`, `.kiroignore`, permissions) are identical between the two (the ignore ✅ / 🌏 for `kiro-cli` is conditional: Kiro's [capability matrix](https://kiro.dev/docs/kiroignore/) lists only CLI V3 for both `.kiroignore` and `~/.kiro/settings/kiroignore`); they differ only in **subagents** (`.md` vs `.json`). **Hooks** are the same for both: a single `.kiro/hooks/rulesync.json` (whose `hooks` array holds every generated hook) in both project (`.kiro/hooks/`) and global (`~/.kiro/hooks/`) scope, mapping canonical lifecycle events to Kiro's PascalCase triggers (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `PreCompact`, `PostCompact`, `Stop`, and the CLI V3-only `SessionEnd` and `SubagentStop`) and supporting both `agent` (prompt) and `command` actions (`PermissionRequest` runs command actions only). Kiro CLI 3.0 [migrated to that format](https://kiro.dev/docs/cli/v3/hooks-migration/) and no longer reads the embedded agent hooks in `.kiro/agents/default.json`, which only the deprecated `kiro` alias still writes (including `cacheTtl` ⇄ `cache_ttl_seconds`). Global **skills** (`~/.kiro/skills/`), global **ignore** (`~/.kiro/settings/kiroignore`; Kiro's [capability matrix](https://kiro.dev/docs/kiroignore/) lists only CLI V3 for it), and global Kiro IDE **subagents** (`~/.kiro/agents/`) are also supported, as are global Kiro CLI **commands** (`~/.kiro/prompts/`) and **subagents** (`~/.kiro/agents/`). Kiro's shared MCP file preserves per-server `disabledTools`, and for every Kiro target (including the deprecated `kiro` alias) global MCP generation keeps the other top-level keys of `~/.kiro/settings/mcp.json` (such as `identityProvider`).
- **Letta Code hooks (`lettacode`)** — Only the hooks feature is affected; the target itself is not deprecated. Letta Code documents its `settings.json` hooks as [deprecated](https://docs.letta.com/reference/deprecated/hooks) ("may be removed in a future release", no date given) in favor of [Mods](https://docs.letta.com/configuration/mods), which are JS/TS code modules rulesync does not generate. The hooks loader still ships (as of v0.34.121), so rulesync keeps writing `.letta/settings.json` / `~/.letta/settings.json` hooks and `generate` warns once per run when it writes any. Since v0.34.113 the hooks (and permissions) in the project file only apply after the user runs `letta trust`. See [File Formats > `.rulesync/hooks.jsonc`](./file-formats.md#rulesynchooksjsonc).
- **Reasonix (`reasonix`)** — Upstream is no longer maintained: [studio-v2.61.0 / v2.61.0](https://github.com/esengine/DeepSeek-Reasonix/releases/tag/studio-v2.61.0) (2026-11-12) is announced as the last release, and the [DeepSeek-Reasonix repository](https://github.com/esengine/DeepSeek-Reasonix) is archived. The `reasonix` target is not deprecated and stays supported for every feature, so existing output keeps working for anyone running a released build (the 2.x line up to v2.61.0, and the 1.x line up to v1.39.11). Since nothing upstream will move again, no new Reasonix capabilities will be tracked; whether the target is later deprecated or frozen is decided separately.
- **Roo Code (`roo`)** — Roo Code is end of life: its final release was **v3.54.0 (2026-05-15)** and the [Roo-Code repository](https://github.com/RooCodeInc/Roo-Code) is archived, so nothing about the target will move again. New projects should target **`zoocode`** instead — [Zoo Code](https://github.com/Zoo-Code-Org/Zoo-Code) is the community continuation named by the Roo shutdown notice, and it continues Roo's release numbering. The `roo` target stays supported because Zoo Code still reads the `.roo/` project tree and `~/.roo` global tree verbatim, so existing `roo` output keeps working; what it no longer tracks is anything Zoo Code added after the fork. The two targets write the same files, so enable one per project rather than both — see the Zoo Code note in [File formats](./file-formats.md) for the fail-open hazard a `--targets roo` generate creates in a shared `.roomodes`. **Permissions are the one exception**: the two lineages spell the command allow/deny lists differently (`roo-cline.*` vs `zoo-code.*`), so both pairs coexist in one `.vscode/settings.json` and neither target touches the other's — see the Roo Code paragraph in [File formats](./file-formats.md).
- **Rovo Dev (`rovodev`)** — Atlassian has [announced](https://www.atlassian.com/licensing/rovo-dev) that Rovo Dev as a standalone product will reach end of life and that Rovo Dev CLI is evolving into **Rovo CLI**. The ["Introducing Rovo CLI (Beta)"](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta) post on the Atlassian Community (2026-10-21) calls Rovo CLI "the intended successor to Rovo Dev CLI" and includes a "Move from Rovo Dev CLI to Rovo CLI" guide: the command changes from `acli rovodev` to `rovo`, and the personal settings folder moves from `~/.rovodev` to `~/.rovo`. An optional step of that guide copies `config.yml` (rewriting `.rovodev` to `.rovo` in it), `mcp.json`, `AGENTS.md`, `prompts.yml` with its `content_file` bodies, and the `skills/`, `hooks/` and `subagents/` folders from `~/.rovodev/` into `~/.rovo/` once, skipping anything that already exists there. Rovo Dev CLI can stay installed as a fallback until its end of life in early 2027; the licensing page still lists the Rovo CLI migration and the final end-of-life date as "Upcoming (Dates TBA)". The `rovodev` target stays supported and keeps emitting the current [Rovo Dev CLI](https://support.atlassian.com/rovo/docs/use-rovo-dev-cli/) files (`AGENTS.md`, `.rovodev/**` and `~/.rovodev/**`). `generate --global --targets rovodev` keeps updating `~/.rovodev/**`, which Rovo CLI no longer reads. The global-only `rovo` target writes Rovo CLI's personal folder instead: `generate --global --targets rovo` writes rules to `~/.rovo/AGENTS.md` and MCP servers to `~/.rovo/mcp.json`, and points `mcp.mcpConfigPath` in `~/.rovo/config.yml` at that file the way the `rovodev` target does for `~/.rovodev/`. It also writes skills to `~/.rovo/skills/`, subagents to `~/.rovo/subagents/`, and saved prompts (commands) to `~/.rovo/prompts/` with their `~/.rovo/prompts.yml` index, in the Rovo Dev formats. It reads the `rovodev` block of `.rulesync/mcp.json` and the `rovodev` section of skills and subagents; a `rovo:` section is not read. `import --global --targets rovo` also picks up skills from the shared `~/.agents/skills/`, which Rovo CLI loads too, but `--delete` never removes anything there, because this target does not write to it. The `rovo` target merges permissions into `toolPermissions` in `~/.rovo/config.yml` and keeps the file's other keys. It reads the `rovodev` block of `.rulesync/permissions.json`. Project-scope paths are unchanged: the guide covers only the personal folder, and Atlassian has not yet documented whether Rovo CLI reads the project `.rovodev/` folder or a new `.rovo/` one, so project output stays with `rovodev`. Target filters are not aliased: to reach `rovo`, name it explicitly or use `*` — `targets: ["rovodev"]` does not reach `rovo`. Generation replaces the `mcpServers` map in `~/.rovo/mcp.json` (preserving other top-level keys) and overwrites existing rules in `~/.rovo/AGENTS.md`, so run `rulesync import --global --targets rovo` first to capture servers and rules already in `~/.rovo/`. The remaining Rovo CLI output is tracked in [#4209](https://github.com/dyoshikawa/rulesync/issues/4209).
- **Tabnine CLI (`tabnine`, removed)** — The file-based Tabnine CLI that the `tabnine` target wrote for ("Tabnine CLI (Legacy)", `tabnine-legacy`, since Tabnine 6.6) is at the end of its announced support: [Tabnine's page](https://docs.tabnine.com/main/getting-started/tabnine-cli) says it is in maintenance mode, that it "will receive only critical updates through December 31, 2026", and that "After that, we will fully deprecate it". The `tabnine` target, whose removal was announced in Rulesync 56.0.0, is removed in Rulesync 60.0.0. `tabnine` is no longer a known target: `--targets tabnine` generates nothing (a warning says that the target is not known), and `--retire-targets tabnine` is rejected. A leftover `tabnine:` section in frontmatter or a `tabnine` block in `mcp.jsonc` / `hooks.jsonc` / `permissions.jsonc` is ignored. Rulesync no longer writes, imports or deletes `TABNINE.md`, `.tabnineignore` and `.tabnine/`, so `generate --delete` leaves them in place, and `rulesync gitignore` drops their entries from its managed block, so leftover files show up as untracked.

  Remove `tabnine` from these places before you upgrade, because each makes loading fail:
  - `targets` (array or object form) and the object form of `outputRoots` in `rulesync.jsonc`. The error for the array form (`targets[0]: expected ...`) does not name `tabnine`.
  - `targets` in the frontmatter of a source file.
  - `targets` of a server in `mcp.jsonc`. The whole file fails to load, not only that server.

  To migrate, do this **before you upgrade**, while your Rulesync version still knows the target. Import every feature that you retire in step 3, or its files are lost.
  1. Commit your work. If `.rulesync/` does not hold the content yet, import it:

     ```bash
     npx rulesync@59 import --targets tabnine --features rules,ignore,mcp,commands,subagents,skills,hooks,permissions
     npx rulesync@59 import --targets tabnine --features rules,mcp,commands,subagents,skills,hooks,permissions --global # ~/.tabnine/ into ~/.rulesync/
     ```

     Without `--features`, only the rules are imported. Import replaces a source file of the same name, such as `.rulesync/rules/overview.md`. Go on only if it exits with code 0: a malformed command, subagent or skill stops it, and the features after it are not imported. Comments in command TOML files are not carried over.

  2. In `rulesync.jsonc`, replace `tabnine` with `opencodev1` in `targets`. Keep a `tabnine` entry in the object form of `outputRoots` until step 3 is done.
  3. Preview the deletion, then run it without `--dry-run`:

     ```bash
     npx rulesync@59 generate --retire-targets tabnine --features rules,ignore,commands,subagents,skills --dry-run
     ```

     This also deletes files you wrote by hand in the managed directories (see [Retiring a target](./cli-commands.md)). `rules` covers `.tabnine/guidelines/`, which the Tabnine IDE agent reads: if you keep using the IDE, leave `rules` out and delete only `TABNINE.md` by hand.

  4. Clean up by hand what the command leaves: the MCP servers, hooks and tool lists Rulesync wrote to `.tabnine/agent/settings.json`, which also holds your own settings, and the files it generated under `~/.tabnine/`, since retiring does not run with `--global`. Keep `~/.tabnine/opencode/`, which belongs to the new CLI.

  The current `tabnine` command is [Tabnine's distribution of OpenCode](https://docs.tabnine.com/main/getting-started/tabnine-plugin-for-opencode), configured with standard OpenCode files. Tabnine CLI [1.4.0](https://github.com/codota/tabnine-opencode-public/releases/tag/tabnine-v1.4.0) (2026-12-22) bundles OpenCode **1.19.5** (the `opencodeVersion` in its release bundle's `manifest.json`), as does 1.3.1, the version [Tabnine 6.7.34](https://docs.tabnine.com/main/administering-tabnine/release-notes) (2026-12-03) ships, while the 1.1.x maintenance line — [1.1.3](https://github.com/codota/tabnine-opencode-public/releases/tag/tabnine-v1.1.3) (2026-11-19), and 1.1.2, the version [Tabnine 6.7.5](https://docs.tabnine.com/main/administering-tabnine/release-notes) (2026-11-18) ships — still bundles OpenCode **1.18.9**; so for the new CLI use **`--targets opencodev1`** (`AGENTS.md`, `opencode.json`, `.opencode/{commands,agents,skills}`); its [migration helper](https://docs.tabnine.com/main/getting-started/tabnine-plugin-for-opencode/migrating-from-tabnine-cli) (`/migrate`, `/migrate-context`) carries MCP servers, skills, agents, commands and `TABNINE.md` over. Do not use `--targets opencode` for it: that target writes the OpenCode 2.x shapes (the `permissions` array, `mcp.servers`, V2 agent frontmatter and a `{ id, setup }` hooks plugin), which OpenCode 1.x does not read — and OpenCode 1.x releases before v1.18.16, including the 1.18.9 in the 1.1.x line, refuse to start on top-level config keys they do not recognize. Switch to `--targets opencode` once Tabnine moves its CLI to OpenCode 2.x. Project-scope output (`AGENTS.md`, `opencode.json(c)` and `.opencode/`) is read by every version of the new CLI. Global output (`--global`) depends on the version. The 1.1.x line reads the standard `~/.config/opencode/**` root, where Rulesync writes it, and layers Tabnine's own `~/.tabnine/opencode/config/` on top, so keys set in Tabnine's `opencode.json` there win over the same keys in the generated one. From [1.3.0](https://github.com/codota/tabnine-opencode-public/releases/tag/tabnine-v1.3.0) ("resolve Tabnine opencode paths under ~/.tabnine/opencode"; the Tabnine 6.7.7 notes say "The Agent and Tabnine CLI now store their data under ~/.tabnine/opencode"), OpenCode's global config directory is `~/.tabnine/opencode/config/` (`$TABNINE_OPENCODE_ROOT/config` when that variable is set): the global `opencode.json(c)`, `AGENTS.md`, agents, commands and skills are read from there, and `~/.config/opencode/**` is not read at all — the first-start migration copies only OpenCode's data and state, not its config. The 1.2.0 build currently published (its assets were re-uploaded on 2026-11-22) resolves the same path, so this may also apply to 1.2.0. So `--targets opencodev1 --global` output does not reach Tabnine CLI 1.3.0 or later. The [configuration docs](https://docs.tabnine.com/main/getting-started/tabnine-plugin-for-opencode/configuration), which still describe `~/.config/opencode/opencode.json` as the base layer, predate 1.3.0. With 1.3.0 or later, use project scope, or copy or symlink the generated `~/.config/opencode/` content other than `opencode.json` into `~/.tabnine/opencode/config/` and merge the keys you need (MCP servers, permissions) into Tabnine's own `opencode.json` there by hand rather than replacing it; Rulesync does not write to `~/.tabnine/opencode/config/` itself.
