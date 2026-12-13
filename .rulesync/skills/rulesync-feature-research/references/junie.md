# JetBrains Junie Map

## Official Docs

| Feature       | Official docs                                                       | Upstream surface                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| index         | `https://junie.jetbrains.com/docs/`                                 | Junie documentation index (the former `junie-ide-plugin.html` page is gone)                                                                                                                                                                |
| `rules`       | `https://junie.jetbrains.com/docs/guidelines-and-memory.html`       | `.junie/AGENTS.md` (used exclusively when present), root `AGENTS.md` + `.junie/playbook.md` + `.junie/rules/*.md`, legacy guidelines                                                                                                       |
| `ignore`      | `https://junie.jetbrains.com/docs/`                                 | `.aiignore` restrictions (IDE integration)                                                                                                                                                                                                 |
| `mcp`         | `https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html` | `.junie/mcp/mcp.json`, `~/.junie/mcp/mcp.json`, stdio and remote MCP servers                                                                                                                                                               |
| `commands`    | `https://junie.jetbrains.com/docs/slash-commands.html`              | Custom slash commands and Junie CLI command locations                                                                                                                                                                                      |
| `subagents`   | `https://junie.jetbrains.com/docs/junie-cli-subagents.html`         | `.junie/agents` custom agents plus `.agents/` / `~/.agents/` discovery roots                                                                                                                                                               |
| `skills`      | `https://junie.jetbrains.com/docs/agent-skills.html`                | `.junie/skills` plus the shared `.agents/skills` roots (import-only), and `--skill-location` / `skill-locations` custom folders (out of scope)                                                                                             |
| `hooks`       | `https://junie.jetbrains.com/docs/junie-cli-hooks.html`             | Junie CLI hooks (global `~/.junie/config.json`; project `.junie/config.json` hooks are ignored unless passed via `--config-location`)                                                                                                      |
| `models`      | `https://junie.jetbrains.com/docs/custom-llm-models.html`           | Custom model profiles `.junie/models/*.json` / `~/.junie/models/*.json` (one model per profile, file name = profile ID) plus the default `model` (`custom:<profile-id>`) in `config.json`                                                  |
| `permissions` | `https://junie.jetbrains.com/docs/action-allowlist-junie-cli.html`  | Action Allowlist                                                                                                                                                                                                                           |
| extensions    | `https://junie.jetbrains.com/docs/junie-cli-extensions.html`        | CLI Extensions bundles (native `.junie-extension/marketplace.json` + Claude-compatible `.claude-plugin/marketplace.json`); no dedicated rulesync target — a `claudecode-plugin` bundle is installable through the Claude-compatible format |

CLI docs live under `junie.jetbrains.com/docs/*` (old `jetbrains.com/help/junie/*` URLs 301-redirect; `/docs/cli`, `/docs/changelog`, `/docs/rules`, `/docs/cli/rules`, `/docs/cli/workflows` 404).

## Client Anchors

Common adapter paths: `rulesync-source-map.md`.

| Surface     | Anchor                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `rules`     | `.junie/AGENTS.md`, fallback AGENTS.md behavior, and guideline conversion in `junie-rule.ts`             |
| `ignore`    | `.aiignore` passthrough in `junie-ignore.ts`                                                             |
| `mcp`       | `.junie/mcp/mcp.json`, global MCP root, and stdio server handling in `junie-mcp.ts`                      |
| `commands`  | `.junie/commands` command conversion and project/global paths in `junie-command.ts`                      |
| `subagents` | `.junie/agents` custom-agent conversion in `junie-subagent.ts`                                           |
| `skills`    | `.junie/skills` Agent Skills conversion in `junie-skill.ts`                                              |
| `hooks`     | Global `~/.junie/config.json` hooks conversion in `junie-hooks.ts`                                       |
| `models`    | `.junie/models/<provider>--<model>.json` profiles and the `config.json` `model` key in `junie-models.ts` |
