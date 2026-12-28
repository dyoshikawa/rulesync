# Plugin Packaging

Rulesync can generate and import configuration components inside existing Claude Code, Google Antigravity, AugmentCode (Auggie), ZCode, Vibe Code, Devin, Kimi Code, GitHub Copilot CLI, GitLab Duo CLI, Command Code and Codex plugin directories. Use the packaging targets when the files are distributed as a plugin instead of being installed directly as project or user configuration:

- `claudecode-plugin`
- `antigravity-plugin`
- `augmentcode-plugin`
- `zcode-plugin`
- `vibe-plugin`
- `devin-plugin`
- `kimi-code-plugin`
- `copilotcli-plugin`
- `gitlabduo-plugin`
- `commandcode-plugin`
- `codexcli-plugin`

Packaging targets are project-scope only and are intentionally excluded from `--targets "*"`. With `--global`, `generate` skips an explicitly requested packaging target with a warning, and `import` rejects it with an error. Their component directories, such as `skills/` and `rules/`, live directly under the output root and could otherwise collide with ordinary project directories.

## Generate into a plugin

Point `--output-roots` at the plugin root:

```bash
rulesync generate \
  --targets claudecode-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets antigravity-plugin \
  --features rules,mcp,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets augmentcode-plugin \
  --features rules,mcp,commands,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets zcode-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets vibe-plugin \
  --features mcp,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets devin-plugin \
  --features rules,mcp,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets kimi-code-plugin \
  --features rules,mcp,commands,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets copilotcli-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets gitlabduo-plugin \
  --features mcp,commands,skills \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets commandcode-plugin \
  --features mcp,skills \
  --output-roots ./plugins/review-tools

rulesync generate \
  --targets codexcli-plugin \
  --features mcp,skills,hooks \
  --output-roots ./plugins/review-tools
```

The same configuration can be persisted in `rulesync.jsonc`:

```jsonc
{
  "outputRoots": {
    "claudecode-plugin": "./plugins/claude-review-tools",
    "antigravity-plugin": "./plugins/antigravity-review-tools",
    "augmentcode-plugin": "./plugins/auggie-review-tools",
    "zcode-plugin": "./plugins/zcode-review-tools",
    "vibe-plugin": "./plugins/vibe-review-tools",
    "devin-plugin": "./plugins/devin-review-tools",
    "kimi-code-plugin": "./plugins/kimi-review-tools",
    "copilotcli-plugin": "./plugins/copilot-review-tools",
    "gitlabduo-plugin": "./plugins/duo-review-tools",
    "commandcode-plugin": "./plugins/commandcode-review-tools",
    "codexcli-plugin": "./plugins/codex-review-tools",
  },
  "targets": {
    "claudecode-plugin": ["mcp", "commands", "subagents", "skills", "hooks"],
    "antigravity-plugin": ["rules", "mcp", "subagents", "skills", "hooks"],
    "augmentcode-plugin": ["rules", "mcp", "commands", "subagents", "skills", "hooks"],
    "zcode-plugin": ["mcp", "commands", "subagents", "skills", "hooks"],
    "vibe-plugin": ["mcp", "subagents", "skills", "hooks"],
    "devin-plugin": ["rules", "mcp", "subagents", "skills", "hooks"],
    "kimi-code-plugin": ["rules", "mcp", "commands", "subagents", "skills", "hooks"],
    "copilotcli-plugin": ["mcp", "commands", "subagents", "skills", "hooks"],
    "gitlabduo-plugin": ["mcp", "commands", "skills"],
    "commandcode-plugin": ["mcp", "skills"],
    "codexcli-plugin": ["mcp", "skills", "hooks"],
  },
}
```

Rulesync manages the selected component files but does not create or modify plugin metadata, marketplace catalogs, scripts, or other package assets. The exceptions are Antigravity, Kimi Code, Copilot CLI, Command Code and Codex, all covered below. Keep the required upstream manifest in the plugin directory:

- Claude Code: `.claude-plugin/plugin.json` when the plugin uses a manifest
- Antigravity: `plugin.json`, which `generate` creates when it is missing (see below)
- AugmentCode: `.augment-plugin/plugin.json` (Auggie also accepts `.claude-plugin/plugin.json`), plus `.augment-plugin/marketplace.json` at the marketplace root
- ZCode: `.zcode-plugin/plugin.json` (ZCode also accepts `.claude-plugin/plugin.json`)
- Vibe Code: `plugin.json` with the Agent Plugins `$schema`, plus the `ai.mistral.vibe` extension block for subagents and hooks (see [Vibe Code plugins](#vibe-code-plugins))
- Devin: `.devin-plugin/plugin.json`
- Kimi Code: `kimi.plugin.json` (or `.kimi-plugin/plugin.json`) declaring the generated components (see [Kimi Code plugins](#kimi-code-plugins))
- Copilot CLI: `plugin.json` with the Agent Plugins `$schema`, which `generate` creates when it is missing (see [Copilot CLI plugins](#copilot-cli-plugins))
- GitLab Duo CLI: `plugin.json` is optional; add one by hand to set a `name`, `version` or `defaultEnabled` (see [GitLab Duo CLI plugins](#gitlab-duo-cli-plugins))
- Command Code: `plugin.json` with the Agent Plugins `$schema`, which `generate` creates when it is missing (see [Command Code plugins](#command-code-plugins))
- Codex: `plugin.json` with the Agent Plugins `$schema`, plus the `com.openai` extension block for hooks, which `generate` creates when it is missing (see [Codex plugins](#codex-plugins))

Antigravity treats a directory as a plugin only when it has a [`plugin.json`](https://antigravity.google/docs/plugins) at its root. Its `name` is required by the Antigravity CLI and the Marketplace, and the [Build plugins](https://antigravity.google/docs/build-plugins) schema requires lowercase kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*$`); since [CLI 1.4.9](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.4.9) `agy plugin validate` warns on any other name and fails under `--strict`. So when `antigravity-plugin` is a target and its output root has no `plugin.json`, `generate` writes `{"name": "<plugin directory name>"}` there, whatever features are selected, with the directory name lower-cased and `_` turned into `-` (`My_Plugin` becomes `my-plugin`, with a warning). Rulesync also warns when two output roots end up with the same name (including a `name` in an existing manifest), since the plugins would collide. If the directory name has characters other than letters, digits, `-` and `_` (the hosted schema's `^[a-zA-Z0-9-_]+$`), Rulesync warns and writes nothing, so create the manifest by hand. A manifest kept in a `.antigravity-plugin/` or `.gemini-plugin/` folder, which the Antigravity CLI accepts since [1.3.2](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.3.2), counts as present, so no root `plugin.json` is added next to it. When you move a hand-written manifest into one of those folders, delete any root `plugin.json` stub an earlier `generate` wrote: Rulesync does not remove it, and Antigravity does not document which manifest wins. An existing `plugin.json` is never rewritten or deleted (only its `name` is read, for that collision check), so a hand-authored `name` or `description` is kept, including under `--delete`. Import does not read the manifest. Vibe Code, Copilot CLI, Command Code and Codex read a root `plugin.json` too, with fields Antigravity's schema rejects, so give `antigravity-plugin` an output root of its own.

The plugin root must already exist. Rulesync rejects symbolic links anywhere in the plugin tree before importing, generating, or deleting files so package components cannot escape the selected root.

`--delete` reconciles the selected Rulesync-managed component trees, so do not mix hand-authored files into a component tree that Rulesync owns.

## Import from a plugin

Use `--output-root` to identify the plugin directory to read. Imported canonical files are written to `.rulesync/` in the current working directory:

```bash
rulesync import \
  --targets claudecode-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets antigravity-plugin \
  --features rules,mcp,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets augmentcode-plugin \
  --features rules,mcp,commands,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets zcode-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets vibe-plugin \
  --features mcp,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets devin-plugin \
  --features rules,mcp,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets kimi-code-plugin \
  --features rules,mcp,commands,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets copilotcli-plugin \
  --features mcp,commands,subagents,skills,hooks \
  --output-root ./plugins/review-tools

rulesync import \
  --targets gitlabduo-plugin \
  --features mcp,commands,skills \
  --output-root ./plugins/review-tools

rulesync import \
  --targets commandcode-plugin \
  --features mcp,skills \
  --output-root ./plugins/review-tools

rulesync import \
  --targets codexcli-plugin \
  --features mcp,skills,hooks \
  --output-root ./plugins/review-tools
```

The `convert` command does not accept packaging targets because it has no separate source and destination plugin roots. Import from the source plugin first, then generate into the destination plugin.

## Component paths

| Target               | Rules                     | MCP                | Commands                           | Subagents                              | Skills              | Hooks                                 |
| -------------------- | ------------------------- | ------------------ | ---------------------------------- | -------------------------------------- | ------------------- | ------------------------------------- |
| `claudecode-plugin`  | —                         | `.mcp.json`        | `commands/*.md`                    | `agents/*.md`                          | `skills/*/SKILL.md` | `hooks/hooks.json`                    |
| `antigravity-plugin` | `rules/*.md`              | `mcp_config.json`  | —                                  | `agents/*.md`                          | `skills/*/SKILL.md` | `hooks.json`                          |
| `augmentcode-plugin` | `rules/*.md`              | `.mcp.json`        | `commands/*.md`                    | `agents/*.md`                          | `skills/*/SKILL.md` | `hooks/hooks.json`                    |
| `zcode-plugin`       | —                         | `.mcp.json`        | `commands/*.md`                    | `agents/*.md`                          | `skills/*/SKILL.md` | `hooks/hooks.json`                    |
| `vibe-plugin`        | —                         | `mcp.json`         | —                                  | `ai.mistral.vibe/agents/*.toml`        | `skills/*/SKILL.md` | `ai.mistral.vibe/hooks.toml`          |
| `devin-plugin`       | `AGENTS.md`, `rules/*.md` | `.mcp.json`        | —                                  | `agents/*/AGENT.md`                    | `skills/*/SKILL.md` | `hooks.json`                          |
| `kimi-code-plugin`   | `SYSTEM.md`               | `kimi.plugin.json` | `commands/**/*.md`                 | `agents/*.md`                          | `skills/*/SKILL.md` | `kimi.plugin.json`                    |
| `copilotcli-plugin`  | —                         | `mcp.json`         | `com.github.copilot/commands/*.md` | `com.github.copilot/agents/*.agent.md` | `skills/*/SKILL.md` | `com.github.copilot/hooks/hooks.json` |
| `gitlabduo-plugin`   | —                         | `mcp.json`         | `commands/*.md`                    | —                                      | `skills/*/SKILL.md` | —                                     |
| `commandcode-plugin` | —                         | `mcp.json`         | —                                  | —                                      | `skills/*/SKILL.md` | —                                     |
| `codexcli-plugin`    | —                         | `mcp.json`         | —                                  | —                                      | `skills/*/SKILL.md` | `hooks/hooks.json`                    |

`claudecode-plugin` also writes [workflows](https://code.claude.com/docs/en/workflows#distribute-a-workflow-in-a-plugin) to `workflows/*.js`, copied verbatim from `.rulesync/workflows/` (see [File formats](../reference/file-formats.md#rulesyncworkflowsjs)).

Claude-specific frontmatter and hook overrides continue to use the `claudecode` sections in Rulesync source files. Antigravity plugin output uses the `antigravity-ide` conversion model and override sections because its plugin components follow the Antigravity IDE format. The one difference is the root rule: it is written to `rules/AGENTS.md` with `trigger: always_on` frontmatter, because Antigravity requires a valid `trigger` on every `.md` file in a `rules/` directory and `agy plugin validate` reports a rule without one as an error (CLI [1.4.1](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.4.1)). Import accepts `rules/AGENTS.md` with or without that frontmatter and keeps only its body.

Rulesync writes Antigravity's native plugin format: the `plugin.json` stub above has no `$schema`, MCP servers go to `mcp_config.json`, and hooks go to the native `hooks.json` (the six events of the [hooks docs](https://antigravity.google/docs/hooks)), together with the hook adapter `rulesync-antigravity-hook.mjs` and `rulesync-antigravity-hook-deny.json` that shared hooks run through, so ship all three files. A plugin hook runs from the plugin root. Antigravity also loads plugins in the [Agent Plugins 1.1.0](https://antigravity.google/docs/build-plugins#portable-hooks-hooksjson-110) format (App 2.39.0+, CLI [1.6.1](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.1)+), whose portable `hooks.json` is the only place Antigravity runs a prompt-submit hook (`UserPromptSubmit`). That format is chosen for the whole plugin by the `$schema` in `plugin.json`, and it has no matchers, no model-invocation events, no per-hook timeouts and no shell command strings, so Rulesync does not write it. A `beforeSubmitPrompt` hook is therefore skipped for `antigravity-plugin`, with a warning that names the portable format; to ship one, author the plugin's `plugin.json`, `mcp.json` and portable `hooks.json` by hand. Leave `hooks` out of the `antigravity-plugin` features, because the native and the portable file share the path `hooks.json` at the plugin root, so `generate` would overwrite the hand-written portable file; leave `mcp` out too, since a 1.1.0 plugin declares its servers in `mcp.json`, not in the native `mcp_config.json`. The Build plugins page documents `skills/<name>/SKILL.md` and the `com.google.antigravity/` overlay for Agent Plugins packages, but not whether such a plugin reads the root `rules/` and `agents/` directories Rulesync writes, so do not rely on generated rules or subagents there.

## AugmentCode plugins

[Auggie plugins](https://docs.augmentcode.com/cli/v0/plugins) use the Claude Code plugin layout plus a `rules/` directory, and Auggie reads plugin rules and skills the same way as the matching `.augment/` directories. Plugin rules are an Auggie 0.x feature: [Auggie 1.x](https://docs.augmentcode.com/cli/whats-new) (the stable CLI since [1.2.0](https://www.augmentcode.com/changelog); 0.x stays only on npm's `v0-release` tag with auto-update turned off) no longer loads `rules/` from plugins, while plugin commands, agents, skills, hooks and MCP servers still load. Rulesync still writes `rules/` for users pinned to 0.x and warns on generate that those files have no effect under 1.x; ship instructions that must reach 1.x users as a skill instead, or leave `rules` out of the plugin's features. The `augmentcode-plugin` target therefore writes each component in the `augmentcode` format — rules keep their `type` / `description` frontmatter from the `augmentcode` section of a Rulesync rule — and `.mcp.json` in the Claude-style `mcpServers` shape Auggie documents for plugins. Auggie namespaces plugin commands and subagents under the plugin, and a nested command directory adds a `:` segment to the command name. Plugin commands and subagents are read more narrowly than their `.augment/` counterparts: a plugin command keeps only its `description` and `model` (Rulesync drops `argument-hint` and any other field with a warning), and a plugin subagent is named after its file and keeps only `description`, `model` and `hidden`. Rulesync therefore drops every other subagent field from the `augmentcode` section (such as `tools`, `disabled_tools` or `color`) with a warning, since Auggie would ignore it; an agent whose tools were restricted runs with the full tool set when shipped in a plugin, so keep it on the `augmentcode` target if the restriction matters. A subagent whose `name` differs from its file name is warned about, because Auggie shows the file name.

Hooks are written to `hooks/hooks.json` as a `{ "hooks": { ... } }` document in the same format as the `hooks` key of `.augment/settings.json` (PascalCase events, `command` hooks only, `timeout` in milliseconds), and the `augmentcode` override section of `.rulesync/hooks.json` applies to it. Rulesync owns the whole file, so it is overwritten on generate rather than merged. Because hook scripts ship inside the plugin, a relative hook command such as `./hooks/format.sh` is written as `"$AUGMENT_PLUGIN_ROOT"/hooks/format.sh` (Auggie sets that variable for plugin hooks and runs such a command through `bash -c`), and the exec form (a hook with `args`) uses the braced `${AUGMENT_PLUGIN_ROOT}/hooks/format.sh` placeholder that Auggie substitutes itself. Later `./` words that name a script the command runs are anchored the same way, while other arguments and bare commands such as `npx prettier --write ./src` are left as written. On Windows, Auggie runs the quoted form through `cmd.exe`, which does not expand `$AUGMENT_PLUGIN_ROOT`, so give a hook `args` (the exec form) when the plugin must run there. Import converts both forms back to the relative command. Auggie's `${AUGGIE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_ROOT}` aliases are passed through verbatim on import.

MCP server paths are anchored to the plugin as well. Auggie starts a plugin's stdio server in the workspace root unless the server sets `cwd`, and replaces the braced `${AUGMENT_PLUGIN_ROOT}`, `${AUGGIE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_ROOT}` placeholders in a plugin `.mcp.json` server's `command`, `args`, `env` values and `cwd` with the plugin's directory. Auggie's plugin documentation lists the placeholders for hook commands only; this was read from the plugin `.mcp.json` loader shipped in `@augmentcode/auggie` 1.2.3 and 1.3.0-prerelease. A relative stdio `command` such as `./servers/db-server` (or `servers/db-server`) is therefore written as `${AUGMENT_PLUGIN_ROOT}/servers/db-server`, and so is every `./` file the server's runner loads (`node ./dist/server.js` → `node ${AUGMENT_PLUGIN_ROOT}/dist/server.js`), at the positions described for [Claude Code plugins](#claude-code-plugin-constraints). A `./` path at one of those positions that was meant as a file in the consumer's repository is anchored too, so write it as `${workspaceFolder}/…`, which Auggie expands to the workspace root. Left as written are other arguments, bare executables (`npx`, `node`), absolute and `~` paths, a path whose `..` segments lead out of the plugin (`../x`, `./../x`, `servers/../../x`), values that already start with a variable such as `${workspaceFolder}/…`, and `env`, `cwd`, `url` and `headers`. Generate warns about a `command` or runner-executed file that leads out of the plugin, as for Claude Code plugins, unless the server sets its own `cwd`. A `command` that Auggie 1.3.0+ would not start as one executable (a command line such as `node ./server.js`, which Rulesync already warns about) is left as written too; put the program in `command` and the script in `args` to have it anchored. On Auggie 1.2.x, which starts a stdio server through `/bin/sh -c` (`cmd.exe /c` on Windows) by default, the substituted plugin root reaches the shell unquoted, so a plugin root or path that holds a space does not start unless the server sets `"useShellInterpolation": false`. Import turns the three braced spellings back into `./` in `command` and in the argument positions generate anchors, and only where generate would write the placeholder again: a command line such as `${AUGMENT_PLUGIN_ROOT}/bin/server --port 3000` and a value whose `..` segments lead out of the plugin root keep their spelling. Import warns, naming the server only, about each server whose `command`, arguments, `cwd` or `env` values still hold a braced plugin-root spelling anywhere, since the other targets generated from the imported source receive it unexpanded. The unbraced `$AUGMENT_PLUGIN_ROOT/`, which Auggie does not replace in MCP config, is passed through.

Since Auggie also accepts `.claude-plugin/` bundles, a `claudecode-plugin` bundle installs in Auggie too, but `claudecode-plugin` does not write `rules/` and its components carry Claude Code frontmatter; use `augmentcode-plugin` when the bundle targets Auggie.

## ZCode plugins

[ZCode plugins](https://zcode.z.ai/en/docs/plugin) use the Claude Code plugin layout without a `rules/` directory, and ZCode parses plugin commands and skills the same way as `.zcode/commands/` and `.zcode/skills/`. The `zcode-plugin` target therefore writes every component in the `zcode` format and reads the `zcode` sections and hook overrides of Rulesync source files. Plugin components differ from their `.zcode/` counterparts in three ways:

- **Subagents keep `permissionMode`.** ZCode reads plugin agents like user agents in `~/.zcode/agents/`, so the `permissionMode` that the project-scope `zcode` target drops is written.
- **MCP servers live in `.mcp.json` under `mcpServers`.** Servers keep ZCode's native shape (stdio `command` / `args` / `env`, remote `type` `http` or `sse` with `url` / `headers`), and a disabled server is written as `enabled: false`, the plugin loader's spelling, rather than the `enable: false` of `.zcode/config.json`. A server's `isolation` is dropped with a warning, because ZCode reads it from a plugin's `.mcp.json` only for servers from its built-in marketplace. Import also accepts a bare server map without the `mcpServers` wrapper.
- **Hooks live in `hooks/hooks.json` with the event map directly under `hooks`**, without the `enabled` / `events` wrapper of `.zcode/config.json`. Hooks run with the consumer's project as the working directory, so a relative command such as `./scripts/setup.sh` is written as `"$ZCODE_PLUGIN_ROOT"/scripts/setup.sh`; ZCode exports `ZCODE_PLUGIN_ROOT` to plugin hooks. Import converts the anchored form back to the relative command, and skips ZCode `process` hooks with a warning, as the `zcode` target does.

Shell steps in plugin commands (`` !`cmd` `` and ` ```! ` blocks) follow the same rule as in `.zcode/commands/`: since ZCode 3.17.2 the model runs them with the Bash tool after a permission prompt instead of ZCode running them before sending the prompt. Before handing a step over, ZCode fills in the plugin variables (`${CLAUDE_PLUGIN_ROOT}` / `${ZCODE_PLUGIN_ROOT}`, the `*_PLUGIN_DATA` paths, `ZCODE_PLUGIN_ID` and `ZCODE_PLUGIN_NAME`) with literal values. A step that uses `${CLAUDE_SKILL_DIR}` / `${ZCODE_SKILL_DIR}` is not run. Rulesync writes the command body unchanged.

Since ZCode 3.19.0, a project can load a generated bundle without installing it: list its directory under `plugins.dirs` in the project's `.zcode/config.json`, e.g. `"plugins": { "dirs": ["./plugins/zcode-review-tools"] }`. Relative paths resolve against the project root. Each user must trust a plugin loaded this way for the workspace, and changing the plugin's declaration asks for trust again. Before 3.19.0, `plugins.dirs` was read only from the user config. Rulesync does not write `plugins.dirs`, but the `zcode` target keeps an existing `plugins` key when it rewrites `.zcode/config.json`.

ZCode namespaces plugin agents and MCP servers under the plugin name. Since ZCode also accepts `.claude-plugin/` bundles, a `claudecode-plugin` bundle installs in ZCode too, but its components carry Claude Code frontmatter and its hook commands use `$CLAUDE_PLUGIN_ROOT`; use `zcode-plugin` when the bundle targets ZCode.

## Vibe Code plugins

[Vibe Code (mistral-vibe)](https://github.com/mistralai/mistral-vibe) installs [Agent Plugins 1.0](https://agent-plugins.org) packages under `.vibe/plugins/` (project) and `~/.vibe/plugins/` (user). Vibe discovers a package only when its root `plugin.json` carries the exact Agent Plugins `$schema` and a lowercase `name`, and it loads the Vibe-specific subagents and hooks only when the manifest also declares the `ai.mistral.vibe` extension. A minimal manifest for a bundle generated with every `vibe-plugin` feature is:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "review-tools",
  "extensions": { "ai.mistral.vibe": { "schemaVersion": 1 } }
}
```

The `vibe-plugin` target reads the `vibe` sections and hook overrides of Rulesync source files. Plugin components differ from their `.vibe/` counterparts as follows:

- **Skills** keep the `.vibe/skills/` format in `skills/<name>/SKILL.md`. Vibe namespaces them as `<plugin>:<name>`, so a skill may reuse the name of a Vibe built-in skill.
- **MCP servers live in `mcp.json`** in the Agent Plugins shape: a `$schema` plus `mcpServers`, each server tagged with `type` `stdio` (`command` / `args` / `env` / `cwd`) or `streamable-http` (`url` / `headers`). Vibe rejects any other key, so unsupported fields are dropped with a warning. Vibe never starts SSE or WebSocket servers from a plugin and has no per-server disable flag, so such servers and disabled servers are skipped with a warning. Vibe also accepts only a bare executable or a `./`-relative path as a stdio `command`, a `cwd` starting with `./`, `${PLUGIN_ROOT}` or `${PLUGIN_DATA}`, and no `PLUGIN_ROOT` / `PLUGIN_DATA` in `env`; Rulesync warns about the first two and drops the reserved variables.
- **Subagents live in `ai.mistral.vibe/agents/<name>.toml`** as Vibe's plugin agent document: `schema_version = 1`, `agent_type = "subagent"`, a required `description` (at most 300 characters) and the prompt inline as `instructions` instead of a `.vibe/prompts/` file. Of the `vibe` section, only `display_name`, `safety`, `active_model`, `thinking` (Vibe v3.2.5+; warned about without `active_model`, which Vibe needs to apply it), `enabled_tools`, `disabled_tools` and `tools` are written; other keys are dropped with a warning because the document rejects unknown keys. A missing description falls back to the subagent name, and file names must be lowercase kebab-case.
- **Hooks live in `ai.mistral.vibe/hooks.toml`** in the same format as `.vibe/hooks.toml`. Vibe runs plugin hooks in the plugin root and exports `PLUGIN_ROOT` and `PLUGIN_DATA` to them, so a relative command such as `./scripts/audit.sh` is written as is. **Plugin hooks run on Vibe v2.x and on v3.0.4 or later; Vibe v3.0.0 through v3.0.3 do not run them.**

Rules have no plugin location: Vibe's `ai.mistral.vibe/knowledge/<name>/KNOWLEDGE.md` entries are loaded on demand rather than always applied, so `vibe-plugin` does not write them. Vibe also adapts `.claude-plugin/plugin.json` bundles that have no native `plugin.json`, so a `claudecode-plugin` bundle installs in Vibe too, but Vibe then reads only its skills, commands (as skills) and MCP servers. It ignores the bundle's subagents and does not run its hooks: before v3.0.4 they are silently ignored, and from v3.0.4 Vibe reports them as not supported yet. Use `vibe-plugin` when the bundle targets Vibe, and in particular for hooks.

## Devin plugins

[Devin plugins](https://docs.devin.ai/cli/extensibility/plugins/overview) bundle the same components as the `.devin/` directory, and Devin reads each of them in the same format. The `devin-plugin` target therefore writes every component in the `devin` format and reads the `devin` sections and hook overrides of Rulesync source files. The bundle layout follows Devin's plugin documentation and Cognition's [plugin template](https://github.com/CognitionAI/plugin-template):

- **Rules**: the root rule becomes the always-on `AGENTS.md` at the plugin root, and other rules go to `rules/<name>.md` with the same `trigger` frontmatter as `.devin/rules/`. Rules with `localRoot: true` are personal and are not packaged.
- **MCP servers** live in `.mcp.json` under `mcpServers`, in the same server shape as `.devin/mcp_config.json`. Rulesync owns the whole file, so it is overwritten on generate rather than merged. Two OAuth fields differ, following the [plugin MCP reference](https://docs.devin.ai/product-guides/plugin-mcp-setups): the client secret is always left out with a warning, because Devin rejects a plugin server that carries one (enter it in the server's settings in Devin after installing), and `oauthScopes` is written only next to `oauthClientId`. An authored `type` is kept, and an SSE server also gets `transport: "sse"`. Use one output root per target: the `claudecode-plugin`, `augmentcode-plugin` and `zcode-plugin` targets write the same `.mcp.json`, but in a different shape for servers with `oauth`, SSE or WebSocket. In a shared root the last target wins, `--check` keeps reporting a difference, and generate warns about it.
- **Subagents** are written as `agents/<name>/AGENT.md`, the same directory-per-agent form as `.devin/agents/`. Devin also reads a flat `agents/<name>.md`; `rulesync import` reads both forms (a flat file wins over a directory of the same name, with a warning), while generation only writes the directory form.
- **Skills** keep the `.devin/skills/` format in `skills/<name>/SKILL.md`.
- **Hooks** live in `hooks.json` at the plugin root as the same bare event map as `.devin/hooks.v1.json` (no `hooks` wrapper key). Because hook scripts ship inside the plugin, a relative hook command such as `./scripts/check.sh` is written as `"${DEVIN_PLUGIN_ROOT:?}"/scripts/check.sh`: Devin CLI v3000.5.20+ sets `DEVIN_PLUGIN_ROOT` for hooks contributed by a plugin and runs `command` through a POSIX shell ([changelog](https://docs.devin.ai/cli/changelog/stable)). The `:?` makes an older CLI, which leaves the variable empty, fail the hook with an error instead of running `/scripts/check.sh` from the filesystem root; set `failClosed: true` on a guard hook so that failure blocks the tool call, and require Devin CLI v3000.5.20 or later for the plugin's hooks to run at all. Later `./` words that name a script the command runs are anchored the same way, while other arguments and bare commands such as `npx prettier --write ./src` are left as written. Import converts `$DEVIN_PLUGIN_ROOT` (with or without `:?`), and the `$PLUGIN_ROOT` and `$CLAUDE_PLUGIN_ROOT` variables Devin also sets, back to the relative command. The `devin` target keeps writing commands as authored.
  Devin also loads `hooks/hooks.json` and the files named by the [`hooks` field](https://docs.devin.ai/cli/extensibility/plugins#hooks) of `.devin-plugin/plugin.json` (Devin CLI v3000.18.2+). Import reads all of them, or only the named ones when the field sets `"exclusive": true`, and takes a hook that several files repeat once. Generate writes only the root `hooks.json`: stop the plugin from loading the other files afterwards, or Devin runs their hooks twice. With `"exclusive": true`, list `hooks.json` in `paths`; otherwise Devin does not run the generated hooks, and generate warns about it.

Plugins have no commands directory, so `devin-plugin` does not support the `commands` feature. Rulesync does not write `.devin-plugin/plugin.json`, marketplace catalogs, or the repository-level plugin settings in `.devin/config.json`.

## Kimi Code plugins

[Kimi Code plugins](https://moonshotai.github.io/kimi-code/en/customization/plugins.html) are installed per user and declare their components in `kimi.plugin.json` (or `.kimi-plugin/plugin.json`). The `kimi-code-plugin` target writes each component in the `kimi-code` format and reads the `kimi-code` sections of Rulesync source files, except where noted:

- **Rules** are concatenated into `SYSTEM.md` at the plugin root, which Kimi appends to the system prompt when the manifest sets `"systemPromptPath": "./SYSTEM.md"`. Kimi has no per-file rule directory for plugins, so every non-root rule is folded into the same file, and rules with `localRoot: true` are not packaged. Kimi ignores a `systemPromptPath` file larger than 32 KiB (32,768 UTF-8 bytes) entirely, so keep packaged rules short; `rulesync generate` warns when the generated `SYSTEM.md` exceeds that limit.
- **Commands** are written as Markdown files under `commands/`, keeping subdirectories, and are invoked as `/<plugin>:<name>`. Rulesync writes the `description` and any fields of a `kimi-code-plugin` section (such as `name`) as frontmatter; Kimi substitutes `$ARGUMENTS` in the body. Declare them with `"commands": "./commands/"`.
- **Subagents** are written as `agents/<name>.md` in the same format as `.kimi-code/agents/`. Kimi discovers `agents/` automatically when the manifest omits `agents`.
- **Skills** keep the `.kimi-code/skills/` format in `skills/<name>/SKILL.md`. Kimi reads only a root `SKILL.md` unless the manifest declares `"skills": "./skills/"`.

A minimal manifest for a bundle generated with every `kimi-code-plugin` feature is:

```json
{
  "name": "review-tools",
  "systemPromptPath": "./SYSTEM.md",
  "commands": "./commands/",
  "skills": "./skills/"
}
```

Rulesync adds `mcpServers` and `hooks` to it when those features are selected.

Kimi declares plugin MCP servers and hooks only inline in the manifest, so for the `mcp` and `hooks` features Rulesync writes those two keys of it and nothing else:

- **MCP servers** go under `mcpServers`, in the same server format as `.kimi-code/mcp.json` (`enabledTools` / `disabledTools` included). Kimi ignores a stdio server whose `cwd` is not a `./` path inside the plugin root, so Rulesync warns about one.
- **Hooks** go into the `hooks` list, with the same entries as the `kimi-code` hooks in `config.toml` (`event`, `command`, `matcher`, `timeout`), read from the shared hooks and the `kimi-code.hooks` override. Kimi runs a plugin hook with the plugin root as its working directory, so commands are written as authored: a `./` path names a script shipped in the plugin. Unlike the `kimi-code` target, they are not wrapped to run from the source project.

Rulesync writes into the manifest Kimi reads: `kimi.plugin.json`, or `.kimi-plugin/plugin.json` when only that one exists, so a new root file never shadows it. Every other key (`name`, `skills`, `systemPromptPath`, ...) is kept as written, a key Rulesync has nothing for is removed, and the manifest is never deleted, including under `--delete`. When the plugin has no manifest yet and there are servers or hooks to write, Rulesync creates `kimi.plugin.json` with a `name` taken from the plugin directory, provided it is a valid Kimi plugin id (`[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(@[A-Za-z0-9_-]+)?`); otherwise it warns and leaves the required `name` for you to add. Import reads `mcpServers` and `hooks` from the same manifest.

## Copilot CLI plugins

[GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference) loads plugins in two formats: a legacy Copilot format and [Agent Plugins 1.0](https://agent-plugins.org) (Open Plugin Spec), which Copilot CLI supports since v1.0.74 and made generally available on 2026-08-12. The `copilotcli-plugin` target writes the Agent Plugins layout and reads the `copilotcli` sections and hook overrides of Rulesync source files:

- **Manifest.** Copilot CLI treats a plugin as an Agent Plugins one only when its root `plugin.json` carries a recognized Agent Plugins `$schema` (1.0.0 or 1.1.0); otherwise it loads it as a legacy plugin and ignores the `com.github.copilot/` components and the root `mcp.json`, except that a manifest declaring any other Agent Plugins version (`https://agent-plugins.org/schemas/<version>/plugin.schema.json`) is rejected outright. So when `copilotcli-plugin` is a target and its output root has no `plugin.json`, `generate` writes `{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "<plugin directory name>"}` there, whatever features are selected. The name is lower-cased with `_` turned into `-` (`My_Plugin` becomes `my-plugin`, with a warning); if the result is not a valid Agent Plugins name (1 to 64 lowercase letters, digits, `-` and `.`, starting and ending with a letter or digit, with no `--` or `..`), Rulesync warns and writes nothing. An existing `plugin.json` is never rewritten or deleted, including under `--delete`, so add `description`, `version`, `author` and other fields by hand. Rulesync warns when an existing manifest is not valid JSON, has no recognized Agent Plugins plugin `$schema`, or declares an Agent Plugins version Copilot CLI does not support, and when two output roots name the same plugin. Import does not read the manifest.
- **Skills** keep the `.github/skills/` format in `skills/<name>/SKILL.md`, the fixed Agent Plugins location.
- **MCP servers** live in `mcp.json` in the Agent Plugins shape: a `$schema` plus `mcpServers`, each server tagged with `type` `stdio` (`command` / `args` / `env` / `cwd`), `streamable-http` or `sse` (`url` / `headers`). The format is closed, so other fields are dropped with a warning, and it has no per-server disable flag or tool filter, so disabled servers are skipped with a warning and `enabledTools` / `disabledTools` are not written. Copilot CLI provides `PLUGIN_ROOT` and `PLUGIN_DATA` to stdio servers and expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` in `args`, `env` values and `cwd`; `env` may not define those two variables, so Rulesync drops them with a warning, and it warns about a `command` that is neither a bare executable nor a `./` path, or a `cwd` that does not start with `./`, `${PLUGIN_ROOT}` or `${PLUGIN_DATA}`. The `$schema` version follows the one in `plugin.json`, because Copilot CLI disables MCP for a plugin whose two files name different versions.
- **Subagents** are written as `com.github.copilot/agents/<name>.agent.md` in the same format as `.github/agents/`. Inside a plugin agent's `mcp-servers`, `${PLUGIN_ROOT}` expands to the plugin root.
- **Commands** are written as Markdown files in `com.github.copilot/commands/`, with the `description` and any fields of the `copilotcli` section of a Rulesync command as frontmatter. A plugin is the only place Copilot CLI documents for loading commands besides `.claude/commands/`, so the plain `copilotcli` target has no commands.
- **Hooks** are written to `com.github.copilot/hooks/hooks.json` in the same `{ "version": 1, "hooks": { ... } }` format as the `copilotcli` target's `.github/hooks/copilotcli-hooks.json`, from the shared hooks and the `copilotcli` override. Commands are written as authored: Copilot CLI gives plugin hooks the plugin directory in `PLUGIN_ROOT`, `COPILOT_PLUGIN_ROOT` and `CLAUDE_PLUGIN_ROOT`, so reference a script shipped in the plugin as `"$COPILOT_PLUGIN_ROOT"/scripts/audit.sh`. The `copilotcli.disableAllHooks` switch belongs to a Copilot CLI settings file, not a plugin, so it is left out of the bundle with a single warning per run (the `copilotcli` target, when also enabled, still writes it to its settings file), and import does not read it from a settings file.

Copilot CLI lists a `com.github.copilot/rules/` directory but does not document the format of plugin rules, so `copilotcli-plugin` does not write rules yet. Rulesync also does not write `enabledPlugins` into `~/.copilot/settings.json` or `.github/copilot/settings.json`, nor a `marketplace.json`: install the bundle with `copilot plugin install ./plugins/review-tools`, or list it in a marketplace by hand. Vibe Code uses the same `plugin.json`, `mcp.json` and `skills/` layout, but `vibe-plugin` and `copilotcli-plugin` write `mcp.json` differently (Vibe does not start SSE servers), so give the two targets separate output roots.

## GitLab Duo CLI plugins

The [GitLab Duo CLI](https://docs.gitlab.com/user/gitlab_duo_cli/customize/#plugins) (an Experiment upstream; plugins were introduced in Duo CLI 9.10.0, and the Agent Plugins `mcp.json` this target writes needs Duo CLI 9.15.0 or later) installs plugins from marketplaces. A [plugin](https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin) bundles skills, custom slash commands and MCP servers directly under its root, and the `gitlabduo-plugin` target writes those three components:

- **Manifest.** `plugin.json` is optional (when present, `name` is its only required field), so Rulesync neither creates nor reads it. Duo also reads `.claude-plugin/plugin.json`.
- **Skills** are written to `skills/<name>/SKILL.md` in the same Agent Skills format as the `gitlabduo` target's `.agents/skills/`.
- **Commands** are written as Markdown files in `commands/`, named after the command, with the same `description`-only frontmatter as the `gitlabduo` target's `.agents/commands/`. Duo scans the directory flat, so nested Rulesync commands are flattened onto their file name.
- **MCP servers** live in `mcp.json` in the [Agent Plugins](https://agent-plugins.org/specification#72-mcp-servers) shape: the Agent Plugins `$schema` (Duo rejects the file without it) plus `mcpServers`, each server tagged with `type` `stdio` (`command` / `args` / `env` / `cwd`), `streamable-http` or `sse` (`url` / `headers`). The format is closed, so other fields (such as `approvedTools` or `timeoutMs`, which the `gitlabduo` target writes to `.gitlab/duo/mcp.json`) are dropped with a warning, and disabled servers are skipped with a warning. Duo expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` for stdio servers and sets both variables itself, so Rulesync drops them from `env` with a warning. Rulesync neither writes nor imports the legacy `.mcp.json`, which Duo ignores when `mcp.json` exists, so move the servers of an existing `.mcp.json` into `.rulesync/mcp.json` and delete it before generating.

Duo plugins have no subagents, hooks or rules, so the target writes none. Rulesync does not write a `marketplace.json` or the `plugins.json` scope files: list the plugin in a marketplace by hand, then install it with `duo plugin install <plugin>@<marketplace>`. Duo also reads `.claude-plugin/plugin.json`, but other packaging targets write `commands/`, `skills/` or `mcp.json` in different shapes (`claudecode-plugin`, `augmentcode-plugin`, `zcode-plugin`, `kimi-code-plugin`, `vibe-plugin`, `copilotcli-plugin`), so give `gitlabduo-plugin` an output root of its own, including when the directory is also a Claude Code plugin.

## Command Code plugins

[Command Code](https://commandcode.ai/docs/plugins) loads [Agent Plugins 1.0](https://agent-plugins.org) bundles since 1.95.0. A plugin holds a root `plugin.json`, skills and MCP servers; Command Code documents no plugin commands, subagents, hooks or rules, so the `commandcode-plugin` target writes only skills and MCP servers, and reads the `commandcode` sections of Rulesync source files:

- **Manifest.** Command Code requires a root `plugin.json` with `$schema` set to `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json` and a `name`, and refuses a Claude Code `.claude-plugin/plugin.json` layout. So when `commandcode-plugin` is a target and its output root has no `plugin.json`, `generate` writes `{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "<plugin directory name>"}` there, whatever features are selected, deriving and validating the name as for [Copilot CLI](#copilot-cli-plugins) (1 to 64 lowercase letters, digits, `-` and `.`). An existing `plugin.json` is never rewritten or deleted, including under `--delete`, so add `version`, `description`, `homepage`, `repository`, `license`, `keywords` and `author` by hand. Rulesync warns when an existing manifest is not valid JSON, has no recognized Agent Plugins plugin `$schema`, or declares an Agent Plugins version other than 1.0.0, and when two output roots name the same plugin. Import does not read the manifest.
- **Skills** keep the `.commandcode/skills/` format in `skills/<name>/SKILL.md`; Command Code reads one skill per immediate child directory of `skills/`.
- **MCP servers** live in `mcp.json` in the Agent Plugins shape: the 1.0.0 `$schema` (which must match the version in `plugin.json`) plus `mcpServers`, each server tagged with `type` `stdio` (`command` / `args` / `env` / `cwd`), `streamable-http` or `sse` (`url` / `headers`). The format is closed, so other fields are dropped with a warning, and disabled servers are skipped with a warning. Command Code starts stdio servers in the plugin root, sets `PLUGIN_ROOT` and `PLUGIN_DATA` for them, and expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` only in `args`, `env` values and `cwd`. A stdio `command` must be a bare program name or a `./` path inside the plugin, so Rulesync rewrites a `${PLUGIN_ROOT}/bin/server` command to `./bin/server` (one way: import keeps `./bin/server`, which means the same thing), warns about any other path, including a `${PLUGIN_ROOT}/` command that is empty after the prefix or has a `..` segment, drops `PLUGIN_ROOT` / `PLUGIN_DATA` from `env` with a warning, and warns about a `cwd` that does not start with `./`, `${PLUGIN_ROOT}` or `${PLUGIN_DATA}`. `url` and `headers` are taken literally.

Command Code does not discover plugins in a project folder: install the bundle with `cmd plugins add ./plugins/review-tools` (it is copied to `~/.commandcode/plugins/<name>/`), place it under `~/.agents/plugins/`, or load it for one session with `--plugin-dir ./plugins/review-tools`. Rulesync does not write the `plugins` list in Command Code's `settings.json`. Vibe Code and Copilot CLI use the same `plugin.json`, `mcp.json` and `skills/` layout, but write `mcp.json` and the manifest checks differently, so give `commandcode-plugin` an output root of its own.

## Codex plugins

[Codex](https://developers.openai.com/plugins/build/plugins) loads [Agent Plugins 1.0](https://agent-plugins.org) bundles: a root `plugin.json`, `skills/`, `mcp.json` and, through the `com.openai` extension, hooks. Codex packages no plugin commands, subagents or rules, so the `codexcli-plugin` target writes skills, MCP servers and hooks, and reads the `codexcli` sections of Rulesync source files:

- **Manifest.** Codex reads a root `plugin.json` only when its `$schema` is `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`; without it, Codex ignores the file and falls back to a `.codex-plugin/plugin.json`, which does not read `mcp.json`. So when `codexcli-plugin` is a target and its output root has no `plugin.json`, `generate` writes `{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "<plugin directory name>"}` there, whatever features are selected, deriving and validating the name as for [Copilot CLI](#copilot-cli-plugins). Codex runs the hooks of a root manifest only from the paths its `extensions["com.openai"].hooks` declares (a `.codex-plugin/plugin.json` overlay does not count), so when the run generates `hooks/hooks.json` for that output root (also under `--dry-run` and `--check`; a run without the `hooks` feature looks at the file on disk instead), the new manifest also gets `"extensions": {"com.openai": {"hooks": "./hooks/hooks.json"}}`. An existing `plugin.json` is never rewritten or deleted, including under `--delete`, so add `version`, `description`, `author`, `homepage`, `keywords` and the rest of the `com.openai` block (`interface`, `apps`, `onboardingSkill`) by hand. Rulesync warns when an existing manifest is not valid JSON, has no recognized Agent Plugins plugin `$schema`, or declares an Agent Plugins version other than 1.0.0, and when two output roots name the same plugin. It also warns when the plugin has a generated `hooks/hooks.json` but `extensions["com.openai"].hooks` is not `"./hooks/hooks.json"` or an array holding it (Codex resolves only `./` paths, and an inline hooks object or another path does not load the file), and when the manifest declares `"./hooks/hooks.json"` but no hooks file is generated, for example after `--delete` removed it. If a `hooks/hooks.json` from an earlier run (or written by hand) is still in the plugin then, the warning says instead that Codex keeps running the hooks in it; regenerate hooks, or delete both the file and the declaration if the plugin should have no hooks. Under `--dry-run` or `--check` with `--delete`, it says instead that `--delete` removes that file unless another target writes the same path or the hooks source fails to load, since the applied run then removes it before the manifest is checked. Import does not read the manifest.
- **Skills** keep the `.agents/skills/` format in `skills/<name>/SKILL.md`, including the `agents/openai.yaml` sidecar built from the `codexcli` section. Codex namespaces them with the plugin name.
- **MCP servers** live in `mcp.json` in the Agent Plugins shape: the 1.0.0 `$schema` (the only one Codex accepts) plus `mcpServers`, each server tagged with `type` `stdio` (`command` / `args` / `env` / `cwd`) or `streamable-http` (`url` / `headers`). Codex refuses the legacy `sse` transport, so SSE servers are skipped with a warning, as are disabled servers; other fields are dropped with a warning because the format is closed. Codex starts stdio servers in the plugin root, sets `PLUGIN_ROOT` and `PLUGIN_DATA` for them, and expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` only in `args`, `env` values and `cwd`. A stdio `command` must be a bare program name or a `./` path inside the plugin, so Rulesync rewrites a `${PLUGIN_ROOT}/bin/server` command to `./bin/server` (one way, as for [Command Code](#command-code-plugins)), warns about any other path, and drops `PLUGIN_ROOT` / `PLUGIN_DATA` from `env` with a warning, in any letter case (environment variable names are case-insensitive on Windows). Codex also refuses a remote server whose `url` is not an absolute HTTP or HTTPS URL, carries user information or a fragment, or uses plain `http://` for a host other than `localhost`, `127.0.0.0/8` or `::1`, so such servers are skipped with a warning. A URL written as `user:password@host` whose password holds an unencoded `/`, `\` or `?` (`https://user:12?x@host/mcp`) is a valid URL for another host (`user`, port `12`), so Rulesync still writes it but warns, without printing it, and suggests percent-encoding (`%2F`, `%5C`, `%3F`). The fullwidth `＠` (U+FF20) and small `﹫` (U+FE6B) an input method can leave are reported the same way, with the advice to type an ASCII `@` where user information was meant. An ordinary URL with an `@` in the path or query (`/users/@me`, `?email=a@b.c`) is not reported when its host is a dotted name, `localhost` or an IP address, or has no port; a host without a dot that has a port and a later `@` (`https://my-service:8443/users/@me`) cannot be told from the mistyped form and is reported too, and percent-encoding that at sign (`%40` for `@`, `%EF%BC%A0` for `＠`, `%EF%B9%AB` for `﹫`) silences the warning when the host is the one meant. Codex also sets the client-owned headers itself (`Authorization`, `Content-Type`, `User-Agent`, `Accept`, `Host`, the `Mcp-*` session headers and the other hop-by-hop headers) and strips them from a plugin server, so Rulesync drops them from `headers` with a warning. Codex refuses the whole server over a header whose name is not a valid HTTP header name (a non-empty run of letters, digits and ``!#$%&'*+-.^_`|~``), whose value holds a control character other than tab, or whose name repeats another one in a different letter case ([`agent_plugin_config.rs` at rust-v0.177.4](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/codex-mcp/src/agent_plugin_config.rs)), so Rulesync drops such a header with a warning instead, keeping the first of a case-insensitive pair as authored. Per-server tool filters and approval modes live in the user's `config.toml` under `plugins.<plugin>.mcp_servers.<server>`, so `enabledTools` / `disabledTools` are not written.
- **Hooks** live in `hooks/hooks.json` in the same `{ "hooks": { ... } }` format as `.codex/hooks.json` (PascalCase events, `command` and `mcp_tool` handlers), with the `codexcli` override section of `.rulesync/hooks.json` applied. Codex sets `PLUGIN_ROOT` and `PLUGIN_DATA` for plugin hooks, so reference a bundled script as `${PLUGIN_ROOT}/hooks/start.py`; commands are written as authored. Nothing is written to `.codex/config.toml`. Codex documents plugin hooks for plugins installed manually in the desktop app, and asks the user to review and trust each hook before running it.

Codex installs plugins from a marketplace: add a local one with `codex plugin marketplace add <marketplace root>`, or list the plugin in `.agents/plugins/marketplace.json` (repository) or `~/.agents/plugins/marketplace.json` (personal) with a `./` `source.path` such as `./plugins/review-tools`. Rulesync does not write marketplace catalogs or the `[plugins."<plugin>@<marketplace>"]` tables of `config.toml`. Vibe Code, Copilot CLI and Command Code use the same `plugin.json`, `mcp.json` and `skills/` layout, but write `mcp.json` and the manifest differently, so give `codexcli-plugin` an output root of its own.

## Claude Code plugin constraints

Claude Code applies rules to plugin-shipped components that do not apply to the same components installed directly in a project, so `claudecode-plugin` output differs from `claudecode` output in three ways:

- **Hook commands resolve against the plugin, not the consumer's project.** A relative hook command such as `./scripts/fmt.sh` is written as `"$CLAUDE_PLUGIN_ROOT"/scripts/fmt.sh` (the exec form uses the braced `${CLAUDE_PLUGIN_ROOT}/…` placeholder). `$CLAUDE_PROJECT_DIR`, used for the `claudecode` target, would point into each consumer's own repository, where the bundled script does not exist. Later `./` words that name a file the command runs, such as the script in `node ./scripts/check.js` or `uv run ./scripts/check.py`, or the next command in `./a.sh && ./b.sh`, are anchored to the plugin root the same way. Other arguments are left as written, so `npx prettier --write ./src` still formats the consumer's `src` (see the hook `command` key in [File formats](../reference/file-formats.md#rulesynchooksjsonc) for the exact positions). Import recognizes both forms wherever the variable starts a path and converts them back to the relative command, with a warning for a variable in a position generate does not anchor. To point at something in the consumer's project instead, use `$CLAUDE_PROJECT_DIR` explicitly, such as `$CLAUDE_PROJECT_DIR/scripts/hook.sh`; commands that already start with a variable, quoted or not, are passed through untouched.
- **MCP server paths resolve against the plugin, not the consumer's project.** Claude Code loads a plugin's `.mcp.json` with the consumer's project as the working directory, so a relative stdio `command` such as `./servers/db-server` (or `servers/db-server`) is written as `${CLAUDE_PLUGIN_ROOT}/servers/db-server`, and so is every `./` file the server's runner loads, read with the same rules as plugin hook commands: the script of a script runner such as `node`, `python3`, `bun`, `tsx` or `sh` (`node ./dist/server.js` → `node ${CLAUDE_PLUGIN_ROOT}/dist/server.js`), the script after `uv run` / `deno run` / `bun run` or a package runner (`npx tsx ./server.ts`), and the value of an option that loads a file (`node -r ./register.js`). Options and their values are skipped, and nothing after an inline-code option (`node -e`, `python3 -m`, `sh -c`, `bash -s`) is anchored. Other arguments are data the server reads relative to the consumer's project and are left as written, so `npx @modelcontextprotocol/server-filesystem ./docs` still serves the consumer's `docs`; write `${CLAUDE_PLUGIN_ROOT}/…` yourself for any other file shipped with the plugin. Bare executables (`npx`, `node`, `uvx`), absolute, `~` and `%VAR%` paths, a path whose `..` segments lead out of the plugin (`../x`, `./../x`, `servers/../../x`) and values that already start with a variable are left as written, as are `env` values and the remote transports' `url` and `headers`, where a path cannot be told apart from an opaque string. A `command`, or a file the runner executes, whose `..` segments lead out of the plugin resolves against the consumer's working directory, so generate warns about it (naming the server only). Import turns `${CLAUDE_PLUGIN_ROOT}/` back into `./` in `command` and in the argument positions generate anchors, so a hand-written `${CLAUDE_PLUGIN_ROOT}/…` data argument keeps its meaning, and normalizes the shell-variable spellings `"$CLAUDE_PLUGIN_ROOT"/` and `$CLAUDE_PLUGIN_ROOT/` (copied from hook commands, but not substituted by Claude Code in MCP config) the same way; a value whose `..` segments lead out of the plugin root keeps its spelling. Import warns, naming the server only, about every server whose `command`, arguments, `cwd` or `env` values still hold a plugin-root spelling anywhere (such a path, a hand-written data argument or option value such as `--config=${CLAUDE_PLUGIN_ROOT}/x`, or a `cwd` or `env` value, which import leaves as written), because only the plugin target substitutes it: another target generated from the imported source, such as the root `.mcp.json` of `claudecode`, receives it unexpanded.
- **An MCP server's `command` is a string.** Claude Code's plugin loader drops a server whose `command` is a list (`claude plugin validate` reports `expected string, received array`), so an array `command` is written as a string `command` plus `args`, as for the project `.mcp.json` of the `claudecode` target, before the paths above are anchored. A list that cannot be split (it is empty, starts with an empty string, contains a value that is not a string, or stands beside an `args` that is not a list) is written as authored, with a warning.
- **`hooks`, `mcpServers`, and `permissionMode` are dropped from subagent frontmatter.** Claude Code does not support them for plugin-shipped agents, so Rulesync omits them with a warning rather than writing frontmatter that is silently discarded. `initialPrompt` is also dropped with a warning, because Claude Code ignores it for plugin subagents. `isolation` is likewise dropped unless it is `worktree`, the only value plugin agents accept. Importing from a plugin cannot recover fields that were never written, so keep the canonical `.rulesync/subagents/*.md` files as the source of truth.

Independently of packaging, Rulesync warns when a Claude Code subagent name contains `:`, which Claude Code reserves for plugin namespacing (`<plugin>:<agent>`) and rejects in agent Markdown files.

See the [Claude Code plugins reference](https://code.claude.com/docs/en/plugins-reference) for the upstream rules.

## Installing a `claudecode-plugin` bundle in JetBrains Junie

[Junie CLI Extensions](https://junie.jetbrains.com/docs/junie-cli-extensions.html) — Junie's bundle system for skills, MCP servers, subagents, slash commands, and guidelines — accept two marketplace manifest formats: the native `.junie-extension/marketplace.json` and Claude Code's `.claude-plugin/marketplace.json`. A plugin generated with the `claudecode-plugin` target and published in a Claude-compatible plugin marketplace is therefore installable in Junie via `/extensions`, without a Junie-specific rulesync target.

As with Claude Code, rulesync manages only the component files (`commands/`, `agents/`, `skills/`, `workflows/`, `.mcp.json`, `hooks/hooks.json`); the `.claude-plugin/plugin.json` and marketplace catalog remain hand-authored. Junie's [hooks documentation](https://junie.jetbrains.com/docs/junie-cli-hooks.html) ("Packaging hooks in an extension") confirms that an extension's `hooks/hooks.json` in the Claude plugin layout is loaded (same schema as the `hooks` object in Junie's `config.json`, with `${CLAUDE_PLUGIN_ROOT}` and `${JUNIE_EXTENSION_ROOT}` both expanding to the installed extension directory) and merged after config-file hooks. Only Junie's own events apply there — `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `StopFailure`, `PermissionRequest`, and `SessionEnd` — so Claude Code-only events in the bundle take no effect in Junie. For the other components Junie's documentation confirms the manifest-format compatibility but does not enumerate a directory-level mapping, so verify the ones you care about after installing.
