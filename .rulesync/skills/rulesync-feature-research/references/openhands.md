# OpenHands Map

## Official Docs

| Feature       | Official docs                                                    | Upstream surface                                                                                                     |
| ------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| index         | `https://docs.openhands.dev/overview/skills`                     | Skills overview (AGENTS.md, `.agents/skills/`, legacy `.openhands/skills/`)                                          |
| `rules`       | `https://docs.openhands.dev/overview/skills/path`                | Path-triggered rules: legacy skill `.md` files with `paths:` frontmatter; `AGENTS.md` as always-on context           |
| `ignore`      | No dedicated upstream ignore surface in map                      | No Rulesync-supported OpenHands ignore target in map                                                                 |
| `mcp`         | `https://docs.openhands.dev/openhands/usage/cli/mcp-servers`     | `~/.openhands/mcp.json` `mcpServers` (user scope only)                                                               |
| `commands`    | No dedicated upstream commands surface in map                    | Keyword/task-triggered skills cover slash-style invocation                                                           |
| `subagents`   | `https://docs.openhands.dev/sdk/guides/agent-file-based`         | `.agents/agents/`, `.openhands/agents/`, `~/.agents/agents/`, `~/.openhands/agents/` Markdown + YAML frontmatter     |
| `skills`      | `https://docs.openhands.dev/overview/skills`                     | `.agents/skills/<name>/SKILL.md` (written by the `agentsskills` target)                                              |
| `hooks`       | `https://docs.openhands.dev/openhands/usage/customization/hooks` | `.openhands/hooks.json` (project) and the `~/.openhands/hooks.json` fallback the SDK reads when the project has none |
| `permissions` | No dedicated upstream permissions surface in map                 | Per-agent `permission_mode` only (subagent frontmatter)                                                              |

Source of truth for loaders: `OpenHands/software-agent-sdk` (`openhands-sdk/openhands/sdk/skills/skill.py`, `subagent/load.py`, `subagent/schema.py`, `hooks/config.py`, `utils/path.py` for `OH_PERSISTENCE_DIR`).

## Client Anchors

Common adapter paths: `rulesync-source-map.md`.

| Surface     | Anchor                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `rules`     | Non-root only (`skipsRootRule`), `.openhands/skills/rules/<name>.md`, globs ⇄ `paths:` in `openhands-rule.ts`                |
| `subagents` | `.openhands/agents/` in both scopes, `openhands:` section passthrough and `permission_mode` check in `openhands-subagent.ts` |
| `hooks`     | Snake_case event keys, matcher translation, user-level file never deleted in global mode in `openhands-hooks.ts`             |
| `mcp`       | Global-only `~/.openhands/mcp.json`, `mcpServers` merge, never deleted in `openhands-mcp.ts`                                 |
| companions  | Root rule via `agentsmd` (`AGENTS.md`), skills via `agentsskills` (`.agents/skills/`)                                        |
