# Qwen Code Map

Qwen Code keeps everything under one `.qwen/` tree at two writable scopes — the
workspace `<repo>/.qwen/` and the user `~/.qwen/` — with a system tier above
both that only `settings.json` uses. Four dimensions (`mcp`, `hooks`,
`permissions`, `models`) share that single layered `settings.json` rather than owning a
file each, so generation merges into it instead of overwriting; check the
per-surface rows before assuming a dimension has its own file. Rules are the
exception in the other direction: `QWEN.md` sits at the repository root, not
inside `.qwen/`.

Every row below was re-verified against the `v0.23.0` docs and source, so no row
in the Official Docs table carries a sentinel phrase: `commands`, `subagents`
and `hooks` each have a documented upstream surface and a shipped Rulesync
adapter, and `checks` has had a project-scope adapter since #2668.

## Official Docs

| Feature       | Official docs                                                                               | Upstream surface                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| index         | `https://qwenlm.github.io/qwen-code-docs/en/`                                               | Qwen Code documentation index                                                                                                                                                                                                                                              |
| settings      | `https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/`                  | The exhaustive `settings.json` key table — the primary source for every `tools.*` / `security.*` / `permissions.*` key, and the first page to check for a new one                                                                                                          |
| `rules`       | `https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/`                         | Context files such as `QWEN.md`, plus the personal `QWEN.local.md` overlay (v0.16.2), hierarchical instructional context. Custom output styles (`.qwen/output-styles/*.md`, `features/output-styles/`) map to `qwencode.channel: output-style` rules                       |
| `ignore`      | `https://qwenlm.github.io/qwen-code-docs/en/users/configuration/qwen-ignore/`               | `.qwenignore`, `context.fileFiltering.respectQwenIgnore`                                                                                                                                                                                                                   |
| `mcp`         | `https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/`                            | `mcpServers` inside `settings.json` at either scope. There is **no documented project-root `.mcp.json`** — re-checked at `v0.23.0` and `main`, which is the unmet deferral condition of #2525                                                                              |
| `commands`    | `https://qwenlm.github.io/qwen-code-docs/en/users/features/commands/`                       | `<project>/.qwen/commands/*.md` (higher precedence) and `~/.qwen/commands/*.md`; a nested directory becomes a `:`-namespaced command (`.qwen/commands/git/commit.md` → `/git:commit`)                                                                                      |
| `subagents`   | `https://qwenlm.github.io/qwen-code-docs/en/users/features/sub-agents/`                     | `<project>/.qwen/agents/*.md` (highest precedence) and `~/.qwen/agents/*.md`; Claude Code agent files are accepted in the same directory, including a per-agent `hooks` record. Project-only `.qwen/fork-profiles/*.md` is separate                                        |
| `skills`      | `https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/`                         | `<project>/.qwen/skills/<name>/SKILL.md` and `~/.qwen/skills/<name>/SKILL.md`. Generated skills are namespaced (`auto-skill-*`, `learned-skill-*`) and are tool-managed — never a Rulesync output                                                                          |
| `hooks`       | `https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/`                          | A `hooks` block in the layered `settings.json` at either scope; PascalCase event names, matcher-aware on the tool events                                                                                                                                                   |
| `permissions` | `https://qwenlm.github.io/qwen-code-docs/en/users/features/approval-mode/`                  | `permissions.allow` / `ask` / `deny` plus the `tools` and `security` groups of `settings.json`; approval mode and tool approval controls                                                                                                                                   |
| `models`      | `https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/model-providers.md` | `modelProviders` (provider ID → `ModelConfig[]` with `id`, `name`, `envKey`, `baseUrl`, `wireApi`, `generationConfig`), `providerProtocol` (custom provider ID → protocol), and the default `model.name` + `security.auth.selectedType` in `settings.json` at either scope |
| `checks`      | `https://qwenlm.github.io/qwen-code-docs/en/users/features/code-review/`                    | `<project>/.qwen/review-rules.md` — the native review-guidance file `/review` reads first. See below                                                                                                                                                                       |

`checks` is project scope only: `/review` reads `.qwen/review-rules.md` from the
repository (the base branch for PR reviews), and there is no user-level rules
file. The `review.*` settings are reviewer policy honored only in user/system
settings — do not wire global checks to them. The same page also documents
`.qwen/review-context.json` (a bounded JSON guidance manifest, not review
criteria, so not a checks output) and the tool-managed `.qwen/tmp/`,
`.qwen/review-cache/` and `.qwen/reviews/` by-product directories, which
Rulesync never writes but gitignores (with `.qwen/worktrees/`) through
`HAND_MAINTAINED_GITIGNORE_ENTRIES`.

## Client Anchors

Common adapter paths: `rulesync-source-map.md`.

| Surface       | Anchor                                                                                                                                                                                                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| paths         | `qwencode-paths.ts` — the `.qwen/` subdirectories, `QWEN.md` / `QWEN.local.md`, `.qwenignore` and `settings.json`                                                                                                                                                                                    |
| `rules`       | Qwen context-file conversion and target gating in `qwencode-rule.ts`                                                                                                                                                                                                                                 |
| `ignore`      | `.qwenignore` passthrough in `qwencode-ignore.ts`                                                                                                                                                                                                                                                    |
| `mcp`         | `qwencode-mcp.ts` merges the `mcpServers` block into `settings.json` at either scope, plus the server-level `mcp.allowed` / `mcp.excluded` lists from the `qwencode` block of `.rulesync/mcp.jsonc`                                                                                                  |
| `commands`    | `.qwen/commands/*.md` (project) and `~/.qwen/commands/*.md` (global) in `qwencode-command.ts`                                                                                                                                                                                                        |
| `subagents`   | `.qwen/agents/*.md` at both scopes in `qwencode-subagent.ts`                                                                                                                                                                                                                                         |
| `skills`      | `.qwen/skills/<name>/SKILL.md` at both scopes in `qwencode-skill.ts`                                                                                                                                                                                                                                 |
| `hooks`       | `qwencode-hooks.ts` merges the `hooks` block into `settings.json`; the canonical events map onto the PascalCase set in `QWENCODE_HOOK_EVENTS` (`src/types/hooks.ts`), which tracks the upstream list release by release                                                                              |
| `permissions` | `qwencode-permissions.ts` — `permissions.allow` / `ask` / `deny` mapping and tool aliases, plus the curated `QWEN_OVERRIDE_TOOLS_KEYS` / `QWEN_OVERRIDE_SECURITY_KEYS` / `QWEN_OVERRIDE_SKILLS_KEYS` / `QWEN_OVERRIDE_GENERAL_KEYS` allow-lists and the `QWEN_SCOPED_*_KEYS` scope rules beside them |
| `models`      | `qwencode-models.ts` merges `modelProviders` / `providerProtocol` by provider ID into `settings.json` at either scope, and writes `model.name` / `model.baseUrl` / `security.auth.selectedType` only when the source declares a default                                                              |
| `checks`      | `qwencode-check.ts` aggregates every check into `.qwen/review-rules.md` (project scope only) via `AggregatedToolCheck`                                                                                                                                                                               |

### Adding a `tools` / `security` / `skills` / `general` key

`QWEN_OVERRIDE_TOOLS_KEYS`, `QWEN_OVERRIDE_SECURITY_KEYS`,
`QWEN_OVERRIDE_SKILLS_KEYS` and `QWEN_OVERRIDE_GENERAL_KEYS` are **curated
allow-lists on the import path**: a key missing from them is silently dropped
from `.rulesync/permissions.jsonc` on `import`, even though `generate` spreads
the user's existing block and so preserves a hand-written one. That asymmetry is
where an unnoticed upstream addition turns into data loss on an import →
generate round trip, so re-read the settings table above when supporting a new
version. The key set is spelled out in prose in two places that no check keeps in
sync — the `qwencode` blockquote in `docs/reference/file-formats.md` and the
TSDoc on `QwencodePermissionsOverrideSchema` in `src/types/permissions.ts` —
so update both whenever the allow-lists change.

Each key also needs an entry in the matching `QWEN_SCOPED_*_KEYS` map — the type
is a total `Record`, so the compiler enforces it. Pick the rule from upstream's
own `WORKSPACE_RESTRICTED_SETTINGS` and `WORKSPACE_NON_OVERRIDING_SETTINGS` in
`packages/cli/src/config/settingsUtils.ts`, not from the prose on the docs page;
a key absent from both lists is honored in any scope (`global-machine-wide`).

The rule alone is not the whole entry. The rules say what a _scope_ does with a
key; only the key knows what it means, so write a `projectNote` / `globalNote`
whenever the rule's default sentence does not describe the actual consequence —
in **both** directions, since for several of these keys the dangerous edit is the
one that widens rather than the one that restricts. Set `grants` when the key's empty
value grants nothing, because the default reading is plain truthiness and would
otherwise announce a fail-closed `[]` as a grant — `allowedInsecureVoiceBaseUrls`
is the worked example, and `allowedHttpHookUrls`, whose empty list is Qwen Code's
allow-all, is the counter-example that needs no `grants`. Two upstream details belong in the note and are easy to
miss: `mergeStrategy` in `settingsSchema.ts` decides whether a project list is
unioned with a higher scope's or replaces it outright, and a key may treat an
explicit empty list differently from an omitted one.
