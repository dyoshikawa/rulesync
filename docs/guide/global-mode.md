# Global Mode

You can use global mode via Rulesync by enabling `--global` option. It can also be called as user scope mode.

In global mode, Rulesync reads the sources in the current directory (or the configured input roots) and writes the generated files under your home directory (for example `~/.claude/CLAUDE.md`, `~/.claude/skills/`, `~/.codex/AGENTS.md`, `~/.agents/skills/`) instead of the project. A tool whose home is relocated by an environment variable, such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, gets its files there instead; see [Tool home overrides](../reference/cli-commands.md#tool-home-overrides-win-over-the-output-root-in-global-scope).

Every feature can be generated and imported in global mode — `rules`, `ignore`, `mcp`, `commands`, `subagents`, `skills`, `hooks`, `permissions`, `checks`, and `workflows` — for each tool that has a user-scope location for it. Which tool supports which feature globally is marked with 🌏 in the [Supported Tools](../reference/supported-tools.md) table. On `generate`, a target or feature without global support is skipped with a warning; on `import`, it is skipped and nothing is imported, except for packaging targets such as `claudecode-plugin`, whose import fails in global mode.

1. Create an any name directory. For example, if you prefer `~/.aiglobal`, run the following command.

   ```bash
   mkdir -p ~/.aiglobal
   ```

2. Initialize files for global files in the directory.

   ```bash
   cd ~/.aiglobal
   rulesync init
   ```

3. Edit `~/.aiglobal/rulesync.jsonc` to enable global mode, and choose the targets and features to generate.

   ```jsonc
   {
     "global": true,
     "targets": ["claudecode", "codexcli"],
     "features": ["rules", "skills"],
   }
   ```

4. Edit `~/.aiglobal/.rulesync/rules/overview.md` to your preferences.

   ```md
   ---
   root: true
   ---

   # The Project Overview

   ...
   ```

5. Generate rules for global settings.

   ```bash
   # Run in the `~/.aiglobal` directory
   rulesync generate
   ```

> [!NOTE]
> Currently, when in the directory enabled global mode:
>
> - `rulesync.jsonc` is read the same way as in project mode: `targets`, `features`, `delete`, `sources`, `verbose`, and the other keys all apply. The exceptions are `outputRoots`, which is replaced by your home directory (or by a tool home override such as `HERMES_HOME`; see [CLI Commands](../reference/cli-commands.md#tool-home-overrides-win-over-the-output-root-in-global-scope)), and the `simulateCommands` / `simulateSubagents` / `simulateSkills` options, which have no effect because simulated features are project-mode only. An explicit `inputRoot` / `inputRoots` in the configuration file also turns off `"global": true` from that file (pass `--global` to keep it); see [Separate Input Root](./separate-input-root.md).
> - Multiple `root: true` files can target the same tool in project and global modes. Compatible root or plain-Markdown single-file outputs are combined with a blank line between files. Local rules are composed first in lexicographic source file path order, followed by non-overridden `.curated/` rules in lexicographic order, so filename prefixes control composition order within each set. Distinct native paths remain separate. Explicitly supported plain-Markdown modular path collisions are combined (fragments whose generated output carries its own frontmatter block stay separate), unsafe collisions involving a source root rule fail, and other exact or case-insensitive modular collisions warn that the last write wins wherever their paths collide.

## Importing your user-scope files

`rulesync import --global` turns one tool's existing user-scope files into rulesync sources. It always writes them to `~/.rulesync/`, whichever directory you run it from, and replaces sources of the same name there:

```bash
rulesync import --global --targets claudecode --features rules,commands,subagents
# -> ~/.rulesync/rules/, ~/.rulesync/commands/, ~/.rulesync/subagents/
```

`rulesync generate` reads the `.rulesync/` directory of the current directory, so run it from your home directory to use the imported sources:

```bash
cd ~
rulesync generate --global --targets claudecode --features rules,commands,subagents
```

If you keep your global sources in a separate directory such as `~/.aiglobal`, the import does not reach `~/.aiglobal/.rulesync/`, and Rulesync warns you about it. Before you run `rulesync generate` there again:

1. Move the imported rules, commands, subagents, skills and other per-item files you want to keep from `~/.rulesync/` into `~/.aiglobal/.rulesync/`. Leave out what your own sources already generate: an imported root rule, for example, is added to your own root rule when the two have different file names.
2. Merge the files that hold a whole feature by hand, such as `hooks.jsonc`, `permissions.jsonc`, `mcp.jsonc` and `.aiignore`. Copying the imported one over yours drops the entries only yours has.
3. Run `rulesync generate --dry-run` in `~/.aiglobal` and check what it would write and delete, then run `rulesync generate`.

> [!WARNING]
> Do not run `rulesync generate` with `"delete": true` (or `--delete`) in `~/.aiglobal` before the imported files are in place. Generate does not see them in `~/.rulesync/`, so it deletes the very files you imported, such as `~/.claude/commands/*.md` and `~/.claude/agents/*.md`. Their content is still in `~/.rulesync/`.
>
> `--input-roots ~/.rulesync` is not a shortcut: it replaces the sources generate reads by default, so with `delete` everything generated only from `~/.aiglobal/.rulesync/` is removed. Listing both directories does not merge everything either: a file such as `permissions.jsonc` or `hooks.jsonc` in the last directory replaces the earlier one as a whole.

## Installing skills from external sources

[Declarative sources](./declarative-sources.md) work in global mode too. Declare them in the global directory's `rulesync.jsonc`, run `rulesync install` there to fetch them into `.rulesync/skills/.curated/` (and `.rulesync/rules/.curated/`, `.rulesync/commands/.curated/` and `.rulesync/subagents/.curated/` for rules, commands and subagents), and `rulesync generate` writes them to the user-scope directories of every selected target:

```jsonc
// ~/.aiglobal/rulesync.jsonc
{
  "global": true,
  "targets": ["claudecode", "codexcli"],
  "features": ["rules", "skills"],
  "delete": false,
  "sources": [{ "source": "anthropics/skills", "skills": ["skill-creator"] }],
}
```

```bash
cd ~/.aiglobal
rulesync install && rulesync generate
# -> ~/.claude/skills/skill-creator/ and ~/.agents/skills/skill-creator/,
#    plus the rules from .rulesync/rules/ (e.g. ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md)
```

## Keeping hand-written content in root rule files

By default Rulesync owns each generated root rule file as a whole, so a note you add by hand to `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md` or another user-scope root file is lost on the next `generate`. Set `"preserveUnmanagedRuleContent": true` in `rulesync.jsonc` to keep it:

```jsonc
// ~/.aiglobal/rulesync.jsonc
{
  "global": true,
  "targets": ["claudecode", "codexcli"],
  "features": ["rules"],
  "preserveUnmanagedRuleContent": true,
}
```

Rulesync then writes the generated body between two markers and rewrites only what is inside them:

```md
My hand-written note above the fence

<!-- Generated by Rulesync -->

# The Project Overview

...
<!-- End of Rulesync -->

# More hand-written notes below the fence
```

- The first `generate` after opting in treats a file without the markers as Rulesync's own earlier output and replaces it with the fenced body only, so move any hand edits outside the fence after that run (or run `rulesync import --global` first, which writes them to `~/.rulesync/rules/`; see [Importing your user-scope files](#importing-your-user-scope-files)).
- Content outside the fence is not reported by `generate --check`.
- When the generated body has no frontmatter, a frontmatter block at the top of the file is kept as hand-written content, even if Rulesync wrote it on an earlier run, because the two cannot be told apart. Remove a stale block by hand once; it is then gone for good.
- `rulesync import` reads only the fenced part of a file that has both markers, so hand-written content stays in the file and is not copied into the imported rules.
- Marker lines quoted inside a Markdown code block do not count as the fence.
- When a root file stops being generated (`--delete`), only the fenced block is removed; the file is deleted only when nothing else is left in it. A root file without a fence (such as one written before the option was turned on) is left in place, so remove it by hand if you no longer want it.
- The option works the same way in project mode. See [Configuration](./configuration.md) for details.

## `delete` and shared user-scope directories

User-scope directories such as `~/.claude/skills/` and `~/.agents/skills/` are often shared with skills you installed by hand or with other tools (plugin managers, other skill installers). Keep that in mind before enabling `delete` in global mode:

- With `"delete": true` (or `--delete`), the orphan sweep removes **every** skill directory directly under a selected target's skills directory that this run did not generate — Rulesync cannot tell a skill installed by another tool from a stale one it generated earlier. This is the case for `claudecode` (`~/.claude/skills/`), `codexcli` and `agentsskills` (`~/.agents/skills/`), and most other targets; only a few targets whose skills directory also holds another feature's output narrow the sweep to the entries they own. For example, a skill another installer placed in `~/.agents/skills/` is deleted when `codexcli` (or `agentsskills`) is a target and no `.rulesync/skills/` source produces it. For `claudecode`, the sweep also covers `~/.claude/scheduled-tasks/`, which Claude Code reads as an additional skills root, so scheduled tasks created there by hand are removed too.
- Global command directories are swept the same way: with `delete`, every command file (`*.md` for most targets) under a selected target's commands directory, such as `~/.claude/commands/` or `~/.config/crush/commands/`, that this run did not generate is removed, hand-written commands included. The exception is `codexcli`: in `~/.codex/prompts/`, which Codex CLI no longer reads, only a prompt that still matches a current command is removed.
- Symbolic links and hidden entries (names starting with `.`) directly under the skills directory are never swept, and a skills directory that is itself a symbolic link (for example, one linked from a dotfiles checkout) is skipped with a warning.
- With `"delete": false` (the default), Rulesync only writes the skills it generates and leaves everything else in those directories alone, so it can coexist with other installers. Stale skills generated earlier then have to be removed by hand.
- With `"delete": true` and `"preserveUnownedSkills": true`, the sweep leaves every skill directory this run did not generate in place and only removes stale files inside the skill directories it does generate (for example, a supporting file deleted from `.rulesync/skills/<name>/`), so managed skills stay in sync while other installers' skills are kept. Rulesync has no record of the skills it generated earlier, so a skill removed from `.rulesync/skills/` is kept as well and has to be removed by hand. To have it removed while keeping specific skills, set `"preserveUnownedSkills"` to a list of the skill names to keep (for example `["lark-doc", "lark-wiki"]`) instead: the sweep then keeps only those and removes every other skill directory this run did not generate. See [Configuration](./configuration.md).
- `~/.copilot/skills/` also holds the skills the `copilot` target generates from commands. The `copilot` and `copilotcli` skills sweeps leave the directory of a current `copilot` command alone, and a command never overwrites a personal skill rulesync did not generate from a command, nor writes through a symbolic link. Such a hand-written skill stays an ordinary personal skill: it can be imported, and `delete` sweeps it like any other (see the GitHub Copilot note in [File Formats](../reference/file-formats.md)). A regular file named like a command (`~/.copilot/skills/<name>` that is not a directory) also blocks the command, but skills import and `delete` only list directories and never touch it, so rename the command or move the file.
- `~/.agents/skills/` also holds the skills the `codexcli` and `zed` targets generate from commands. The skills sweeps of the targets sharing it leave the directory of a current command alone, and a `codexcli` command never overwrites a skill rulesync did not generate from a command, unless `zed` writes the same command in the same run. Such a hand-written skill stays an ordinary skill, which `delete` sweeps like any other (see the Codex CLI note in [File Formats](../reference/file-formats.md)).
- Independently of `delete`, `~/.codex/config.toml` is shared with the Codex desktop app, which writes MCP servers of its own (such as `node_repl`) into `mcp_servers`. Set `"preserveUnownedMcpServers": true` to keep the servers `.rulesync/mcp.jsonc` does not declare instead of replacing the whole table. See [Configuration](./configuration.md).
- Likewise, Freebuff's `/import` command adds MCP servers to `~/.agents/mcp.json`, which the `codebuff` target writes. `"preserveUnownedMcpServers": true` keeps the servers `.rulesync/mcp.jsonc` does not declare there too; without it, each imported server that a generate drops is named in a warning.
- `~/.copilot/mcp-config.json` is shared by the `copilotcli` and `copilot` targets and by `copilot mcp add`. `"preserveUnownedMcpServers": true` keeps the servers `.rulesync/mcp.jsonc` does not declare there as well; without it, the `copilot` target names each server it is about to drop in a warning.
