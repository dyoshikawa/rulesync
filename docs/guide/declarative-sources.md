# Declarative Sources

Rulesync can fetch rules, skills, commands and subagents from external repositories using the `install` command. Instead of manually running `fetch` for each source, declare it in your `rulesync.jsonc` and run `rulesync install` to resolve and fetch its selected artifacts. Then `rulesync generate` processes them as curated inputs. Typical workflow: `rulesync install && rulesync generate`.

To add one source without editing JSONC by hand, run `rulesync add <source>`. It preserves existing comments, appends the source entry, installs it, and updates the appropriate lockfile:

```bash
rulesync add anthropics/skills --skills skill-creator

# Add one rule without selecting any skills
rulesync add acme/ai-standards --rules testing-guidelines

# Add shared commands and subagents
rulesync add acme/ai-standards --commands review-pr --subagents "*"
```

The command fetches only the source being added. Existing sources must already be locked and installed; run `rulesync install` first when they are not. If the new source fails, Rulesync restores the manifest, source lockfiles, and the curated rules, skills, commands, and subagents to their previous state.

## Configuration

Add a `sources` array to your `rulesync.jsonc`:

```jsonc
{
  "$schema": "https://github.com/dyoshikawa/rulesync/releases/latest/download/config-schema.json",
  "targets": ["copilot", "claudecode"],
  "features": ["rules", "skills"],
  "sources": [
    // Fetch all skills from a GitHub repository (default transport)
    { "source": "owner/repo" },

    // Fetch only specific skills by name
    { "source": "anthropics/skills", "skills": ["skill-creator"] },

    // Fetch only specific .md rules from rules/ (no skills)
    {
      "source": "acme/ai-standards",
      "rules": ["testing-guidelines", "typescript-conventions"],
    },

    // Rules and skills can be selected from the same source
    {
      "source": "acme/ai-assets",
      "rules": ["*"],
      "rulesPath": "exports/rules",
      "skills": ["review-pr"],
      "path": "exports/skills",
    },

    // Commands and subagents work like rules: direct .md files of a directory
    {
      "source": "acme/ai-assets",
      "commands": ["review", "release"],
      "commandsPath": "exports/commands",
      "subagents": ["*"],
    },

    // With ref pinning and subdirectory path (same syntax as fetch command)
    { "source": "owner/repo@v1.0.0:path/to/skills" },

    // Git transport — works with any git remote (Azure DevOps, Bitbucket, etc.)
    {
      "source": "https://dev.azure.com/org/project/_git/repo",
      "transport": "git",
      "ref": "main",
      "path": "exports/skills",
    },

    // Git transport with a local repository
    { "source": "file:///path/to/local/repo", "transport": "git" },

    // Git transport against a single-skill repo whose SKILL.md is at the root
    {
      "source": "https://github.com/feature-sliced/skills",
      "transport": "git",
      "path": ".",
    },

    // npm transport (EXPERIMENTAL) — fetch a package from an npm-compatible
    // registry (npmjs.org, JFrog Artifactory, Sonatype Nexus, Verdaccio, ...)
    {
      "source": "@acme/skill-package",
      "transport": "npm",
      "registry": "https://acme.jfrog.io/artifactory/api/npm/npm-local/",
      "tokenEnv": "ACME_NPM_TOKEN",
    },
  ],
}
```

Each entry in `sources` accepts:

| Property        | Type       | Description                                                                                                                                                                                                                                                                                   |
| --------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`        | `string`   | Repository source. For GitHub transport: `owner/repo` or `owner/repo@ref:path`. For git transport: a full git URL. For npm transport: a package name (`pkg` or `@scope/pkg`).                                                                                                                 |
| `skills`        | `string[]` | Optional skill names to fetch. `"*"` selects all skills. When `skills`, `rules`, `commands` and `subagents` are all omitted, all skills are fetched for backward compatibility. An empty list (`[]`) is an error; to take no skills, omit `skills` and list only the other features you want. |
| `rules`         | `string[]` | Optional rule names to fetch. Names may include or omit `.md`; `"*"` selects every direct `.md` file under `rulesPath`. Setting only `rules` fetches no skills. An empty list (`[]`) is an error; to take no rules, omit `rules` and list the skills you want in `skills`.                    |
| `commands`      | `string[]` | Optional command names to fetch, selected the same way as `rules` from `commandsPath`. Setting only `commands` fetches no skills. An empty list (`[]`) is an error.                                                                                                                           |
| `subagents`     | `string[]` | Optional subagent names to fetch, selected the same way as `rules` from `subagentsPath`. Setting only `subagents` fetches no skills. An empty list (`[]`) is an error.                                                                                                                        |
| `transport`     | `string`   | `"github"` (default) uses the GitHub REST API. `"git"` uses git CLI and works with any git remote. `"npm"` (experimental) fetches a package from an npm-compatible registry.                                                                                                                  |
| `ref`           | `string`   | Branch, tag, or ref to fetch from. Defaults to the remote's default branch. For GitHub transport, use the `@ref` source syntax. For npm transport: an exact version or dist-tag (defaults to `latest`).                                                                                       |
| `path`          | `string`   | Path to the skills directory within the repository. Defaults to `"skills"`. Set to `""`, `"."`, or `"./"` to target the entire repository root (see note below). For GitHub transport, use the `:path` source syntax.                                                                         |
| `rulesPath`     | `string`   | Path to the rules directory within the repository or package. Defaults to `"rules"`. This is independent from the skills-only `path` field.                                                                                                                                                   |
| `commandsPath`  | `string`   | Path to the commands directory within the repository or package. Defaults to `"commands"`.                                                                                                                                                                                                    |
| `subagentsPath` | `string`   | Path to the subagents directory within the repository or package. Defaults to `"subagents"`.                                                                                                                                                                                                  |
| `registry`      | `string`   | npm transport only. Base URL of the npm-compatible registry. Defaults to `https://registry.npmjs.org`.                                                                                                                                                                                        |
| `tokenEnv`      | `string`   | npm transport only. Name of the environment variable holding the registry token. Defaults to `NPM_TOKEN`. Must be `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or end with `_NPM_TOKEN` (e.g. `ACME_NPM_TOKEN`).                                                                                           |

An empty `skills`, `rules`, `commands` or `subagents` list fails only the source that declares it, in `--frozen` mode too: the other sources are still installed into `.curated/`, and then `install` exits with an error that counts the failed sources.

Rules are flat source files: only direct `.md` children of `rulesPath` are discovered. Nested rule files are not installed. Fetched rules are written to `.rulesync/rules/.curated/<rule-name>.md`; during generation they behave as if they were ordinary files directly under `.rulesync/rules/`, except that their tool sections are dropped (see below). Their `targets` frontmatter belongs to the upstream repository and is rewritten by the next `install`, so to send only some fetched rules to a tool, list them in that target's [`include` rules option](./configuration.md#selecting-rules-per-target) instead.

Commands and subagents follow the same model: only direct `.md` children of `commandsPath` / `subagentsPath` are discovered, and they are written to `.rulesync/commands/.curated/<name>.md` and `.rulesync/subagents/.curated/<name>.md`. A local command or subagent with the same name takes precedence and the remote one is not fetched. A remote name that contains a path separator or `..`, or that could escape the curated directory in any other way, is skipped with a warning, so fetched content is only ever written inside these `.curated/` directories. `rulesync install` also refuses to run when a curated directory is a symbolic link or holds one.

MCP servers, hooks, and permissions cannot be installed from `sources`. Installing them from a remote source would let that source run commands on each developer's machine or widen what agents may do without asking, so they stay out of `sources`; share them through a pinned checkout in [`inputRoots`](#sharing-mcp-and-other-configuration) that you review instead.

The same applies to the frontmatter of fetched rules, commands, subagents and skills. When `rulesync generate` reads a file from `.rulesync/rules/.curated/`, `.rulesync/commands/.curated/` or `.rulesync/subagents/.curated/`, or a `SKILL.md` from `.rulesync/skills/.curated/`, it keeps only the canonical, tool-neutral fields — `root`, `localRoot`, `targets`, `description`, `globs` and `agentsmd` (the `subprojectPath` of a nested `AGENTS.md`) for a rule, `targets` and `description` for a command, `targets`, `name` and `description` for a subagent, and for a skill `targets`, `name`, `description`, the invocation flags `disable-model-invocation` and `user-invocable`, the `paths` globs, and the packaging fields `license`, `compatibility` and `metadata` (without the `metadata.openclaw` and `metadata.hermes` blocks, which OpenClaw and Hermes Agent read as gating and install settings) — and drops everything else, including every tool section (`claudecode`, `codexcli`, `cursor`, `kiro`, `opencode`, `copilot`, ...), with one warning per file that lists what it dropped. Tool sections are copied into the generated files, and each tool has its own settings that run code, reach MCP servers, or act without asking (`permissionMode`, `hooks`, `mcpServers`, `allowed-tools`, Kiro `toolsSettings`, Codex `notify`, OpenCode `permission` and `tools`, and more), so a fetched file gets none of them. For a rule this also removes what a section limited or switched off (`paths`, `alwaysApply`, `enabled`, `trigger`, `channel`, Kiro `inclusion`, Copilot `excludeAgent`, and so on), so the rule may apply everywhere, and the warning says so; only the shared `globs` field can limit a fetched rule. A fetched rule whose `agentsmd.subprojectPath` contains `..` is left out with a warning for the tools that place or scope the rule by that path, and the other rules are still generated; a tool that does not use the path gets the rule without it. With `delete` or `--retire-targets`, Rulesync keeps any earlier file at the skipped rule's default output path if the rule wins input-root precedence and is selected for generation, except when that path is the tool's root file. A kept field of a fetched skill whose value has the wrong type is ignored with a warning, so that one bad remote file does not stop the run; a skill with an invalid or missing `name` or `description`, or an invalid `targets`, `paths`, `disable-model-invocation` or `user-invocable` (ignoring one would offer the skill more widely than its author meant), is left out with a warning instead, and what was generated from it before is kept for the tools it targets (for every tool when `targets` is invalid), even with `delete` on. (In a local skill, an invalid field is an error.) To keep tool-specific settings, copy the file into `.rulesync/rules/`, `.rulesync/commands/` or `.rulesync/subagents/` (or the whole skill directory into `.rulesync/skills/`), where the local copy takes precedence and is reviewed like any other change. A fetched skill keeps its body and companion files, except a Codex CLI `agents/openai.yaml` (its invocation policy and MCP dependencies), which is dropped with a warning. A skill can still ship scripts the agent runs, so still review a skill source as you would review code.

One fetched file that cannot be used does not stop `generate`. A fetched rule, command or subagent whose kept fields have the wrong type, or whose frontmatter is malformed or missing, is left out with a warning. What happens to what was generated from it before depends on the tool:

- A file of its own (such as `.claude/commands/<name>.md`) stays as it is. Which files these are cannot be told from a source that does not parse, so until it is fixed, `delete` removes no generated files of that feature. `--retire-targets` then also keeps the files that the active target's own sweep of that feature lists, unless the output roots of the two targets spell the same directory in different ways. A subagent file without any frontmatter is taken for an ordinary document and does not hold this back, nor does a rule that the `include` option of the tool does not select.
- A file that combines several sources (such as `AGENTS.md`, `.goosehints`, `.roomodes`, or the `instructions` of `opencode.jsonc`) is written again without the part of the broken one.

A fetched skill with malformed or missing frontmatter is left out too, and what was generated from it before is kept. With several [`inputRoots`](#sharing-mcp-and-other-configuration), a file that is left out still overrides the one of the same name in an earlier root, which is not used in its place. A local rule, command or skill like that is still an error.

> **Repository-root paths (`path: "."`):** When `path` is `""`, `"."`, or `"./"` (with the `git` transport), rulesync disables sparse-checkout and fetches the **entire** repository tree, then groups each top-level directory as a skill. This is useful for single-skill repositories whose `SKILL.md` lives at the repo root (`<repo>/SKILL.md`) rather than under a `skills/` container. Because the whole tree is fetched, prefer a narrower `path` for large repositories; the fetch is still bounded by rulesync's file-count, total-size, and depth limits.

> **Symlinks (`git` transport):** Symlinks inside the fetched `path` or `rulesPath` are skipped. If the directory itself, or one of its parents, is a symlink that resolves outside the cloned repository, rulesync warns and fetches nothing from it, so a source repository cannot make `install` copy files from elsewhere on your machine. The npm transport skips symlinks as well. With the GitHub transport, a symlink in a skill to a file of the same repository, its `SKILL.md` included, is installed as a copy of that file, since GitHub resolves such a link itself; any other symlink is left out. A file, or the target of such a symlink, over the size limit is skipped with a warning, and a `SKILL.md` over it fails the source.

## npm Transport (Experimental)

> [!WARNING]
> The `npm` transport is **experimental**. Its configuration surface and lockfile format may change in a future release.

The `npm` transport fetches skills from any registry that implements the npm registry API. Because JFrog Artifactory, Sonatype Nexus, Verdaccio, GitHub Packages, and similar private registries all expose an npm-compatible API, a single transport with a configurable `registry` URL covers them all. This lets enterprises whose build environments cannot reach public GitHub distribute skills internally as npm packages.

How a package is fetched:

1. The package metadata (packument) is fetched from `<registry>/<package>` using the abbreviated `application/vnd.npm.install-v1+json` form.
2. The declared `ref` (an **exact version**, also written `v1.2.3` or `=1.2.3`, or a **dist-tag** such as `latest` or `beta` — semver ranges are not supported) is resolved to a concrete version.
3. The version's tarball is downloaded and verified against the registry's `dist.integrity` / `dist.shasum` metadata.
4. The tarball is extracted **in memory** with a hardened minimal tar reader: only regular files are materialized (symlinks, hardlinks, and device entries are skipped), path traversal is rejected, and extraction is capped at 10,000 files / 100 MB to prevent decompression bombs.

Extraction limits: a package tarball may contain at most 10,000 files and 100 MB of unpacked file data (the whole package, not only the selected skills). These limits are fixed and cannot be raised per source. A package that goes past either limit fails to install with an error that names the package version and says it exceeds the extraction limits (for example `Package my-skills@2.0.0 unpacks to more than the npm transport's extraction limit (100MB of file data, 10000 files)`), which is distinct from the `Failed to gunzip package tarball ... (the archive may be corrupt)` error for a damaged download. Tar headers count toward the gunzip cap too, so a package with very many small files or directories can hit it slightly below the nominal limits. To keep installing such a package, pin an earlier version that fits within the limits with `ref`.

Package layout: skills are discovered the same way as for the git transports. Skill directories under `skills/` (or the configured `path`) are installed as `.rulesync/skills/.curated/<name>/`. Direct `.md` files under `rules/` (or the configured `rulesPath`) can be selected with `rules` and are installed under `.rulesync/rules/.curated/`; commands and subagents are selected the same way from `commands/` and `subagents/` (or `commandsPath` / `subagentsPath`). A single-skill package with `SKILL.md` at the package root is installed as one skill named after the package's base name (`@acme/my-skill` installs as `my-skill`); note that this root fallback installs the package's root-level files only, so prefer the `skills/<name>/` layout for skills that carry subdirectories such as `references/`.

Authentication uses a bearer token from an environment variable: `NPM_TOKEN` by default, or the variable named by the per-source `tokenEnv` field. The token is sent as `Authorization: Bearer <token>` to the registry (and to the tarball host only when it matches the registry host). `.npmrc` files are intentionally **not** read.

For CI environments using `NODE_AUTH_TOKEN`, set `"tokenEnv": "NODE_AUTH_TOKEN"` explicitly. The default remains `NPM_TOKEN`.

Because `registry` and `tokenEnv` live in the project's committed config, a cloned repository must not be able to send your token to a host of its choosing. rulesync therefore:

- only accepts a `tokenEnv` named `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or ending with `_NPM_TOKEN`, so a config cannot point it at unrelated secrets such as `GITHUB_TOKEN`;
- only sends a token to `https://registry.npmjs.org`, or to a registry whose origin you list in the `RULESYNC_NPM_TRUSTED_REGISTRIES` environment variable (comma-separated, e.g. `RULESYNC_NPM_TRUSTED_REGISTRIES=https://acme.jfrog.io`). Each entry must be a full URL with its scheme; an entry such as `acme.jfrog.io` cannot be read as an origin, so it trusts nothing and rulesync warns about it. For any other registry, the `NPM_TOKEN` fallback is not sent (rulesync warns and requests anonymously), and an explicit `tokenEnv` is an error.

Resolved versions are pinned in `rulesync-npm.lock.json` (next to `rulesync.lock`), which records the resolved version, the tarball integrity, and per-artifact content hashes. Commit it for reproducible installs; `--update` and `--frozen` behave the same as for git sources. A locked version is only reused for the `ref` it was resolved from: when the declared `ref` (`latest` when none is declared) differs from the entry's `requestedVersion`, or when `ref` is an exact version and the entry resolved to another one, a plain `rulesync install` resolves the package again, and `--frozen` fails instead.

## How It Works

When `rulesync install` runs and `sources` is configured:

1. **Lockfile resolution** — Each source's ref is resolved to a commit SHA and stored in `rulesync.lock` (at the project root). On subsequent runs the exact locked SHA is checked out for deterministic builds, once it is confirmed to be in the history of the source's ref (see [below](#locked-commits-and-the-declared-ref)). npm-transport sources are pinned in a separate `rulesync-npm.lock.json` (resolved version + tarball integrity).
2. **Remote artifact listing** — The configured skills, rules, commands and subagents directories are listed from the remote source.
3. **Filtering** — Only the names selected by `skills`, `rules`, `commands` and `subagents` are fetched. Omitting all of these fields retains the historical behavior of fetching all skills. Every feature of one source is fetched at the same resolved commit.
4. **Precedence rules**:
   - **Local inputs win within one source tree** — Rules, skills, commands and subagents outside `.curated/` take precedence over a same-named curated artifact in that input root. Across multiple `inputRoots`, root order remains primary: a later root replaces an earlier root's effective artifact even when the later artifact is curated.
   - **First-declared source wins** — If two sources provide an artifact with the same name, the one declared first in the `sources` array is used. This holds even though GitHub-transport sources are downloaded concurrently (up to 4 sources and 10 requests at a time): writes, name-collision checks and lockfile updates still run one source at a time in declared order. git and npm transport sources are fetched one at a time.
5. **Output** — Fetched rules are written to `.rulesync/rules/.curated/<rule-name>.md`, commands to `.rulesync/commands/.curated/<name>.md`, subagents to `.rulesync/subagents/.curated/<name>.md`, and skills to `.rulesync/skills/.curated/<skill-name>/`. These directories are automatically added to `.gitignore` by `rulesync gitignore`. A skill's supporting file that the source records as executable keeps that bit in `.curated/` (mode `0755`), so `rulesync generate` carries it into each generated skill directory and a `scripts/run.sh` the skill tells the agent to run stays runnable. Every file of a skill is copied byte for byte, images, fonts and archives included. The GitHub transport reads the mode from the repository tree (git mode `100755`) with one extra request per source, and only when a fetched skill has files beside `SKILL.md`; if the tree is cut short or cannot be read, the files are still installed without the bit and a warning says so. The git transport takes the bit from the checked-out file, and the npm transport from the tarball entry's mode.

## Install Modes

`rulesync install` supports three install modes via `--mode <mode>`:

| Mode       | Manifest input               | Lockfile                                                     | Output layout                                                                                                                           |
| ---------- | ---------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `rulesync` | `rulesync.jsonc` `sources`   | `rulesync.lock` (+ `rulesync-npm.lock.json` for npm sources) | `.rulesync/{rules,commands,subagents}/.curated/<name>.md`, `.rulesync/skills/.curated/<name>/` (then re-emitted by `rulesync generate`) |
| `apm`      | `apm.yml` `dependencies.apm` | `rulesync-apm.lock.yaml`                                     | `.github/instructions/`, `.github/skills/` (APM v1 layout)                                                                              |
| `gh`       | `rulesync.jsonc` `sources`   | `rulesync-gh.lock.yaml`                                      | Per-agent / per-scope dirs (matching `gh skill install`)                                                                                |

When `--mode` is omitted, rulesync defaults to `rulesync` mode. If `apm.yml` is present and `sources` is also defined, you must pass `--mode apm` or `--mode rulesync` to disambiguate.

In `--mode apm`, a plain install uses the commit recorded in `rulesync-apm.lock.yaml` only while the lock entry's ref is still the one `apm.yml` declares (or, without one, the repository's default branch), and only after checking that the commit is still in that ref's history in the dependency's repository; a commit that is gone upstream or only exists in a fork fails the dependency, and `--update` re-resolves it. A declared ref that is a full commit SHA must be the locked commit. A changed ref is resolved again (`--frozen` fails instead). Under `--frozen`, every dependency's files are checked before any of them is written. Stale files from a previous install are only removed from `.github/instructions/` and `.github/skills/`; any other path the lockfile names is left alone with a warning.

### `--mode gh` — gh-skill-install–compatible layout

`--mode gh` reads the same `sources` array from `rulesync.jsonc` but writes each discovered skill into the agent-specific directory expected by `gh skill install`. Each source supports two extra fields:

| Property | Type     | Default          | Description                                                                               |
| -------- | -------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `agent`  | `string` | `github-copilot` | One of `github-copilot`, `claude-code`, `cursor`, `codex`, `gemini`, `antigravity`.       |
| `scope`  | `string` | `project`        | `project` writes inside the project root; `user` writes inside the user's home directory. |

Agent → install directory mapping:

| Agent            | Project scope (relative to project root) | User scope (relative to home) |
| ---------------- | ---------------------------------------- | ----------------------------- |
| `github-copilot` | `.agents/skills`                         | `.copilot/skills`             |
| `claude-code`    | `.claude/skills`                         | `.claude/skills`              |
| `cursor`         | `.agents/skills`                         | `.cursor/skills`              |
| `codex`          | `.agents/skills`                         | `.agents/skills`              |
| `gemini`         | `.agents/skills`                         | `.gemini/skills`              |
| `antigravity`    | `.agents/skills`                         | `.gemini/antigravity/skills`  |

For each skill discovered as `skills/<name>/SKILL.md` in the remote repository, rulesync deploys the entire skill directory to `<install-dir>/<name>/` and injects a provenance frontmatter block (`source`, `repository`, `ref`) into the deployed `SKILL.md`. The lockfile `rulesync-gh.lock.yaml` records one entry per `(source, agent, scope, skill)` tuple.

Per-source field support in `--mode gh`:

| Field                                                    | Status                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                                                 | Required. Must resolve to a GitHub repository (`owner/repo`, `owner/repo@ref`, or an `https://github.com/...` URL).                          |
| `skills`                                                 | Optional. When set, only the listed skill names are installed; remote skills not in the list are skipped, and missing names log a warning.   |
| `rules`                                                  | **Rejected.** Declarative rules are supported only in `--mode rulesync`.                                                                     |
| `rulesPath`                                              | **Rejected.** Declarative rules are supported only in `--mode rulesync`.                                                                     |
| `commands`, `commandsPath`, `subagents`, `subagentsPath` | **Rejected.** Declarative commands and subagents are supported only in `--mode rulesync`.                                                    |
| `ref`                                                    | Optional. Pins a tag, branch, or commit SHA. When omitted, gh mode resolves to the latest release's tag, falling back to the default branch. |
| `agent`                                                  | Optional. Defaults to `github-copilot`. See the agent table above.                                                                           |
| `scope`                                                  | Optional. Defaults to `project`.                                                                                                             |
| `transport`                                              | **Rejected.** gh mode is GitHub-only and does not honor the `git` transport. Drop the field or switch to `--mode rulesync`.                  |
| `path`                                                   | **Rejected.** The remote layout is fixed to `skills/<name>/SKILL.md`. Repositories that store skills elsewhere are not supported in gh mode. |

The remote repository must use the layout `skills/<name>/SKILL.md` (one directory per skill, each containing a `SKILL.md`). Other layouts are not auto-discovered.

Example `rulesync.jsonc`:

```jsonc
{
  "targets": ["claudecode"],
  "features": ["rules"],
  "sources": [
    // Default: agent=github-copilot, scope=project -> .agents/skills/git-commit/
    { "source": "acme/skills", "skills": ["git-commit"] },

    // Same source, deployed for Claude Code at user scope -> ~/.claude/skills/git-commit/
    {
      "source": "acme/skills",
      "skills": ["git-commit"],
      "agent": "claude-code",
      "scope": "user",
    },
  ],
}
```

Run with `npx rulesync install --mode gh`.

A plain `rulesync install --mode gh` installs each source at the commit recorded in `rulesync-gh.lock.yaml`, so a new upstream release or a moved branch is not picked up until you run it with `--update`. A source whose `ref` was changed in `rulesync.jsonc` (or added or dropped) is no longer covered by the lock and is resolved again. `--frozen` fails on such a change instead. Before using a locked commit, rulesync checks that it is still in the history of the locked ref in that repository, or is the very commit when `ref` is a full commit SHA; a commit that is gone (for example after a force-push) or that only exists in a fork fails the source, and so does a locked ref that is gone upstream (a renamed default branch, a deleted release); `--update` re-resolves it.

At project scope, a deployed file is refused when any path component below the project root — the install directory, the skill directory, or the file itself — is a symbolic link, and the install fails with `Refusing to follow a symbolic link`. This stops a cloned repository from committing a link such as `.agents/skills/x/config -> ../../../.git/config` that would send the remote bytes into another file of the project. User scope is not checked, so a `~/.claude` linked into a dotfiles checkout keeps working.

Files that a previous run deployed and the upstream no longer ships are removed again, but only from that skill's own install directory, and never from a `.git` directory. A stale file that is itself a symbolic link is removed as a link, without touching its target; a stale file reached through a linked directory is left alone with a warning.

Because `rulesync-gh.lock.yaml` is committed with the project, a lock entry alone does not decide which files under your home directory rulesync wrote. User-scope files are only cleaned up while the current config still installs the same source with the same agent at user scope, and while the skill's files are still the ones rulesync deployed. Before writing anything, rulesync checks that the skill's `SKILL.md` carries the provenance it injects for that source at the entry's pin, that nothing below the agent's install directory is a symbolic link (a linked `~/.claude` or skills directory is fine, a linked skill directory is not), and that the files match the entry's `content_hash`. The pin itself must be shared by the source's other entries for the same ref, and its commit must be in the declared repository's history. When the ref it was recorded for is still the declared one, a plain or `--frozen` install checks the pin before installing the source anyway; with `--update` rulesync asks the repository the same before trusting the old pin. After the declared `ref` changed, the old ref is named only in the lockfile, so rulesync looks it up exactly as a branch, then a tag, of the repository and requires the commit to be in its history; when the repository has no ref by that name (a commit SHA you pinned, a branch deleted since), the commit must be in the history of the default branch. These checks run only for a skill with stale files. Otherwise rulesync warns, lists the files, and leaves them for you to remove, in plain and `--frozen` runs alike (`--verbose` says why). An update therefore does not delete a file you changed, and a change to the lockfile alone cannot make the cleanup delete a skill you wrote, installed from another repository, or linked in. What a lockfile change can still reach is a skill whose `SKILL.md` carries the declared repository's provenance at a real release or commit of it, such as an unmodified copy of one of its skills installed by another tool, when the lockfile's author knows the exact bytes of its files; such a skill can be installed again from that repository.

## Sharing MCP and other configuration

In the default install mode, `sources` and its lockfiles cover rules, skills, commands, and subagents. To share MCP servers, hooks, or permissions, make the shared Rulesync source tree available separately, such as by checking out your team's configuration repository at a specific commit (for example as a git submodule). Add that tree before your project tree in [`inputRoots`](separate-input-root.md):

```jsonc
{
  "inputRoots": ["./team-config/.rulesync", "./.rulesync"],
}
```

For example, if the shared tree contains `mcp.jsonc`, `rulesync generate` reads its servers alongside the local ones. Local entries replace shared entries with the same server name. Commands and subagents are merged file by file, so a local file replaces a shared file with the same name (compared case-insensitively). For hooks, permissions, and ignore, the last tree with a file supplies the whole file, and Rulesync warns when it replaces one. See [Merge rules per feature](separate-input-root.md#merge-rules-per-feature) for the full rules.

Keep these caveats in mind:

- The first input root is the required base. With the order above, `rulesync generate` fails when `./team-config/.rulesync` is missing, for example in a fresh clone where the shared checkout or submodule has not been initialized yet.
- `inputRoots` only affects `rulesync generate`. `install`, `import`, `gitignore`, and the other commands still use `.rulesync/` in the current working directory.
- `rulesync install --frozen` does not fetch or verify this shared checkout. Pin and update it separately from the Rulesync lockfiles.

Only use shared source trees you [trust](separate-input-root.md#symlinks-and-trust). Shared MCP servers and hooks run commands on each developer's machine, shared permissions widen what agents may do without asking, and shared rules, commands, and subagents become instructions to the agent, so review the changes before bumping the pinned revision.

## CLI Options

The `install` command accepts these flags:

| Flag              | Description                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--mode <mode>`   | Install mode: `rulesync` (default), `apm`, or `gh`. See **Install Modes** above.                                                                                                     |
| `--update`        | Force re-resolve all source refs, ignoring the lockfile (useful to pull new updates).                                                                                                |
| `--frozen`        | Fail if a lockfile is missing or does not cover declared sources and their skill and rule selections. Fetches missing locked artifacts without updating the lockfile. Useful for CI. |
| `--outdated`      | Report which sources are behind in the lockfile without installing or writing anything. See **Checking for Outdated Sources** below.                                                 |
| `--token <token>` | GitHub token for private repositories.                                                                                                                                               |

```bash
# Install rules and skills using locked refs
rulesync install

# Force update to latest refs
rulesync install --update

# Strict CI mode — fail if lockfile doesn't cover all sources and selections
rulesync install --frozen

# Report sources whose lockfile entry is behind (read-only)
rulesync install --outdated

# Install then generate
rulesync install && rulesync generate

# Skip source installation — just don't run install
rulesync generate
```

## Lockfile

The lockfile at `rulesync.lock` (at the project root) records the resolved commit SHA, the skill, rule, command and subagent selections each entry was written for, and per-artifact integrity hashes for each source so that builds are reproducible. Rulesync verifies cached rule and skill content against these hashes before reusing it: a curated rule or skill whose files were edited, added, or removed in place is fetched again at its locked ref (under `--frozen` too) and restored to the locked content. If the content fetched at the locked ref does not match the recorded hash, rulesync warns and takes it; under `--frozen` it refuses to install that source instead. Two cases are checked for presence only: a skill whose name an earlier declared source already installed (the curated directory holds that source's copy, which takes precedence), and a skill locked with an empty integrity by the migration from the legacy lockfile format, until `--update` or a ref change fetches it again and records its hash. It is safe to commit this file. An example:

```json
{
  "lockfileVersion": 1,
  "sources": {
    "owner/skill-repo": {
      "requestedRef": "main",
      "resolvedRef": "abc123def456...",
      "resolvedAt": "2025-01-15T12:00:00.000Z",
      "skills": {
        "my-skill": { "integrity": "sha256-abcdef..." },
        "another-skill": { "integrity": "sha256-123456..." }
      },
      "skillSelection": ["*"],
      "skillsPath": "skills",
      "rules": {
        "testing-guidelines": { "integrity": "sha256-789abc..." }
      },
      "ruleSelection": ["*"],
      "rulesPath": "rules",
      "resolvedRuleNames": ["testing-guidelines"]
    }
  }
}
```

A source that installs commands or subagents records them the same way as rules, in `commands` / `commandSelection` / `commandsPath` / `resolvedCommandNames` and `subagents` / `subagentSelection` / `subagentsPath` / `resolvedSubagentNames`. These fields are optional, so lockfiles written before they existed stay valid and `lockfileVersion` stays `1`.

To update locked refs, run `rulesync install --update`.

Earlier versions read every file of a skill as text, which damaged binary files, and recorded the hash of that text. A lock entry they wrote for a skill with a binary file (or, with the GitHub transport, with a byte order mark) does not match the real content: a clean `rulesync install --frozen` refuses it and says that an older Rulesync wrote it. To refresh the entry at its locked commit, remove `.rulesync/skills/.curated/`, run `rulesync install` and commit the lockfile; `rulesync install --update` refreshes it too, but moves to the latest commit. The damaged copy in `.curated/` still matches such an entry. A plain `rulesync install` recognizes most of them (a file with NUL bytes that is valid UTF-8 and holds replacement characters), fetches the skill again at its locked commit and refreshes the hash. `--frozen` reuses the copy as it is, and so does a plain install for a damaged file without NUL bytes, until you refresh the entry as above. A plain `rulesync install --mode gh` or `--mode apm` always copies the files again at the locked commit, which also refreshes its lockfile.

### Several Entries From One Repository

A repository can be declared more than once, for example a "plugin marketplace" repository whose teams publish skills under their own directories:

```jsonc
{
  "sources": [
    {
      "source": "https://github.com/org/plugin-marketplace.git",
      "transport": "git",
      "ref": "main",
      "path": "plugins/team-a/skills",
      "skills": ["skill-a1", "skill-a2"],
    },
    {
      "source": "https://github.com/org/plugin-marketplace.git",
      "transport": "git",
      "ref": "main",
      "path": "plugins/team-b/skills",
      "skills": ["skill-b1"],
    },
  ],
}
```

A repository declared once is locked under its plain key (`org/plugin-marketplace`). When several entries resolve to the same repository (however its URL is spelled), each of them is locked under its own key, qualified by the `path`, `rulesPath`, `commandsPath`, `subagentsPath` and `ref` it declares, such as `org/plugin-marketplace#path=plugins/team-a/skills&ref=main` (the first entry that declares none of those fields keeps the plain key). Entries that declare the same location are told apart by their order (`...&entry=2`). Each entry therefore keeps its own resolved commit, selection and integrity hashes, a plain install reuses every entry's cached skills and rules, `--frozen` checks every entry, and an entry only removes the skills and rules it installed itself. The usual name precedence still applies across the entries: when two of them provide a skill or rule with the same name, the one declared first is used.

A source's key can change while its location does not: adding a second entry for a repository moves the existing entry from the plain key to a qualified one, and removing all but one moves the remaining entry back to the plain key. The lock entry is then carried over to the new key when it locked the same kinds of artifacts (skills, rules, commands, subagents, or any combination) as the source takes, from the same `path`, `rulesPath`, `commandsPath` and `subagentsPath`, for the same `ref`, so the source stays at its locked commit, its curated skills and rules are reused rather than fetched again, and `--frozen` keeps passing; the next plain install writes the lockfile under the new key. An entry recorded for another location, or one written before `skillsPath` was recorded, is not carried over, and the source is resolved and fetched again. Because entries declaring the same location are told apart only by their order, reordering them swaps their lock entries: the next plain install fetches each of them again at its locked commit. `rulesync add` does not add a second entry for a repository that is already declared; edit `rulesync.jsonc` and run `rulesync install` instead.

### Locked Commits and the Declared Ref

A locked commit is only reused for the ref it was resolved from: when the `ref` a git or GitHub source declares (in `ref` or in the source string, such as `owner/repo@v2`) differs from the entry's `requestedRef`, a plain `rulesync install` resolves the source again, and `--frozen` fails instead. For a source that declares a `ref`, an entry that records no `requestedRef` (for example one migrated from an older lockfile) keeps its locked commit and passes `--frozen`; the declared ref is recorded on it the next time the entry is written. Removing a source's `ref` altogether is not detected, because the `requestedRef` of a source without one is the default branch it resolved to: the locked commit stays in use until `rulesync install --update`, as long as it is in the default branch's history (see below). For the git transport, `ref` must name a branch or a tag exactly (`v1` never matches a branch such as `feature/v1`); an annotated tag resolves to the commit it points at, and a name that is both a branch and a tag pointing at different commits is refused as ambiguous. For the GitHub transport, `ref` must not contain `:` or `..`: no branch, tag or commit name does, and the GitHub API would read them as a fork's branch or as another comparison.

Before anything is fetched at a locked commit, rulesync checks it against the ref the source declares, or against the repository's current default branch when it declares none, in that same repository: the commit must be the branch's tip or one of its ancestors. For the git transport, a declared tag must point at the locked commit itself; for the GitHub transport, a `ref` that is a full commit SHA must be the locked commit (GitHub is still asked for it, so a repository or commit that cannot be read fails the source), while a tag is checked like a branch, since telling the two apart would take another request. The ref comes from `rulesync.jsonc` or from the repository, never from the lockfile, which is as easy to edit as the commit it pins, and it is what the lockfile records once the check passes. A commit that is gone upstream (for example after a force-push), or that only a pull-request ref, a fork or no ref at all holds, fails the source, with `--frozen` too; `rulesync install --update` re-resolves it. This keeps an edit of `rulesync.lock` alone from installing files that are not part of the source's history under the source's name, as gh and apm mode already do. It does not keep such an edit from pinning an older commit of that history: not only an earlier release with a known bug, but any commit the branch ever held, including the intermediate commits of a pull request merged with a merge commit or by rebasing, which were never meant to be installed on their own. Review changes to `rulesync.lock` as you would changes to `rulesync.jsonc`.

The GitHub transport asks the GitHub API to compare the ref with the locked commit, once per source and run. The git transport resolves the ref with `git ls-remote`, clones it, and checks that the clone starts at the commit the ref resolved to, so that a branch cannot stand in for a tag of the same name. When the locked commit is not the ref's tip, it deepens the clone step by step (to a depth of 64, 512, then 4,096 generations from the tip, then the whole history; a history with many merges holds far more commits than that within each depth) until that history holds the commit, and a source's other features go straight to the depth found. These fetches ask for commits alone, which servers that support partial clone, such as GitHub, honor; a server that refuses that filter is asked for commits and trees, as the clone itself was, and one without partial clone support (such as `git daemon`, or a `file://` path without `uploadpack.allowFilter`) sends the commits' trees and file contents too. While the history is still shallow, rulesync lists its commits instead of looking the locked commit up, so the commit is not fetched by its id. Once the whole history is there, `git merge-base` tests ancestry with `GIT_NO_LAZY_FETCH` set; git before 2.45.0 ignores that variable and, from a server that supports partial clone, may fetch a locked commit outside the history on demand at that point (with whatever ancestors the clone lacks), but refuses it all the same. Curated files that still match the lockfile are reused without this check, so an install that fetches nothing makes no network request.

### Checking for Outdated Sources

`rulesync install --outdated` answers "is my lockfile behind its sources?" without changing anything: it writes no lockfile, fetches no rules or skills, and touches no files. For each declared source it resolves the ref the same way `--update` would — the `ref` declared in `rulesync.jsonc` (or in the source string, such as `owner/repo@v1`), or the default branch when none is declared (the `latest` dist-tag for npm sources) — and compares the result with the commit SHA (`resolvedRef`) or package version (`resolvedVersion`) in the lockfile. Each source is reported as up to date, outdated, not locked (declared but missing from the lockfile), or failed (its ref could not be resolved, for example because the network or the registry is unreachable, or a token is missing).

The exit code makes the check usable in CI and scripts:

| Exit code | Meaning                                                                                 |
| --------- | --------------------------------------------------------------------------------------- |
| `0`       | Every source is locked at the ref it resolves to now.                                   |
| `1`       | At least one source is outdated or not locked; `rulesync install --update` moves it on. |
| `2`       | At least one source could not be resolved, so its status is unknown.                    |

With the global `--json` flag, the per-source report (`source`, `transport`, `status`, `requestedRef`, `lockedRef`, `latestRef`, `error`) is returned as `data.sources` on success and as `error.details.sources` when the command exits non-zero. Any other error — an invalid flag combination or an unreadable configuration file, for example — also exits with code `1`, as it does for every command; with `--json`, only an outdated result carries `error.details.sources`. `--outdated` works only in the default `rulesync` mode and cannot be combined with `--update` or `--frozen`. It checks refs only; whether the lockfile covers each source's `skills` and `rules` selection is what `--frozen` checks.

Changing a source's `skills`, `rules`, `commands` or `subagents` selection in `rulesync.jsonc` (for example, adding a skill name to an explicit list, or switching to `"*"`), or its `path`, `rulesPath`, `commandsPath` or `subagentsPath`, is picked up by the next plain `rulesync install`: the entry is refetched at its locked ref and the lockfile records the new selection and path. Under `--frozen`, a selection or path the lockfile does not cover fails the install instead. A lockfile written before `skillSelection` or `skillsPath` was recorded is fetched again once, at its locked ref, by the next plain `rulesync install`, which then records them; commit the updated lockfile so `--frozen` installs keep reusing the cache.

npm-transport sources (experimental) are pinned in a separate `rulesync-npm.lock.json`, because they lock a resolved package version and tarball integrity instead of a commit SHA:

```json
{
  "lockfileVersion": 1,
  "sources": {
    "@acme/skill-package": {
      "registry": "https://acme.jfrog.io/artifactory/api/npm/npm-local",
      "requestedVersion": "latest",
      "resolvedVersion": "1.2.3",
      "integrity": "sha512-...",
      "resolvedAt": "2026-01-15T12:00:00.000Z",
      "skills": {
        "my-skill": { "integrity": "sha256-abcdef..." }
      },
      "skillSelection": ["my-skill"],
      "skillsPath": "skills",
      "rules": {
        "testing-guidelines": { "integrity": "sha256-789abc..." }
      },
      "ruleSelection": ["testing-guidelines"],
      "rulesPath": "rules",
      "resolvedRuleNames": ["testing-guidelines"]
    }
  }
}
```

It is safe (and recommended) to commit this file as well.

## Authentication

GitHub transport uses the `GITHUB_TOKEN` or `GH_TOKEN` environment variable for authentication. This is required for private repositories and recommended for better rate limits. Git transport relies on your local git credential configuration (SSH keys, credential helpers, etc.). npm transport (experimental) uses the `NPM_TOKEN` environment variable, or the variable named by the per-source `tokenEnv` field (which must be `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or end with `_NPM_TOKEN`); `.npmrc` files are not read. A registry other than `https://registry.npmjs.org` only receives the token when its origin is listed in `RULESYNC_NPM_TRUSTED_REGISTRIES` (see [npm Transport](#npm-transport-experimental)).

```bash
# Using environment variable
export GITHUB_TOKEN=ghp_xxxx
npx rulesync install

# Or using GitHub CLI
GITHUB_TOKEN=$(gh auth token) npx rulesync install
```

> [!TIP]
> The `install` command also accepts a `--token` flag for explicit authentication: `rulesync install --token ghp_xxxx`.

### Credentials in a source URL

Do not write credentials into a source URL (`https://user:token@host/team/skills.git`), and do not put a token into its query string either; use one of the mechanisms above instead. `rulesync add` refuses a URL with user information. `rulesync install` still accepts one that was written into `rulesync.jsonc` by hand, so that a configuration that works today keeps working, and handles it as follows:

- It warns once per source whose URL carries user information. The login name of an SSH remote (`ssh://git@host/team/skills.git`, `git@host:team/skills.git`) is not a credential: it is kept and not warned about.
- Messages hide the user information, the query string and the fragment of a source URL: it is shown as `https://***@host/team/skills.git`, and a query string as `?…`. Only these parts are hidden: a token written into the path itself, or after a `;` or an encoded `%3F` rather than in a real query string, cannot be told apart from an ordinary path and is shown as it is.
- From this version on, user information is left out of what Rulesync writes to the lockfiles (`rulesync.lock`, `rulesync-gh.lock.yaml`). A query string is kept there as written, because it is part of what the source names; a token in it ends up in the lockfile. The `registry` of an npm source is the exception: `rulesync-npm.lock.json` records it without user information, query string and fragment, because rulesync never sends those two parts to the registry (each request URL is resolved against the registry URL as a relative path, which drops them) and nothing reads the recorded value back.
- A lockfile written by an earlier version keeps the credentials it holds (and, in `rulesync-npm.lock.json`, the query string and fragment of a `registry`) until the next `rulesync install` without `--frozen`, which rewrites it without them and without resolving anything again, even when every source is already up to date. A `--frozen` install never writes the lockfile, so it only warns; a CI that runs nothing but `--frozen` keeps them until someone runs a plain install and commits the result.

What Rulesync does not change: the credentials stay readable in the configuration file itself, so a `rulesync.jsonc` that holds them should not be committed; and the git transport passes the URL to `git` as a command-line argument, where other processes of the machine can see it while `git` runs. In the `registry` field of an npm source, user information does not work at all, because the request is refused before it is sent; set `tokenEnv` instead.

When the credentials in a declared URL change, the entry locked under the old ones is taken over as long as the repository, the location (`path` and the other path fields) and the `ref` still match, exactly as for a URL without credentials. In particular, a declaration whose `ref` is removed at the same time keeps the commit that was locked for the earlier ref until `rulesync install --update`.

When a team mixes versions, the key of such a source in `rulesync.lock` goes back and forth: an earlier version does not find the entry stored without credentials, resolves the source again and stores it with them, and its `--frozen` install fails on a lockfile written by this version. Upgrade everyone together, or remove the credentials from the URL, which gives every version the same key.

## Curated vs Local Inputs

| Location                                 | Type    | Precedence within one root | Committed to Git |
| ---------------------------------------- | ------- | -------------------------- | ---------------- |
| `.rulesync/skills/<name>/`               | Local   | Higher                     | Yes              |
| `.rulesync/skills/.curated/<name>/`      | Curated | Lower                      | No (gitignored)  |
| `.rulesync/rules/<name>.md`              | Local   | Higher                     | Yes              |
| `.rulesync/rules/.curated/<name>.md`     | Curated | Lower                      | No (gitignored)  |
| `.rulesync/commands/<name>.md`           | Local   | Higher                     | Yes              |
| `.rulesync/commands/.curated/<name>.md`  | Curated | Lower                      | No (gitignored)  |
| `.rulesync/subagents/<name>.md`          | Local   | Higher                     | Yes              |
| `.rulesync/subagents/.curated/<name>.md` | Curated | Lower                      | No (gitignored)  |

When a local and curated artifact in the same source tree share a name, the local artifact is used and the remote one is not fetched. With multiple input roots, this per-root selection happens before the roots are merged in order; see [Separate Input Root](./separate-input-root.md#merge-rules-per-feature).

### Changing the invocation policy of a sourced skill

To make a sourced skill explicit-only (the model does not load it on its own, while users can still invoke it), copy its entire directory from `.rulesync/skills/.curated/<name>/` to `.rulesync/skills/<name>/`, keeping the same name and any companion files. Set `disable-model-invocation: true` in the local `SKILL.md` frontmatter and run `rulesync generate`. Rulesync uses this local copy and maps the flag for the targets that support it, such as Claude Code and Codex CLI. Targets that do not read the root flag keep allowing model invocation, so check [the file format reference](../reference/file-formats.md#rulesyncskillsskillmd) for each target you generate. If the copied skill already sets its own value in a tool section, update or remove it, because a tool section's value takes precedence over the root flag: for example `claudecode.disable-model-invocation: false` or `codexcli.policy.allow_implicit_invocation: true`.

Keep edits in the local directory. Rulesync generates from the whole local skill directory, so companion files from the curated skill are not merged into it. Once the local copy exists, `rulesync install` stops fetching that skill and removes the previous `.curated/<name>/` copy the next time it re-fetches the source (after a new upstream commit or with `--update`), so upstream updates, fixes included, no longer arrive on their own. Compare the local copy with the upstream source directly when you want to pick them up.
