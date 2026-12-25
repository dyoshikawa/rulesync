# Dry Run

Rulesync provides two dry run options for the `generate` command that allow you to see what changes would be made without actually writing files:

## `--dry-run`

Show what would be written or deleted without actually writing any files. Changes are displayed with a `[DRY RUN]` prefix.

```bash
rulesync generate --dry-run --targets claudecode --features rules
```

## `--check`

Same as `--dry-run`, but exits with code 1 if files are not up to date. This is useful for CI/CD pipelines to verify that generated files are committed.

```bash
# In your CI pipeline
rulesync generate --check --targets "*" --features "*"
echo $?  # 0 if up to date, 1 if changes needed
```

## `--diff`

Add `--diff` to either option to see what would change in each file, not only which files:

```bash
rulesync generate --check --diff
```

```diff
--- a/CLAUDE.md
+++ b/CLAUDE.md
@@ -1,5 +1,5 @@
 # Style

-Use tabs.
+Use spaces, never tabs.

 Keep functions small.
```

> [!WARNING]
> `--diff` prints file content, and what it prints stays in the log. MCP configs often hold tokens, and a shared file such as `.claude/settings.json` can hold ones you wrote by hand. Think twice before using it where logs are public, above all on pull requests from forks. `--targets` and `--features` narrow what is shown, for example `--features rules,skills`.

- A new file is compared with `/dev/null`, and so is a removed one. A binary file is only named: `Binary files a/… and b/… differ`.
- Control characters are spelled out (`\r`, `\u001b`), so a change of line endings is visible.
- A file reached through a symbolic link is named without its content, and so is one outside the working directory. To see the ones outside, pass `--global`, or an `--output-roots` directory that holds them, on the command line; setting either in `rulesync.jsonc` is not enough. `--global` also follows links outside the working directory.
- A file whose new content may come from a source behind a symbolic link (below the working directory or an input root, `.rulesync/rules/a.md -> ../../.env` say) is named without its content too, along with the link. So is one that may come from an input root outside the working directory, unless you pass that root, or a directory it is really in, with `--input-roots` on the command line: `--input-root .` with a `.rulesync` that is a link out of the project, or `inputRoots` in `rulesync.jsonc`, is not enough. An input root inside another one is treated as a part of it. Files built from several sources, such as a root file that folds in every rule, are left out as a whole when one of them is linked. To tell, Rulesync runs the preview again without the linked sources and shows what comes out the same.
- The diff is for reading and may not apply: `git apply` refuses the spelled-out control characters, and a new or removed empty file, which has only a header.
- With `--json`, the diffs are in `data.diffs`, or in `error.details.diffs` when `--check` fails, as `{ path, diff }` entries. Without `--diff` the document holds no file content. `##[` is written as `#\u0023[`, which parses to the same text, so that GitHub Actions does not run a quoted `##[…]` as a command.
- A failing command waits until its output has been read, as a successful one does, so that a long diff is not cut short. A program that starts Rulesync has to read both pipes, or close them.

## How files are compared

Structured files are compared by what they say: a JSON, JSONC, YAML or TOML file that differs from the generated one only in comments, whitespace or key order is up to date. The exception is a permission map a tool evaluates in order, where the same rules in another order decide differently: the `permission` object of OpenCode 1.x (`opencode.json(c)`), MiMo Code (`mimocode.json(c)`), Kilo (`kilo.json(c)`) and fx (`~/.fx/settings.json`); the `permission` and `tools` frontmatter of OpenCode 1.x, MiMo Code and Kilo agents (`.opencode/agents/*.md`, `.mimocode/agents/*.md`, `.kilo/agents/*.md` and their global twins); DeepCode's `security.permissions` (`deepcode_config.json`); and GitHub Copilot's `chat.tools.urls.autoApprove` and `chat.tools.edits.autoApprove` (`.vscode/settings.json`). A file holding the generated rules there in another order — as an earlier Rulesync may have written them — is not up to date: `generate` rewrites it in the generated order and `--check` exits with code 1 until it does.

A file whose write Rulesync refuses, with a warning, counts as not up to date: `--check` exits with code 1 on it and names it, and so does a real run once it has written everything else. `--dry-run` reports how many files a real run would refuse to write instead of saying everything is up to date. The project-root `AGENTS.md` is refused, for example, while its Codex review section markers are malformed, and so is a root rule file under `preserveUnmanagedRuleContent` whose fence has lost its end marker, or has it only inside a code block. Fix the file by hand as the warning says. Any file whose path leads out of the output root through a symbolic link is refused too: replace the link, or point it inside the output root.

> [!NOTE]
> `--dry-run` and `--check` cannot be used together.
