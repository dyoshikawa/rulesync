# Rovo Dev Map

## Official Docs

| Feature       | Official docs                                                                         | Upstream surface                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| index         | `https://support.atlassian.com/rovo/docs/use-rovo-dev-cli/`                           | Rovo Dev CLI documentation index                                                                                        |
| `rules`       | `https://support.atlassian.com/rovo/docs/use-memory-in-rovo-dev-cli/`                 | User memory `~/.rovodev/AGENTS.md`, project `AGENTS.md`, `AGENTS.local.md`, legacy migration                            |
| `ignore`      | No dedicated upstream ignore surface in map                                           | No Rulesync-supported Rovo Dev ignore target in map                                                                     |
| `mcp`         | `https://support.atlassian.com/rovo/docs/connect-to-an-mcp-server-in-rovo-dev-cli/`   | MCP server configuration in Rovo Dev CLI                                                                                |
| `commands`    | `https://support.atlassian.com/rovo/docs/save-and-reuse-a-prompt-in-rovo-dev-cli/`    | Saved prompts: `.rovodev/prompts.yml` (+ `content_file` bodies), project/user/built-in tiers                            |
| `subagents`   | `https://support.atlassian.com/rovo/docs/use-subagents-in-rovo-dev-cli/`              | `.rovodev/subagents`, `~/.rovodev/subagents`, Markdown files with YAML frontmatter                                      |
| `skills`      | `https://support.atlassian.com/rovo/docs/extend-rovo-dev-cli-with-agent-skills/`      | `.rovodev/skills`, Agent Skills directories                                                                             |
| `hooks`       | `https://support.atlassian.com/rovo/docs/rovo-dev-cli-commands/`                      | `/hooks` manages event hooks upstream; no page documents the config schema (blocked, #1986)                             |
| `permissions` | `https://support.atlassian.com/rovo/docs/use-tools-in-rovo-dev-cli/`                  | Tool controls exist upstream                                                                                            |
| Rovo CLI      | `https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta` | Rovo CLI (Beta) successor: `~/.rovodev` -> `~/.rovo` migration, `~/.rovo/mcp.json`; project folder undocumented (#4209) |

## Client Anchors

Common adapter paths: `rulesync-source-map.md`.

| Surface     | Anchor                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `rules`     | Rovo Dev AGENTS.md memory conversion and project/global roots in `rovodev-rule.ts`                       |
| `mcp`       | Global-only Rovo Dev MCP handling in `rovodev-mcp.ts`                                                    |
| `subagents` | `.rovodev/subagents`, `~/.rovodev/subagents`, and YAML frontmatter conversion in `rovodev-subagent.ts`   |
| `skills`    | `.rovodev/skills`, `.agents/skills` alternative roots, and Agent Skills conversion in `rovodev-skill.ts` |
