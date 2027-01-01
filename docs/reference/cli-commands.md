# CLI Commands

## Quick Commands

```bash
# Initialize new project (recommended: organized rules structure)
rulesync init

# Import existing configurations (to .rulesync/rules/ by default)
rulesync import --targets claudecode --features rules,mcp,commands,subagents,skills,permissions

# Import components from an existing plugin directory
rulesync import --targets claudecode-plugin --features skills,hooks --output-root ./plugins/review-tools

# Convert configurations from one tool to other tools (skips .rulesync/)
rulesync convert --from cursor --to copilot,claudecode
rulesync convert --from cursor --to copilot,claudecode --features rules,mcp

# Fetch configurations from a Git repository
rulesync fetch owner/repo
rulesync fetch owner/repo@v1.0.0 --features rules,commands
rulesync fetch https://github.com/owner/repo --conflict skip

# Generate all features for all tools (new preferred syntax)
rulesync generate --targets "*" --features "*"

# Generate specific features for specific tools
rulesync generate --targets copilot,cursor,cline --features rules,mcp
rulesync generate --targets claudecode --features rules,subagents

# Generate components inside an existing plugin directory
rulesync generate --targets antigravity-plugin --features rules,mcp,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets augmentcode-plugin --features rules,mcp,commands,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets zcode-plugin --features mcp,commands,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets vibe-plugin --features mcp,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets devin-plugin --features rules,mcp,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets kimi-code-plugin --features rules,mcp,commands,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets copilotcli-plugin --features mcp,commands,subagents,skills,hooks --output-roots ./plugins/review-tools
rulesync generate --targets gitlabduo-plugin --features mcp,commands,skills --output-roots ./plugins/review-tools
rulesync generate --targets commandcode-plugin --features mcp,skills --output-roots ./plugins/review-tools
rulesync generate --targets codexcli-plugin --features mcp,skills,hooks --output-roots ./plugins/review-tools

# Generate only rules (no MCP, permissions, commands, or subagents)
rulesync generate --targets "*" --features rules

# Generate simulated commands and subagents
rulesync generate --targets copilot,cursor,codexcli --features commands,subagents --simulate-commands --simulate-subagents

# Dry run: show changes without writing files
rulesync generate --dry-run --targets claudecode --features rules

# Check if files are up to date (for CI/CD pipelines)
rulesync generate --check --targets "*" --features "*"

# Generate from a shared source tree (without cd-ing into it)
rulesync generate --input-roots ~/.aiglobal/.rulesync --targets "*" --features rules

# Install rules and skills from declarative sources in rulesync.jsonc
rulesync install

# Add a source to rulesync.jsonc, update the lockfile, and install it
rulesync add anthropics/skills --skills skill-creator

# Add a rule source without selecting skills
rulesync add acme/ai-standards --rules testing-guidelines

# Force re-resolve all source refs (ignore lockfile)
rulesync install --update

# Fail if lockfile is missing or out of sync (for CI); fetch missing artifacts using locked refs
rulesync install --frozen

# Report sources whose lockfile entry is behind the remote, without writing anything
# (exit 1 if any is behind or not locked, 2 if a source cannot be resolved)
rulesync install --outdated

# Install then generate (typical workflow)
rulesync install && rulesync generate

# Add generated files to .gitignore
rulesync gitignore

# Add only specific tool entries to .gitignore
rulesync gitignore --targets claudecode,copilot

# Add only specific feature entries to .gitignore
rulesync gitignore --targets copilot --features rules,commands

# Diagnose the configuration files for common problems (read-only)
rulesync doctor

# Diagnose and fail CI on warnings too
rulesync doctor --strict

# Print GitHub release notes for a repository (latest 10 by default)
rulesync release-notes dyoshikawa/rulesync

# Print the most recent 5 releases
rulesync release-notes dyoshikawa/rulesync --latest 5

# Update rulesync to the latest version (single-binary installs)
rulesync update

# Check for updates without installing
rulesync update --check

# Force update even if already at latest version
rulesync update --force
```

> **Deprecated feature:** `ignore` remains available to existing projects throughout Rulesync 14.x, but new projects should use `permissions`. Any removal will be decided separately and will not occur before a future major release.

## JSON Output

The global `--json` flag makes a command print a single result document and nothing else. Because that document is the whole of the output, warnings that would otherwise go to standard error are carried inside it, as a top-level `warnings` array of strings:

```json
{
  "success": true,
  "timestamp": "2025-01-01T00:00:00.000Z",
  "command": "import",
  "version": "x.y.z",
  "warnings": [".factory/settings.local.json is a machine-local overrides file …"],
  "data": { "…": "…" }
}
```

The key is omitted when nothing warned, and `--silent` suppresses warnings there as it does on the console. `warnings` sits beside `data` rather than inside it so a command's own captured keys can never collide with it, and it is reported on the failure document too, where a diagnostic about the input is often what explains the failure.

At most 100 warnings are reported, each truncated to 1,000 characters and 8,000 characters in total; a run that exceeds any of those limits says so in a final entry rather than growing the document without bound.

Because that budget is finite, the array carries the diagnostics a run has no other way to report — not a restatement of what `data` already holds. A command that lists something under a captured key writes the list there and warns only about what the list does not say.

## Init Command

`rulesync init` creates the `.rulesync/` directory with sample rule, MCP, subagent, skill, hooks and permissions files, plus a `rulesync.jsonc` configuration file. Existing files are never overwritten.

`init` never creates a file through a symbolic link that leads outside the project (the current directory) or is dangling, so a cloned repository that commits `.rulesync -> ~/elsewhere` cannot make it write there. Such a sample file is skipped with a warning naming it, and the other files, `rulesync.jsonc` included, are still created. A file that already exists, or a symbolic link already occupying its path (dangling or not), counts as existing and is skipped without being written through. A `.rulesync` linked to a shared tree outside the project therefore keeps working: the samples it already has are kept, and the ones it lacks are reported rather than written there. A link that stays inside the project is written through.

### User-level defaults

The generated `rulesync.jsonc` starts from `"targets": ["codexcli", "claudecode", "opencode"]` and `"features": ["rules", "mcp", "subagents", "skills", "hooks", "permissions"]`. To seed every new project with your own set instead, put a `rulesync.jsonc` in the user config directory: `$XDG_CONFIG_HOME/rulesync/rulesync.jsonc`, which is `~/.config/rulesync/rulesync.jsonc` when `XDG_CONFIG_HOME` is unset (a relative `XDG_CONFIG_HOME` is ignored, as the XDG specification requires).

```jsonc
// ~/.config/rulesync/rulesync.jsonc
{
  "targets": ["claudecode", "cursor"],
  "features": ["rules", "skills"],
}
```

`init` copies only `targets` and `features` from that file; a key it omits keeps the built-in default, and the object form of `targets` is copied as-is (the top-level `features` key is then left out, since the per-target features live inside the object). Every other key is ignored: the file is a template for `init`, not a configuration layer — `generate` and the other commands read only the project's `rulesync.jsonc` and `rulesync.local.jsonc`. A user config that exists but fails to parse or schema validation (for example, an unknown target name in the array form of `targets`) makes `init` fail rather than silently writing the defaults. The command reports `Seeded targets and features from <path>` when the file was used (`seededFrom` in `--json` output).

## Generate Command

The `generate` command reads source files from one or more rulesync source trees (default: `<cwd>/.rulesync`; configurable via `--input-roots`) and writes AI tool configuration files to the output directories.

### Options

| Option                      | Description                                                                                                                                                                                                                                                                                                                                                                               | Default               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `--targets, -t <tools>`     | Comma-separated list of tools (e.g. `claudecode,copilot` or `*`)                                                                                                                                                                                                                                                                                                                          | From `rulesync.jsonc` |
| `--features, -f <features>` | Comma-separated list of features (rules, commands, subagents, skills, mcp, models, hooks, permissions, checks, workflows; deprecated: ignore)                                                                                                                                                                                                                                             | From `rulesync.jsonc` |
| `--input-roots <paths...>`  | Ordered list of rulesync source-tree directories (e.g. `.rulesync`, `.rulesync.local`). Each entry is a source tree itself — no `.rulesync/` join is applied. The first root is required; later roots are optional overlays and may be absent. Later entries override earlier ones for the same relative source path (currently `generate` only). Cannot be combined with `--input-root`. | `<cwd>/.rulesync`     |
| `--input-root <path>`       | **Deprecated.** Path to the PARENT directory of a `.rulesync/` source tree; kept for backward compatibility and expands internally to `--input-roots <path>/.rulesync`. Prefer `--input-roots`. Cannot be combined with it.                                                                                                                                                               | CWD                   |
| `--dry-run`                 | Show what would change without writing files                                                                                                                                                                                                                                                                                                                                              | `false`               |
| `--check`                   | Like `--dry-run` but exits with code 1 if files are not up to date                                                                                                                                                                                                                                                                                                                        | `false`               |
| `--diff`                    | With `--check` or `--dry-run`, also show what would change in each file; prints file content, which can include tokens (see [Dry Run](../guide/dry-run.md#--diff))                                                                                                                                                                                                                        | `false`               |
| `--strict`                  | Exit with code 1 when a target you named skips a feature you named, a target you named renders nothing at all, or a feature you named does not exist; other warnings do not change the exit code (see below)                                                                                                                                                                              | `false`               |
| `--global`                  | Generate for global (user-scope) configuration files                                                                                                                                                                                                                                                                                                                                      | `false`               |
| `--simulate-commands`       | Generate simulated commands for tools that do not support them natively                                                                                                                                                                                                                                                                                                                   | `false`               |
| `--simulate-subagents`      | Generate simulated subagents for tools that do not support them natively                                                                                                                                                                                                                                                                                                                  | `false`               |
| `--simulate-skills`         | Generate simulated skills for tools that do not support them natively                                                                                                                                                                                                                                                                                                                     | `false`               |
| `--delete`                  | Delete existing generated files before writing                                                                                                                                                                                                                                                                                                                                            | From `rulesync.jsonc` |
| `--retire-targets <tools>`  | Comma-separated list of tools the project no longer uses, or no longer uses the listed features for; deletes the outputs Rulesync manages for them (requires `--features`; see below)                                                                                                                                                                                                     | -                     |
| `--watch, -w`               | Keep running and regenerate whenever rulesync source files change                                                                                                                                                                                                                                                                                                                         | `false`               |
| `--config, -c <path>`       | Path to the configuration file to load (`rulesync.local.jsonc` next to it still overlays it)                                                                                                                                                                                                                                                                                              | `rulesync.jsonc`      |

> **Note on `--strict`:** Without it, a target that cannot render a feature
> (it does not support it, supports it only simulated, or only in the other
> scope) is skipped with a warning, and `generate` still exits 0 with that
> target's files missing. With `--strict` the run writes everything the other
> targets can render, then exits 1 with one line per skipped target and feature,
> for example `target 'agentsmd', feature 'commands': only supports simulated
> 'commands'. Use '--simulate-commands' to enable it.`. Only a target you named
> skipping a feature you named counts: targets or features that came only from
> `*` (`targets: ["*"]`, `-f "*"`) or from a default (the `rules` feature when
> no `features` are set) are still warned about but never fail the run. A
> misspelled feature fails it too, and so does a target you named that renders
> nothing at all, whatever its features are: a misspelled one, one without an
> output root in the object form of `outputRoots`, or a plugin packaging target
> with `--global`. Such a target is reported once. No other warning changes the
> exit code, except that of a [refused write](#refused-writes). With `--check`, the message also says whether the other
> files are up to date. Under `--json`, `error.details` holds the pairs as
> `skippedTargets` (without a `feature` for a target skipped as a whole), the misspelled features as `unknownFeatures`, and the run's
> `hasDiff`, `plan` and `refused`. With
> `--watch`, `--strict` fails the first run at startup; later runs only log the
> error and keep watching. The `generate` MCP tool takes the same `strict`
> option, and `generate()` reports the pairs as `skippedTargets` on its result.

#### Refused writes

`generate` leaves a file as it is, with a warning, when writing it could lose something: the project-root `AGENTS.md` while its Codex review section markers are malformed, Muse Code's `settings.json` while its lock cannot be held, or any file whose path leads out of the output root (or into version-control metadata such as `.git`) through a symbolic link. A skill directory is held back whole when any path in it is refused, and is listed by its `SKILL.md`. Such a file stays out of date, so the run writes everything else and then exits 1 with an error that names the files. `convert` does the same. A `--dry-run` only reports it and exits 0 (it does not try to take a lock, so it lists the write of Muse Code's file even where the lock then cannot be held), and `--watch` logs it and keeps watching. The `generate` and `convert` MCP tools do not fail on it: they list the files as `refused`.

Rulesync does not compare what a link out of the output root leads to, so the file counts even if its content happens to match. There are three ways out:

- Replace the link with a regular file, or remove it.
- Point it inside the output root.
- Leave the target out for that output root with the object form of `outputRoots`. In a monorepo that links `pkg/AGENTS.md -> ../AGENTS.md` on purpose, this generates `AGENTS.md` in the root only, and Claude Code's files in both:

  ```jsonc
  // rulesync.jsonc
  {
    "outputRoots": { "agentsmd": ".", "claudecode": [".", "pkg"] },
  }
  ```

  To leave out a single feature instead, generate that output root in a run of its own with `--output-roots` and `--features`.

The `config.yaml` that enables Hermes Agent's project plugins is the user's own, not the project's. Its root is `HERMES_HOME` or, without it, the home directory, so a link may lead anywhere inside that. When `~/.hermes` itself is a link that leads out of the home directory, the file is refused as described above, even if it already enables the plugins. Set `HERMES_HOME` to `~/.hermes` or to the directory it links to: that directory is then the root, and Hermes reads the same variable.

> **Note on `--check` and shared root files:** A root file that several targets
> write, such as `AGENTS.md`, is compared against its owner's output. The owner
> is the last target in `rulesync.jsonc` that generates rules, even when
> `--targets` selects a different target, and its output is built as
> `rulesync generate` with the same options but without `--targets` would
> build it. See
> [Target Order and File Conflicts](../guide/configuration.md#target-order-and-file-conflicts).

> **Retiring a target:** Leaving a tool out of `targets` (or out of
> `--targets`) never deletes its files — not even with `--delete` — because an
> omitted target only means "not processed in this run". To remove the outputs
> of a tool the project has dropped, name it and the features Rulesync
> generated for it explicitly:
>
> ```bash
> # rulesync.jsonc no longer lists cursor; Rulesync generated its rules and mcp
> rulesync generate --retire-targets cursor --features rules,mcp --dry-run   # preview
> rulesync generate --retire-targets cursor --features rules,mcp
> ```
>
> For each listed feature, Rulesync deletes the files it would sweep with
> `--delete` for that tool — the same managed paths, nothing else. Note that
> `--features` scopes the whole run, not only the retirement — except with the
> object form of `targets`, or when a retired tool is still configured (see
> below), where the run keeps each target's configured features and
> `--features` only names what to retire. The listed features apply to every
> retired tool, and a managed path is deleted even if you edited it by hand,
> so preview with `--dry-run` first.
>
> The same option retires a single feature of a tool the project keeps. Remove
> the feature from that tool's entry (or, with the array form of `targets`,
> from `features`, which drops it for every tool) and name the tool and the
> feature:
>
> ```bash
> # rulesync.jsonc: { "targets": { "claudecode": ["rules"] } } — mcp was removed
> rulesync generate --retire-targets claudecode --features mcp --dry-run
> rulesync generate --retire-targets claudecode --features mcp
> ```
>
> A tool that is still configured may only retire features it no longer
> generates; naming one it still generates is an error.
>
> - Unrelated files beside the managed paths stay, a shared file another tool
>   merges into (such as `.claude/settings.json`) is never removed, and a
>   hand-written legacy root Rulesync only reads (such as `.claude/CLAUDE.md`)
>   is kept.
> - A path a configured target writes in the same run (for example
>   `AGENTS.md` written by `codexcli` while `agentsmd` is retired) is kept.
> - Retirement is idempotent, so an interrupted run can simply be repeated.
>   `--check` fails while retired outputs remain, and `--json` lists the
>   retired paths among the deletions.
> - The option is CLI-only on purpose: retirement is a one-off migration step,
>   not a standing setting. It requires `--features` (without `*`), and cannot
>   be combined with `--targets` or `--watch`. A retired target may appear in
>   `targets` only if none of the listed features is configured for it.
> - Retirement is skipped with a warning in global mode, when the
>   configuration file declares targets the run does not cover, and when any
>   `.rulesync` source file could not be read.
> - With the object form of `outputRoots`, keep an entry for the retired
>   target so its outputs can be located.
> - With `"preserveUnownedSkills": true`, retiring `skills` removes only the
>   skill directories the current `.rulesync/skills/` sources generate for the
>   retired tool, matched with exactly the same spelling, case and Unicode
>   normalization included; any other skill there is kept. With a list of skill names
>   instead, it removes every skill of the retired tool except the named ones
>   that the current sources do not generate. A command written as a skill
>   (next point) counts as generated when its `SKILL.md` is exactly what the
>   current command generates.
> - Some tools get commands as skills (`warp`, `devin`, `kimi-code`, `copilot`,
>   `zed`, `antigravity-ide`, `antigravity-cli`, `codexcli`). Name both features,
>   `--features commands,skills`, to remove the directories of their current
>   commands. With only one of the two, those directories stay. A directory is
>   removed whole, with any file you added to it. One whose `SKILL.md` differs
>   from what the command generates is kept when `preserveUnownedSkills` is
>   set, and otherwise when it holds other files too, since it may be a skill
>   of your own with the same name. A `codexcli` command's directory carries a
>   marker, so an out-of-date one is removed as well, and one with added files
>   is kept.

> **Note on `--delete` and shared output directories:** Several targets write
> into one directory on purpose — `.agents/agents/`, `.agents/skills/`, and the
> rest of the cross-vendor roots. The orphan sweep runs only after every target
> and every feature in the run has written, and it skips any path the run itself
> produced, so one target never deletes a sibling's freshly written file and an
> already-synchronized tree stays a no-op under `--check`. What is swept is
> unchanged: a file in a generated directory that no `.rulesync/` source
> produces. A file whose name differs from a generated one only in case or in
> Unicode normalization is never swept, since on a case-insensitive file system
> it is the file just written; where the two are separate files, the run warns
> that the old one is still there instead.
>
> Takt's skills are the one target swept by file name rather than by directory
> (its rules, commands, and subagents are swept normally). They are flat files
> sharing a single `.takt/facets/knowledge/` root rather than each getting a
> directory of its own, so what the sweep removes there is a `.md` file directly
> under that root which no `.rulesync/skills/` source produces. The root itself
> and anything nested inside it are left alone. See [Takt](../tools/takt.md).
>
> Skill directories are swept from the inside as well, not only as whole
> directories. Deleting a supporting file from `.rulesync/skills/<name>/` while
> keeping the skill removes the generated copy on the next `generate --delete`,
> and `generate --check` reports such a leftover as out of date rather than
> passing — which matters most in a pre-commit hook, where an incremental
> generate would otherwise commit a stale copy of instructions an agent still
> reads. Two kinds of file inside a generated skill directory are never swept:
> **hidden entries** and **symbolic links**. A symbolic link is never
> Rulesync's, since the writer only ever creates real files. A hidden file may
> be — a hidden supporting file such as a `.env.example` is carried like any
> other — but a hidden name is also where your own files live (a `.gitkeep`, a
> `.env` with real values in it), and the sweep cannot tell the two apart, so a
> stale hidden supporting file is the one leftover it knowingly keeps: delete
> it by hand. A generated skill
> directory that is itself a symbolic link — to a vendored checkout, say — is
> not swept from the inside either: what it reads back was never Rulesync's
> output, and the run says so with a warning. Only files are swept, so a
> directory left empty by the sweep stays, and a run that could not read every
> supporting file its sources carry — one it lacked permission to open, or a
> tree past the limits a skill directory is walked to, each reported as a
> warning — sweeps no skill directory from the inside at all: with the source
> only partly read, a generated file it cannot account for may be one it still
> wants.
>
> When the output root also holds skills Rulesync does not manage, set
> `"preserveUnownedSkills": true` in `rulesync.jsonc`: `--delete` then keeps
> every whole skill this run did not generate and still sweeps inside the skill
> directories it generates (and `--check` still reports what that sweep would
> remove). A skill removed from `.rulesync/skills/` is then left behind too,
> since nothing records that Rulesync generated it. To have such a skill
> removed while still keeping specific third-party skills, set the option to a
> list of the skill names to keep instead, such as
> `"preserveUnownedSkills": ["lark-doc", "lark-wiki"]`: `--delete` then keeps
> only those and removes every other skill this run did not generate; see
> [Configuration](../guide/configuration.md).
>
> An output directory reached through a symbolic link that leads outside the
> output root — a checked-out `.cursor/commands -> ~/notes`, say — is not swept
> either: what the sweep would list there are files in the link's target, not
> Rulesync's output, so each one is kept, and every directory holding them is
> named once in a `Refusing to delete files in` warning, the same way a write
> through such a link is refused. A link into version-control metadata
> (`.git`, `.hg`, `.svn`, `.jj`) is refused the same way in every scope. At
> project scope, an output directory reached through any symbolic link — even
> one that stays inside the project, such as a committed `.claude/rules -> ..`
> or `.cursor -> .claude` — is not swept either, since a repository you cloned
> could otherwise point the sweep at your untracked files. With `--global`, a
> link that stays inside the output root (a dotfiles checkout linked into the
> home directory) is followed as usual, and an orphan that is itself a
> symbolic link is removed as a link, leaving its target untouched. A generated
> skill directory linked onto the output root itself is not written either, so
> its `SKILL.md` never overwrites a file in the root; and only a skill directory
> that lands directly below its own skills directory counts as the run's output
> as a whole, so one linked to an ancestor such as `.claude` does not keep the
> orphans under that ancestor from being swept.

> **Note on unreadable sources:** This applies to the single-file features —
> `mcp`, `hooks`, `permissions`, and `ignore` — each of which is generated from
> one `.rulesync/` file. When that file exists but cannot be read — malformed
> JSON/JSONC, or content the schema rejects — the problem is reported as an
> error, the feature produces no output, and `generate` exits non-zero, naming
> the affected features. Every other feature in the run still executes first, so
> one bad file does not hide the rest of the errors. Because that feature's
> output could not be regenerated, `--delete` also skips its orphan sweep,
> leaving the previously generated files in place rather than deleting
> configuration the run was unable to rewrite. Under `--watch` the failure is
> reported and the watcher keeps running, so saving a corrected source
> regenerates as usual.
>
> A source file that is simply absent is not an error: that feature just has
> nothing to generate, and the run succeeds — it is still logged, but it does
> not fail the run. Only genuine absence counts; a path that cannot even be
> checked (a permission error, a symlink loop, a symlink whose target is gone)
> is treated as unreadable, not as missing.
>
> The directory-based features handle an unparseable source file differently,
> and not uniformly. `subagents` and `checks` report it as a warning and skip
> that file, because their directories hold free-form Markdown that users also
> keep notes and READMEs in; the rest of the directory still generates and the
> run succeeds. `rules`, `commands`, and `skills` do not: an invalid frontmatter
> there aborts `generate` with that error and a non-zero exit, without the
> per-feature isolation described above.
>
> A source entry that exists but cannot be _read_ is never treated as deleted
> for any of them, warn-and-skip features included: a `.rulesync/` file or
> directory whose symbolic link no longer resolves, or an input root that
> cannot be resolved, stops the run rather than letting `--delete` sweep away
> what it was supposed to generate.

### Examples

```bash
# Generate all features for all configured tools
rulesync generate

# Generate rules for all tools
rulesync generate --targets "*" --features rules

# Generate from a shared source tree without cd-ing into it
rulesync generate --input-roots ~/.aiglobal/.rulesync --targets "*" --features rules

# Dry run: preview changes without writing
rulesync generate --dry-run --targets claudecode --features rules

# CI check: fail if generated files are not up to date
rulesync generate --check --targets "*" --features "*"

# Watch mode: regenerate on every change to the sources
rulesync generate --watch
```

### Mutation plan in JSON output

With the global `--json` flag, `generate` reports the files it wrote, the managed keys of shared configuration files it changed, and the orphans it deleted — or, under `--dry-run` and `--check`, would write, change and delete — as a versioned `plan`, next to the existing per-feature `features` summary:

```json
{
  "success": true,
  "command": "generate",
  "data": {
    "features": { "…": "…" },
    "plan": {
      "version": 4,
      "operations": [
        { "action": "write", "kind": "file", "feature": "mcp", "path": ".codex/config.toml" },
        {
          "action": "delete",
          "kind": "key",
          "feature": "mcp",
          "path": ".codex/config.toml",
          "key": "mcp_servers",
          "keyPath": ["mcp_servers"]
        },
        {
          "action": "write",
          "kind": "file",
          "feature": "permissions",
          "path": ".claude/settings.json"
        },
        {
          "action": "delete",
          "kind": "key",
          "feature": "permissions",
          "path": ".claude/settings.json",
          "key": "permissions",
          "keyPath": ["permissions", "deny"]
        },
        { "action": "write", "kind": "file", "feature": "rules", "path": "CLAUDE.md" },
        {
          "action": "delete",
          "kind": "file",
          "feature": "rules",
          "path": ".claude/rules/retired.md"
        },
        {
          "action": "delete",
          "kind": "directory",
          "feature": "skills",
          "path": ".claude/skills/retired"
        }
      ]
    }
  }
}
```

- `action` is `write` or `delete`; `kind` is `file`, `directory` or `key`. A deleted directory is listed once, by its own path, together with everything under it. Directory deletions, and file deletions of orphans, come from the `--delete` orphan sweep. A few file deletions are part of the write itself and are reported with or without `--delete`: a shared configuration file Rulesync takes its last content out of (see below), and a file whose presence alone changes the tool's behavior left with an empty payload (OpenHands' project `.openhands/hooks.json`). A `key` deletion is part of a shared file's write and is reported with or without `--delete` too.
- `path` is relative to the output root, with `/` separators, and the operation does not name the root. A path several targets write is listed once, and so is a relative path that stands for a file in each of several output roots (`--output-roots a b`, or a tool home override such as `HERMES_HOME`): run one output root at a time when a consumer has to tell them apart.
- The order is deterministic — features in summary order; within a feature, file writes, then key operations, then deletions; paths sorted, and key paths within a path, segment by segment — so a `--dry-run` plan can be compared operation by operation with the plan the following real run reports.
- A failing command's document carries no `data`, so when `--check` finds the tree out of date, a `.rulesync/` source could not be read, or a write was refused, the plan is reported as `error.details.plan` instead.
- `refused` (beside `plan`, as `error.details.refused` when a real run or `--check` fails on it, or `data.refused` otherwise) lists the files whose write was refused with a warning, as `{ "feature", "path" }` entries in the plan's feature order. Each `path` names the file the way its warning does: relative to the working directory when the file is inside it (with `/` separators, the plan's form for the default output root), absolute otherwise (in the platform's own form, `C:\…` on Windows), so the same file under two output roots (`--output-roots a,b`) is listed, and counted, for each. Such a file (or, for a file two features write, that feature's part of it) is left as it is although it is not what the run would make it, so `hasDiff` is `true` and both a real run and `--check` fail on it (see [Refused writes](#refused-writes)), but it is not a plan operation, since nothing is written or deleted for it. The list is empty when no write was refused.
- `hasFailedRemoval` (as `data.hasFailedRemoval`) is `true` when the `--delete` orphan sweep (or `--retire-targets`) could not delete a file or directory it decided on, `EACCES` say. Each such path is named in `warnings`, is not a plan operation, and keeps `hasDiff` `true`, since the outputs are not up to date; the command still succeeds. A `--dry-run` or `--check` run deletes nothing, so it is always `false` there.
- A shared configuration file Rulesync merges into (`.claude/settings.json`, `.codex/config.toml`, …) appears as a `write` of the whole file, followed by one `key` operation for each key the write adds or changes (`write`) or removes (`delete`). `keyPath` names the key as segments from the document root (a key name with a dot in it stays one segment), and `key` is its first, top-level segment. A top-level key Rulesync owns outright there is listed whole, as `[key]`, however little of it changes. So is a key whose entries the tool reads in order, where the same entries in another order decide differently, and a write that only reorders it is listed as a `write` of it too: `permission` in `opencode.json`, `.mimocode/mimocode.json`, `kilo.json` and fx's `~/.fx/settings.json`, `security` in `deepcode_config.json`, and `chat.tools.urls.autoApprove` and `chat.tools.edits.autoApprove` in `.vscode/settings.json`. `key` operations are listed only for a file under the path Rulesync declares it by: the `.jsonc` spellings of the OpenCode, MiMo Code and Kilo configs (`opencode.jsonc`, `.mimocode/mimocode.jsonc`, `kilo.jsonc` and their global twins) are listed as a `write` of the whole file alone, so a consumer that authorizes by key operations has to treat such a write as changing any key of the file. Removing the last MCP server from `.rulesync/mcp.jsonc`, for example, is a `delete` of `mcp_servers` in `.codex/config.toml` (and likewise for `.grok/config.toml`, `context_servers` in Zed's `settings.json`, `mcpServers` in `.augment/settings.json` and `~/.qoder/settings.json`, `mcp` in `crush.json`, `mcp_servers` in Pool's `settings.yaml`, `amp.mcpServers` in Amp's `settings.json`, `mcpServers` in `.qwen/settings.json`, `mcp` in `opencode.json`, `.mimocode/mimocode.json` and `kilo.json`, and an empty `mcp_servers` list in `.vibe/config.toml`; other targets still write an empty object there): the other keys of the file are kept as they are. When nothing at all is left in a project-scope shared file once its last managed key is gone — no other key, not even a comment — the file is deleted instead of being rewritten empty: the `key` deletion is followed by a `delete` of the `file`, and since Rulesync never creates such a file just to hold an empty payload, the next run leaves it absent. Global-scope files, files in a project whose output root is the home directory, and files that are themselves symbolic links are rewritten as before. A key Rulesync shares with the user at a deeper level — the merged `permissions` block of `.claude/settings.json`, for example — is listed at the deepest key the write touches, so dropping the last deny rule is a `delete` of `["permissions", "deny"]`, while a setting the user keeps beside it (`permissions.defaultMode`) is not listed because the write leaves it as it was. Objects (JSON objects, YAML mappings, TOML tables) are compared key by key; any other value, an array included, is compared whole. A key Rulesync adds to every file it writes when the file lacks it (the `$schema` editor pointer of `.claude/settings.json`, for example) is listed as a `write` under the first feature that writes the file in the run. A key two features write in the same run (the Hermes Agent `plugins` list) is listed under each feature that changes it. A `--dry-run` or `--check` run writes nothing, but whatever a later step reads of a file an earlier write of the same run would have changed or removed, it reads as that write would have left it, as the real run does, so several features merging into one file report the same operations in a preview as in the real run. The rewrites the `--delete` sweep itself makes to follow the files it removes — disabling the Hermes Agent commands plugin in its `config.yaml` (`plugins`) and retracting Goose slash commands from `~/.config/goose/config.yaml` (`slash_commands`) — are listed the same way, as `commands` writes, and counted with that feature's files. `version` is bumped whenever an operation gains a new `action` or `kind` value or an existing field changes meaning, so a consumer that authorizes operations should refuse a version it does not know. Version 2 added the `key` kind. Version 3 made a `file` deletion something a write can report too, with or without `--delete` (version 2 reported such a removal as a `write`). Version 4 added `keyPath`, and with it `key` operations below the top level of a key Rulesync merges into (version 3 listed only top-level keys Rulesync owns outright, so a `key` operation always meant the whole key).

### Watch mode

`generate --watch` runs one generation immediately and then keeps running, regenerating whenever the rulesync sources change. It is meant for iterating on rules, commands, subagents or skills without re-running the command by hand.

- **What is watched**: within each input root (`.rulesync/` by default, or every `inputRoots` entry), only the top-level entries `generate` reads: the `rules/`, `commands/`, `subagents/`, `skills/` and `checks/` directories (recursively), the `mcp`, `hooks` and `permissions` files in both their `.jsonc` and legacy `.json` spellings (plus the deprecated `.mcp.json`), and `.aiignore`. Everything else under the root is pruned, so churn in unrelated siblings such as `.git/` or `node_modules/` never triggers a regeneration even when the root is the project directory itself. Symbolic links inside a root are followed, as `generate` follows them, so a linked `rules/` directory reports edits to its targets; a link to a large tree (your home directory, say) makes the watcher walk all of it, so link only what the sources need. The configuration files next to the source tree (`rulesync.jsonc` and `rulesync.local.jsonc`, or the file passed to `--config`) are watched as well. Generated output is never watched, so a regeneration cannot re-trigger the watcher.
- **Debouncing**: bursts of file-system events (editor save storms, `git checkout` switching many files) are coalesced into a single regeneration after a short quiet period. Changes that arrive while a generation is running trigger exactly one follow-up run.
- **Errors keep the watcher alive**: a failing generation (e.g. invalid frontmatter saved mid-edit) is reported and watching continues; the process does not exit.
- **Configuration changes**: editing the configuration file triggers a regeneration, and the new values apply to it because the configuration is re-resolved on every run. The **set of watched paths is fixed at startup**, so changing `inputRoot`/`inputRoots` (or the location of the configuration file itself) requires restarting the command. A warning is printed whenever the configuration file changes as a reminder.
- **Incompatible flags**: `--watch` cannot be combined with `--check`, `--dry-run`, `--diff` or `--json`. The first two are one-shot verification modes, `--diff` only goes with one of them, and `--json` emits a single result document when the command exits, which never happens while watching.
- **Stopping**: `Ctrl+C` (`SIGINT`) or `SIGTERM` closes the watchers and exits normally.

### Tool home overrides win over the output root in global scope

Ten tools read their profile location from environment variables: Hermes Agent (`HERMES_HOME`), Kimi Code (`KIMI_CODE_HOME`), Kimchi (`KIMCHI_CODING_AGENT_DIR`), deepagents-cli (`DEEPAGENTS_HOME`), DeepSeek Harness (`DSH_HOME`), Freehand (`FREEHAND_HOME`), oh-my-pi (`OMP_PROFILE` / `PI_PROFILE`, `PI_CODING_AGENT_DIR` and `PI_CONFIG_DIR`, which together choose its agent directory), the Kiro CLI (`KIRO_HOME`, `kiro-cli` target only), Claude Code (`CLAUDE_CONFIG_DIR`, `claudecode` and `claudecode-legacy` targets), and Codex CLI (`CODEX_HOME`, `codexcli` target; skills and commands excepted). When one of them is set, `generate --global` and `convert --global` write that tool's output under it, **overriding both `outputRoots` and an explicit `--output-roots`** for that target. See [Supported Tools](./supported-tools.md) for what each profile root contains. This is deliberate — the variable names where the tool itself looks, so honoring the flag instead would produce files the tool never reads. Every other target still uses the configured output root. `--delete` follows the variable too: with `DSH_HOME` set, for example, it removes the skills and the `AGENTS.md` that no source generates from `$DSH_HOME`, and leaves the files under `~/.dsh` alone.

The override must be a usable directory: an empty value is ignored (the default profile location applies), and a value that is the filesystem root or an unnormalized path is rejected with an error naming the variable. `DEEPAGENTS_HOME` is additionally held to the spellings dcode itself accepts — an absolute path, or one beginning with `~/` (expanded against the home directory) — so a relative value, a bare `~`, or a `~user` form is rejected rather than resolved against the working directory, since dcode would refuse to start with it. The home directory itself (`DEEPAGENTS_HOME=~/`) is rejected for the same reason: a profile root owns everything beneath it, so that spelling would scatter the profile across your home. An oh-my-pi profile name that `omp` would refuse (anything not matching `^[a-z0-9][a-z0-9._-]{0,63}$`, `.`/`..`, a name ending in `.`, or a Windows reserved device name) is rejected the same way, and a relative `PI_CODING_AGENT_DIR` is resolved against the working directory, as `omp` does. `KIMCHI_CODING_AGENT_DIR` follows Kimchi: a leading `~` is expanded, a relative value is resolved against the working directory, and a value Kimchi derived itself (equal to `KIMCHI_CODING_AGENT_DIR_DERIVED`, as in a shell Kimchi started) is not an override; the home directory itself is rejected. A relative `FREEHAND_HOME` is resolved against the working directory too, with a warning, because Freehand resolves it against the directory it is started in.

`KIRO_HOME` follows Kiro's own rules instead of failing: Kiro [documents](https://kiro.dev/docs/configuration/) that it ignores a relative path, a filesystem root, the home directory, or one of its ancestors and uses `~/.kiro` instead, so Rulesync writes `~/.kiro` for those values too (`~` is not expanded, so `~/work` counts as relative). A usable value is the Kiro global directory itself, so the `.kiro` segment is dropped beneath it: `$KIRO_HOME/steering/`, `$KIRO_HOME/settings/mcp.json`, `$KIRO_HOME/settings/kiroignore`, `$KIRO_HOME/settings/permissions.yaml`, `$KIRO_HOME/prompts/`, `$KIRO_HOME/skills/`, `$KIRO_HOME/agents/` and `$KIRO_HOME/hooks/rulesync.json`. `import --global --targets kiro-cli` reads from the same directory, and writes the imported sources where an import from `~/.kiro` puts them; `--output-roots` decides neither location while `KIRO_HOME` is in effect. A global `kiro-cli` run whose `KIRO_HOME` equals or contains an input root, or lies inside its `.rulesync/` directory, is refused before anything is written, because the Kiro output would land among its own sources. Both paths are also compared with symbolic links resolved, so a link into `.rulesync/` is refused too. The check also applies when `kiro-cli` is only among the configuration files' targets, not in `--targets`, and the error then names those files. A dangling link is judged by where it points. Rulesync also falls back to `~/.kiro`, with a warning, for a value that reaches the home directory or one of its ancestors only through a symbolic link, or whose links cannot be resolved; Kiro has no such rule and still reads `KIRO_HOME`. The `kiro-ide` target and the deprecated `kiro` alias keep `~/.kiro`, because Kiro documents the variable only for the CLI's V3 harness.

`CLAUDE_CONFIG_DIR` relocates Claude Code's user configuration directory. Claude Code [documents](https://code.claude.com/docs/en/claude-directory#directory-locations) that the user settings, plugins and the `.claude.json` file then live in that directory instead of `~/.claude` and `~/.claude.json`, and that saved workflows and local scheduled tasks follow it too. Rulesync therefore writes `$CLAUDE_CONFIG_DIR/settings.json` (hooks, permissions and `language`), `$CLAUDE_CONFIG_DIR/.claude.json` (MCP servers), `$CLAUDE_CONFIG_DIR/workflows/` and `$CLAUDE_CONFIG_DIR/scheduled-tasks/` there. The rest of the user-level tree is not spelled out in the docs; Rulesync places it beneath the same directory, following Claude Code's behavior of reading its whole user configuration from there: `$CLAUDE_CONFIG_DIR/CLAUDE.md`, `$CLAUDE_CONFIG_DIR/rules/`, `$CLAUDE_CONFIG_DIR/skills/`, `$CLAUDE_CONFIG_DIR/agents/`, `$CLAUDE_CONFIG_DIR/commands/`, `$CLAUDE_CONFIG_DIR/output-styles/` and `$CLAUDE_CONFIG_DIR/loop.md`. A non-blank value is used with the `.claude` segment dropped beneath it; a relative value is resolved against the working directory, and a value that starts with a literal `~` (which neither Claude Code nor Rulesync expands) draws a warning. The home directory, one of its ancestors and the filesystem root are refused, also through a symbolic link, because the directory owns everything beneath it and `--delete` would sweep `commands/` and `skills/` straight in your home. `import --global --targets claudecode` reads from the same directory and writes the imported sources where an import from `~/.claude` puts them. A global Claude Code run whose `CLAUDE_CONFIG_DIR` equals, contains or lies inside an input root (the `.rulesync/` source directory), symbolic links resolved, is refused before anything is written. Project-scope output is unaffected. Apple documents `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig` as the configuration folder of Xcode's Claude Agent, and community reports describe Xcode pointing `CLAUDE_CONFIG_DIR` at it, so this is how to generate that agent's user-level configuration; see [Supported Tools](./supported-tools.md#claude-code-configuration-directory-claude_config_dir-and-xcode).

`CODEX_HOME` relocates Codex CLI's user configuration directory, `~/.codex` by default. Rulesync writes and reads `$CODEX_HOME/AGENTS.md`, `$CODEX_HOME/config.toml` (MCP servers and permissions), `$CODEX_HOME/hooks.json`, `$CODEX_HOME/rules/rulesync.rules` and `$CODEX_HOME/agents/*.toml`, all of which Codex loads from that directory. Skills, and commands (which are emitted as skills), stay in `~/.agents/skills/`: Codex resolves that directory from the home directory and ignores `CODEX_HOME` for it. **If you already have `CODEX_HOME` set, the global `codexcli` output goes there instead of `~/.codex`, which such a Codex never read.**

**Before the first run with `CODEX_HOME` set**, back the directory up or import it with `rulesync import --global --targets codexcli`, and preview with `rulesync generate --global --targets codexcli --dry-run`. What you or another tool wrote there by hand is not kept by default:

- `config.toml` is merged and never deleted, but its whole `mcp_servers` table is replaced unless `preserveUnownedMcpServers` is on.
- The `permissions` feature also sets `default_permissions` in `config.toml` to the profile it generates, so a default profile you chose yourself, such as a stricter one that extends `:read-only`, stays in the file but no longer applies. The generated profile is `[permissions.rulesync]`, which extends `:workspace` unless `codexcli.base_permission_profile` in the permissions source says otherwise. It replaces the baseline, the filesystem rules and the domain rules of an existing profile of that name. With `:danger-full-access` as the base, that profile becomes the default itself and `[permissions.rulesync]` is removed. `approval_policy` and `approvals_reviewer` get a default only when neither the file nor the source states them; an existing `approval_policy = "untrusted"`, which Codex no longer accepts, is replaced.
- `hooks.json` is replaced as a whole unless `preserveUnownedHooks` is on, so a hand-written guard hook is lost.
- `AGENTS.md` is replaced as a whole. `preserveUnmanagedRuleContent` keeps only what is outside its markers, so it does not protect a file without them on the first run.
- `rules/rulesync.rules` and an `agents/<name>.toml` of the same name as a generated subagent are overwritten.
- `--delete` also removes an `AGENTS.md`, a `hooks.json` and every `agents/*.toml` that no source generates, hand-written ones included.

Authentication, sessions, logs, `skills/`, `prompts/` and other files under `rules/` are never touched. Files generated under `~/.codex` earlier stay there.

Values are read as [Codex reads them](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/home-dir/src/lib.rs): an empty one counts as unset, any other is taken verbatim (`~` is not expanded), a relative one is resolved against the working directory, and one that does not name an existing directory is refused rather than created, because Codex refuses to start with it. Only `generate`, `import`, `convert` and `doctor` check that, and a run limited to skills or commands does not need the directory. A relative value draws a warning, because Codex resolves it against the directory it is started in. A value that names `~/.codex` itself changes nothing, also through a symbolic link, unless `~/.codex` links out of the home directory: name the real directory then, since a run confined to the home directory does not write through such a link. The home directory, one of its ancestors and the filesystem root are refused, and so is a directory that equals, contains or lies inside an input root; symbolic links are resolved for both checks. `import --global --targets codexcli` reads from the same directories and writes the imported sources where an import from `~/.codex` puts them. Project-scope output is unaffected; only the warnings about what the user-level `config.toml` adds to a project's permissions look at the relocated file. See [Supported Tools](./supported-tools.md#codex-cli-home-codex_home-and-xcode) for the Xcode example.

### Shared config files are never created empty

Some outputs are files Rulesync merges into rather than owns, because the tool (or you) keeps unrelated settings there: `.amp/settings.json(c)`, `.antigravity/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, `.codex/config.toml`, `.copilot/settings.json`, `.devin/config.json`, `.factory/settings.json`, `.github/copilot/settings.json`, `.grok/config.toml`, `.grok/sandbox.toml`, `.vibe/config.toml`, `.vscode/settings.json`, `.zcode/config.json`, `.zcode/cli/config.json`, `.zed/settings.json`, `kilo.json(c)`, `.mimocode/mimocode.json(c)`, `opencode.json(c)`, and `reasonix.toml`. These are deliberately **not** added to `.gitignore` by `rulesync gitignore`, so that settings you hand-author in them stay version-controlled.

Because they stay committable, `generate` will not **create** one of them just to hold an empty payload: if Rulesync has nothing to contribute (e.g. no permissions map to that tool), the file is left absent instead of being written as `{}`. A file that already exists is always rewritten as usual, so nothing you authored is dropped. Every other generated file is written even when empty, since for a file Rulesync owns its existence is part of the output.

### Comments in shared JSONC files are preserved

Several of those shared files are JSONC rather than JSON, because the tools themselves and their users put comments in them. `.vscode/settings.json`, `.amp/settings.json`, `.zed/settings.json`, `opencode.json(c)` and `kilo.json(c)` (with their global counterparts) are therefore written back as **edits to the existing text**: only the spans whose values actually changed are rewritten, so the comments, blank lines, and key order everywhere else in the file survive a regenerate, and a `generate` that computes the same content it wrote last time leaves the file byte-identical. A key that Rulesync drops takes its own line with it, but a comment on the line above it stays, because Rulesync cannot tell whether that note described the key or the file around it. A note written after a key on the same line belongs to that key: it is removed with the key, and it stays put when Rulesync adds a new key after it. New keys are appended at the end of the object that holds them, and the region the insert touches is re-indented to the file's own indentation — so an object written on a single line is expanded to one key per line when Rulesync adds to it.

Rulesync falls back to rewriting the whole document when there is nothing to preserve, nothing to edit against, or no way to edit safely: an empty file (the comments of a file that holds nothing else are kept, above the generated document); a file that does not parse (for `.vscode/settings.json`, `.amp/settings.json`, `.zed/settings.json`, `opencode.json(c)`, `kilo.json(c)` and `.mimocode/mimocode.json(c)` an unparsable file stops the command instead, rather than have Rulesync overwrite settings it could not read); a file whose root is not an object; a file using `__proto__`, `constructor` or `prototype` as a key (those keys are dropped from every document Rulesync parses, so they are removed rather than left behind); a file that states the same key twice, where an edit would land on the copy the tool itself ignores; a file so large, with so much of it changing, that editing it key by key would take longer than a rewrite is worth, whether the size is the file Rulesync starts from or the document it is taking (a machine-generated file with thousands of entries, all of them replaced, or a small file handed thousands of new ones); a file whose changed keys write more than about 200 KB of new text between them, indentation included, which costs more to re-indent than to write out; and a file the editor itself refuses, which it reports as an error rather than a result. Except for the empty file, every such whole-document rewrite is reported as a warning naming the file and the reason (once per file and reason per run), so a comment that goes missing is announced by the `generate` that dropped it rather than discovered in the next diff. The same goes for a single value that is removed or has to be written whole in a file otherwise edited in place — an MCP server Rulesync no longer generates, a list that changed, or a `permission` map the tool reads in order whose keys had to move: the comments inside it are lost, and a warning names the key and the file. Files in the other formats — JSON, YAML, TOML — are re-serialized as before, so comments in `.codex/config.toml` or `reasonix.toml` are still not retained.

A tool file may start with a UTF-8 byte order mark, as some Windows editors and PowerShell 5.1 write it: `generate` and `import` read it like any other file. `generate` keeps the mark where it edits the file in place, and writes every JSON file it writes whole without one, because a strict JSON parser refuses the mark. `generate --check` reports a JSON file as changed when the mark is all that has to go.

## Import Command

`rulesync import --targets <tool>` reads one tool's existing configuration and converts it into rulesync sources under `.rulesync/`.

`--output-root <dir>` names the directory the tool files are read from. In project mode, the imported sources are written to `.rulesync/` in the current working directory, for every target and feature, never to `<dir>/.rulesync/`: that is where `rulesync generate` reads them by default. For example, `rulesync import --targets claudecode --output-root ./packages/app` reads `./packages/app/CLAUDE.md` and writes `./.rulesync/rules/CLAUDE.md`. To write the files back to the same directory after editing the imported sources, run `rulesync generate --targets <tool> --output-roots <dir>` (for example `--output-roots ./packages/app`), so the round trip reads and writes the same tree.

In global mode (`--global`), the tool files are read from your home directory and the sources of every feature are written to `~/.rulesync/`, whichever directory you run the command from. The output names that directory, and a warning tells you when `rulesync generate` would read another one in the current directory. See [Importing your user-scope files](../guide/global-mode.md#importing-your-user-scope-files).

With `--json`, `destination` holds the path of the `.rulesync/` directory the sources were written to, in both modes.

A config file that is there but cannot be loaded (a malformed `opencode.json` or `.mcp.json`, for example) does not stop the import. It is reported with its path, once for each different reason however many features read it, the other files are imported, and the command then exits with code 1 and names the features that are incomplete. The same goes for a malformed hooks or permissions file (`.claude/settings.json`, for example), and, for most tools, for their main MCP file in JSON or JSONC when its root is not an object: the existing Rulesync source is then left as it is. A malformed command or subagent file is left out and the others of its kind are imported, except for a few formats where one bad file leaves out that whole feature, as a malformed rule or skill does for some tools. With `--json`, `success` is `false`, `error.message` holds the reasons, and `error.details` holds what `data` holds for a successful import, with a `loadFailures` list of each `reason` and its `features`. When another error stops the import, `error.details` still holds the `loadFailures` seen before it. The MCP server's import reports `success: false` in the same case. When every config file a feature reads is blank (empty, or nothing but whitespace), there is nothing to import: a warning names the files, `.rulesync/` is left as it is, and that is not an error. If the blank file took the place of another one of the same tool (Amp's `settings.jsonc` beside `settings.json`, or Copilot's `.mcp.json` beside `.vscode/mcp.json`), the warning also names the one that was not read. When any of them has content, a blank one that cannot be parsed is reported like a malformed file. When the parser does not say which of several files it failed on, the reason lists all of them and marks the blank ones, as in `one of a.json (blank), b.json`.

## Gitignore Command

The `gitignore` command adds generated AI tool configuration files to `.gitignore`. By default, it emits entries only for the tools listed in the `targets` of your `rulesync.jsonc` (controlled by the `gitignoreTargetsOnly` option, which defaults to `true`). Set `gitignoreTargetsOnly` to `false` to emit entries for all supported tools instead. You can also filter the output per-invocation with `--targets` / `--features`, which take precedence over the config.

You can route entries to `.gitattributes` instead by setting `gitignoreDestination` to `"gitattributes"` at root, tool, or tool × feature level. More specific settings take precedence.

Set `gitignoreDestination` to `"gitexclude"` to write entries to Git's untracked, repository-local exclude file (`$GIT_COMMON_DIR/info/exclude`, usually `.git/info/exclude`) instead of a tracked file — for example from `rulesync.local.jsonc`. The path is resolved with `git rev-parse --git-path info/exclude`, so linked worktrees are supported, and the command fails with an error when the project is not inside a Git repository or is not at the repository root. Only the rulesync-fenced block in the exclude file is rewritten, and the file is untouched unless an entry is routed there. Because `.gitignore` takes precedence over the exclude file, an entry shared with a target still routed to `"gitignore"` also stays in `.gitignore`. See [Configuration](../guide/configuration.md#per-feature-options) for details.

`gitignore` refuses to read or write `.gitignore` or `.gitattributes` when either is a symbolic link that leads outside the project (or a dangling link), so a cloned repository cannot make it append to a file elsewhere. A link that stays inside the project is written through. The `gitexclude` destination is located by Git and is not checked this way.

> **No `rulesync.jsonc` in the project?** Entries for all supported tools are emitted. `gitignoreTargetsOnly` is only applied when a config file exists, so users without a config still get useful `.gitignore` coverage.

> **`agentsmd` entries are always included.** Even when `gitignoreTargetsOnly` is `true` and `agentsmd` is not listed in `targets`, entries for `AGENTS.md` (and related paths) are appended automatically. Because `AGENTS.md` is a de facto standard file read by many AI tools regardless of the target set, its gitignore entries are emitted unconditionally to prevent accidental commits of generated rule files. To opt out of this behavior, pass an explicit `--targets` option that omits `agentsmd`.

### Options

| Option                      | Description                                                                                                  | Default                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| `--targets, -t <tools>`     | Comma-separated list of tools to include (e.g., `claudecode,copilot` or `*` for all)                         | Derived from `targets` / `gitignoreTargetsOnly` |
| `--features, -f <features>` | Comma-separated list of features to include (rules, commands, subagents, skills, ignore, mcp, hooks, checks) | `*` (all)                                       |

### Examples

```bash
# Add all entries (default)
rulesync gitignore

# Add entries for Claude Code only
rulesync gitignore --targets claudecode

# Add entries for multiple tools
rulesync gitignore --targets claudecode,copilot,cursor

# Add only rules and commands entries for Copilot
rulesync gitignore --targets copilot --features rules,commands
```

### Behavior

- **Common entries** (e.g., `.rulesync/rules/.curated/`, `.rulesync/skills/.curated/`, `rulesync.local.jsonc`) are always included regardless of filters.
- **General entries** (e.g., memories, settings) are always included when their target is selected.
- When re-running, all previously generated rulesync entries are removed before writing the new filtered set.

## Add Command

The `add` command can scaffold one Rulesync feature file or append one declarative source to `rulesync.jsonc`.

### Feature scaffolding

Use a feature keyword to create a valid, editable starter file:

```bash
# Named Markdown features
rulesync add rule --name overview
rulesync add command --name review-pr.md
rulesync add subagent --name planner
rulesync add skill --name project-context
rulesync add check --name security

# Singleton features
rulesync add mcp
rulesync add hooks
rulesync add permissions

# Deprecated compatibility scaffold; prefer permissions
rulesync add ignore
```

Named features accept a name with or without the `.md` suffix. Skills use the directory layout `.rulesync/skills/<name>/SKILL.md`; the other named features create `<name>.md` in their canonical Rulesync directory. Names cannot contain path separators.

When the target file exists, interactive execution asks before replacing it. Declining leaves the file unchanged. JSON, silent, and non-interactive execution fail safely; pass `--force` to overwrite explicitly. Singleton scaffolds recognize supported JSONC and legacy variants and replace the effective existing file instead of creating a shadowed canonical file.

Feature keywords are reserved when no source-specific option is present. To add a source whose identifier is also a feature keyword, provide a source option that makes the intent explicit, such as `rulesync add skill --transport npm`.

### Declarative sources

For any other source identifier, `add` appends one source to `rulesync.jsonc` and immediately runs the declarative source resolver. It preserves JSONC comments, installs selected rules, commands, and subagents into `.rulesync/rules/.curated/`, `.rulesync/commands/.curated/`, and `.rulesync/subagents/.curated/`, installs selected skills into `.rulesync/skills/.curated/`, and updates `rulesync.lock` or `rulesync-npm.lock.json`.

```bash
# GitHub source (default transport)
rulesync add anthropics/skills --skills skill-creator

# Rules only; direct .md files are selected from rules/
rulesync add acme/ai-standards --rules testing-guidelines,typescript-conventions

# Rules and skills from separate paths in one source
rulesync add acme/ai-assets --rules "*" --rules-path exports/rules --skills review-pr --path exports/skills

# Commands and subagents; direct .md files are selected from commands/ and subagents/
rulesync add acme/ai-assets --commands review,release --subagents "*" --subagents-path exports/agents

# Any Git remote through the git CLI
rulesync add https://example.com/team/skills.git --transport git --ref main --path skills

# npm-compatible registry
rulesync add @acme/skill-package --transport npm --registry https://registry.npmjs.org
```

The selected configuration file must already exist. Run `rulesync init` first, or pass `--config <path>`. Adding a source whose normalized source identity is already present fails instead of silently creating duplicate lockfile entries; edit the existing entry when changing its options.

The operation fetches only the source being added; existing declarations are not re-fetched. Existing sources must already be locked and installed, otherwise run `rulesync install` first. The operation is transactional: if the new source fails to install, Rulesync restores the manifest, source lockfiles, and the curated rules, skills, commands, and subagents to their pre-command state.

| Option                    | Description                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `--name <name>`           | Name for a rule, command, subagent, skill, or check scaffold                                              |
| `--force`                 | Replace an existing scaffold file without prompting                                                       |
| `--skills <skills>`       | Comma-separated skill names. `*` selects all skills.                                                      |
| `--rules <rules>`         | Comma-separated rule names. Names may omit `.md`; `*` selects direct `.md` files under rulesPath.         |
| `--commands <names>`      | Comma-separated command names, selected like `--rules` from commandsPath                                  |
| `--subagents <names>`     | Comma-separated subagent names, selected like `--rules` from subagentsPath                                |
| `--transport <type>`      | `github` (default), `git`, or experimental `npm`                                                          |
| `--ref <ref>`             | Git ref, npm version, or npm dist-tag                                                                     |
| `--path <path>`           | Skills path within the source; defaults to `skills`                                                       |
| `--rules-path <path>`     | Rules path within the source; defaults to `rules`                                                         |
| `--commands-path <path>`  | Commands path within the source; defaults to `commands`                                                   |
| `--subagents-path <path>` | Subagents path within the source; defaults to `subagents`                                                 |
| `--registry <url>`        | npm-compatible registry URL                                                                               |
| `--token-env <name>`      | Environment variable containing the npm registry token (`NPM_TOKEN`, `NODE_AUTH_TOKEN`, or `*_NPM_TOKEN`) |
| `--token <token>`         | GitHub token for private repositories                                                                     |
| `--config <path>`         | Configuration file to edit (default: `rulesync.jsonc`)                                                    |

When none of `--skills`, `--rules`, `--commands`, and `--subagents` is provided, all skills are installed for backward compatibility. Providing only `--rules`, `--commands`, or `--subagents` installs no skills.

## Fetch Command

The `fetch` command allows you to fetch configuration files directly from a Git repository (GitHub/GitLab).

> [!NOTE]
> This feature is in development and may change in future releases.

**Note:** The fetch command searches for feature directories (`rules/`, `commands/`, `skills/`, `subagents/`, etc.) directly at the specified path, without requiring a `.rulesync/` directory structure. This allows fetching from external repositories like `vercel-labs/agent-skills` or `anthropics/skills`.

### Source Formats

```bash
# Full URL format
rulesync fetch https://github.com/owner/repo
rulesync fetch https://github.com/owner/repo/tree/branch
rulesync fetch https://github.com/owner/repo/tree/branch/path/to/subdir
rulesync fetch https://gitlab.com/owner/repo  # GitLab (planned)

# Prefix format
rulesync fetch github:owner/repo
rulesync fetch gitlab:owner/repo              # GitLab (planned)

# Shorthand format (defaults to GitHub)
rulesync fetch owner/repo
rulesync fetch owner/repo@ref        # Specify branch/tag/commit
rulesync fetch owner/repo:path       # Specify subdirectory
rulesync fetch owner/repo@ref:path   # Both ref and path
```

### Options

| Option                  | Description                                                                                                                                                           | Default                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `--target, -t <target>` | Target format to interpret files as (e.g., 'rulesync', 'claudecode')                                                                                                  | `rulesync`                       |
| `--features <features>` | Comma-separated features to fetch (rules, commands, subagents, skills, ignore, mcp, models, hooks, permissions, checks, workflows)                                    | `skills`                         |
| `--output <dir>`        | Output directory relative to project root                                                                                                                             | `.rulesync`                      |
| `--conflict <strategy>` | Conflict resolution: `overwrite` or `skip`                                                                                                                            | `overwrite`                      |
| `--no-prune`            | Keep local files inside a fetched skill directory that the remote skill no longer has                                                                                 | Pruning is on                    |
| `--ref <ref>`           | Git ref (branch/tag/commit) to fetch from                                                                                                                             | Default branch                   |
| `--path <path>`         | Subdirectory in the repository                                                                                                                                        | `.` (root)                       |
| `--skills <skills>`     | Comma-separated skill names to fetch (requires the skills feature)                                                                                                    | All skills                       |
| `--interactive, -i`     | Interactively select skills to fetch via a checkbox prompt; nothing is selected initially, press `<a>` to select/deselect all (requires the skills feature and a TTY) | Disabled                         |
| `--token <token>`       | Git provider token for private repositories                                                                                                                           | `GITHUB_TOKEN` or `GH_TOKEN` env |

### Single-File Features

`mcp`, `hooks` and `permissions` each have one source file that can be spelled several ways — the recommended `mcp.jsonc`, `hooks.jsonc` and `permissions.jsonc`, and the legacy `mcp.json` (plus the deprecated `.mcp.json`), `hooks.json` and `permissions.json` — and `generate` reads the first that exists, in that order. `fetch` follows the same precedence on both sides. From the remote, only the file `generate` would read is fetched, so a remote that ships both `hooks.jsonc` and `hooks.json` contributes only `hooks.jsonc`. Locally, it is written over the source already in effect: a remote `mcp.jsonc` fetched into a project that has only `.rulesync/mcp.json` replaces `mcp.json` rather than landing beside it and taking over, and with no local source it keeps its remote name. The remote content is written as it is, so a local `mcp.json` (or `hooks.json`, `permissions.json`) may end up holding JSONC — comments and trailing commas — which Rulesync reads without trouble, since every spelling is parsed as JSONC; other tools that read the file as strict JSON may not. Both the remote file left out and the change of destination are logged. `--conflict skip` therefore leaves the feature alone whenever any local spelling of its source exists. The same holds with a tool-format `--target`: an MCP or hooks source converted from the tool's files is always named with the recommended spelling (`.rulesync/mcp.jsonc` from a fetched `.mcp.json` with `--target claudecode`, or `.rulesync/hooks.jsonc` from a fetched `hooks.json` with a target that keeps its hooks there, such as `devin-plugin`), and it is written over the local spelling in effect instead, so with `--output .` a project that keeps `.rulesync/mcp.json` has that file skipped or replaced, never a new `mcp.jsonc` placed beside it.

### Tool-Format Targets

With a tool-format `--target`, `fetch` reads the fetched files as `import` reads that tool's files and writes the result into the output directory as it is, without the checks `generate` runs when it reads them: a fetched hook whose `failClosed` is not a boolean, for example, makes `generate` fail until it is fixed.

### Executable Bits

Skills can ship scripts that agents are expected to run. The GitHub contents API that `fetch` downloads from carries no file mode, so when a run fetches a skill's supporting files `fetch` reads the repository tree once and marks every such file that git records as executable (`100755`) with mode `0755` after writing it (a rules-only fetch makes no tree request); `rulesync generate` then carries that bit into each generated skill directory. Two warnings cover the cases where this cannot be done: a tree listing GitHub cut short (very large repositories), and a tree that could not be read at all. In both cases the files are still fetched, without the bit, and the warning names the file modes as what was lost so you can `chmod` them yourself.

### Download Limits

`fetch` and every `install` mode that downloads through the GitHub API read at most 64MB of one answer, counted after decompression, and give up on a larger one. A single file may be at most 10MB. A file that arrives with less content than the repository's listing says it has, such as an empty body for a file that is not empty, fails with `Incomplete download of ...` instead of being written. The one exception is a file of a skill in the default `install` mode, which is not checked for this.

### Pruning Fetched Skill Directories

A skill is a directory (`skills/<name>/SKILL.md` plus its supporting files), not a single file. When the upstream skill drops or renames a file, an additive fetch would leave the old local copy in place, and the directory would become a mixture of the current upstream files and orphaned leftovers. Agents read whatever is in the directory, so a stale reference or an outdated script keeps steering them long after upstream removed it.

**The remote skill is therefore the source of truth: by default, `fetch` deletes files inside the skill directories it fetched that the remote does not have.** Every deletion is listed in the summary, so the destructive part of the command is never silent:

```text
Fetched from anthropics/skills@main:
  ✓ skills/pdf/SKILL.md (overwritten)
  ✗ skills/pdf/reference.md (deleted - no longer in the remote skill)

Summary: 1 overwritten, 1 deleted
```

Rulesync also warns separately whenever a run deleted anything, so the one part of the command that cannot be undone is not left to be spotted among the rest of the summary.

> [!WARNING]
> Pruning removes **any** file in a fetched skill directory that the remote does not have — including one you added yourself. That is what "mirror the remote" means. Keep your own material outside the skill directories you fetch, or pass `--no-prune`.
>
> This applies to whatever `--output` points at. `--output .` makes the fetched skill directories your project's own `skills/`, so a fetch there prunes the skills you maintain by hand. Fetch into the default `.rulesync/` unless you really mean to mirror a remote repository into your project root.

The scope is deliberately narrow:

- Only the `skills/<name>/` directories fetched in **this** run are pruned. A skill left out by `--skills` or `--interactive` is untouched.
- Other features (`rules/`, `commands/`, `subagents/`, …) are never pruned — the issue only exists for directory-based skills.
- Directories the remote skill no longer has are removed as well, and are listed in the summary under their own name with a trailing slash.
- Symbolic links are unlinked, never followed: a link inside a skill directory can only ever lose the link itself, never whatever it points at. A skill directory that is **itself** a symbolic link (one that stays inside the project, see [Symbolic Links Out of the Project](#symbolic-links-out-of-the-project)) is not pruned at all, since deleting through it would reach outside the output directory; Rulesync warns and leaves it alone. The same goes for a skill directory reached through any symbolic link on the way, such as a `.rulesync` or `.rulesync/skills` linked elsewhere in the project: a repository you cloned could otherwise point the prune at your untracked files.
- A local file that the filesystem holds as the same file as one just fetched — a second name for it on a case-insensitive or Unicode-normalizing filesystem, or a hard link — is kept, even though the remote list does not carry that name. The same applies to a symbolic link that resolves to a file or directory this run wrote: it is kept rather than unlinked, since the fetch may have written through it.
- A skill directory Rulesync cannot read or delete from — a permission it does not hold, a disk that gave out — stops that skill's prune where it failed rather than the whole fetch. Rulesync warns, still lists whatever it had already deleted, and moves on to the next skill.
- Nothing more than 15 directories below the skill directory is pruned. That is a limit on the local walk, deep enough that a fetched tree stays well inside it; Rulesync warns and leaves anything deeper alone.
- A skill directory whose name ends in a dot or an ASCII space, whose name has the `NAME~1` shape of a Windows short name, or whose name is a Windows reserved device name such as `NUL` or `COM1`, is never fetched in the first place (see [Skill Names That Look Alike](#skill-names-that-look-alike)), so there is nothing of it to prune. A local directory of such a name is left exactly as it was. A file _inside_ a skill whose own path has such a segment is skipped on its own (see [Remote Paths Windows Reads Differently](#remote-paths-windows-reads-differently)), and the skill it belongs to is then not pruned in that run.
- A skill directory whose name differs from another in `skills/` — one that was already there, or one this same fetch just wrote — only in ways some filesystems ignore — its case, or whether an accented letter is written composed or decomposed — is not pruned either, for the same reason: macOS and Windows resolve `skills/PDF` to an existing `skills/pdf`, and macOS resolves a decomposed name to the composed directory of the same name, so pruning it would judge the local skill's own files stale.
- A skill whose remote listing came back incomplete — GitHub caps a directory listing at 1,000 entries, and entries such as symlinks and submodules cannot be fetched — is not pruned either. Rulesync warns instead, because a local file that upstream still ships cannot be told apart from one it dropped.
- `--conflict skip` disables pruning. That flag says to leave existing local files alone, and it also means the local copies are not this run's output, so they cannot be judged against the remote list.
- `--target <tool>` never prunes, because that conversion path does not fetch skills at all.

Pass `--no-prune` to get the old purely additive behavior.

#### Remote Paths Windows Reads Differently

A backslash is an ordinary character in a filename on Linux and macOS, and a directory separator on Windows. A colon is ordinary too here, and on Windows it separates a file from one of its alternate data streams, so `skills/pdf::$INDEX_ALLOCATION` is another way of writing `skills/pdf` rather than a directory of its own. A remote file whose path contains either character therefore names one file on some systems and something else on others, so `fetch` skips it and warns rather than picking an interpretation. The rest of the fetch continues normally.

The same applies, segment by segment, to every path `fetch` writes — a rules file, a directory inside a skill, the file at the end of the path — when a segment is one Windows resolves to a different name: a segment ending in a dot or an ASCII space, which Windows strips, so `skills/deploy/references/notes.` is the existing `notes` there; one shaped like a `NAME~1` 8.3 short name, such as `scripts~1/run.sh`, which opens whatever long name it stands for; or a reserved device name — `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`, in any case and with any extension, so `nul.md` and `con.sh` count, as do `nul .md` with a space before the extension and `com¹` with a superscript digit, both of which Windows reads as the device — which is not a file there at all but the device itself. Such a file would land beside, or on top of, a sibling the repository never published, so it is skipped with a warning that quotes the segment as it is (a trailing space would not show otherwise), on every platform and not only on Windows, because the same output directory may be checked out on several. A skill directory of such a name is handled one level up, by dropping the whole skill (see [Skill Names That Look Alike](#skill-names-that-look-alike)).

Because the skipped file is still part of the remote skill, the skill directory it came from is not pruned in that run either — a local copy of a file the remote still ships would otherwise be indistinguishable from one it dropped.

#### Skill Names That Look Alike

A repository can publish two skill directories whose names a terminal draws the same way — `skill` spelled with a Cyrillic `ѕ`, or the fullwidth `ｓｋｉｌｌ` beside the plain one. Each is still a separate entry with its own name, so a selection writes exactly the directories that were checked; the risk is only that an entry cannot be told apart by sight from what it appears to be — another entry, a skill you already have, or the plainer, shorter name its own row reads as.

The interactive prompt therefore prefixes such an entry with `[!]` and the reason, ahead of the name itself:

```text
? Select skills to fetch (press <a> to select/deselect all)
 ◯ pdf
 ◯ [!] another entry differs from it only by lookalike letters — skill
 ◯ [!] another entry differs from it only by lookalike letters; mi… — ѕkill
```

The mark comes first so that a name — which the remote repository chooses — cannot be spelled to look like a mark of its own, or reorder one away. A label wider than one line is shortened with an ellipsis for the same reason; the budget is measured in terminal columns, so a name of ideographic spaces cannot buy extra width by being few characters, and it is taken from the terminal the prompt is drawn in — the window's own width, less the five columns the pointer and the checkbox can take between them, and never more than 72 — so a pane split in half shortens the labels along with it. A terminal that does not say how wide it is counts as whatever the `CLI_WIDTH` environment variable says, and as 80 columns when that is unset too, and no terminal shortens a label below 16: past that a row would be an ellipsis and little else, so in a narrower window the prompt cuts the whole row at the edge instead. The name is measured first and the reasons take the room that is left, which is why the second label above is cut: a cut takes the reasons from the tail, and the mark and the start of the first reason always survive. Two entries whose labels read alike are numbered — `(1) `, `(2) `, in front for the same reason the mark is — so they stay distinct. That covers labels shortened into the same text, and equally `git` beside `ɡit`, where both rows carry the same note and the names are one shape: the numbers do not say which row is which, but they do say there are two of them, and the value behind a label is untouched, so a shortened entry still selects the skill it names. A name that itself begins the way a marked row does is given a mark of its own saying so — judged by the shape it is drawn in rather than the characters it is spelled with, so `(l)` and a `[ǃ]` written with U+01C3 LATIN LETTER RETROFLEX CLICK are marked alongside the plain `(1)` and `[!]`.

An entry is marked for any of seven reasons:

- **The name carries more whitespace than the row shows.** This reason is written first: the picker cuts an overlong note from its tail, and every other reason says the row may be taken for another one, which can still be checked by eye, while this one says the row itself reaches further than it shows. A run of whitespace is drawn as one gap however long it is, and whitespace at either end of a name is drawn as nothing at all, so ` pdf` and `pdf  reader` reach past what can be seen of them. Both halves of a pair like `pdf` and ` pdf` are already marked as sharing a display form; this reason is what marks the padded name when it is alone on the list. A single blank inside a name that is merely not the plain space is not marked here: it is drawn, so it is a question of which character was chosen rather than of how far the name reaches, and the reason below answers that one. At the start it is marked like any other blank, since there the question is not which character was chosen but that the name reaches past where it appears to end. At the end the same holds for every blank but the ASCII space: a name ending in that, or in a dot, is a name Windows folds onto another, and is dropped rather than marked (see below).
- **The name carries a mark drawn over the character before it.** An enclosing mark — the box of a keycap, U+20E3, or an enclosing circle, U+20DD — is drawn over the character in front of it and takes no column of its own, so `pdf` with one after it occupies the three columns of `pdf` and is a fourth directory underneath. It is drawn, so the name is offered rather than dropped, and marked whether or not a plain `pdf` is on the list. The one place such a mark belongs is an emoji keycap — `1️⃣`, spelled as UTS #51 spells it — which is not marked; every other enclosing mark is. Only enclosing marks count: the combining accents and vowel signs Vietnamese, Devanagari and Arabic are written with are ordinary and are left alone. Listed second, after the whitespace reason, for the same reason that one is first.
- **The name carries a character drawn as a plain space.** A blank that a terminal draws in one column, exactly as it draws the plain space, without being one: U+00A0 NO-BREAK SPACE, U+1680 OGHAM SPACE MARK, the U+2000–U+200A quads and spaces, U+202F NARROW NO-BREAK SPACE and U+205F MEDIUM MATHEMATICAL SPACE. `pdf` and `reader` joined by one of those reads on screen as exactly `pdf reader`, and because names are compared with their whitespace collapsed and normalized, the pair is already reported when the plain spelling is on the list — this reason is what marks the substitution when it is alone there, the same case the lookalike tables cover for U+2010 HYPHEN. U+3000 IDEOGRAPHIC SPACE is not marked: it is two columns wide, so the row it is printed on tells it apart, and an ordinary `設定 ガイド` written with it is left alone. Listed third, after the mark reason, for the same reason those two come first: it says what the row itself is drawn as, whatever else is on the list.
- **Another entry has the same display form.** Names are compared with their hidden characters removed, normalized (NFKC), their whitespace collapsed, and lowercased, so `Skill`, `skill`, ` skill` and the fullwidth `ｓｋｉｌｌ` all collide.
- **Another entry differs from it only by lookalike letters.** Two names that read the same once each character is replaced by the Latin letter it is drawn as — `copy` beside the same word spelled entirely in Cyrillic. A name does not have to leave the Latin alphabet to qualify: `c0py` with a zero, `ruIes` with a capital I for the l, `Ⅰist` with the Roman numeral one, and `git` with the script `ɡ` or the dotless `ı` are all marked against the plain spelling. Two letters drawn as one count as well — `forrnat` for `format`, `revievv` for `review` — which no table of single characters can see. `cl` for `d` is left out of that short list on purpose: it opens too many ordinary words, and folding it would report `clone` against a `done` you happen to have. The separator counts too, since nearly every skill name is kebab-case and a name that swaps only its hyphen for U+2010 HYPHEN — drawn identically, belonging to no script, and left alone by the compatibility normalization — would otherwise pass every check as plain ASCII. Neither name mixes scripts on its own, so this pair is visible only by comparing the two.
- **The name reads as Latin letters but is written in another script.** Every letter of it is drawn as a Latin one without being Latin, which is the whole-script confusable of UTS #39: `copy` spelled with four Cyrillic letters is marked even when no Latin `copy` is on the list. This check uses the narrower list of letters that are drawn as a _lowercase_ Latin letter while being lowercase themselves, so an ordinary Russian or Greek word — `текст`, `κατα` — is not marked: its letters are ones whose capitals resemble Latin capitals, which is not the same thing. Cherokee, Coptic, Lisu, Osage, Deseret and Tifinagh are taken whole instead of letter by letter — a name written in nothing but one of them is marked — since those alphabets are drawn in Latin letter shapes throughout. Canadian Aboriginal Syllabics and Vai are not: their letters are shapes of their own, so a name in either reads as nothing Latin, and only a mixture with Latin is marked.
- **The name mixes scripts.** A single name built from scripts that share letter shapes, such as `good` with a Cyrillic `о`. The alphabets treated as lookalikes are Latin, Cyrillic, Greek, Armenian, Cherokee, Coptic, Lisu, Canadian Aboriginal Syllabics, Osage, Deseret, Vai and Tifinagh, which are among the ones UTS #39 records as confusable with each other. Japanese, Korean and Chinese names mix scripts by nature and routinely carry Latin, so those combinations are not marked, and neither is Latin beside a script that shares no shapes with it.

The display-form and lookalike reasons are asked of the skills already in the output directory as well as of the other entries, and say `a local skill` in place of `another entry` when that is where the twin is. Without that comparison a repository publishing only the imitation — `dep1oy` against a `deploy` you have had for months — is a single plain-ASCII name in one script with nothing on the list to compare it against, and every check stays quiet. A local skill that names the directory an entry would be written into is the skill that entry would refresh rather than one imitating it, so it is not a collision and is not marked; a second fetch of the same repository is therefore as quiet as the first. Where the two spellings differ only in case, or only in how the name is composed in Unicode, whether they name one directory is the filesystem's answer rather than the listing's — macOS and Windows resolve `skills/PDF` to an existing `skills/pdf`, Linux does not — so Rulesync asks it, and marks the pair only where they really are two directories — and only where the two also read alike, so that a local skill a _second_ entry imitates keeps its place in the comparison while the first entry refreshes it. A fullwidth `ｐｄｆ` is a second directory everywhere and is always marked. Where both another entry and a local skill collide with a name, the entry is the one named, since that is the pair you can compare on screen.

A `fetch` that shows no prompt — a plain one, or one selecting with `--skills` — prints the same reasons as a warning listing the names they apply to, so a scripted run is told what an interactive one would have been shown. The names are judged against everything the repository publishes and everything already in the output directory, as the prompt judges them, and listed for what the run actually writes: `--skills c0py` is told that the name reads like another entry even though the `copy` that makes it so was never fetched.

The mark is display-only: it never removes a skill from the list. It is also not a complete answer — the table of lookalike letters holds the common pairs rather than every one, and a name written entirely in a script the table does not map is compared against nothing — so treat it as a hint to look closer, not as a guarantee that unmarked entries are distinct.

Names that cannot be shown honestly at all are a separate case: a skill directory whose name carries a control character, one that draws as nothing — a zero-width space, a Hangul filler, a braille blank — or one that draws as nothing but blank space or combining marks with no letter to sit on is dropped rather than marked, with a warning naming it in stripped form. So is a name that merely begins with a combining mark: the mark is drawn over whatever the terminal printed before the name — the checkbox, the quote around a name in a warning — and the name reads as the letters after it, which is what the warning shows. That drop applies to every `fetch`, including a plain one with neither `--skills` nor `--interactive`, because such a directory on disk cannot be told from the plain name it imitates in any line Rulesync prints.

A name that Windows resolves to a different directory is dropped the same way, with a warning that quotes it as it is: a skill directory whose name ends in a dot or an ASCII space — Windows strips both when it opens a path, so `deploy.` is the existing `deploy` there; any other trailing blank it keeps, so a name ending in a no-break or an ideographic space is fetched and only marked — whose name has the `NAME~1` shape of an 8.3 short name, which on a volume that generates short names opens whatever long name it stands for, or whose name is a reserved device name — `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9` or `LPT1`–`LPT9`, in any case and with any extension, so `nul.md` counts, and so do `nul .md` and `com¹` — which cannot be a directory there at all. Such a name reads as one directory and is written into another, so with the default `--conflict overwrite` it would replace the files of a local skill the repository never published. The drop applies on every platform, not only on Windows, because the same output directory may be checked out on several; a repository that ships `deploy.` and `deploy` side by side loses only the first. The shape only counts at the end of a name, and the reservation only on the whole name before its first dot (spaces before that dot dropped first), so `data~2parser`, `v1.0`, `console` and `com10` are ordinary names and are fetched. The segments below the skill directory are held to the same shapes file by file (see [Remote Paths Windows Reads Differently](#remote-paths-windows-reads-differently)).

A zero-width joiner or a variation selector is dropped only where it hides something. It is kept beside the scripts that are written with one — the Arabic family, the Indic scripts, Mongolian — and beside the pictographs an emoji sequence is built from; anywhere else it can be nothing but padding, so `pdf` with a joiner in it is dropped, and so is `設定` with one between its two characters. Standing where its own script puts it — a Persian or Indic name written with a zero-width non-joiner, an emoji name built from a chain of joiners — it is left alone and the name is fetched normally. A joiner is held to both of its neighbors, since it exists to bind two characters: a name that merely ends in one is a second directory drawn exactly like the name beside it, and is dropped. A variation selector is held only to the character before it, which is the one whose form it selects, so an emoji name may end in one. The keycap sequences — `1️⃣`, `#️⃣`, `*️⃣`, spelled as UTS #51 spells them: one of `0`–`9`, `#` or `*`, then U+FE0F, then U+20E3 — are matched whole, since what they are built on is a digit or an ASCII sign rather than a pictograph. Only the whole sequence is kept: a digit followed by a variation selector with no enclosing keycap behind it is padding still, and is dropped still.

#### Remote Paths in Rulesync's Output

Path names come from the remote repository, so every one that Rulesync prints — the fetch summary, warnings, and debug lines — has its control characters stripped first. A crafted path cannot forge or erase the lines around it, which is what makes the record of what was written and deleted worth reading.

The `--json` output is the exception: it carries each path exactly as the repository spells it, because a machine consumer needs the real name to act on it. Anything that renders a value out of that JSON into a terminal has to strip it itself.

### Symbolic Links Out of the Project

`fetch` refuses to write through a local symbolic link whose real path lies outside the project root (the current directory). Every target is checked before anything is written, and the run fails with `Path resolves outside ... through a symbolic link`. A cloned repository could otherwise commit a link such as `.rulesync/skills/x -> ~/.ssh` and have the fetch write there.

This rejects links made on purpose as well: an output directory such as `.rulesync -> ~/dotfiles/rulesync`, or a skill directory such as `.rulesync/skills/foo -> ~/shared-skills/foo`, can no longer be a fetch target. Fetch into a real directory inside the project instead, or point the link at a directory inside the project. A link that stays inside the project root is still written through. `rulesync install --mode gh` at project scope and `rulesync install --mode apm` are stricter: they refuse a symbolic link anywhere below the project root, even one that stays inside it, and fail with `Refusing to follow a symbolic link`.

### Examples

```bash
# Fetch skills from external repositories
rulesync fetch vercel-labs/agent-skills
rulesync fetch anthropics/skills

# Fetch only specific skills by name
rulesync fetch anthropics/skills --skills pdf,docx

# Interactively select which skills to fetch (checkbox prompt)
# Nothing is checked when the prompt opens: press <space> to select the
# highlighted skill, <a> to select/deselect all, <i> to invert, and <enter> to confirm.
rulesync fetch anthropics/skills --interactive

# Interactively select skills with some pre-checked
rulesync fetch anthropics/skills --interactive --skills pdf

# Fetch all features from a public repository
rulesync fetch dyoshikawa/rulesync --path .rulesync --features "*"

# Fetch only rules and commands from a specific tag
rulesync fetch owner/repo@v1.0.0 --features rules,commands

# Fetch from a private repository (uses GITHUB_TOKEN env var)
export GITHUB_TOKEN=ghp_xxxx
rulesync fetch owner/private-repo

# Or use GitHub CLI to get the token
GITHUB_TOKEN=$(gh auth token) rulesync fetch owner/private-repo

# Preserve existing files (skip conflicts)
rulesync fetch owner/repo --conflict skip

# Keep local files a fetched skill no longer has upstream
rulesync fetch anthropics/skills --no-prune

# Fetch from a monorepo subdirectory
rulesync fetch owner/repo:packages/my-package
```

## Convert Command

The `convert` command converts configuration files from one AI tool directly to one or more destination tools **without creating `.rulesync/` files on disk**. The intermediate rulesync representation is kept in memory only.

This is useful when you want to translate a one-shot tool-to-tool conversion (e.g., "I have Cursor rules, give me Claude Code and Copilot equivalents") without adopting rulesync's managed source-of-truth workflow.

`convert` reads `rulesync.jsonc` for the options that shape the destination files: `preserveUnmanagedRuleContent`, `preserveUnownedMcpServers` and `preserveUnownedHooks` apply as they do for `generate`. With `preserveUnownedHooks` on, the destination's `.rulesync-hooks-lock.json` ownership record is written or updated too.

The source tool's files are read as `import` reads them, and a config file that cannot be loaded makes `convert` exit with code 1 after the other files are converted, in a `--dry-run` too. For some tools, such as Factory Droid, an MCP file that is not an object with an `mcpServers` object is one of these files, and for most tools so is one with a server that is not an object; what else is inside a server is not checked as `import` checks it. Two checks matter for what reaches the destination:

- **Hooks.** A hook whose `failClosed` is not a boolean stops the conversion with an error that names the source file and the event, before the destination hooks file is written, rather than drop it and leave the hook to the destination's default on a failure (failing open, for most tools). This holds for every source tool that spells the flag as a boolean: Cursor's and Grok Build's `failClosed`, Devin's and Hermes Agent's `fail_closed` and Junie's `blockOnError` (where, but for Cursor, a `null` reads as unset, and Hermes Agent's YAML 1.1 spellings such as `yes` and `off` read as the booleans Hermes reads them as). `import` refuses such a hook too, with the same error, before it writes `.rulesync/hooks.jsonc`. A source tool that spells the flag as a keyword instead (Claude Code's `onFailure`, Goose's `on_failure`, and so on) has a value it does not document dropped with a warning, by `convert` and `import` alike. The features converted before hooks (rules, ignore, MCP, models, commands, subagents and skills) are already written by then. Hooks are not otherwise checked against the `.rulesync/hooks.jsonc` schema.
- **Models.** A provider whose base URL may hold a key is skipped with a warning, as `import` skips it (see [Credentials are never written](./file-formats.md#rulesyncmodelsjsonc)), so a destination whose provider list Rulesync owns, such as OpenCode's or Pi's, loses that provider, and a default model that names it is dropped too, with a warning.

### Options

| Option                      | Description                                                                                                                                  | Default   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `--from <tool>`             | Source tool to convert from (single tool, e.g., `cursor`, `claudecode`)                                                                      | Required  |
| `--to <tools>`              | Comma-separated list of destination tools (e.g., `copilot,claudecode`)                                                                       | Required  |
| `--features, -f <features>` | Comma-separated list of features to convert (rules, commands, subagents, skills, ignore, mcp, models, hooks, permissions, checks, workflows) | `*` (all) |
| `--verbose, -V`             | Verbose output                                                                                                                               | `false`   |
| `--silent, -s`              | Suppress all output                                                                                                                          | `false`   |
| `--global, -g`              | Convert for global (user scope) configuration files                                                                                          | `false`   |
| `--dry-run`                 | Show changes without writing files                                                                                                           | `false`   |

### Examples

```bash
# Convert Cursor rules to Copilot and Claude Code
rulesync convert --from cursor --to copilot,claudecode --features rules

# Convert all features Cursor and Copilot both support
rulesync convert --from cursor --to copilot

# Convert MCP configuration from Claude Code to Cursor
rulesync convert --from claudecode --to cursor --features mcp

# Dry run to preview the conversion
rulesync convert --from cursor --to copilot,claudecode --dry-run
```

### Behavior

- The intermediate rulesync files produced during conversion are **never** written to disk. Only destination tool files are written.
- Features that exist for the source tool but are not supported by a given destination tool are skipped with a warning.
- When `--features` is omitted, the command attempts every feature the source tool supports.
- Passing the source tool inside `--to` is rejected, because converting a tool onto itself is lossy.
- With `--dry-run`, no destination files are written; the command prints a summary prefixed with `[DRY RUN]` listing what would have been converted.

## Doctor Command

The `doctor` command runs read-only diagnostics against the configuration files (`rulesync.jsonc` and `rulesync.local.jsonc`), plus a size check of the Codex CLI `AGENTS.md` files on disk, a check of the skills subagents reference, and a check of the hooks and permissions each target's conversion drops or weakens, and reports problems grouped by severity (`error` / `warning` / `info`). It never writes files, which makes it a safe first step when generation does not behave as expected, and a cheap CI guard.

It is especially useful for catching **silently ignored configuration**: the config schema is non-strict, so a misspelled key such as `"target"` instead of `"targets"` is normally swallowed without any error. `doctor` reports every unknown key with a "did you mean" suggestion.

### Checks

- JSONC parse errors, reported with line and column.
- Unknown or misspelled top-level keys, with a "did you mean" suggestion.
- Unknown tool targets and features (array and object forms), with the nearest valid name suggested.
- Deprecated features (`ignore`, superseded by `permissions`).
- Object-form `targets` combined with `features` — including the case where the conflict only appears after merging `rulesync.jsonc` with `rulesync.local.jsonc`.
- Conflicting target pairs (e.g. `claudecode` + `claudecode-legacy`).
- `$schema` presence and whether it points at the current config schema URL.
- Structural schema violations on any other key (wrong types, malformed `sources` entries).
- `sources[].tokenEnv` naming an environment variable that is not set, one that is not `NPM_TOKEN` / `NODE_AUTH_TOKEN` / `*_NPM_TOKEN` (error), or one sent to a registry not listed in `RULESYNC_NPM_TRUSTED_REGISTRIES` (error).
- `inputRoot` or the first `inputRoots` entry pointing at a directory that does not exist. Later `inputRoots` entries are optional overlays and may be absent.
- `inputRoot` or an `inputRoots` entry set to an empty string, which makes `generate` fail with `outputRoot cannot be an empty string` before it resolves any source tree.
- Duplicate entries in `inputRoots` (warning; duplicates are ignored at generate time).
- A configuration that does not resolve although the checks above pass (error, `config/resolve-failed`), such as a global run whose `KIRO_HOME`, `CLAUDE_CONFIG_DIR` or `CODEX_HOME` overlaps an input root. `generate` would fail the same way, and the generated-output checks below are skipped.
- Codex CLI `AGENTS.md` size (warning, `codexcli/agents-md-size`): when the config targets `codexcli` with the `rules` feature in project scope, the `AGENTS.md` files on disk in each output root are measured against `project_doc_max_bytes`, with the same budget and chain rules the `generate` warning uses (32,768 bytes, or the positive value set in the output root's `.codex/config.toml`). The files are found the way `import` finds them: the root `AGENTS.md` plus nested ones, hand-written files included, but not those inside hidden directories, `node_modules`, `__pycache__`, gitignored directories, top-level build or vendor directories (`dist`, `build`, `vendor` and the like), or reached through symlinks. A value of `0` in `.codex/config.toml` is reported as `codexcli/project-docs-disabled` instead. Doctor measures what is on disk rather than simulating generation, so run it after `generate`; it is skipped while the config itself has errors, and `~/.codex/config.toml` is not read.
- Subagent skill references: for every subagent and every target `generate` writes it for (the config enables the target with the `subagents` feature, the target supports subagents in the current scope — the simulated `agentsmd` only with `simulateSubagents` — the subagent's `targets` include it, and the target reads the subagent's path — a nested source such as `review/security.md` is skipped for targets that read only a flat directory, deeper than they read, or under a subdirectory they leave out, as `generate` skips it), each entry of the `skills` key the generated subagent file carries (set from the tool section the target reads, such as `claudecode.skills` — which `claudecode-plugin` reads too — or the merged Antigravity sections of the shared `.agents/agents/` file; a YAML list or a comma-separated string) is resolved to a skill name — a plain name as is, a path such as `skills/api-standards` by its last segment — and checked against the rulesync skills, by directory name or frontmatter `name`, exactly and case-sensitively (as the tools look skills up). These are warnings, so `doctor --strict` fails on them:
  - `subagents/skill-not-found`: no rulesync skill has that name, and the target's own skill directory (in the output root, or in the home directory in global mode) does not hold a hand-written one either. Only that directory is looked at, not the other places `import` reads skills from.
  - `subagents/skill-excluded-from-target`: the skill exists but its `targets` leave the target out, so it is not generated there.
  - `subagents/skill-feature-disabled`: the skill exists but the `skills` feature is not enabled for the target, and the target's skill directory holds no copy of it. With the feature off, `generate` neither writes nor sweeps that directory for the target, so a copy placed there by hand stays and silences this warning — unless another configured target with the `skills` feature on shares that directory (such as `.agents/skills/`) without generating the skill there, since its `generate --delete` removes the copy.
  - `subagents/skill-scheduled-task`: the skill is a Claude Code scheduled task (`claudecode.scheduled-task: true`), which is written to Claude Code's scheduled-tasks directory (global scope only), never to a skill directory.
  - `subagents/skill-target-unsupported`: the skill exists but rulesync does not generate skills for the target (in the current scope; the simulated `agentsmd` only with `simulateSkills`).

  `subagents/skill-excluded-from-target`, `subagents/skill-scheduled-task` and `subagents/skill-target-unsupported` are judged by what `generate` writes, so a copy an earlier run left in the tool directory does not silence them (`generate --delete` would remove it).

  Targets whose subagent output aggregates every subagent into one file or carries no frontmatter are not checked. A reference rulesync cannot resolve statically — an absolute or home-relative path, a path that climbs out of the project with `..`, or a namespaced plugin skill such as `my-plugin:review` — is reported as `info` (`subagents/skill-reference-external`) and never fails `--strict`. When a subagent lists skills for some targets, each other target whose generated subagent carries no `skills` key is reported as `info` (`subagents/skills-not-attached`): there the skills are at most discoverable like any other skill, not attached to or preloaded for the subagent, so the targets do not behave alike. It never fails `--strict`, since optional skills on such a target are a legitimate choice. A skill installed only outside the project (for example in `~/.claude/skills/` when running in project scope) cannot be seen and is reported as not found. This is a static audit of the source files: it does not tell whether a tool actually loads or preloads the skill at runtime, and it is skipped while the config itself has errors.

- Subagent tool limits (warning, `subagents/tool-limits-not-carried`): Rulesync does not translate a subagent's tool limits between targets, so a subagent limited for one target may run with every tool on another. When a tool section of a subagent sets a limit, doctor names each target `generate` writes the subagent for (by the same rules as the skill references above) whose generated file carries none. The section counts even if its target is not enabled, as after `import --targets claudecode`.
  - **What counts as a limit:** an allowlist or denylist (`tools`, `disallowedTools` and their spellings in other tools, such as `allowed-tools`, `tool_allowlist` or `disabled_tools`), a restrictive mode (`permissionMode: plan` or `dontAsk`, `approvalMode: plan`, `sandbox_mode: read-only`, `readonly: true`, `read-only: true` and the like), a `deny` or `ask` rule in `permission` / `permissions`, a tool switched off in a `tools` map, or a Roo-style `groups` list that leaves a group out. Values that restrict nothing (`tools: "*"`, an empty list, `permissionMode: default`, `acceptEdits` or `bypassPermissions`) do not.
  - **What silences it:** any limit of the target's own in the generated file; doctor does not compare how strict two limits are. If full access is intended, state it in the section the target reads (named in the hint; `agentsmd`, for example, reads the `antigravity-*`, `musecode` and `gitlabduo` sections) with that tool's own value, such as `tools: ["*"]`, `readonly: false`, `permission: allow` (OpenCode) or `sandbox_mode: danger-full-access` (Codex CLI). Otherwise leave the target out of the subagent's `targets`.
  - **Targets that cannot hold a limit:** the message says so for `augmentcode-plugin`, `deepagents`, `goose`, `hermesagent`, `pool`, `takt` and `warpfactory`. Leave them out of the subagent's `targets`, or enforce the limit outside the subagent file.
  - **Targets never reported:** `gitlabduo`, `openbitfun`, `openhands`, `theia` and `zero` give a subagent no tools or read-only ones by default, so a missing list there widens nothing, and a tool list in their sections is not taken as a limit the other targets lack. The exception is an OpenBitFun agent with `kind: mode`, whose default tools can write.

  `generate` does not print this warning, as each file it writes is what its section asks for. The check is static: it does not tell whether a tool enforces the limit at runtime.

- Hooks and permissions conversion (warning, `hooks/conversion-warning` and `permissions/conversion-warning`): for every target `generate` writes hooks or permissions for (the config enables the target with the feature, and the target supports it in the current scope), doctor runs the same conversion `generate` runs, in memory and without writing anything, and reports each warning it raises — a hook event, hook type, matcher or per-hook field the target cannot express, an `ask` rule a target without an ask tier skips, a pattern rewritten to a different form, and the like. The message is the converter's own warning, prefixed with the feature and the target, and the file is the source (`.rulesync/hooks.json`, `.rulesync/permissions.json`, or their legacy paths). A warning repeated across a target's output roots is reported once. Warnings caused by the tool files already on disk (hooks kept by `preserveUnownedHooks`, a malformed existing settings file) are left out, since no change to the source would silence them: doctor converts once into the real output root, reading the existing files as `generate` does, and once as if the output root were empty, and reports only the warnings both raise, so a setting on disk that already suppresses a warning (such as Codex's `features.network_proxy`) is honored too. Warnings that describe the source tree itself are left out as well, and a source that fails to load or convert — or a target whose existing tool file does not parse — is left to `generate`, which fails on it. These are warnings, so `doctor --strict` fails on them, while `generate` keeps writing what each target can carry. A conversion that raises no warning is not proof that the tool runs the hook or enforces the rule at runtime: this is a static audit of what the conversion keeps, not runtime attestation, and it does not replace project tests, branch protection or a sandbox. It is skipped while the config itself has errors.

### Options

| Option                | Description                       | Default          |
| --------------------- | --------------------------------- | ---------------- |
| `--config, -c <path>` | Path to configuration file        | `rulesync.jsonc` |
| `--strict`            | Treat warnings as errors (exit 1) | `false`          |
| `--verbose, -V`       | Verbose output                    | `false`          |
| `--silent, -s`        | Suppress all output               | `false`          |

### Examples

```bash
# Diagnose the project configuration
rulesync doctor

# Fail CI on warnings too
rulesync doctor --strict

# Machine-readable output for editors and CI
rulesync --json doctor

# Diagnose a configuration file at a custom location
rulesync doctor --config ./configs/rulesync.jsonc
```

### Behavior

- Exits with code `1` when any `error`-severity diagnostic is present (or any `warning` with `--strict`), and `0` otherwise.
- With the global `--json` flag, diagnostics and a severity summary are emitted as structured JSON: in `data` on success (exit 0), and in `error.details` of the standard error document (code `DOCTOR_FAILED`) on failure.
- A missing configuration file is reported as `info` only — rulesync runs fine with built-in defaults.

## Docs Command

The `docs` command prints the bundled Rulesync documentation to standard output, so both humans and coding agents can retrieve it directly in the terminal without browsing the repository or website. The documentation is embedded in the CLI at build time, so it works in installed npm distributions and compiled binaries alike.

Document identifiers follow the `docs/` hierarchy without the `docs/` prefix or the `.md` extension (both are accepted and stripped when supplied). Identifiers that try to escape the bundled tree — absolute paths, drive letters, `..` segments — are rejected.

### Usage

```bash
# List every available document identifier
rulesync docs

# Print a document (top-level or nested)
rulesync docs faq
rulesync docs guide/configuration

# Ranked full-text search across the bundled documentation
rulesync docs --search "global mode"
```

### Search

`--search <text>` ranks documents with BM25 over their paths, titles, headings, and body content, with stronger boosts for titles and headings. Up to 10 results are printed, one per line, as `<document> — <matching context>`. Matching is case-insensitive and on whole words; no prefix or fuzzy expansion is applied. Symbols are ignored, and so are filler words such as "the" or "how" when the query has other words.

### Behavior

- `rulesync docs` with no argument lists all document identifiers, one per line, sorted.
- A missing document, an invalid identifier, an empty search text, a search with no matches, or combining a document argument with `--search` each exit with code 1 and an explanatory error.
- Document output is printed verbatim, so it can be piped to other tools.
- The global `--json` flag is not supported (the command's output is raw Markdown, not a JSON document) and exits with code 1.

## Release Notes Command

The `release-notes` command prints GitHub release notes for any repository, so you can review what changed in an upstream AI coding tool — or in Rulesync itself — without leaving the terminal. Releases are fetched through the GitHub Releases API and rendered as Markdown on standard output, newest first.

The repository is given as `owner/repo` or a full `https://github.com/owner/repo` URL. Unlike `fetch`, ref (`@`) and path (`:`) suffixes are rejected — use `--tag` to select a single release. Only GitHub is supported; other Git providers have no equivalent Releases API.

### Usage

```bash
# Latest 10 releases (default)
rulesync release-notes dyoshikawa/rulesync

# Most recent N releases
rulesync release-notes dyoshikawa/rulesync --latest 5

# Releases published within a date range (either end may be omitted)
rulesync release-notes dyoshikawa/rulesync --since 2026-01-01 --until 2026-06-30

# A single release by tag name
rulesync release-notes dyoshikawa/rulesync --tag v16.11.0

# Every release between two tags, inclusive
rulesync release-notes dyoshikawa/rulesync --from v16.0.0 --to v16.11.0

# Include prereleases
rulesync release-notes dyoshikawa/rulesync --include-prereleases

# Machine-readable output
rulesync --json release-notes dyoshikawa/rulesync --latest 3
```

### Filtering

The four filtering modes — `--latest`, `--since`/`--until`, `--tag`, and `--from`/`--to` — are mutually exclusive; combining them exits with code 1. With no filter, the latest 10 releases are printed.

| Option                              | Description                                                                                                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--latest <count>`                  | Print the most recent `<count>` releases. Must be a positive integer.                                                                                                                                                            |
| `--since <date>` / `--until <date>` | Print releases published within the range, both ends inclusive. Either end may be omitted for an open-ended range. Dates are parsed as ISO 8601, e.g. `2026-01-31`; a bare date given to `--until` covers that whole day in UTC. |
| `--tag <tag>`                       | Print a single release by tag name. Named `--tag` rather than `--version` because `--version` is the global flag that prints the Rulesync version.                                                                               |
| `--from <tag>` / `--to <tag>`       | Print every release between two tags, inclusive. Both are required.                                                                                                                                                              |
| `--include-prereleases`             | Include prereleases in the output.                                                                                                                                                                                               |
| `--token <token>`                   | GitHub token for private repositories or higher rate limits.                                                                                                                                                                     |

Tag ranges are resolved by position in the repository's release history, not by parsing semver, so non-semver tag names work and the order of `--from` and `--to` does not matter. A tag that does not appear in the history exits with code 1.

### Authentication

Requests are unauthenticated by default, which is enough for public repositories but subject to GitHub's stricter anonymous rate limit. Set `GITHUB_TOKEN` or `GH_TOKEN` (or pass `--token`) for private repositories and higher limits:

```bash
GITHUB_TOKEN=$(gh auth token) rulesync release-notes owner/private-repo
```

### Behavior

- Draft releases are never printed: they are unpublished and only visible to accounts with write access.
- Prereleases are excluded unless `--include-prereleases` is given, matching how GitHub itself resolves the "latest" release. `--tag` is the exception — an explicitly named tag is printed regardless of its prerelease status.
- A repository with no matching releases prints a warning and exits with code `0`.
- Range queries walk at most 10 API pages (1,000 releases); tags older than that are reported as not found.
- Date ranges scan the whole walked history rather than stopping at the first out-of-range release, because the API orders releases by creation date and a release published from a long-lived branch can appear out of publication order.
- Tag names, release names and bodies are written by the remote repository, so control characters (escape sequences, carriage returns, bidirectional overrides and the like) are stripped from them before they are printed; line feeds and tabs in a body are kept. The `--json` output carries the values unchanged, JSON-escaped.
- Default output is Markdown on standard output, so it can be piped to other tools. With the global `--json` flag, the releases are emitted as structured `data` instead and no Markdown is printed; failures use the standard error document with code `RELEASE_NOTES_FAILED`.
