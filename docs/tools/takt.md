# Takt

[Takt](https://github.com/nrslib/takt) is a faceted-prompting AI coding workflow tool. Rulesync generates plain-Markdown facet files into Takt's `.takt/facets/` layout (or `~/.takt/facets/` in global mode).

## Output mapping

Each rulesync feature maps onto a dedicated Takt facet directory. The target directory is fixed per feature, except that **rules** may opt into Takt's fifth facet — `output-contracts` — or into Takt's workflow-wide rule directory — `.takt/workflows/rules/` — via the `takt.facet` override (see below).

| Rulesync feature | Takt facet directory                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `rules`          | `.takt/facets/policies/` (default), or `.takt/facets/output-contracts/` / `.takt/workflows/rules/` via `takt.facet` |
| `commands`       | `.takt/facets/instructions/`                                                                                        |
| `subagents`      | `.takt/facets/personas/`                                                                                            |
| `skills`         | `.takt/facets/knowledge/`                                                                                           |

Takt-specific frontmatter knobs:

```yaml
---
takt:
  name: my-renamed-stem # rename the emitted filename stem
  extends: base # emit a leading {extends:base} facet-inheritance directive
  facet: output-contracts # "policies" (default), "output-contracts" or "workflow-rules"
---
```

- `takt.name` is **optional**; the source filename stem is used by default. Unsafe values (path separators, `..` segments, etc.) raise a hard validation error at `generate` time.
- `takt.facet` is **optional** and defaults to `policies`. Setting it to `output-contracts` redirects the rule to Takt's output-structure / report-template facet, which has no dedicated rulesync feature. Both `policies` and `output-contracts` support `{extends:...}` inheritance. The other facets (`instructions`, `personas`, `knowledge`) are owned by the commands, subagents, and skills features and are not selectable via `takt.facet`.
- `takt.facet: workflow-rules` (Takt 0.59.0+) writes the rule to `.takt/workflows/rules/<stem>.md` (`~/.takt/workflows/rules/` in global mode) as a **workflow-wide rule file**. A workflow that lists it under `all_steps.rules` (for example `all_steps: { rules: [<stem>] }`) has Takt inject it into the prompt of every agent step; Rulesync writes the file but not that workflow YAML reference, so the rule does nothing until a workflow names it. Takt does not resolve facet inheritance (`{extends:...}`) in these files, so `takt.extends` is ignored with a warning. Takt also refuses to load a workflow whose rule file contains a required-output heading (`Required Output(s)` / `必須出力`) or a `{report:...}` reference, so such a body is rejected at `generate` time. Unlike the other non-root rules, a `workflow-rules` rule is also written in global mode.
- Like `takt.name` and `takt.extends`, `takt.facet` is a generate-side authoring control. Because Takt facet files are plain Markdown with no frontmatter, the facet selection cannot be recovered on import (see [Importing](#importing-existing-takt-files-into-rulesync) below).

Output files are **plain Markdown** — the source frontmatter is dropped entirely and the body is written verbatim:

```
.rulesync/rules/style.md         →  .takt/facets/policies/style.md
.rulesync/rules/review-format.md →  .takt/facets/output-contracts/review-format.md  (with takt.facet: output-contracts)
.rulesync/rules/findings.md      →  .takt/workflows/rules/findings.md                (with takt.facet: workflow-rules)
.rulesync/commands/review.md     →  .takt/facets/instructions/review.md
.rulesync/subagents/coder.md     →  .takt/facets/personas/coder.md
.rulesync/skills/oncall/SKILL.md →  .takt/facets/knowledge/oncall.md
```

In project mode, every rule written to the `policies` facet is also listed in `assistant.init_files` of `.takt/config.yaml` (Takt 0.42.0+). Takt reads no instruction file on its own: the listed files are the only project context its interactive assistant receives. `output-contracts` and `workflow-rules` files are not listed, and nothing is written in global mode, because Takt reads `assistant.init_files` from the project config only. Rulesync owns the entries under `.takt/facets/policies/` and rebuilds them on every generate. Entries elsewhere and other `assistant` settings such as `formal_spec` are kept. Takt refuses a list longer than 16 files, a file over 256 KiB, or more than 1 MiB in total, so a policy that would break a limit is left out with a warning. Your own entries come first and count toward the 16 files, but their sizes are not checked.

## MCP (partial — transport allowlist only)

Takt has no project- or global-level registry of MCP server _definitions_: the concrete `mcp_servers` map (`command`/`args`/`env` or `type`/`url`/`headers`) is declared **per workflow step** inside individual workflow YAML files, and Takt's `config.yaml` loader rejects unknown top-level keys. The one MCP knob `config.yaml` does expose is the **default-deny transport allowlist** `workflow_mcp_servers: { stdio, sse, http }`; until a transport is enabled there, every workflow-defined MCP server using it is refused.

Rulesync therefore emits **only** this allowlist into the shared `.takt/config.yaml` (project) / `~/.takt/config.yaml` (global), turning on exactly the transports the servers in `.rulesync/mcp.jsonc` use (`local`/`stdio` → `stdio`, `sse` → `sse`, `http`/`streamable-http`/`ws` → `http`). The merge is in place, so the active provider, provider profiles, and all other config keys are preserved; the file is never deleted.

**Lossiness:** the per-server names, commands, env, URLs, and headers are not representable in `config.yaml` and are intentionally not written — you still declare the concrete servers in your workflow YAML steps; Rulesync only opens the transport gate that permits them. Because of this, reverse import cannot reconstruct server definitions and yields an empty `mcpServers` map.

## Checks — quality gates

`.rulesync/checks/*.md` become TAKT **quality gates** in the `workflow_overrides` block of the shared `config.yaml`. A check's body is a string gate — a completion directive TAKT injects into the agent step prompt — unless the check's `takt` frontmatter block names a `command`, which makes it a command gate TAKT runs after the step, failing the gate on a non-zero exit. The body of a check with a `command` is not written. `run_at: before_report` (TAKT 0.78.0+) runs the command gate after the work phase and before the report instead, and only such a gate may carry `covers` and `guidance`; Rulesync warns and leaves those two out of a gate without it, since TAKT would refuse to load the file.

**A command gate needs no policy switch to run.** TAKT's default-deny `workflow_command_gates.custom_scripts` policy applies to gates declared in workflow YAML, not to gates coming from `workflow_overrides`, so a `takt.command` in a check runs on every step it applies to without the user having enabled anything. Read the frontmatter of any check you obtain with `rulesync fetch` before generating. Since TAKT 0.62.0 the gate runs after rule resolution and before the transition is applied, and a workflow rule carrying `command_gates: skip` applies its transition without running it — so a gate is not a guaranteed post-step check either; a `needs_fix` or `ABORT` transition can leave a step even when its gate would fail.

**Lossiness:** TAKT gates carry no severity or tool allowlist, so a check's `severity` and `tools` fields are not written and do not come back on import. A machine check (below) maps `severity` onto its enforcement; `tools` is still not written.

`quality_gates_edit_only` in a check's `takt` block applies to the whole block, and reaches only the gates with no `steps` / `personas` scope — TAKT runs a scoped gate whether or not the step may edit files.

### Machine checks

TAKT 0.80.0 added **external machine checks** and now recommends them over `type: command` quality gates for new machine verification. Set `machine_check: true` beside the `command` in a check's `takt` block to get one:

- Rulesync writes a definition to `.takt/checks/rulesync/<name>.yaml` (`~/.takt/checks/rulesync-global/<name>.yaml` in global mode) and binds it by ID in `workflow_overrides.machine_checks`. The two scopes use different namespaces because TAKT refuses to load a check ID that exists in both `~/.takt/checks/` and `.takt/checks/`.
- `<name>` is the check's `takt.name`, or else its file stem, turned into TAKT's lowercase ID form.
- `cwd`, `timeout_ms`, `applicability` (`changed_files.any`, `project_files.any`, `tools.all`), `enforcement` (`required` or `advisory`), `max_attempts` and `on_exhausted` (`abort` or `continue`) go into the definition. Without `applicability`, the check always applies.
- Without `enforcement`, the check's `severity` decides: `low` and `medium` make it `advisory` (reported, never retried or blocking), `high` and `critical` make it `required`. With neither, TAKT's default, `required`, applies. TAKT refuses `max_attempts` and `on_exhausted` on an advisory check, so Rulesync warns and leaves them out.
- `steps` binds the check under `workflow_overrides.steps.<step>.machine_checks`. TAKT has no persona-level machine checks, so a check with `personas` stays a command quality gate, with a warning. `machine_checks_edit_only` works like `quality_gates_edit_only`, for the unscoped machine checks.
- `quint_replay: true` hands the command the approved Quint trace of a Manager or Director goal. In a run without such a trace, TAKT records the check as not applicable instead of running it.
- `run_at`, `covers` and `guidance` belong to command quality gates and are not written for a machine check.
- **The check's body is not written**, and Rulesync warns when there is one (or only notes it when the check also targets other tools, which need the body). To give the agent the text as well, put it in a second check without a `command`, which becomes a string gate. TAKT 0.81.0 can show guidance beside a machine check, but only from a definition format that makes TAKT 0.80.0 refuse to load any workflow.

**A machine check's command does not run until you allow it.** TAKT runs the commands of global and project definitions only with `workflow_machine_checks.custom_scripts: true`, and otherwise fails workflow loading. Rulesync never turns that switch on for you. Set it in the `takt` block of `.rulesync/permissions.*` or in `config.yaml` yourself, after reading the commands it admits, including those of any check you got with `rulesync fetch`.

`.takt/checks/rulesync/` belongs to Rulesync: `generate --delete` removes the definitions no check produces any more. Definitions in other namespaces, and bindings to them in `workflow_overrides` (a bundled check such as `ai-antipattern/redundant-optional-call`, or your own), are kept as they are on every generate. They are not imported either. A rule in the `policies` facet can name a check in a `{{machine_check:<ID>}}` line, and TAKT refuses an ID it does not know. A Rulesync ID exists only in the scope that wrote the check: `rulesync/<name>` in a project, `rulesync-global/<name>` in global mode. Import reads a binding to a Rulesync definition back into a check with `machine_check: true`. A value set on the binding itself wins over the definition's default.

The block is owned by the checks feature: it is rewritten from `.rulesync/checks/` on every generate, and retracted when checks remain but none target TAKT. The only part kept is the machine-check bindings to definitions outside Rulesync's namespace. Emptying `.rulesync/checks/` altogether leaves the gates in place — the feature has no source to generate from — so delete them by hand in that case. See [file formats](../reference/file-formats.md) for the frontmatter reference.

## Ignore — Claude read denies

Takt has no ignore file. In project mode the `.rulesync/.aiignore` patterns go into `provider_options.claude.permissions.deny` in `.takt/config.yaml` as Claude Code `Read(<pattern>)` rules (Takt 0.76.0+), which Takt passes to `claude-sdk` / `claude` / `claude-headless`. As for Claude Code, the `Read(...)` entries belong to `.rulesync/.aiignore` and follow it on every generate, while other entries stay. Generate it together with permissions, which writes the same list: an ignore-only run replaces every `Read(...)` entry with the `.aiignore` patterns (a permissions-only run, or `--global`, behaves as it did before ignore support). Nothing is written for other providers (including `claude-terminal`), and the patterns are skipped with a warning in runtime provider mode.

**Global deny lists are never switched off silently.** Takt replaces a deny list per layer, so a project list hides the global `~/.takt/config.yaml` one. While the project file has no list and the global file has one, the `.rulesync/.aiignore` patterns alone never create the project list; rulesync warns instead. If the permissions feature creates the list in the same run for its own rules (canonical `read` deny rules or an authored `takt.provider_options.claude.permissions.deny`, with a warning naming the global rules it hides), the ignore entries are added to it. Otherwise opt in by authoring that `takt` list (copying the global rules you still want) or by adding the list to `.takt/config.yaml` yourself. Higher Takt layers (a closer `provider_options` override, or `TAKT_PROVIDER_OPTIONS_CLAUDE_PERMISSIONS_DENY`) replace the list too. See [file formats](../reference/file-formats.md) for details.

## Scope

Both project mode (`.takt/facets/...`, `.takt/workflows/rules/`, `.takt/config.yaml`) and global mode (`~/.takt/facets/...`, `~/.takt/workflows/rules/`, `~/.takt/config.yaml`) are supported. In global mode the rules feature writes only the root rule (to `~/.takt/facets/policies/`) and `takt.facet: workflow-rules` rules; other non-root rules are skipped with a warning.

## `--delete` and `.takt/facets/knowledge/`

Skills are written as flat files sharing one facet root instead of each getting a directory of its own, so `generate --delete` sweeps `.takt/facets/knowledge/` (or `~/.takt/facets/knowledge/` in global mode) by file name rather than by directory: a `.md` file directly under the root that no `.rulesync/skills/` source produces is deleted. That is what makes a renamed or deleted skill stop being served to TAKT. The other facets are unaffected — rules, commands, and subagents each get their own directory and are swept normally. The exception is a rule redirected by `takt.facet`: `--delete` sweeps only `.takt/facets/policies/`, so an `output-contracts` or `workflow-rules` file left behind by a renamed or deleted rule has to be deleted by hand.

The root itself is never deleted, and neither is anything nested inside it: a subdirectory under `.takt/facets/knowledge/` is left alone, files and all. Symbolic links and hidden dotfiles in the root are skipped too, and so is any file whose name TAKT itself could never have written — a facet name is limited to ASCII letters, digits, `_`, `-`, and `.`, so `Design Doc.md` or `設計メモ.md` is never touched.

A hand-authored `.md` placed **directly** in the facet root, under a name that _does_ look generated, is another matter. It is indistinguishable from a real skill file, so `--delete` sweeps it — the same as for `policies/`, `instructions/`, and `personas/`, which the rules, commands, and subagents features own outright. Keep hand-authored knowledge in a subdirectory (for example `.takt/facets/knowledge/my-notes/`) to put it out of the sweep's reach. The same applies in global mode: `~/.takt/facets/knowledge/` is swept exactly like the project root.

The sweep only runs for a root this generate wrote a file into. If no skill targets TAKT — or `.rulesync/skills/` is empty — the facet root has no rulesync source behind it, so nothing in it is touched. That also means emptying `.rulesync/skills/` altogether leaves the last generated files in place, the same as the checks block above: delete them by hand in that case.

Two gaps are worth knowing about. A skill's companion files are flattened into the same root, and only the `.md` files directly under it are swept: a companion that is not Markdown (`runbook.txt`) or that sits in a subdirectory of its own (`refs/notes.md`) survives its skill's removal and has to be deleted by hand. And a skill whose `takt.name` starts with a dot writes a hidden file, which the sweep does not enumerate, so that one is never swept either.

## Importing existing TAKT files into rulesync

Importing the **facet** features (rules, commands, subagents, skills) is **not supported**. TAKT facet files are plain Markdown with no frontmatter, so the original skill / command / subagent metadata cannot be recovered. Attempting to import a TAKT skill raises a clear error rather than silently producing a stub that round-trips badly.

The `config.yaml` features do import: `rulesync import --targets takt --features checks` reads the quality gates back into `.rulesync/checks/`, and `--features permissions` reads the permission mode and the Takt-specific override keys. MCP is the exception noted above — the allowlist carries no server definitions to reconstruct.
