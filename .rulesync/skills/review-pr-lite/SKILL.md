---
name: review-pr-lite
description: >-
  Review a pull request for code quality and security issues without using
  subagents. Use when the user wants a lighter-weight PR review in a single
  skill.
targets:
  - "*"
---

target_pr = the user's request

If target_pr is not provided, use the PR of the current branch.

## Important: Do Not Switch the Local Branch

- Do NOT check out, switch, or otherwise move the local branch (e.g., `git checkout`, `git switch`, `gh pr checkout`).
- To inspect the PR's changes, use `git` and `gh` commands that read remote state without moving the working tree. For example:
  - `gh pr view $target_pr` to read PR metadata and description.
  - `gh pr diff $target_pr` to read the diff.
  - `gh pr view $target_pr --json files` or `gh api` to list changed files.
  - `git fetch origin pull/<PR_NUMBER>/head:refs/remotes/origin/pr-<PR_NUMBER>` and `git diff origin/main...origin/pr-<PR_NUMBER>` if a local read-only ref is needed.

## Step 1: Gather PR Context

Run the following in parallel:

- Get the PR description and metadata via `gh pr view $target_pr` (do not check out the PR locally).
- Get the PR diff via `gh pr diff $target_pr`.
- If needed, inspect changed files individually for deeper context using `gh` / `git` commands (e.g., `gh api`, `git show`) — without switching the local branch.

## Step 2: Review the Changes

Review the PR directly in this skill without calling any subagents.

Focus on all of the following:

1. **Code Review**
   - Bugs or behavioral regressions
   - Incorrect assumptions or edge cases
   - Missing or weak tests
   - Maintainability issues that could cause near-term problems

2. **Security Review**
   - Injection risks
   - Auth/authz mistakes
   - Secrets exposure
   - Unsafe file, network, shell, or deserialization behavior
   - Dependency or configuration changes that could weaken security

3. **Dependency Policy Check**

   Check the PR against the "Dependency Policy" in `CONTRIBUTING.md`, read from `origin/main` rather than from the PR, when it does any of the following:

   - changes dependency fields, `scripts`, `overrides`, `trustedDependencies` or `patchedDependencies` in `package.json`, or `bun.lock`, `bunfig.toml`, `.npmrc`, `.env*`, `patches/`, `mise.toml` or `.devcontainer/`;
   - imports a package not used before, or adds code that downloads and runs one (`npx`, `bunx`, `curl`);
   - adds or changes an action in `.github/`. Apply `github-actions-security.md` there too.

   What to report:

   - A new runtime dependency without the maintainer's agreement is a finding of severity `high`, even when its code is clean. Open the issue the PR cites and confirm that a maintainer (a repository owner or member) wrote the agreement; the PR's own claim is not enough. A maintainer's own PR needs the reasons in its description instead. Name the packages it adds, transitive ones included, and say what our own implementation would take.
   - These count as a new dependency, not as a version update: a specifier, `overrides` or `catalog` entry, or lockfile resolution that points to another package (`npm:` alias), a git or tarball URL, or another registry; a package bundled into `dist`, including a `devDependency` that non-test code under `src/` imports; a library's source copied into the repository.
   - Allowing a build script, or weakening `minimumReleaseAge` or the registry setting, is `high` unless a maintainer agreed to it.
   - A new `devDependency` that is new or little used is `mid`.
   - Code that replaces a library must keep generated output and safety checks the same. Ask for the comparison if the PR does not show one.
   - A routine version update of a package already in use, from the same source, needs no agreement. Report as `low` any package it adds to the production install. Find them by comparing the PR's `bun.lock` with the one on `origin/main`, without switching the branch: `bun pm ls` would list the local tree instead.

## Step 3: Report Findings

Integrate all findings into one review result. Please output the PR number in the result so that the user can easily find the PR.

## Reporting Rules

- Assign a severity level to each finding: low, mid, high, or critical.
- Assign a sequential number to each finding (e.g., #1, #2, #3, ...).
- Present findings first, ordered by severity.
- If no findings are discovered, explicitly state that no findings were found.
- Keep the summary brief and focused on risk and testing gaps.

## Step 4: Check GitHub Actions Workflows

After completing the content review, check the status of the GitHub Actions workflows for $target_pr (for example, using `gh pr checks` or `gh run list`).

- Report the status of every workflow run to the user, including runs that are still in progress.
- For each failing workflow, also report:
  - The likely cause of the failure (based on the relevant logs or job output).
  - Candidate solutions or next steps to resolve it.
