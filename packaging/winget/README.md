<!-- cspell:words winget pkgs -->

# WinGet release updates

Rulesync is published as `dyoshikawa.Rulesync` in
[`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs/tree/master/manifests/d/dyoshikawa/Rulesync).
The accepted manifest there is the source for every update; no version snapshots
need to be maintained in this repository.

## Setup

To enable submissions, an upstream repository administrator should configure
the Actions environment named `winget` with deployment branches and tags
restricted to `main` and stable release tags (for example, `v*`). Do not require
manual approval for the automatic release job. Add the environment secret
`WINGET_CREATE_GITHUB_TOKEN`, rather than a repository-wide secret.

Use a GitHub classic PAT with `public_repo` scope from a dedicated bot account,
not a maintainer's personal account: the scope grants access to the owner's
public repositories. The bot account must be able to fork the community
repository and satisfy its CLA requirements. Rotate the token before it expires.

WinGetCreate currently documents classic PATs; fine-grained PATs are unsupported.
The built-in `GITHUB_TOKEN` is scoped to Rulesync and cannot create the external
fork and PR. The workflow supplies the dedicated token through an environment
variable, rather than a command-line argument.

No additional enablement variable is required. The credential is optional for
automatic releases; missing or unauthenticated credentials produce a warning
and skip WinGet generation and submission. No valid credential is needed to
merge the workflow. Submission runs only in the upstream `dyoshikawa/rulesync`
repository, so forks do not publish updates.

## Release behavior

- The normal `Publish` workflow calls `Publish WinGet` after npm publishing and
  making the draft GitHub release public. The direct call is necessary because
  publication with `GITHUB_TOKEN` does not trigger a separate release workflow.
- A stable release published manually also triggers `Publish WinGet` through
  `release: published`. Drafts and prereleases are excluded.
- Each run uses the exact release tag and its Windows x64 asset. A pinned,
  SHA256-verified WinGetCreate 1.28.1.0 updates the accepted manifest, preserving
  its portable command alias and privacy-policy URL. The workflow verifies both.
  The tool supports schema
  1.28.0 without a conversion step.
- The workflow compares the generated installer hash with the release asset's
  SHA256 and uploads the manifests as an Actions artifact before submission.
- Runs for the same tag are serialized. Accepted versions and matching open
  manifest PRs are skipped, making publication events and retries safe to repeat.
  A matching open PR emits its URL as a warning for inspection, including PRs
  from community automation.
- Each new version becomes an update PR in the community repository. WinGet
  validates and reviews it before the version becomes available to users.

Automatic WinGet failures do not fail the main Publish workflow or undo npm
publishing or the GitHub release. Integrity checks still stop the WinGet job
before submission. Failures are reported as warnings and in the job summary.
Manual retries fail on missing or rejected credentials and other errors, so
maintainers can diagnose and retry without rerunning the release.

## Retry or catch up an existing release

Run **Publish WinGet** from the Actions UI and supply its public stable tag, or:

```powershell
gh workflow run publish-winget.yml --repo dyoshikawa/rulesync -f tag=v46.0.0
```

This also handles releases that were published before the workflow was merged.
Do not rerun npm publishing to retry a WinGet submission.

If native Windows ARM64 or x86 binaries are added to the accepted package,
extend the URL list in the workflow: WinGetCreate requires one URL per installer
entry. Keep submitted release binaries immutable so their recorded hashes stay
valid.

## References

- [WinGetCreate update command](https://github.com/microsoft/winget-create/blob/main/doc/update.md)
- [WinGetCreate token requirements](https://github.com/microsoft/winget-create/blob/main/doc/token.md)
