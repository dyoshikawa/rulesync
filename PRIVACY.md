# Privacy Policy

Last updated: December 27, 2026

This policy describes how the Rulesync command-line application and its Model
Context Protocol (MCP) server handle information. It covers the standalone
executable, the npm distribution, and the Homebrew distribution, as well as the
programmatic API exported by the npm package, which performs the same local
file operations as the corresponding commands. Services you connect to, AI
development tools that consume Rulesync's output, and their hosting providers
have their own privacy policies.

This policy does not cover the Rulesync documentation website
(rulesync.dyoshikawa.com). Visits to the website are handled by its hosting
provider under that provider's own policies.

## Local files and configuration

Rulesync reads and writes files to perform the operations you request. Depending
on the command and configuration, these include rules, skills, commands,
subagents, checks, hooks, permissions, MCP settings, source manifests, and
lockfiles in your project, home directory, or other selected locations. Their
contents can include personal information, private repository names, local file
paths, or credentials that you or your tools have placed in those files.

Generating, importing, converting, and inspecting configuration are local
operations. Rulesync does not automatically upload your project files or their
contents to the Rulesync maintainers. Generated files may subsequently be read
by your editor, AI assistant, MCP client, or other tools; those tools determine
how they use or transmit that information.

## Network requests

Rulesync makes network requests when you invoke commands or MCP tools that need
remote resources. These operations include:

- **Source downloads and checks:** fetching or installing resources from GitHub,
  a configured Git repository, or an npm-compatible registry, and checking
  whether configured sources are outdated. This includes the supported install
  layouts and source transports. The destination receives the requested
  repository, package, path, branch, tag, or commit information as applicable.
- **Release notes:** requesting release information for the GitHub repository
  you select, including additional queries needed for the selected release
  range.
- **Updates:** checking the Rulesync GitHub repository for releases and, when
  requested, downloading an executable and its checksums. Download requests may
  be redirected to GitHub's release-asset infrastructure. The requested asset
  identifies its operating system and processor architecture.

GitHub API requests carry the `User-Agent` header `rulesync`, without a version
or any detail of your system.

The receiving services can see normal connection and request information, such
as your IP address, the requested resource, and request headers. Authenticated
requests can also be associated with the account represented by the credentials
you provide. Requests go to GitHub, the Git host, registry, or download host
selected by the operation, rather than a Rulesync analytics endpoint. Their
logging, retention, and other handling of these requests are governed by their
own policies and your agreements with them.

Rulesync does not check for updates automatically at ordinary startup. A source
download or check is initiated by the corresponding command or MCP tool call. An
update check or self-update runs only when you invoke the `rulesync update`
command; the MCP server does not expose it.
GitHub API and release-download requests use HTTPS. The Git and npm source
transports also allow user-configured unencrypted endpoints; the application
warns when those are selected.

## Authentication credentials

Rulesync can use credentials to access private resources or authenticated APIs:

- **GitHub:** an explicit `--token` value, or the `GITHUB_TOKEN` or `GH_TOKEN`
  environment variable, is used to authenticate GitHub API requests.
- **Git:** Git operations use the authentication available to the system's Git
  and SSH tools, including configured credential helpers or an SSH agent.
- **npm sources:** authentication is read from `NPM_TOKEN` or an allowed
  per-source environment variable. The npm source transport does not read
  `.npmrc` credentials. A registry other than the default npm registry must be
  trusted through `RULESYNC_NPM_TRUSTED_REGISTRIES` before Rulesync sends it an
  environment-variable token. An archive download is given that token only when
  its initial URL has the same origin as the registry.

Credentials are used for the requested resource access, not sent to a Rulesync
maintainer-operated collection service. Credentials that you place directly in
configuration files can remain in those files and in generated output.
For the URL of a declarative source, Rulesync's own output is narrower: its
messages hide the user information, query string and fragment of the URL, and
the lockfiles it writes from this version on leave out the user information. A
query string is kept in the lockfile as written, so a token belongs in neither
part of the URL. The npm transport's lockfile is the exception: it records the
`registry` URL without its query string and fragment, which are never sent to
the registry. A lockfile written by an earlier version keeps the credentials
it holds (and, for the npm transport, the query string and fragment of the
registry URL) until the next install that is not frozen rewrites it; a frozen
install only warns about them. The git
transport passes the URL to `git` as a command-line argument. Supplying
a token on a command line may also expose it through your shell history or the
operating system's process information.

## MCP clients, AI tools, and hooks

When you start `rulesync mcp`, Rulesync communicates with the connected client
through standard input and output. The CLI does not start a network listener
for this connection.

The client can request supported operations that read or change Rulesync files,
return their contents, or run commands such as source installation and release
queries. Responses can contain rule bodies, other configuration content, file
paths, results, warnings, and errors. Configuration contents are not generally
redacted: a literal secret in an MCP or hooks configuration can be included in
the response when that configuration is requested.

The connected client receives these responses and may transmit them to an AI
service or another system according to its settings and privacy policy.
Rulesync does not itself call an AI model API to process your files. Enable the
MCP server only for clients you intend to give access to its supported
operations, and avoid storing secrets in configuration content that a client
may request.

Rulesync can also generate configuration that names external MCP servers or
hook commands. Your AI tools or other consuming applications can later connect
to those servers or execute those commands. The data accessed or transmitted by
those integrations depends on their configuration and implementation.

## Diagnostics and telemetry

Rulesync does not send usage analytics, advertising identifiers, or automatic
crash reports to the Rulesync maintainers. Normal CLI startup does not register
an account or contact a Rulesync telemetry service.

Diagnostics are written to the terminal, returned as JSON, or included in MCP
responses. They can contain file paths, source identifiers, configuration
warnings, and error details. Verbose or JSON error output can include stack
traces. Rulesync has no automatic remote diagnostic-log uploader. If you save,
redirect, or share this output, or your connected client records it, those
copies are handled by you and the receiving tools or services.

## Local retention and removal

Rulesync source files, generated configuration, installed source resources, and
lockfiles remain on your device until you or another tool change or remove
them. Lockfiles can record source identifiers, selected resources, resolved
versions or commits, integrity hashes, and resolution timestamps.

Temporary Git clones are removed when the operation finishes, on a best-effort
basis. Self-update downloads and the previous executable's backup are normally
removed after the operation. A backup may be retained if restoring the previous
executable fails, so that you can recover it manually. Interrupted operations
or cleanup errors can also leave temporary files.

On Node.js, the npm distribution keeps its own compiled code in
`node_modules/.cache/rulesync/` inside the installed package, so that commands
start faster. It contains nothing of your projects or configuration, is removed
together with the package, and can be deleted at any time. It is not written
when the `CI` environment variable is set, and `NODE_DISABLE_COMPILE_CACHE=1`
turns it off.

Uninstalling the executable does not necessarily remove project files, generated
configuration, lockfiles, or output saved by your shell or MCP client. You can
inspect and remove those local files separately. Information already received
by a third-party service is subject to that service's retention and deletion
processes.

## Questions and changes

For questions about Rulesync's data handling, contact the maintainers through
the [Rulesync issue tracker](https://github.com/dyoshikawa/rulesync/issues).
Issues are public; do not include credentials, private configuration, or other
sensitive personal information in a report.

Changes to this policy will be published in this document with an updated date.
