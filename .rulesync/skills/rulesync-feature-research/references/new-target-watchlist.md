# New-Target Watchlist

Products that are not Rulesync targets today but could become one. They are
recorded here rather than left in a research issue so a later
`research-tool-updates` run re-checks them instead of re-deriving them.

Each entry states the condition to re-check. When a condition is met, promote
the entry to a target proposal (a GitHub issue) and remove it from this file;
when the product is discontinued or the condition can no longer be met, retire
the entry the same way. An entry that is neither promoted nor retired stays,
and its row's "today" figures are refreshed to the values recorded by the
latest re-check section.

| Candidate                                            | Recorded   | Re-check condition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verdent (VS Code extension + Verdent Deck)           | 2026-09-12 | A project-scope `.verdent/` tree or a CLI with documented config appears; today only `~/.verdent/{VERDENT.md,plan_rules.md,mcp.json,subagents/*.md}` plus `AGENTS.md` (covered)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Baidu Comate / Zulu CLI (`@comate/zulu`)             | 2026-09-12 | English docs list the project-level file layout; today only `.baidu-comate/mcp.json` (IDE) is documented, and `@comate/zulu` 1.8.4 (2026-12-08) has ~1.5k downloads/week; its npm README documents only the `~/.comate-engine/` log and store paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Zencoder (IDE extension + Zenflow)                   | 2026-09-16 | An official rules-file reference page appears for `.zencoder/rules/*.md` (`description`, `alwaysApply` / `always_apply`, `globs`) together with a file-based MCP / agents layout, or a standalone CLI ships; today MCP lives in the VS Code setting `zencoder.mcpServers`, agents are dashboard-managed, project `.zencoder/settings.json` carries model `providers` only, and skills moved to `.agents/skills` (covered)                                                                                                                                                                                                                                                                                                                |
| Nanocoder (`Nano-Collective/nanocoder`)              | 2026-09-16 | Stars reach ~10k or `@nanocollective/nanocoder` downloads reach ~5k/week (2,620 stars and ~4.3k/week today, still v1.32.0 from 2026-11-04); surface is `agents.config.json` in the cwd plus `~/.config/nanocoder/agents.config.json` with documented skills / commands / subagents / hooks                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Open Interpreter (Rust Codex distribution)           | 2026-09-26 | GitHub release assets consistently exceed ~10k downloads per release or a package channel exceeds ~2k/week, or it gains a rules / commands surface beyond Codex; today `.openinterpreter/config.toml` + `hooks.json` match the Codex layout in shape, but `codexcli` output is not read (Open Interpreter uses its own `.openinterpreter/` home), and recent releases are still uneven (`rust-v0.0.71` 18,811, `rust-v0.0.70` 9,153, `rust-v0.0.65` 11,022, `rust-v0.0.64` 5,094 cumulative asset downloads; no release since 2026-12-07; 69,121 stars)                                                                                                                                                                                  |
| MiniMax Code (`MiniMax-AI/minimax-code`)             | 2026-10-13 | The official docs pin a project `.minimax/` layout for MCP / agents / commands / hooks; today they document only `AGENTS.md`, `.agents/skills` / `.claude/skills` and a root `.mcp.json` (covered), `<data-dir>/config.yaml` under `~/.minimax` (`permissionMode`), a global `~/.minimax/mcp.json` and a `.minimax-plugin/plugin.json` plugin package, with `@minimax-ai/code` 0.9.2 (2026-12-22) at ~43.3k npm downloads/week and 4,122 stars                                                                                                                                                                                                                                                                                           |
| Prime Agent (`PrimeIntellect-ai/prime-agent`)        | 2026-10-13 | Official docs for a project `.prime/agent/` layout (MCP / skills / subagents) appear; today stable v0.10.10 (2026-12-19, 23,315 stars; 165,465 asset downloads, nearly all one Linux x64 archive, and v0.10.8 at 17,295) ships but the README no longer documents the layout and `docs/` holds only MCP connector guides and internal contracts; it reads `AGENTS.md` / `CLAUDE.md`, and its skills are Python packages rather than `SKILL.md` bundles                                                                                                                                                                                                                                                                                   |
| Kiro Crew (`kirodotdev/KiroCrew`)                    | 2026-10-25 | Kiro Crew gains a project-level surface of its own, or `kiro-cli` output stops reaching it; today it runs only its own KAS engine (since v0.17.0 it no longer installs or uses `kiro-cli`) and still reads `.kiro/steering`, `.kiro/agents` and `~/.kiro/settings/mcp.json` (covered by `kiro-cli`), while `~/.kiro/skills` reaches its default agent only as an extra skill path, and its own files are global-only (`~/.kiro/crew/{config.json,hooks.json,skills/}`); 5,537 stars, v0.17.0 (2026-12-24)                                                                                                                                                                                                                                |
| JetBrains ThinkRail (`JetBrains/thinkrail`)          | 2026-10-27 | ThinkRail documents a project config surface of its own (e.g. a `.thinkrail/` tree), or stops delegating to pi; today it is an incubator IDE (v0.6.1 2026-12-23, 8,640 stars) that reads the user's pi config (`~/.pi/agent`, pi `mcp.json`) and portable Agent Skills (covered by `pi` / `agentsskills`), while its own state lives in global `~/.thinkrail` and the workspace's git-ignored `.thinkrail/context/` artifacts folder                                                                                                                                                                                                                                                                                                     |
| Databricks Genie Code                                | 2026-10-27 | A local CLI/IDE surface reads Genie Code config from a developer's repo, or Databricks documents `.assistant/` as a Git-folder convention with instructions/MCP beside skills; today skills live in the Databricks workspace filesystem (`Workspace/.assistant/skills/`, `/Users/{username}/.assistant/skills/`), and a Databricks Git folder next to project code can only be registered as an extra skill folder (skills only, workspace-side)                                                                                                                                                                                                                                                                                         |
| Kun (`KunAgent/Kun`)                                 | 2026-10-27 | Official docs pin a file-based project layout (rules / MCP / skills paths); today it is a GUI+TUI workbench (6,396 stars, v0.4.11 2026-12-19, PolyForm NC licence) whose MCP / skills / extensions are managed from the sidebar UI, and `kun-agent.com/llms.txt` lists no project file layout                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| avante.nvim (`avante-corp/avante.nvim`)              | 2026-10-31 | It stops falling back to covered files (first of `AGENTS.md` / `CLAUDE.md` / `OPENCODE.md` / `.cursorrules` / `.windsurfrules` / `.github/copilot-instructions.md`, plus `.cursor/rules/*.mdc`) or gains a file-based project MCP / skills / commands surface; today 18,225 stars, v0.5.0 (2026-10-31), last commit 2026-12-24, own files are `avante.md` (configurable `instructions_file`) and `.avante/rules/*.{mode}.avanterules` Jinja system-prompt templates, MCP via `mcphub.nvim`, everything else Lua setup                                                                                                                                                                                                                    |
| Docker Agent (`docker/docker-agent`)                 | 2026-11-03 | It reads repo-convention config (rules / skills / MCP files a project carries) instead of only stand-alone `agent.yaml` agent definitions run with `docker agent run <file>`; today 4,767 stars, v1.174.0 (2026-12-23, exposes inline skills as ACP slash commands, no repo-convention config)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| zerostack (`gi-dellav/zerostack`)                    | 2026-11-08 | Stars reach ~5k or a release passes ~5k asset downloads; today 1,808 stars, GPL-3.0, v1.8.7 (2026-12-09) at 467 asset downloads (v1.8.6 at 340). It already has a file surface: project `.zerostack/config.toml` (`mcp_servers`, permissions, hooks, merged over the global `~/.config/zerostack/config.toml`), `.zerostack/prompts/`, `.zerostack/settings.json`, and it reads `AGENTS.md` / `CLAUDE.md`                                                                                                                                                                                                                                                                                                                                |
| Octomind (`Muvon/octomind`)                          | 2026-11-08 | Stars reach ~3k or a release passes ~3k asset downloads, and the `.agents/guardrails.toml` schema settles (guards = PreToolUse deny, hooks = PostToolUse, validators = Stop); today 679 stars, Apache-2.0, 0.86.0 (2026-12-25), releases at ~50–250 asset downloads each, with `AGENTS.md`, `SKILL.md` folders and a single TOML config (models, roles, MCP, budgets)                                                                                                                                                                                                                                                                                                                                                                    |
| tau (`huggingface/tau`, Hugging Face)                | 2026-11-08 | PyPI downloads reach ~5k/week across `tau` (the package name since v0.5.0) and the old `tau-ai`, or it gains MCP / hooks / extension files a project carries; today 3,124 stars, v0.5.0 (2026-12-17), `tau-ai` ~4.6k/week (still falling from the 2026-12-17/18 rename spike, 144 on 2026-12-24) and `tau` ~145/week, and it is a Python port of Pi that reads `AGENTS.md`, `.tau/skills` + `.agents/skills` (covered by `agentsskills`) and `.tau/prompts` + `.agents/prompts`                                                                                                                                                                                                                                                          |
| Omnirush CLI (`omnirush`)                            | 2026-11-19 | The CLI documents a project config surface of its own (e.g. a `.omnirush/` tree); today it is an OpenCode distribution (npm `omnirush` 3.0.9, ~1.8k downloads/week; desktop `omnirush-ai/omnirush-gui` v4.3.1, 5,169 stars) that reads `.opencode/`, `opencode.json` and `.claude/skills` (covered), with other MCP managed in the app UI and account                                                                                                                                                                                                                                                                                                                                                                                    |
| VT Code (`vinhnx/vtcode`)                            | 2026-11-25 | Stars reach ~3k or crates.io `vtcode` passes ~5k recent (90-day) downloads; today 935 stars, Apache-2.0, 0.194.0 (2026-12-24, near-daily releases at <260 asset downloads each), 1,571 recent crate downloads. It already has a file surface: project `vtcode.toml` (`[mcp]` providers / allowlist, hooks), `.vtcode/hooks/*.sh`, `.vtcode/mcp/`, and it reads `AGENTS.md` and `.agents/skills` (covered)                                                                                                                                                                                                                                                                                                                                |
| Tianshu Harness (`Primordial-Order/Tianshu-harness`) | 2026-12-02 | npm `tianshu-harness` reaches ~2k downloads/week or stars reach ~5k, and English docs pin the project files (project MCP path, `.rivet/commands` / `.rivet/skills` format); today 1,428 stars, Apache-2.0, npm 3.37.8 (2026-12-25) at ~715/week, desktop v1.1.1 (2026-12-24) at 430 asset downloads and the older v4.1.54 at 10,189, active again on the default branch (2026-12-25); `README.en.md` lists the surface but the user guide is Chinese-only; surface is `.rivet.md` (project instructions), `.rivet/commands/*.md` (`$ARGUMENTS`), `.rivet/skills/*.md`, trust-gated project MCP and hooks, global `~/.rivet`                                                                                                              |
| Claw Code (`ultraworkers/claw-code`)                 | 2026-12-11 | Whether it is maintained as a usable product again: today its README still calls it "closer to a museum exhibit than a product pitch" and points users to Gajae-Code / LazyCodex, although it has 194,092 stars. Agent-driven releases now ship several times a day (v0.1.297 on 2026-12-25), but each gets under ~70 asset downloads, and there is no npm package. Its surface is rich and Claude-Code-shaped: `.claw/settings.json` / `.claw.json` / `~/.claw/settings.json` (`mcpServers`, `hooks.PreToolUse/PostToolUse`, permissions), `.claw/rules/*.md`, `.claw/agents/*.toml`, `.claw/skills`. It also reads the covered `CLAUDE.md` / `AGENTS.md`. Promote when it drops the archive framing or downloads reach ~2k per release |
| Huawei Cloud CodeArts Agent CLI                      | 2026-12-19 | A public install channel with measurable usage appears (npm / PyPI / GitHub releases), or it becomes usable without a paid CodeArts Agent package; today it installs only through a curl / PowerShell script, needs a paid package, and has no public repository or download figures. Its English docs (updated 2026-11-26 to 2026-12-03) document an OpenCode-shaped surface in its own folders: `.codeartsdoer/codearts_cli.json[c]` (MCP `type: local\|remote`), `.codeartsdoer/agents/*.md`, `.codeartsdoer/commands/*.md`, `.codeartsdoer/skills/`, JS/TS plugins, plus the same under `~/.codeartsdoer/`, and `AGENTS.md` (covered)                                                                                                |
| Empryo (formerly SoulForge, `proxysoul/Empryo`)      | 2026-12-19 | Stars reach ~5k or a package channel passes ~2k/week, and there is a measurable install channel for the current closed-source app; today 1,698 stars on the GitHub repository (now only the old SoulForge v2 source, under its own licence; the app is under the Empryo License 1.0), changelog 4.2.2 (2026-12-21), the old npm package `@proxysoul/soulforge` (2.20.25, 2026-07-12) at ~221/week. Surface: project `.empryo/config.json` (`mcpServers`, hooks, approvals) over `~/.empryo/config.json`, `.empryo/skills/` plus the covered `.agents/skills` / `.claude/skills`                                                                                                                                                          |
| Autohand Code CLI (`autohandai/code-cli`)            | 2026-12-19 | Stars reach ~2k or npm `autohand-cli` reaches ~5k downloads/week; today 227 stars, 0.9.16 (2026-12-22), ~920 npm downloads/week (GitHub release assets reach 6,449 for v0.9.14). Surface: `.autohand/skills/` and `~/.autohand/skills/`, `~/.autohand/config.json` (permissions, hooks), and `AGENTS.md` (covered)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| OpenIDEA (`l0ng-ai/openidea`)                        | 2026-12-26 | The docs publish the TOML schema of `[agents.mcpServers.<name>]`, or it gains rules / hooks / permissions files of its own; today it is an Apache-2.0 IDE that runs other agents (Claude Code, Codex, Copilot and ACP agents), so they read their own covered files. Its own surface is project MCP in `.openidea/settings.toml` (hand-added servers stay off until approved in the app), the global `settings.toml` in its application folder, and `.openidea/skills` beside the covered `.agents/skills`. 17,151 stars since 2026-10-21, v0.1.62 (2026-12-21) at 153,227 asset downloads                                                                                                                                               |
| Ante (`AntigmaLabs/ante`)                            | 2026-12-26 | Stars reach ~5k or a release passes ~5k asset downloads (or a package channel ~2k/week); today 2,530 stars, Apache-2.0, v0.4.11 (2026-12-17) at 217 asset downloads (the best release has 558). It already has a documented file surface: `~/.ante/{AGENTS.md,mcp.json,hooks.json,settings.json}` (permissions in `settings.json`), `.ante/settings.json` (`mcp_servers`), `.ante/agents/*.md` and `.ante/skills/`, and it reads the covered `AGENTS.md`, `.mcp.json`, `.agents/skills`, `.agents/agents`, `.claude/skills` and `.claude/agents`                                                                                                                                                                                         |
| Step Code (`stepfun-ai/Step-Code`, StepFun)          | 2026-12-26 | Stars reach ~3k or a public channel shows ~2k installs/week, and English docs pin the project MCP and hooks format; today 1,042 stars, MIT, a Pi-derived CLI installed from StepFun's own server (no GitHub releases, so no usage figures), last pushed 2026-12-22. Surface: `.stepcode/config.toml` over `~/.stepcode/config.toml` (settings, tool approval, `[mcp_servers]`; the project file only in a trusted folder), `.stepcode/prompts/*.md`, `.stepcode/skills/`, and it reads the covered `AGENTS.md` / `CLAUDE.md`, `.agents/skills` and `.claude/skills`                                                                                                                                                                      |
| Sakana Code (`SakanaAI/SakanaCode`, Sakana AI)       | 2026-12-26 | It gains an MCP, hooks, permissions, commands or subagent file a project carries; today (announced 2026-12-15, Apache-2.0, 347 stars, crate 0.2.1, marked experimental) it reads the covered `AGENTS.md` and `.agents/skills`, and its own files are `.sakana/skills/` and `.sakana/config.toml` / `~/.sakana/config.toml`, which only switch WebAssembly middleware and runtime settings; its user guide does not mention MCP                                                                                                                                                                                                                                                                                                           |

## Watchlist candidates recorded on 2026-09-12

Sources for the rows added on 2026-09-12 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- Verdent: `https://www.verdent.ai/docs/verdent-for-vscode/configuration/settings`.
- Baidu Comate / Zulu: `https://www.npmjs.com/package/@comate/zulu`,
  `https://docs.cloudbase.net/en/ai/cloudbase-ai-toolkit/ide-setup/baidu-comate`
  (third-party Tencent CloudBase documentation, not a Baidu primary source; no
  official English page for the `.baidu-comate/mcp.json` layout was found).

## Re-check on 2026-09-16

Every row above was re-checked by the 2026-09-16 discovery pass and left as is
unless noted:

- ForgeCode: unmet — `@antinomyhq/forge` ~500 downloads/week, latest 2.13.21
  (2026-07-31), 7,633 stars; the docs site still renders client-side.
- Agentforce Vibes: unmet — the official rules docs still return 403 and no CLI
  layout is documented.
- Verdent: unmet — the settings page still lists only `AGENTS.md`,
  `~/.verdent/{VERDENT.md,plan_rules.md,subagents/}` and `~/.verdent/mcp.json`;
  no project tree or CLI.
- Baidu Comate / Zulu: unmet — ~290 downloads/week, 1.7.19 (2026-09-15), still
  no English layout docs.
- Aider: unmet — last push 2026-05-22, PyPI 0.86.2 (2026-02-12). Retirement
  candidate: retire on the next pass if the release cadence has still not
  resumed.
- iFlow CLI: unmet — last push 2026-03-20, ~220 downloads/week, 0.5.19
  (2026-04-25). Retirement candidate on the same terms as Aider.
- Warp Factories: unmet — still Early Access, definitions still live in a
  separate factory repository.
- OpenClaw: promoted (see `## Promoted entries`); the 2026-09-12 row is removed.

## Watchlist candidates recorded on 2026-09-16

Sources for the rows added on 2026-09-16 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- Zencoder: `https://docs.zencoder.ai/llms-full.txt` (the rules-file layout is
  only described in course material such as
  `https://docs.zencoder.ai/learn/10x-engineer/module-03`, not on a reference
  page).
- Nanocoder: `https://github.com/Nano-Collective/nanocoder`,
  `https://github.com/Nano-Collective/nanocoder/blob/main/docs/configuration/index.md`.

## Re-check on 2026-09-26

Every row above was re-checked by the 2026-09-26 discovery pass and left as is
unless noted:

- ForgeCode: unmet — `@antinomyhq/forge` ~550 downloads/week, still 2.13.21,
  7,639 stars; the docs site still renders client-side.
- Agentforce Vibes: unmet — the official rules docs still return 403.
- Verdent: unmet — unchanged since 2026-09-16.
- Baidu Comate / Zulu: unmet — 1.7.21, ~550 downloads/week; `zulu inspect` is
  documented only in Chinese and without file paths.
- Warp Factories: unmet — still Early Access.
- fx: unmet — 3,157 stars, v0.0.11; the project `.fx.json` now has five keys
  (adds `provider_order` / `provider_strict`) but still no rules / permissions /
  hooks.
- Zencoder: unmet — unchanged; `.zencoder/skills` is now deprecated in favor of
  `.agents/skills` (already covered).
- Nanocoder: unmet — 2,492 stars, ~1.3k downloads/week, 1.30.0.
- Every Code: unmet — 4,030 stars, ~450 downloads/week, 0.6.192.
- Aider: retired — last push still 2026-05-22 and PyPI still 0.86.2
  (2026-02-12); the release cadence has not resumed since the 2026-09-16
  retirement warning. Row and source bullet removed.
- iFlow CLI: retired — last push still 2026-03-20, still 0.5.19, ~500
  downloads/week; no sign of resumed development. Row and source bullet
  removed.

## Watchlist candidates recorded on 2026-09-26

Sources for the rows added on 2026-09-26 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- Open Interpreter: `https://github.com/openinterpreter/openinterpreter/blob/main/docs/portability.md`,
  `https://github.com/openinterpreter/openinterpreter/blob/main/docs/hooks.md`,
  `https://www.openinterpreter.com/docs/terminal/config`.

## Re-check on 2026-10-13

Every row above was re-checked by the 2026-10-13 discovery pass and left as is
unless noted:

- Zoo Code CLI: unmet — `apps/cli/package.json` is still `@roo-code/cli`
  0.1.17 with `private: true`, and npm still returns 404.
- ForgeCode: unmet — `@antinomyhq/forge` ~180 downloads/week, npm still 2.13.21
  (GitHub v2.14.0 from 2026-10-01 is not on npm), 7,638 stars; the
  agent-configuration docs page now returns 404.
- Agentforce Vibes: unmet — the official rules docs still return 403.
- Verdent: unmet — unchanged.
- Baidu Comate / Zulu: unmet — 1.7.21, ~660 downloads/week; still no English
  layout docs.
- Warp Factories: unmet — still Early Access; paid plans can keep definitions
  "in your own repository", but the docs do not say that is the project repo.
- fx: unmet — 3,374 stars; `.fx.json` still has the same five keys.
- Zencoder: unmet — still no rules-file reference page or Zencoder CLI.
- Nanocoder: unmet — 2,508 stars, ~2.5k downloads/week, 1.31.0.
- Every Code: unmet — 4,038 stars, 0.6.196; no project `.code/` layout.
- Open Interpreter: unmet — `rust-v0.0.56` (2026-10-07) has 5,433 asset
  downloads and `rust-v0.0.55` 7,926 (only `rust-v0.0.45` passed 10k); no rules
  or commands surface beyond Codex. A proposal (#3410) was filed by mistake from
  a stale copy of this file and closed as not planned; the row's wording now
  notes that `codexcli` output does not reach it.
- jcode: promoted — `docs/SYSTEM_PROMPT_CONFIG.md` documents the project
  `./.jcode/prompt-overlay.md` and `./.jcode/system-prompt.md`, and the README
  documents `.jcode/skills/`. Proposed as #3412; row and source bullet removed.

## Watchlist candidates recorded on 2026-10-13

Sources for the rows added on 2026-10-13 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- MiniMax Code: `https://github.com/MiniMax-AI/minimax-code`,
  `https://agent.minimax.io/docs/cli/configuration.md`.
- Prime Agent: `https://github.com/PrimeIntellect-ai/prime-agent`.

## Re-check on 2026-10-22

Every row above was re-checked on 2026-10-22 and left as is unless noted:

- Zoo Code CLI: unmet — still `private: true` 0.1.17, npm 404; Zoo Code v3.90.0.
- ForgeCode: unmet — ~90 downloads/week, npm 2.13.21, 7,638 stars; all
  `forgecode.dev/docs/*` pages now 404.
- Agentforce Vibes: promoted — the 4.xx developer guide (renders in a browser,
  403 to curl) documents project `.vibes/rules/` and `.vibes/skills/`; stable
  4.40.0 (2026-10-19). No CLI yet, but the IDE now carries the repo-level
  layout the condition was waiting for. Row and source bullet removed.
- Verdent: unmet — unchanged.
- Baidu Comate / Zulu: unmet — 1.7.21 (1.8.0-beta.1 tagged), ~480
  downloads/week; still no English layout docs.
- Warp Factories: unmet — still Early Access.
- fx: unmet — 3,529 stars, v0.0.14; `.fx.json` still the same five keys.
- Zencoder: unmet — still no rules-file reference page or CLI.
- Nanocoder: unmet — 2,529 stars, ~1.9k downloads/week, 1.31.0.
- Every Code: unmet — 4,039 stars, ~70 downloads/week, 0.6.196; no push since
  2026-09-29. Retirement candidate if still idle on the next pass.
- Open Interpreter: unmet (borderline) — `rust-v0.0.56` reached 14,286 asset
  downloads, but `rust-v0.0.55` has 8,749 and `rust-v0.0.54` 1,077; counts are
  cumulative and favour long-lived releases, so the per-release bar is not
  consistently met. No rules / commands surface beyond Codex.
- MiniMax Code: unmet — still no project `.minimax/` layout; the npm package
  is `@minimax-ai/code` (0.6.12, ~6.8k downloads/week); 2,059 stars.
- Prime Agent: unmet — stable v0.10.0 shipped (2026-10-09), but there are
  still no official `.prime/agent/` docs and the README dropped the layout.

## Re-check on 2026-10-25

Every row above was re-checked on 2026-10-25 and left as is unless noted:

- Zoo Code CLI: unmet — still `private: true` 0.1.17, npm 404; Zoo Code v3.92.0.
- ForgeCode: unmet — 88 downloads/week, npm 2.13.21 (GitHub v2.14.0 not on
  npm), 7,639 stars; `forgecode.dev/docs/*` still 404.
- Verdent: unmet — unchanged.
- Baidu Comate / Zulu: unmet — 1.7.21 (1.8.0-beta.1 on `beta`), ~475
  downloads/week; still no English layout docs.
- Warp Factories: unmet — still Early Access.
- fx: unmet — 3,600 stars, v0.0.14; `.fx.json` still the same five keys.
- Zencoder: unmet — still no rules-file reference page; "Zen CLI" is the
  in-IDE runtime, not a standalone CLI. `.zencoder/settings.json` (project and
  global) carries BYOM model providers only.
- Nanocoder: unmet — 2,534 stars, ~1.9k downloads/week, 1.31.0.
- Every Code: retired — no push since 2026-09-29 (0.6.196), ~70
  downloads/week; still idle after the 2026-10-22 retirement warning. Row and
  source bullet removed.
- Open Interpreter: unmet (borderline) — `rust-v0.0.56` 18,697 asset
  downloads, `rust-v0.0.55` 8,888, `rust-v0.0.54` 1,086; no release since
  2026-10-07.
- MiniMax Code: unmet — 0.6.13, ~6.6k downloads/week, 2,091 stars; MCP is
  still `~/.minimax/mcp.json` only. The docs now describe a
  `.minimax-plugin/plugin.json` plugin package (`*.mcp.json`, skills).
- Prime Agent: unmet — v0.10.1 (2026-10-21), still no Prime Agent docs page.
- Claurst: unmet — v0.2.0 at 614 asset downloads, npm `claurst` ~26/week;
  `docs/agents.md` now names `<project>/.claurst/agents/`, but those files are
  browse-only (not selectable with `--agent`) and commands stay undocumented.
- Kode CLI: unmet, row corrected — the 2026-10-22 row said only `AGENTS.md`
  and `.claude` compatibility, but the README has documented a native `.kode/`
  tree since 2026-08-27, so the docs half was never a pending signal. Traction
  fell to ~21 downloads/week with no npm publish since 2026-06-05; the
  condition is now traction-only, and the entry retires on the next pass if no
  release ships.

## Watchlist candidates recorded on 2026-10-25

Sources for the rows added on 2026-10-25 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- Kiro Crew: `https://github.com/kirodotdev/KiroCrew`,
  `https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/configuration.md`,
  `https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/steering-and-hooks.md`,
  `https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/skills.md`.

## Re-check on 2026-10-27

Every row above was re-checked on 2026-10-27 and left as is unless noted:

- Kode CLI: retired — npm still 2.2.1 (2026-06-05), 18 downloads/week, no new
  release since the 2026-10-25 retirement warning. Row and source bullet
  removed.
- ForgeCode: unmet — 151 downloads/week, 7,635 stars.
- Baidu Comate / Zulu: unmet — ~375 downloads/week.
- fx: unmet — 3,607 stars.
- Nanocoder: unmet — 2,535 stars, ~840 downloads/week.
- Open Interpreter: unmet — `rust-v0.0.56` 20,347 asset downloads,
  `rust-v0.0.55` 8,953, `rust-v0.0.54` 1,087.
- MiniMax Code: unmet — 0.7.0 (2026-10-26), ~9.0k downloads/week, 2,109
  stars; still no project `.minimax/` surface.
- Prime Agent: unmet — 22,383 stars, still no docs page.
- Claurst: unmet — v0.2.1 (2026-10-26), v0.2.0 at 678 asset downloads, npm
  ~17/week, 10,330 stars.
- Kiro Crew: unmet — v0.10.0 (2026-10-25), 4,590 stars; the opt-in built-in
  KAS engine still reads `.kiro/`.
- Kimchi: unmet — v1.21.4 (2026-10-27), v1.21.2 at 592 asset downloads.
- Zoo Code CLI, Verdent, Warp Factories, Zencoder: unmet — unchanged.

## Watchlist candidates recorded on 2026-10-27

- JetBrains ThinkRail: `https://github.com/JetBrains/thinkrail`.
- Databricks Genie Code:
  `https://docs.databricks.com/aws/en/genie-code/skills`.
- Kun: `https://github.com/KunAgent/Kun`,
  `https://www.kun-agent.com/llms.txt`.

## Re-check on 2026-10-31

Every row above was re-checked on 2026-10-31 and left as is unless noted:

- Zoo Code CLI: unmet — still `private: true` 0.1.17, npm 404; Zoo Code v3.92.0.
- ForgeCode: unmet — 190 downloads/week, npm 2.13.21, 7,637 stars;
  `forgecode.dev/docs/*` still 404.
- Baidu Comate / Zulu: unmet — 1.7.21, ~950 downloads/week.
- fx: unmet — 3,670 stars, v0.0.16; `.fx.json` still the same five keys.
- Nanocoder: unmet — 2,541 stars, ~1.4k downloads/week, 1.31.0.
- Open Interpreter: unmet — `rust-v0.0.56` 24,343 asset downloads,
  `rust-v0.0.55` 9,059, `rust-v0.0.54` 1,089; no release since 2026-10-07.
- MiniMax Code: unmet — 0.7.3 (2026-10-30), ~17.5k downloads/week, 2,145
  stars; MCP still `~/.minimax/mcp.json` only.
- Prime Agent: unmet — v0.10.2 (2026-10-28), 22,457 stars, still no docs page.
- Claurst: unmet — v0.2.1 at 238 asset downloads, npm ~260/week; agents still
  browse-only, commands still a settings map.
- Kiro Crew: unmet — v0.11.0 (2026-10-30), 4,657 stars; still `~/.kiro/crew/`.
- Kimchi: unmet — v1.25.0 (2026-10-30), 2,275 stars.
- JetBrains ThinkRail: unmet — stable v0.3.0 (2026-10-29), 6,435 stars; still
  reads pi config.
- Databricks Genie Code: unmet — the skills docs now allow registering a Git
  folder next to project code as an extra skill folder, but it stays
  workspace-side and skills-only.
- Kun: unmet — v0.4.3, 6,327 stars; still sidebar-managed.
- Verdent, Warp Factories, Zencoder: unmet — unchanged.

## Watchlist candidates recorded on 2026-10-31

- avante.nvim: `https://github.com/avante-corp/avante.nvim`
  (`lua/avante/utils/prompts.lua` for the fallback file list).

## Re-check on 2026-11-03

Every row above was re-checked on 2026-11-03 and left as is unless noted:

- Open Interpreter: unmet — releases resumed with `rust-v0.0.57` (2026-10-31,
  1,789 asset downloads) and `rust-v0.0.58` (2026-11-01, 2,583), Codex
  compatibility and feedback changes only; `rust-v0.0.56` now 25,682.
- avante.nvim: unmet — v0.5.0 (2026-10-31, 18,181 stars) adds `mcp_servers`
  inside the Lua `acp_providers` setup; the fallback file list is unchanged.
- JetBrains ThinkRail: unmet — v0.3.1 (2026-11-01, 7,251 stars) installs pi
  packages from Settings, binding it closer to pi.
- Zencoder: unmet — a per-project `.zencoder/settings.json` is now documented,
  but only for custom model `providers`.
- MiniMax Code: unmet — 0.7.4, ~21.8k downloads/week, 2,165 stars; hooks still
  only inside a MiniMax-format plugin manifest.
- Kiro Crew: unmet — v0.12.0 in release candidates (rc.5), 4,744 stars.
- Kimchi: unmet — v1.26.0 (2026-11-02), 2,276 stars; config still global.
- Kun: unmet — v0.4.4, 6,378 stars; still UI-managed.
- ForgeCode: unmet — 261 downloads/week, 7,636 stars; docs pages still 404.
- Zoo Code CLI, Verdent, Baidu Comate / Zulu, Warp Factories, fx, Nanocoder,
  Prime Agent, Claurst, Databricks Genie Code, FuXi: unmet — unchanged.

Proposed as targets the same day: DeepCode (#3730), Gajae-Code (#3731) and
Eclipse Theia AI (#3732).

## Watchlist candidates recorded on 2026-11-03

- OpenCursor: `https://github.com/PawanOsman/OpenCursor`.
- Docker Agent: `https://github.com/docker/docker-agent`.

## Re-check on 2026-11-08

Every row above was re-checked on 2026-11-08 and left as is unless noted:

- Zoo Code CLI: unmet — `apps/cli/package.json` still `@roo-code/cli` 0.1.17 `private: true`, npm 404; Zoo Code v3.96.0.
- ForgeCode: unmet — 214 downloads/week, npm 2.13.21, 7,631 stars; GitHub v2.14.0 still not on npm.
- Baidu Comate / Zulu: unmet — 1.7.21, ~580 downloads/week.
- fx: unmet — 3,794 stars, v0.0.16; `.fx.json` unchanged.
- Nanocoder: unmet — v1.32.0 (2026-11-04), ~3.9k downloads/week (up from ~1.4k), 2,553 stars. Closest to its bar (5k/week).
- Open Interpreter: unmet — `rust-v0.0.59` (2026-11-04) 4,963 asset downloads, `rust-v0.0.58` 4,098, `rust-v0.0.57` 2,023.
- MiniMax Code: unmet — npm 0.7.6 (2026-11-05), ~18.6k downloads/week, 2,196 stars; the configuration docs (now at `code.minimax.io`) still document only `AGENTS.md` and `~/.minimax/config.yaml` / plugins, with no project `.minimax/` layout.
- Prime Agent: unmet — v0.10.2, 22,616 stars; `docs/` still holds only MCP connector guides.
- Claurst: unmet — no release since v0.2.1 (519 asset downloads), npm ~60/week, 10,338 stars, last push 2026-10-26.
- Kiro Crew: unmet — stable v0.12.0 (2026-11-05), 4,833 stars; KAS can run without kiro-cli but still reads the Kiro hooks folder and `.kiro/` files.
- Kimchi: unmet — v1.29.0 (2026-11-06), 2,276 stars; config still global.
- JetBrains ThinkRail: unmet — v0.3.2 (2026-11-06), 7,918 stars; uses pi's configured default model, still on pi config.
- Kun: unmet — v0.4.4, 6,380 stars; MCP still UI-managed.
- avante.nvim: unmet — v0.5.0, 18,183 stars; unchanged.
- FuXi: unmet — no release since v0.1.8 (2026-09-22), last push 2026-10-20, 3,194 stars.
- OpenCursor: unmet — no release since 0.2.1, 6,050 stars, last push 2026-10-26.
- Docker Agent: unmet — v1.157.2 (2026-11-05), 4,665 stars; release notes add no repo-convention config.
- Warp Factories: unmet — docs still list Factories under "Early Access".
- Zencoder: unmet — `.zencoder/rules/*.md` still appears only in guide prose, not on a reference page.
- Verdent: unmet — settings page still lists only `~/.verdent/` paths.
- Databricks Genie Code: unmet — unchanged.

Proposed as a target the same day: Zero (#3807), directly from the discovery pass.

## Watchlist candidates recorded on 2026-11-08

- zerostack: `https://github.com/gi-dellav/zerostack`,
  `https://github.com/gi-dellav/zerostack/blob/main/docs/CONFIG.md`.
- Octomind: `https://github.com/Muvon/octomind`.
- tau: `https://github.com/huggingface/tau`.

## Re-check on 2026-11-19

Every row above was re-checked on 2026-11-19 and left as is (none promoted or
retired):

- Zoo Code CLI: unmet — still `@roo-code/cli` 0.1.17 `private: true`, npm 404; Zoo Code v3.98.0.
- ForgeCode: unmet but closest — 1,410 downloads/week (up from 214, bar ~2k), npm still 2.13.21, 7,635 stars; `forgecode.dev/docs/*` still 404.
- Verdent: unmet — docs still list only `~/.verdent/` paths plus `AGENTS.md`.
- Baidu Comate / Zulu: unmet — 1.7.21, 1,459 downloads/week; no English project-layout docs.
- Warp Factories: unmet — still Early Access (`schemaVersion: v1alpha1`).
- fx: unmet — 3,921 stars, v0.0.17 (2026-11-14).
- Zencoder: unmet, not re-verified — docs.zencoder.ai returned 403 to the fetcher.
- Nanocoder: unmet — 3,460 downloads/week (down from ~3.9k), 2,581 stars, v1.32.0.
- Open Interpreter: unmet but close — `rust-v0.0.61` (2026-11-11) passed 10k asset downloads (12,677), but `rust-v0.0.60` had 3,096 and `rust-v0.0.59` 7,441, so not consistently.
- MiniMax Code: unmet — npm 0.7.8, ~16.9k downloads/week, 2,268 stars; still no project `.minimax/` layout.
- Prime Agent: unmet — v0.10.5 (2026-11-18), 22,843 stars; `docs/` still only MCP connector guides.
- Claurst: unmet and stalling — no release since v0.2.1, npm ~80/week, last push 2026-10-26. Retire next time if still idle.
- Kiro Crew: unmet — v0.13.0 (2026-11-19), 5,004 stars; no surface of its own.
- Kimchi: unmet — v1.37.1, 2,287 stars.
- JetBrains ThinkRail: unmet — v0.5.0-nightly.7, 8,357 stars.
- Databricks Genie Code: unmet — unchanged.
- Kun: unmet — v0.4.5, 6,385 stars.
- avante.nvim: unmet — v0.5.0, 18,205 stars.
- FuXi: unmet and stalling — no release since v0.1.8, last push 2026-10-20. Retire next time if still idle.
- OpenCursor: unmet and stalling — no release since 0.2.1, last push 2026-10-26. Retire next time if still idle.
- Docker Agent: unmet — v1.162.0, 4,694 stars; no repo-convention config.
- zerostack: unmet — 1,760 stars, v1.8.6 at 47 asset downloads.
- Octomind: unmet — 638 stars, 0.72.0 at 231 asset downloads.
- tau: unmet — PyPI `tau-ai` ~837/week, 3,064 stars, v0.4.11.

Proposed as a target the same day: OpenClaude (#3881), directly from the
discovery pass.

## Watchlist candidates recorded on 2026-11-19

- Omnirush CLI:
  `https://github.com/omnirush-ai/omnirush-gui/blob/main/docs/skills-and-mcp.md`.

## Re-check on 2026-11-25

Every row above was re-checked on 2026-11-25. One was retired, none promoted:

- OpenCursor: retired — still no release since 0.2.1 and no push since 2026-10-26, a month idle, as flagged on 2026-11-19. Stars flat at 6,048; its only own surface was `.opencursor/skills`.
- Zoo Code CLI (`@roo-code/cli`): unmet. `apps/cli/package.json` is still 0.1.17 with `private: true`, and npm returns 404. Zoo Code v3.98.2 (2026-11-23).
- ForgeCode (`tailcallhq/forgecode`): unmet but closest. `@antinomyhq/forge` has 1,703 downloads/week (up from 1,410; the bar is ~2k) and is still 2.13.21 on npm (GitHub has v2.14.0, 2026-10-01). 7,638 stars. `forgecode.dev/docs`, `/docs/commands` and `/docs/custom-commands` still return 404.
- Verdent (VS Code extension + Verdent Deck): unmet. The settings docs still list only `~/.verdent/{VERDENT.md,plan_rules.md,subagents/}`.
- Baidu Comate / Zulu CLI (`@comate/zulu`): unmet. 1.7.21, 1,800 downloads/week, no English project-layout docs.
- Warp Factories (definitions-as-code): unmet. The docs sidebar still badges Factories "Early Access".
- fx (`vercel-labs/fx`): unmet. 3,986 stars, v0.0.17. Project `.fx.json` still applies only its "project-safe" keys (`settings_entries.zig`). `.fx/skills` exists but is not one of the listed dimensions.
- Zencoder (IDE extension + Zenflow): unmet. The docs are fetchable again (`llms-full.txt`). The new project `.zencoder/settings.json` carries custom model `providers` only. Skills moved to `.agents/skills` (covered) and `.zencoder/skills/` is deprecated. MCP is still the `zencoder.mcpServers` setting.
- Nanocoder (`Nano-Collective/nanocoder`): unmet. 2,469 downloads/week (down), 2,586 stars, v1.32.0.
- Open Interpreter (Rust Codex distribution): unmet. No new release. `rust-v0.0.61` is at 19,996 asset downloads, but `rust-v0.0.60` has 3,123 and `rust-v0.0.59` 7,617, so the count is still not consistent across releases. 68,960 stars.
- MiniMax Code (`MiniMax-AI/minimax-code`): unmet. npm 0.7.9, 25,622 downloads/week (up), 2,276 stars. Still no project `.minimax/` layout; hooks are plugin-registered (`docs/hooks.md`).
- Prime Agent (`PrimeIntellect-ai/prime-agent`): unmet. v0.10.5, 22,901 stars. `docs/` still holds only MCP connector guides.
- Claurst (`Kuberwastaken/claurst`): unmet, no longer idle. Commits landed 2026-11-21/22 (model pricing fix), so do not retire. Still no release after v0.2.1 (now 1,046 asset downloads). npm `claurst` 86/week, 10,346 stars.
- Kiro Crew (`kirodotdev/KiroCrew`): unmet. v0.13.1 (2026-11-22), 5,065 stars. Still has no project surface of its own.
- Kimchi (`getkimchi/kimchi`): unmet. v1.40.0 (2026-11-24), 2,288 stars, releases under 700 asset downloads.
- JetBrains ThinkRail (`JetBrains/thinkrail`): unmet. v0.5.0-nightly.12, 8,428 stars.
- Databricks Genie Code: unmet. Skills docs still describe workspace `.assistant/skills/` only.
- Kun (`KunAgent/Kun`): unmet. v0.4.6 (2026-11-23), 6,383 stars. `llms.txt` lists no project file layout.
- avante.nvim (`avante-corp/avante.nvim`): unmet. v0.5.0, 18,209 stars.
- FuXi (`fuxicodex/Fuxi`): unmet, no longer idle. A commit on 2026-11-24 added a composite GitHub Action, so do not retire. Still no release since v0.1.8 and no documented project settings file. 3,183 stars.
- Docker Agent (`docker/docker-agent`): unmet. v1.165.0 (2026-11-24), 4,709 stars, still runs stand-alone `agent.yaml` files.
- zerostack (`gi-dellav/zerostack`): unmet. 1,761 stars, v1.8.6 at 88 asset downloads.
- Octomind (`Muvon/octomind`): unmet. 655 stars, 0.73.2 (2026-11-24), each release under 100 asset downloads.
- tau (`huggingface/tau`, Hugging Face): unmet. PyPI `tau-ai` 740/week, 3,078 stars, v0.4.12.
- Omnirush CLI (`omnirush`): unmet. npm 3.0.9, 3,173 downloads/week. Still an OpenCode distribution: `docs/skills-and-mcp.md` describes `.opencode/skills` and `opencode.json`, and app-added MCP lives in the runtime DB. The desktop repo has 5,098 stars (v3.9.1).

Proposed as a target the same day: OpenBitFun (#3956), directly from the
discovery pass.

## Watchlist candidates recorded on 2026-11-25

- VT Code: `https://github.com/vinhnx/vtcode` (`vtcode.toml`, `.vtcode/hooks/`).

## Re-check on 2026-12-02

Every row above was re-checked on 2026-12-02. None was promoted or retired:

- Zoo Code CLI (`@roo-code/cli`): unmet. `apps/cli/package.json` is still 0.1.17 with `private: true`, and npm returns 404. Zoo Code v3.98.3 (2026-11-28).
- ForgeCode (`tailcallhq/forgecode`): unmet, and no longer close. `@antinomyhq/forge` fell to 579 downloads/week (from 1,703; the bar is ~2k), still 2.13.21 on npm (GitHub v2.14.0, 2026-10-01). 7,640 stars. `forgecode.dev/docs`, `/docs/commands` and `/docs/custom-commands` still return 404.
- Verdent (VS Code extension + Verdent Deck): unmet. The docs moved to `https://www.verdent.ai/docs/` (the old `docs.verdent.ai` paths redirect or 404). The MCP page now documents a global `~/.verdent/mcp.json`, but rules (`~/.verdent/VERDENT.md` plus `AGENTS.md`) and subagents (`~/.verdent/subagents/`) are still global-only; no project `.verdent/` tree.
- Baidu Comate / Zulu CLI (`@comate/zulu`): unmet. 1.7.21, 1,392 downloads/week, no English project-layout docs.
- Warp Factories (definitions-as-code): unmet. The docs sidebar still badges Factories "Early Access", and `factory.yaml` is still `schemaVersion: v1alpha1`.
- fx (`vercel-labs/fx`): unmet. 4,104 stars, v0.0.18 (2026-11-25; MCP and subagent fixes, no new project keys).
- Zencoder (IDE extension + Zenflow): unmet. `llms-full.txt` mentions `.zencoder/rules/*.md` (`always_apply`, `globs`) only in a tutorial's takeaways; MCP is still the `zencoder.mcpServers` setting and agents are still UI-managed.
- Nanocoder (`Nano-Collective/nanocoder`): unmet. 2,998 downloads/week, 2,594 stars, v1.32.0 (no release since 2026-11-04, pushed today).
- Open Interpreter (Rust Codex distribution): unmet. Two new releases are well under the bar: `rust-v0.0.65` (2026-11-28) 6,426 and `rust-v0.0.64` (2026-11-26) 3,964 asset downloads, while `rust-v0.0.61` is at 23,346. 69,014 stars.
- MiniMax Code (`MiniMax-AI/minimax-code`): unmet. npm 0.8.1 (2026-12-01), 29,542 downloads/week (up), 2,324 stars. Project MCP is the shared root `.mcp.json` (`packages/local-runtime-v2/docs/project-mcp.md`, covered), not a `.minimax/` tree.
- Prime Agent (`PrimeIntellect-ai/prime-agent`): unmet. v0.10.7 (2026-12-01), 22,989 stars. `docs/` still only MCP connector guides.
- Claurst (`Kuberwastaken/claurst`): unmet and idle again — last push 2026-11-22, no release after v0.2.1 (1,239 asset downloads), npm `claurst` 40/week, 10,356 stars. Retire next time if still idle.
- Kiro Crew (`kirodotdev/KiroCrew`): unmet. v0.14.0 (2026-11-30; headless gateway, Crew API, memory page), 0.15.0-rc.2 tagged today, 5,188 stars. Still no project surface of its own.
- Kimchi (`getkimchi/kimchi`): unmet. v1.43.4 (2026-12-01) at 1,304 asset downloads, 2,289 stars.
- JetBrains ThinkRail (`JetBrains/thinkrail`): unmet. v0.6.0-nightly.4 (2026-12-02), 8,523 stars.
- Databricks Genie Code: unmet. Skills docs still describe workspace `.assistant/skills/` only.
- Kun (`KunAgent/Kun`): unmet. v0.4.8 (2026-11-30), 6,388 stars.
- avante.nvim (`avante-corp/avante.nvim`): unmet. v0.5.0, 18,220 stars.
- FuXi (`fuxicodex/Fuxi`): unmet and idle again — last push 2026-11-24, no release since v0.1.8, 3,159 stars (down). Retire next time if still idle.
- Docker Agent (`docker/docker-agent`): unmet. v1.167.0 (2026-11-27; warns when a `permissions.allow` rule shadows `permissions.ask`), 4,731 stars; still stand-alone `agent.yaml` files.
- zerostack (`gi-dellav/zerostack`): unmet. 1,764 stars, v1.8.6 at 206 asset downloads.
- Octomind (`Muvon/octomind`): unmet. 658 stars, 0.76.7 (2026-12-01) at 222 asset downloads.
- tau (`huggingface/tau`, Hugging Face): unmet. PyPI `tau-ai` 568/week, 3,095 stars, v0.4.12.
- Omnirush CLI (`omnirush`): unmet. npm 3.0.9, 3,595 downloads/week. The desktop app jumped to v4.0.2 (2026-11-27, 16,587 asset downloads, 5,152 stars), but `docs/skills-and-mcp.md` still describes the OpenCode surface.
- VT Code (`vinhnx/vtcode`): unmet. 923 stars, 0.187.0 (2026-12-02, near-daily releases at <200 asset downloads each), crates.io `vtcode` 2,009 recent downloads.

Proposed as a target the same day: Maki (`tontinton/maki`), directly from the
discovery pass.

## Watchlist candidates recorded on 2026-12-02

Sources for the rows added on 2026-12-02 by the discovery pass. Remove a
candidate's bullet here when its table row is promoted or retired.

- Tianshu Harness: `https://github.com/Primordial-Order/Tianshu-harness` (moved from `huiliyi37/Tianshu-harness`) (README "添加 skill / 命令 / hook" and "项目指令" rows).

## Re-check on 2026-12-11

Every row above was re-checked on 2026-12-11. One was promoted and one retired:

- fx (`vercel-labs/fx`): promoted as #4196. The condition is met: since v0.0.19 (2026-12-08) the hook loader reads a project `.fx/hooks.json` (`src/core/hooks_host/loader.zig`, Claude Code `hooks` shape, runs only in a trusted folder), next to the documented project subagent profiles in `.fx/agents/<name>/`. The hooks file has no fx.sh docs page yet. 4,305 stars, v0.0.20 (2026-12-09).
- FuXi (`fuxicodex/Fuxi`): retired — still idle, as flagged on 2026-12-02. No push since 2026-11-24 and no release since v0.1.8 (2026-09-22). 3,158 stars. It never documented a project settings file.
- Zoo Code CLI (`@roo-code/cli`): unmet. `apps/cli/package.json` is still 0.1.17 with `private: true`, and npm returns 404. Zoo Code v3.100.0 (2026-12-05).
- ForgeCode (`tailcallhq/forgecode`): unmet. `@antinomyhq/forge` fell to 319 downloads/week (the bar is ~2k) and is still 2.13.21 on npm (GitHub v2.14.0, 2026-10-01). 7,643 stars.
- Verdent (VS Code extension + Verdent Deck): unmet. The settings page still lists rules as `~/.verdent/VERDENT.md` / `plan_rules.md` plus `AGENTS.md`, and subagents in `~/.verdent/subagents/`. There is still no project `.verdent/` tree.
- Baidu Comate / Zulu CLI (`@comate/zulu`): unmet. 1.8.4 (2026-12-08), 2,145 downloads/week. The npm README now lists an MIT licence but documents only the `.comate-engine/` log and store paths, with no English project layout.
- Warp Factories (definitions-as-code): unmet. The docs navigation still badges Factories "Early Access", and `factory.yaml` is still `schemaVersion: v1alpha1`.
- Zencoder (IDE extension + Zenflow): unmet. `llms-full.txt` still mentions `.zencoder/rules/*.md` only in a tutorial's takeaways. MCP is still the `zencoder.mcpServers` setting.
- Nanocoder (`Nano-Collective/nanocoder`): unmet. 3,892 downloads/week (up; the bar is ~5k), 2,604 stars, v1.32.0.
- Open Interpreter (Rust Codex distribution): unmet. The new releases are under the bar: `rust-v0.0.71` (2026-12-07) has 5,762 asset downloads and `rust-v0.0.70` (2026-12-04) has 7,097. `rust-v0.0.65` is now at 10,073. 69,059 stars.
- MiniMax Code (`MiniMax-AI/minimax-code`): unmet. npm 0.8.8 (2026-12-10), 53,099 downloads/week (up), 3,206 stars. The official CLI docs (`code.minimax.io/docs/cli/features.md`, updated 2026-12-09) still describe `~/.minimax` only, with no project `.minimax/` tree.
- Prime Agent (`PrimeIntellect-ai/prime-agent`): unmet. v0.10.8 (2026-12-09), 23,085 stars. `docs/` still has only MCP connector guides.
- Claurst (`Kuberwastaken/claurst`): unmet, and not idle. A docs-site commit landed on 2026-12-10. Still no release after v0.2.1 (now 1,576 asset downloads). npm `claurst` 54/week, 10,365 stars.
- Kiro Crew (`kirodotdev/KiroCrew`): unmet. v0.15.0 (2026-12-11) lets a hook be limited to one Bot or folder from the dashboard. Those hooks still live in the Kiro home, which agents can no longer write to, so there is still no project surface. 5,315 stars.
- Kimchi (`getkimchi/kimchi`): unmet. v1.55.0 (2026-12-11); the best recent release is v1.54.0 with 1,392 asset downloads. 2,292 stars.
- JetBrains ThinkRail (`JetBrains/thinkrail`): unmet. v0.6.0-nightly.9 (2026-12-11), 8,592 stars. The only workspace folder of its own is the git-ignored `.thinkrail/context/` for artifacts.
- Databricks Genie Code: unmet. The skills docs still describe only the workspace `.assistant/skills/` folders, plus Git folders that can be registered as extra skill folders.
- Kun (`KunAgent/Kun`): unmet. v0.4.9 (2026-12-07), 6,398 stars. `kun-agent.com/llms.txt` still lists no project file layout.
- avante.nvim (`avante-corp/avante.nvim`): unmet. v0.5.0, 18,218 stars. Recent commits added ACP providers and web-search engines, but no new project files.
- Docker Agent (`docker/docker-agent`): unmet. v1.171.0 (2026-12-10), 4,740 stars. It still runs stand-alone `agent.yaml` files.
- zerostack (`gi-dellav/zerostack`): unmet. 1,784 stars, v1.8.7 (2026-12-09) at 53 asset downloads (v1.8.6 at 321).
- Octomind (`Muvon/octomind`): unmet. 669 stars, 0.79.0 (2026-12-11). The best recent release is 0.76.7 with 817 asset downloads.
- tau (`huggingface/tau`, Hugging Face): unmet. PyPI `tau-ai` 493/week, 3,104 stars, v0.4.13 (2026-12-02).
- Omnirush CLI (`omnirush`): unmet. npm 3.0.9, 1,643 downloads/week (down). The desktop repo is `omnirush-ai/omnirush-gui` (v4.2.4, 2026-12-11, 5,181 stars). Its `docs/skills-and-mcp.md` still describes the `.opencode/` surface.
- VT Code (`vinhnx/vtcode`): unmet. 931 stars, 0.189.2 (2026-12-10). crates.io `vtcode` has 1,837 recent downloads.
- Tianshu Harness (`Primordial-Order/Tianshu-harness`): unmet. The repository moved from `huiliyi37/Tianshu-harness`. 1,390 stars. v4.1.54 is at 7,781 asset downloads, but npm `tianshu-harness` gets only 151/week (and its latest is 3.37.4). `README.en.md` lists the `.rivet/` surface, but the user guide is Chinese-only. Last push 2026-11-26.

## Watchlist candidates recorded on 2026-12-11

Found by the 2026-12-11 discovery pass; not strong enough for a proposal yet.

- Claw Code: `https://github.com/ultraworkers/claw-code` (`USAGE.md` "Config files", hooks and "Rules" sections).

## Re-check on 2026-12-19

Every row above was re-checked on 2026-12-19. One was promoted and two retired:

- Warp Factories (definitions-as-code): promoted as #4358. The condition is met on both counts. The docs navigation badged Factories "Early Access" on 2026-12-09 (Wayback snapshot) and no longer does, and Factories plans (Start / Scale / Enterprise) are on the public billing pages. On Scale and Enterprise the definition can live "in your own repository", and the docs' worked example keeps it in `factory/` inside a product repository next to `.agents/skills/`. Warp published the format as the MIT-licensed Open Factory Spec on 2026-12-10.
- Zoo Code CLI (`@roo-code/cli`): retired. Zoo Code PR #3059 ("feat(cli)!: remove the command-line interface", merged 2026-12-17) deleted `apps/cli` and `packages/vscode-shim` from `main`. It is not released yet; v3.102.0 (2026-12-12) still carries `apps/cli`. The PR says the repository never published CLI releases. npm still returns 404 for `@roo-code/cli`.
- ForgeCode (`tailcallhq/forgecode`): retired. The CLI this row tracked is no longer the product. `main` has had only Renovate dependency bumps since 2026-10-31, the last release is v2.14.0 (2026-10-01), and npm is still 2.13.21 (2026-07-31). `forgecode.dev/docs` is back, but it now documents a team "software factory" app (chats, missions, cloud factories, dashboards). Its MCP servers are added in the app, and its skills come from the covered `.agents/skills` / `.claude/skills` (plus `.forge/skills`). The `.forge/commands` YAML and `forge.yaml` pages still return 404. npm `@antinomyhq/forge` shows 4,155 downloads/week, but 3,596 of them came on two days (2026-12-14 and 2026-12-16), on a package unchanged since July. 7,641 stars.
- Verdent (VS Code extension + Verdent Deck): unmet. The settings page still lists user rules as `~/.verdent/VERDENT.md` / `plan_rules.md` and project rules as `AGENTS.md`. There is no project `.verdent/` tree.
- Baidu Comate / Zulu CLI (`@comate/zulu`): unmet. 1.8.4 (2026-12-08), 1,879 downloads/week. The npm README still documents only the `~/.comate-engine/` log and store paths.
- Zencoder (IDE extension + Zenflow): unmet. `llms-full.txt` still mentions `.zencoder/rules/*.md` only in a tutorial's takeaways. MCP is still the `zencoder.mcpServers` setting, and `.zencoder/settings.json` still carries model `providers` only.
- Nanocoder (`Nano-Collective/nanocoder`): unmet. 3,292 downloads/week (down; the bar is ~5k), 2,615 stars, still v1.32.0.
- Open Interpreter (Rust Codex distribution): unmet. There was no release after `rust-v0.0.71` (2026-12-07, now 12,434 asset downloads). `rust-v0.0.70` has 8,842, `rust-v0.0.65` 10,698 and `rust-v0.0.64` 4,976. Recent commits are TUI and Codex-compatibility changes only. 69,093 stars.
- MiniMax Code (`MiniMax-AI/minimax-code`): unmet. npm 0.8.9 (2026-12-17), 37,435 downloads/week (down from 53.1k), 3,902 stars. The CLI configuration docs (`code.minimax.io/docs/cli/configuration.md`) still describe `~/.minimax` (`<data-dir>/config.yaml`) and workspace `AGENTS.md` only.
- Prime Agent (`PrimeIntellect-ai/prime-agent`): unmet. v0.10.9 (2026-12-19); v0.10.8 has 11,505 asset downloads. 23,168 stars. `docs/` still holds only MCP connector guides and internal contracts.
- Claurst (`Kuberwastaken/claurst`): unmet, and stalling. The only commit since 2026-12-11 is a sponsors button (2026-12-14). There is still no release after v0.2.1 (1,955 asset downloads). npm `claurst` 98/week, 10,370 stars. Retire next time if no release ships.
- Kiro Crew (`kirodotdev/KiroCrew`): unmet. v0.16.0 (2026-12-18; per-Bot Focus, Do not disturb, KAS "Approve for me") and v0.16.1 (2026-12-19), with 0.17.0-rc.2 tagged. 5,419 stars. There is still no project surface of its own.
- Kimchi (`getkimchi/kimchi`): unmet. v1.68.0 (2026-12-18; factories skill, `/remote-run` removed) has 2,205 asset downloads, the best recent release. 2,299 stars. Its config is still global apart from `.kimchi/hooks/bash/` and `.kimchi/tags.json`.
- JetBrains ThinkRail (`JetBrains/thinkrail`): unmet. v0.6.0-nightly.16 (2026-12-18), 8,624 stars. Recent commits are web UI and settings layout changes, and it still reads pi config.
- Databricks Genie Code: unmet. The skills docs still describe only `/Users/{username}/.assistant/skills/` and `/Workspace/.assistant/skills/`.
- Kun (`KunAgent/Kun`): unmet. v0.4.10 (2026-12-13), 6,402 stars. `llms.txt` still lists no project file layout.
- avante.nvim (`avante-corp/avante.nvim`): unmet. v0.5.0, 18,223 stars. There has been no commit since 2026-12-08.
- Docker Agent (`docker/docker-agent`): unmet. v1.172.0 (2026-12-18) adds an Agent Host Protocol server and MCP Apps, but it still runs stand-alone `agent.yaml` files. 4,756 stars.
- zerostack (`gi-dellav/zerostack`): unmet. 1,797 stars. v1.8.7 has 263 asset downloads and v1.8.6 324.
- Octomind (`Muvon/octomind`): unmet. 674 stars, 0.81.0 (2026-12-18), each release under ~220 asset downloads. A `guardrails.toml` parsing fix landed, and the schema is still moving.
- tau (`huggingface/tau`, Hugging Face): unmet. v0.5.0 (2026-12-17) renamed the PyPI package from `tau-ai` to `tau`. `tau-ai` shows 3,906/week, but that comes from a spike on 2026-12-17/18 around the rename (~60–180/day before). The new `tau` package has 133 downloads. 3,114 stars. The row now counts both package names.
- Omnirush CLI (`omnirush`): unmet. npm 3.0.9, 2,102 downloads/week. The desktop app is at v4.2.7 (2026-12-18), 5,178 stars. `docs/skills-and-mcp.md` is unchanged since 2026-10-20 and still describes the OpenCode surface.
- VT Code (`vinhnx/vtcode`): unmet. 933 stars, 0.192.1 (2026-12-18). crates.io `vtcode` has 1,703 recent downloads.
- Tianshu Harness (`Primordial-Order/Tianshu-harness`): unmet, and stalling. The last commit on the default branch was 2026-10-31. 1,420 stars. v4.1.54 has 9,306 asset downloads, but npm `tianshu-harness` gets ~211/week (latest 3.37.4). Retire next time if still idle.
- Claw Code (`ultraworkers/claw-code`): unmet. The README still carries the "museum exhibit" framing and points to Gajae-Code / LazyCodex. Agent-driven releases now ship several times a day (v0.1.151 on 2026-12-19), but each has under ~70 asset downloads. 194,313 stars.
- Qodo Command (`@qodo/command`): unmet. 1,304 downloads/week (up from 675; the bar is ~3k). The latest npm release is still 0.36.0 (2026-01-11), and `qodo-ai/command` has 89 stars with no commit to the default branch since 2026-12-11.

Proposed as a target the same day: FreeHand (`microsoft/FreeHand`), as #4359, directly from the discovery pass.

## Watchlist candidates recorded on 2026-12-19

Found by the 2026-12-19 discovery pass; not strong enough for a proposal yet.

- Huawei Cloud CodeArts Agent CLI:
  `https://support.huaweicloud.com/intl/en-us/usermanual-cli/codeartsagent_cli_0001.html`
  (overview), `https://support.huaweicloud.com/intl/en-us/usermanual-cli/codeartsagent_cli_0010.html`
  (`codearts_cli.json[c]`), `https://support.huaweicloud.com/intl/en-us/usermanual-cli/codeartsagent_cli_0019.html`
  (skills), `https://support.huaweicloud.com/intl/en-us/usermanual-cli/codeartsagent_cli_0031.html`
  (agents), `https://support.huaweicloud.com/intl/en-us/usermanual-cli/codeartsagent_cli_0035.html` (MCP).
- Empryo: `https://github.com/proxysoul/Empryo`,
  `https://empryo.com/docs/reference/configuration`, `https://empryo.com/docs/tools/mcp`,
  `https://empryo.com/docs/tools/skills`, `https://empryo.com/changelog`.
- Autohand Code CLI: `https://github.com/autohandai/code-cli`.

## Re-check on 2026-12-26

Every row above was re-checked on 2026-12-26. One was promoted and two retired:

- Kimchi (`getkimchi/kimchi`): promoted as #4506. The condition is met on two counts. The official docs describe project `.kimchi/mcp.json` (`docs.kimchi.dev/docs/coding-mcp-servers.md`, updated 2026-12-08) and `.kimchi/skills/` (`coding-skills.md`, updated 2026-12-06), and the repository docs add `.kimchi/agents/*.md`, `.kimchi/permissions.json` and `.kimchi/hooks.json`. v1.68.0 is at 8,523 asset downloads and v1.70.1 (2026-12-23) at 5,667. Earlier passes missed the project MCP file: `docs/mcp-project-overrides.md` is unchanged since 2026-10-22. 2,308 stars.
- Claurst (`Kuberwastaken/claurst`): retired, as flagged on 2026-12-19. No release after v0.2.1 (2026-10-26, 2,198 asset downloads) and no commit since the sponsors button on 2026-12-14. npm `claurst` 61/week, 10,378 stars.
- Qodo Command (`@qodo/command`): retired. Qodo's docs call it "the deprecated Qodo Command CLI" and replace it with the Agentic Toolbox, which installs Qodo skills into other coding agents and is not an agent itself. The old docs URLs now redirect there. `qodo-ai/command` PR #19 (2026-11-03) retired its installer Action "permanently" as of 2026-11-01. npm is still 0.36.0 (2026-01-11), 727 downloads/week. Earlier passes missed that commit.
- Verdent (VS Code extension + Verdent Deck): unmet. The settings page still lists only `~/.verdent/VERDENT.md`, `plan_rules.md` and `subagents/`, with no project `.verdent/` tree.
- Baidu Comate / Zulu CLI (`@comate/zulu`): unmet. 1.8.4 (2026-12-08), 1,459 downloads/week. The npm README still documents only the `~/.comate-engine/` log and store paths.
- Zencoder (IDE extension + Zenflow): unmet. The docs still describe `.zencoder/settings.json` for custom agents only, and no rules-file reference page or CLI appeared.
- Nanocoder (`Nano-Collective/nanocoder`): unmet, but closer. 4,251 downloads/week (up from ~3.3k; the bar is ~5k), 2,620 stars, still v1.32.0 while `main` gets fixes.
- Open Interpreter (Rust Codex distribution): unmet. There was no release after `rust-v0.0.71` (2026-12-07, now 18,811 asset downloads), and the older ones are still uneven: `rust-v0.0.70` 9,153, `rust-v0.0.65` 11,022, `rust-v0.0.64` 5,094, `rust-v0.0.61` 25,008. 69,121 stars.
- MiniMax Code (`MiniMax-AI/minimax-code`): unmet. npm 0.9.2 (2026-12-22), 43,321 downloads/week, 4,122 stars. `docs/cli/configuration.md` still describes `~/.minimax` (`<data-dir>/config.yaml`) and workspace `AGENTS.md` only.
- Prime Agent (`PrimeIntellect-ai/prime-agent`): unmet. v0.10.10 (2026-12-19) shows 165,465 asset downloads, but 164,654 of them are the Linux x64 archive alone, so it looks like automated installs. 23,315 stars. `docs/` still holds only MCP connector guides and internal contracts.
- Kiro Crew (`kirodotdev/KiroCrew`): unmet, with a change to watch. v0.17.0 (2026-12-24) "no longer installs or uses kiro-cli" and runs only its own copy of the `@kiro/agent` engine. Its "Coming from kiro-cli" page says steering (`~/.kiro/steering/`, `<project>/.kiro/steering/`), agents (`.kiro/agents/`) and `~/.kiro/settings/mcp.json` carry over, so `kiro-cli` output still reaches it. Skills in `~/.kiro/skills/` are not read by its default agent unless added as an extra skill path. 5,537 stars.
- JetBrains ThinkRail (`JetBrains/thinkrail`): unmet. It left the nightly-only stage for v0.6.1 (2026-12-23, 1,057 asset downloads), with v0.7.0-nightly.4 on 2026-12-24. 8,640 stars. It still reads `~/.pi/agent` and pi `mcp.json`.
- Databricks Genie Code: unmet. The skills page (updated 2026-12-23) still describes only the workspace `.assistant/skills/` folders, plus Git folders registered as extra skill folders.
- Kun (`KunAgent/Kun`): unmet. v0.4.11 (2026-12-19), 6,396 stars. `llms.txt` still lists no project file layout; the `/docs` pages return 403 to plain fetchers, so they were not read.
- avante.nvim (`avante-corp/avante.nvim`): unmet. Commits resumed (2026-12-24: sidebar fixes, ACP providers), with no new project files. v0.5.0, 18,225 stars.
- Docker Agent (`docker/docker-agent`): unmet. v1.174.0 (2026-12-23) adds providers and exposes inline skills as ACP slash commands, but it still runs stand-alone `agent.yaml` files. 4,767 stars.
- zerostack (`gi-dellav/zerostack`): unmet. 1,808 stars. v1.8.7 has 467 asset downloads.
- Octomind (`Muvon/octomind`): unmet. 679 stars, 0.86.0 (2026-12-25), recent releases under ~250 asset downloads. A non-interactive run now refuses to start on an unparseable `guardrails.toml`.
- tau (`huggingface/tau`, Hugging Face): unmet. `tau-ai` 4,565/week and `tau` 145/week, but `tau-ai` is falling back from the rename spike (2,140 on 2026-12-18, 144 on 2026-12-24). v0.5.0, no commit since 2026-12-17, 3,124 stars.
- Omnirush CLI (`omnirush`): unmet. npm 3.0.9, 1,843 downloads/week. The desktop app is at v4.3.1 (2026-12-20, 10,800 asset downloads), 5,169 stars. `docs/skills-and-mcp.md` is unchanged since 2026-10-20.
- VT Code (`vinhnx/vtcode`): unmet. 935 stars, 0.194.0 (2026-12-24). crates.io `vtcode` has 1,571 recent downloads.
- Tianshu Harness (`Primordial-Order/Tianshu-harness`): unmet, but no longer idle, so not retired. npm 3.37.8 (2026-12-25), 715 downloads/week (up from ~211), new desktop releases v1.1.0 and v1.1.1 (2026-12-23/24), commits on the default branch on 2026-12-25. 1,428 stars. The user guide is still Chinese-only.
- Claw Code (`ultraworkers/claw-code`): unmet. The README still carries the "museum exhibit" framing. v0.1.297 (2026-12-25); the latest six releases have under ~40 asset downloads each. 194,092 stars.
- Huawei Cloud CodeArts Agent CLI: unmet. The CLI overview page was updated on 2026-12-03, and no public package or repository was found.
- Empryo (formerly SoulForge, `proxysoul/Empryo`): unmet. The licence is settled (Empryo License 1.0), but the public source is only the old SoulForge v2; the README says today's Empryo is developed privately. Changelog 4.2.2 (2026-12-21), 1,698 stars, old npm package at 221/week.
- Autohand Code CLI (`autohandai/code-cli`): unmet. 227 stars, 0.9.16 (2026-12-22), npm 923 downloads/week (down). GitHub assets do better: 6,449 for v0.9.14 and 4,760 for v0.9.15.

## Watchlist candidates recorded on 2026-12-26

Found by the 2026-12-26 discovery pass; not strong enough for a proposal yet.

- OpenIDEA: `https://github.com/l0ng-ai/openidea`,
  `https://github.com/l0ng-ai/openidea/blob/main/docs/en/guide/agents.mdx` ("External MCP servers", "Agent skills"),
  `https://github.com/l0ng-ai/openidea/blob/main/docs/en/reference/data-directories.mdx` ("Project folder").
- Ante: `https://github.com/AntigmaLabs/ante`, `https://docs.ante.run/extend/mcp/`,
  `https://github.com/AntigmaLabs/ante/tree/main/docs-site/docs/extend` (AGENTS.md, hooks, MCP, skills, subagents).
- Step Code: `https://github.com/stepfun-ai/Step-Code`,
  `https://github.com/stepfun-ai/Step-Code/blob/main/docs/step-configuration.md`,
  `https://github.com/stepfun-ai/Step-Code/blob/main/docs/step-unified-config-and-mcp.md` (Chinese).
- Sakana Code: `https://github.com/SakanaAI/SakanaCode`,
  `https://github.com/SakanaAI/SakanaCode/blob/main/docs/USER_GUIDE.md` ("Files & Directories", "Configuration Reference"),
  `https://sakana.ai/sakana-code-release`.

## Promoted entries

- **Kimchi** (`getkimchi/kimchi`, Cast AI) — `.kimchi/` tree (`mcp.json`,
  `agents/*.md`, `skills/`, `hooks.json`, `permissions.json`) plus
  `~/.config/kimchi/harness/`, on top of the covered `AGENTS.md` /
  `.agents/skills`. Recorded on 2026-10-25 and proposed as #4506 on 2026-12-26.
  Do not re-add it — track the proposal on that issue.

- **Warp Factories** (definitions-as-code) — a `factory.yaml` (MCP servers),
  `agents/<name>/worker.md` workers and `skills/<name>/SKILL.md` tree that can
  live in the product repository (Open Factory Spec, MIT, 2026-12-10). Recorded
  on 2026-09-12 and proposed as #4358 on 2026-12-19, once Factories left Early
  Access. Do not re-add it — track the proposal on that issue.

- **FreeHand** (`microsoft/FreeHand`) — `.freehand/commands/` and
  `.freehand/skills/` (project and global), `~/.freehand/AGENTS.md` and
  `~/.freehand/config.json` (`mcp_servers`, `hooks`). Proposed as #4359 on
  2026-12-19 directly from the discovery pass. Do not re-add it — track the
  proposal on that issue.

- **fx** (`vercel-labs/fx`) — `.fx/hooks.json` project hooks (Claude Code
  `hooks` shape, folder-trust gated, since v0.0.19) and `.fx/agents/<name>/`
  subagent profiles, plus `~/.fx/` (`AGENTS.md`, `mcp.json`, `skills/`,
  `hooks.json`, `agents/`, `settings.json` permissions). Recorded on 2026-09-16
  and proposed as #4196 on 2026-12-11. Do not re-add it — track the proposal on
  that issue.

- **Maki** (`tontinton/maki`) — `.maki/mcp.toml`, `.maki/permissions.toml`,
  `.maki/commands/`, `.maki/skills/` plus `~/.config/maki/` (rules, MCP,
  permissions, commands, skills). Proposed as #4045 on 2026-12-02 directly from
  the discovery pass. Do not re-add it — track the proposal on that issue.

- **OpenBitFun** (formerly BitFun) — `.openbitfun/agents/*.md`,
  `.openbitfun/skills/`, `.openbitfun/config/hooks.json` (Codex-style) and
  `tool_permissions.json`, reading covered `AGENTS.md` / `CLAUDE.md` rules.
  Proposed as #3956 on 2026-11-25 directly from the discovery pass. Do not
  re-add it — track the proposal on that issue.

- **OpenClaude** (`Twigpine/openclaude`) — `.openclaude/` tree (`CLAUDE.md`,
  `rules/`, `commands/`, `agents/`, `skills/`, `settings.json` hooks and
  permissions) plus `~/.openclaude/`, with project MCP in the shared
  `.mcp.json`. Proposed as #3881 on 2026-11-19 directly from the discovery
  pass. Do not re-add it — track the proposal on that issue.

- **Zero** (`Twigpine/zero`) — `.zero/config.json` MCP, `.zero/hooks.json`,
  `.zero/specialists/*.md`, `.zero/AGENTS.md` / `ZERO.md` rules plus
  `~/.config/zero/`. Proposed as #3807 on 2026-11-08 directly from the discovery
  pass. Do not re-add it — track the proposal on that issue.

- **bb** — `.bb/AGENTS.md` / `~/.bb/AGENTS.md` provider-agnostic rules and
  `.bb/skills/<name>/SKILL.md` / `~/.bb/skills/`, on top of the
  provider-native files it forwards. Proposed as #3700 on 2026-10-31 directly
  from the discovery pass. Do not re-add it — track the proposal on that
  issue.
- **Qoder CN** (formerly Tongyi Lingma) — `.lingma/` tree (rules, commands,
  agents, skills, `settings.json` hooks) for the Qoder CN IDE and VS Code /
  JetBrains plugins, plus `~/.qoder-cn/` for Qoder CLI CN and the desktop app.
  Proposed as #3674 on 2026-10-27 directly from the discovery pass (follows
  open question 2 of #2949). Do not re-add it — track the proposal on that
  issue.
- **JetBrains Air** — `.air/mcp.json` (project MCP) and
  `.air/review/review-prompt.md` (agentic-review prompt) on top of the covered
  `AGENTS.md` / `CLAUDE.md` / `.claude` / `.junie` / `.agents/skills`. Proposed
  as #3631 on 2026-10-25 directly from the discovery pass. Do not re-add it —
  track the proposal on that issue.
- **Salesforce Agentforce Vibes** — `.vibes/rules/` (Always / File-pattern
  glob) and `.vibes/skills/<name>/SKILL.md`, replacing `.a4drules/` in 4.xx
  (stable 4.40.0, 2026-10-19). Recorded on 2026-09-12 and proposed as #3570 on
  2026-10-22; the official docs render in a browser but still return 403 to
  plain fetchers. Do not re-add it — track the proposal on that issue.
- **Mastra Code** — `.mastracode/` tree (`hooks.json`, `mcp.json`, commands,
  skills, `AGENTS.md`) plus `~/.mastracode/`. Proposed as #3571 on 2026-10-22
  directly from the discovery pass. Do not re-add it — track the proposal on
  that issue.
- **OmO** (oh-my-openagent 5.x native edition) — `.omo/rules/`,
  `.omo/omo.jsonc` agents, `~/.omo/agent/` MCP and skills. Proposed as #3572
  on 2026-10-22 directly from the discovery pass. Do not re-add it — track the
  proposal on that issue.
- **gptme** — `gptme.toml` / `~/.config/gptme/config.toml` (prompt, MCP,
  hooks) and `.gptme/skills/`. Proposed as #3573 on 2026-10-22 directly from
  the discovery pass. Do not re-add it — track the proposal on that issue.
- **jcode** — `.jcode/prompt-overlay.md` / `system-prompt.md` rules,
  `.jcode/mcp.json`, `.jcode/skills/`, global `[hooks]` in
  `~/.jcode/config.toml`. Recorded on 2026-09-26 and proposed as #3412 on
  2026-10-13. Do not re-add it — track the proposal on that issue.
- **OpenHands** — `.openhands/hooks.json` and `~/.openhands/mcp.json` on top
  of the covered `AGENTS.md` / `.agents/skills`. Request #4 (opened
  2025-06-25) was closed as covered on 2026-06-23; proposed again with that
  narrower scope as #3411 on 2026-10-13 directly from the discovery pass. Do
  not re-add it — track the proposal on that issue.
- **MiMo Code** — OpenCode fork reading `.mimocode/` (`mimocode.jsonc`,
  commands, agents, skills) and `~/.config/mimocode/`. Proposed as #3173 on
  2026-09-26 directly from the discovery pass. Do not re-add it — track the
  proposal on that issue.
- **Codewhale** (formerly DeepSeek TUI) — `.codewhale/` tree
  (`constitution.json`, `agents/*.toml`, skills, `hooks.toml`) plus
  `~/.codewhale/`. Proposed as #3174 on 2026-09-26 directly from the discovery
  pass. Do not re-add it — track the proposal on that issue.
- **Letta Code** — `.letta/settings.json` permissions and hooks,
  `.letta/.lettaignore`, `.letta/agents/*.md`. Proposed as #3175 on 2026-09-26
  directly from the discovery pass. Do not re-add it — track the proposal on
  that issue.
- **oh-my-pi (`omp`)** — `.omp/` tree (rules, `mcp.json`, commands, agents,
  skills, `hooks/pre|post/*.ts`, `config.yml` permissions) plus `~/.omp/agent/`.
  Proposed as #3080 on 2026-09-16 directly from the discovery pass. Do not
  re-add it — track the proposal on that issue.
- **GitLab Duo CLI** — `.gitlab/duo/` tree (`chat-rules.md`, `mcp.json`,
  `hooks.json`, `plugins.json`, `mr-review-instructions.yaml`) plus
  `.agents/commands/` and root `skills/`. Proposed as #3081 on 2026-09-16
  directly from the discovery pass. Do not re-add it — track the proposal on
  that issue.
- **Codebuff** — `knowledge.md` rules, `.agents/mcp.json`, `.codebuffignore`,
  `.agents/*.ts` subagents. Proposed as #3082 on 2026-09-16 directly from the
  discovery pass. Do not re-add it — track the proposal on that issue.
- **OpenClaw** — `~/.openclaw/workspace/AGENTS.md` rules. Recorded on the
  watchlist on 2026-09-12 and proposed as #3052; the row was removed on
  2026-09-16 and it shipped as the rules-only `openclaw` target on 2026-09-28.
  Do not re-add it.
- **IBM Bob** — `.bob/` tree (rules, `.bobignore`, `mcp.json`, commands,
  skills, `settings.json` hooks). Proposed as #3011 on 2026-09-12 directly from
  the discovery pass. Do not re-add it — track the proposal on that issue.
- **Snowflake Cortex Code** — `.cortex/` tree plus `~/.snowflake/cortex/`.
  Proposed as #3012 on 2026-09-12 directly from the discovery pass. Do not
  re-add it — track the proposal on that issue.
- **Tabnine CLI** — `TABNINE.md`, `.tabnineignore`, `.tabnine/agent/`.
  Proposed as #3013 on 2026-09-12 directly from the discovery pass and shipped
  as the `tabnine` target. Since Tabnine 6.6.0 (2026-09-15) that CLI is
  "Tabnine CLI (Legacy)", with critical updates only through 2026-12-31, and
  the target was removed in Rulesync 60.0.0 (#4502). The current "Tabnine CLI"
  is an OpenCode 1.x distribution covered by `--targets opencodev1`. Do not
  re-add it.
- **GitHub Copilot app (desktop)** — `.github/github-app.yml`. Condition met and
  promoted to #2671 on 2026-08-13; removed from the table on 2026-08-17. Do not
  re-add it — track the proposal on that issue instead.
