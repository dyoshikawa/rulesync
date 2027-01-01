import { Command } from "commander";

import { DEFAULT_LATEST_COUNT } from "../constants/release-notes.js";
import type { AddCommandOptions } from "../lib/add.js";
import type { DoctorOptions } from "../lib/doctor.js";
import type { ReleaseNotesCommandOptions } from "../lib/release-notes-command.js";
import { ALL_FEATURES, type RulesyncFeatures } from "../types/features.js";
import type { FetchOptions } from "../types/fetch.js";
import { INSTALL_MODES, type InstallMode } from "../types/install-mode.js";
import { type ErrorCode, ErrorCodes } from "../types/json-output.js";
import { ConsoleLogger, type Logger } from "../utils/logger.js";
import { parseCommaSeparatedList } from "../utils/parse-comma-separated-list.js";
import type { ConvertOptions } from "./commands/convert.js";
import type { DocsOptions } from "./commands/docs.js";
import type { GenerateOptions } from "./commands/generate.js";
import type { ImportOptions } from "./commands/import.js";
import type { UpdateCommandOptions } from "./commands/update.js";
import { wrapCommand as _wrapCommand } from "./wrap-command.js";

// Each command imports its implementation when it runs. Together they are most
// of the program, and every run would otherwise load all of them, `--version`
// included. Only import here what the command definitions themselves need.

const getVersion = () => "60.0.1";
const FEATURES_HELP = `${ALL_FEATURES.join(",")}; ignore is deprecated, use permissions`;

function wrapCommand(
  name: string,
  errorCode: ErrorCode,
  handler: (
    logger: Logger,
    options: unknown,
    globalOpts: Record<string, unknown>,
    positionalArgs: unknown[],
  ) => Promise<void>,
) {
  return _wrapCommand({ name, errorCode, handler, getVersion });
}

/**
 * Commander stores `-c, --config <path>` as `config`, but the commands read
 * `configPath`; this renames the key so no command sees `config`.
 */
function withConfigPath<T extends { config?: string }>(
  options: T,
): Omit<T, "config"> & { configPath: string | undefined } {
  const { config, ...rest } = options;
  return { ...rest, configPath: config };
}

export function createProgram(): Command {
  const program = new Command();

  const version = getVersion();

  program
    .name("rulesync")
    .description("Unified AI rules management CLI tool")
    .version(version, "-v, --version", "Show version")
    .option("-j, --json", "Output results as JSON");

  program
    .command("init")
    .description("Initialize rulesync in current directory")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand("init", ErrorCodes.INIT_FAILED, async (logger) => {
        const { initCommand } = await import("../lib/init-command.js");
        await initCommand(logger);
      }),
    );

  program
    .command("gitignore")
    .description("Add generated files to .gitignore")
    .option(
      "-t, --targets <tools>",
      "Comma-separated list of tools to include (e.g., 'claudecode,copilot' or '*' for all)",
      parseCommaSeparatedList,
    )
    .option(
      "-f, --features <features>",
      `Comma-separated list of features to include (${FEATURES_HELP}) or '*' for all`,
      parseCommaSeparatedList,
    )
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand("gitignore", ErrorCodes.GITIGNORE_FAILED, async (logger, options) => {
        const cliTargets = (options as { targets?: string[] }).targets;
        const cliFeatures = (options as { features?: RulesyncFeatures }).features;

        const { resolveGitignoreTargets } = await import("../lib/resolve-gitignore-targets.js");
        const { gitignoreCommand } = await import("../lib/gitignore.js");
        const resolvedTargets = await resolveGitignoreTargets({ cliTargets });

        await gitignoreCommand(logger, {
          targets: resolvedTargets ? [...resolvedTargets] : undefined,
          features: cliFeatures,
          verbose: (options as { verbose?: boolean }).verbose,
          silent: (options as { silent?: boolean }).silent,
        });
      }),
    );

  program
    .command("add <source>")
    .description(
      "Add a Rulesync feature file (ignore is deprecated; use permissions) or install a declarative rule, skill, command, or subagent source",
    )
    .option("--name <name>", "Name for a rule, command, subagent, skill, or check scaffold")
    .option("-f, --force", "Overwrite an existing scaffold file without prompting")
    .option("--skills <skills>", "Comma-separated skill names to install", parseCommaSeparatedList)
    .option("--rules <rules>", "Comma-separated rule names to install", parseCommaSeparatedList)
    .option(
      "--commands <commands>",
      "Comma-separated command names to install",
      parseCommaSeparatedList,
    )
    .option(
      "--subagents <subagents>",
      "Comma-separated subagent names to install",
      parseCommaSeparatedList,
    )
    .option("--transport <transport>", "Source transport: github, git, or npm")
    .option("-r, --ref <ref>", "Git ref, npm version, or npm dist-tag")
    .option("-p, --path <path>", "Skills path within the source")
    .option("--rules-path <path>", "Rules path within the source")
    .option("--commands-path <path>", "Commands path within the source")
    .option("--subagents-path <path>", "Subagents path within the source")
    .option("--registry <url>", "npm-compatible registry URL")
    .option(
      "--token-env <name>",
      "Environment variable containing the npm registry token (NPM_TOKEN, NODE_AUTH_TOKEN, or *_NPM_TOKEN)",
    )
    .option("--token <token>", "GitHub token for private repositories")
    .option("-c, --config <path>", "Path to configuration file")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand(
        "add",
        ErrorCodes.ADD_FAILED,
        async (logger, options, _globalOpts, positionalArgs) => {
          const source = positionalArgs[0] as string;
          const addOptions = withConfigPath(
            options as Omit<AddCommandOptions, "source" | "configPath"> & { config?: string },
          );
          const { addCommand } = await import("../lib/add.js");
          await addCommand(logger, {
            ...addOptions,
            source,
          });
        },
      ),
    );

  program
    .command("fetch <source>")
    .description("Fetch files from a Git repository (GitHub/GitLab)")
    .option(
      "-t, --target <target>",
      "Target format to interpret files as (e.g., 'rulesync', 'claudecode'). Default: rulesync",
    )
    .option(
      "-f, --features <features>",
      `Comma-separated list of features to fetch (${FEATURES_HELP}) or '*' for all. Default: skills`,
      parseCommaSeparatedList,
    )
    .option("-r, --ref <ref>", "Branch, tag, or commit SHA to fetch from")
    .option("-p, --path <path>", "Subdirectory path within the repository")
    .option("-o, --output <dir>", "Output directory (default: .rulesync)")
    .option(
      "-c, --conflict <strategy>",
      "Conflict resolution strategy: skip, overwrite (default: overwrite)",
    )
    .option(
      "--no-prune",
      "Keep local files inside a fetched skill directory that the remote skill no longer has (they are deleted by default)",
    )
    .option(
      "--skills <skills>",
      "Comma-separated list of skill names to fetch (requires the skills feature)",
      parseCommaSeparatedList,
    )
    .option(
      "-i, --interactive",
      "Interactively select which skills to fetch via a checkbox prompt; nothing is selected initially, press <a> to select/deselect all (requires the skills feature)",
    )
    .option("--token <token>", "Git provider token for private repositories")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand(
        "fetch",
        ErrorCodes.FETCH_FAILED,
        async (logger, options, globalOpts, positionalArgs) => {
          const fetchOptions = options as FetchOptions;
          // The interactive prompt draws its UI on stdout; mixing it with the
          // global --json envelope would corrupt the machine-readable output.
          if (fetchOptions.interactive && globalOpts.json) {
            throw new Error("The --interactive option cannot be combined with --json output.");
          }
          const source = positionalArgs[0] as string;
          const { fetchCommand } = await import("../lib/fetch-command.js");
          await fetchCommand(logger, { ...fetchOptions, source });
        },
      ),
    );

  program
    .command("import")
    .description("Import configurations from AI tools to rulesync format")
    .option(
      "-t, --targets <tool>",
      "Tool to import from (e.g., 'copilot', 'cursor', 'cline')",
      parseCommaSeparatedList,
    )
    .option(
      "-f, --features <features>",
      `Comma-separated list of features to import (${FEATURES_HELP}) or '*' for all`,
      parseCommaSeparatedList,
    )
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .option(
      "-g, --global",
      "Import for global(user scope) configuration files; the sources are written to ~/.rulesync/",
    )
    .option(
      "-o, --output-root <path>",
      "Root directory containing the tool configuration to import",
    )
    .action(
      wrapCommand("import", ErrorCodes.IMPORT_FAILED, async (logger, options) => {
        const { outputRoot, ...importOptions } = options as ImportOptions & {
          outputRoot?: string;
        };
        const { importCommand } = await import("./commands/import.js");
        await importCommand(logger, {
          ...importOptions,
          outputRoots: outputRoot ? [outputRoot] : undefined,
        });
      }),
    );

  program
    .command("convert")
    .description(
      "Convert configurations from one AI tool to other AI tools without writing .rulesync/ files",
    )
    .requiredOption("--from <tool>", "Source tool to convert from (e.g., 'cursor', 'claudecode')")
    .requiredOption(
      "--to <tools>",
      "Comma-separated list of destination tools (e.g., 'copilot,claudecode')",
      parseCommaSeparatedList,
    )
    .option(
      "-f, --features <features>",
      `Comma-separated list of features to convert (${FEATURES_HELP}) or '*' for all`,
      parseCommaSeparatedList,
    )
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .option("-g, --global", "Convert for global(user scope) configuration files")
    .option("--dry-run", "Dry run: show changes without writing files")
    .action(
      wrapCommand("convert", ErrorCodes.CONVERT_FAILED, async (logger, options) => {
        const { convertCommand } = await import("./commands/convert.js");
        await convertCommand(logger, options as ConvertOptions);
      }),
    );

  program
    .command("mcp")
    .description("Start MCP server for rulesync")
    .action(
      _wrapCommand({
        name: "mcp",
        errorCode: ErrorCodes.MCP_FAILED,
        handler: async (logger) => {
          const { mcpCommand } = await import("./commands/mcp.js");
          await mcpCommand(logger, { version });
        },
        getVersion,
        // Also under `--json`: stdout carries protocol messages only, so there
        // is no place for a result document.
        loggerFactory: () => new ConsoleLogger(),
      }),
    );

  program
    .command("install")
    .description(
      "Install rules, skills, or primitives from declarative sources (rulesync.jsonc) or apm.yml",
    )
    .option(
      "--mode <mode>",
      `Install layout to produce (${INSTALL_MODES.join("|")}). Default: rulesync`,
    )
    .option("--update", "Force re-resolve all source refs, ignoring lockfile")
    .option(
      "--frozen",
      "Fail if lockfile is missing or out of sync (for CI); fetches missing skills using locked refs",
    )
    .option(
      "--outdated",
      "Report sources whose lockfile entry is behind the remote without writing anything (exit 1 if any is behind or not locked, 2 if a source cannot be resolved)",
    )
    .option("--token <token>", "GitHub token for private repos")
    .option("-c, --config <path>", "Path to configuration file")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand("install", ErrorCodes.INSTALL_FAILED, async (logger, options) => {
        const {
          mode: rawMode,
          update,
          frozen,
          outdated,
          token,
          configPath,
          verbose,
          silent,
        } = withConfigPath(
          options as {
            mode?: string;
            update?: boolean;
            frozen?: boolean;
            outdated?: boolean;
            token?: string;
            config?: string;
            verbose?: boolean;
            silent?: boolean;
          },
        );
        const mode = parseInstallMode(rawMode);
        const { installCommand } = await import("../lib/install.js");
        await installCommand(logger, {
          mode,
          update,
          frozen,
          outdated,
          token,
          configPath,
          verbose,
          silent,
        });
      }),
    );

  program
    .command("generate")
    .description("Generate configuration files for AI tools")
    .option(
      "-t, --targets <tools>",
      "Comma-separated list of tools to generate for (e.g., 'copilot,cursor,cline' or '*' for all)",
      parseCommaSeparatedList,
    )
    .option(
      "-f, --features <features>",
      `Comma-separated list of features to generate (${FEATURES_HELP}) or '*' for all`,
      parseCommaSeparatedList,
    )
    .option("--delete", "Delete all existing files in output directories before generating")
    .option(
      "--retire-targets <tools>",
      "Comma-separated list of tools the project no longer uses (or no longer uses --features for); deletes the outputs rulesync manages for them (requires --features; not with --targets or --watch)",
      parseCommaSeparatedList,
    )
    .option(
      "-o, --output-roots <paths>",
      "Output root directories to generate files into (comma-separated for multiple paths)",
      parseCommaSeparatedList,
    )
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .option("-c, --config <path>", "Path to configuration file")
    .option("-g, --global", "Generate for global(user scope) configuration files")
    .option(
      "--simulate-commands",
      "Generate simulated commands. This feature is only available for copilot, cursor and codexcli.",
    )
    .option(
      "--simulate-subagents",
      "Generate simulated subagents. This feature is only available for copilot and codexcli.",
    )
    .option(
      "--simulate-skills",
      "Generate simulated skills. This feature is only available for copilot, cursor and codexcli.",
    )
    .option(
      "--input-roots <paths...>",
      "Ordered list of rulesync source-tree directories (e.g. .rulesync, .rulesync.local). Each entry is a source tree itself — the directory that directly contains rules/, skills/, mcp.jsonc, etc. The first root is required; later roots are optional overlays and may be absent. Later entries override earlier ones when the same relative source path is present in more than one root. Cannot be combined with --input-root.",
    )
    .option(
      "--input-root <path>",
      "[DEPRECATED] Path to the PARENT directory of a `.rulesync/` source tree. Expands to `--input-roots <path>/.rulesync` for backward compatibility. Prefer `--input-roots` and point it directly at your source tree(s). Cannot be combined with --input-roots.",
    )
    .option("--dry-run", "Dry run: show changes without writing files")
    .option("--check", "Check if files are up to date (exits with code 1 if changes needed)")
    .option(
      "--diff",
      "With --check or --dry-run, also show what would change in each file as a unified diff. It prints file content, and MCP configs can hold tokens: think twice before using it where logs are public",
    )
    .option(
      "--strict",
      "Exit with code 1 when a target you named skips a feature you named, a target you named renders nothing at all, or a feature you named does not exist (targets or features that came only from '*' or a default do not count); other warnings do not change the exit code",
    )
    .option(
      "-w, --watch",
      "Keep running and regenerate whenever rulesync source files change (cannot be combined with --check, --dry-run, --diff or --json)",
    )
    .action(
      wrapCommand("generate", ErrorCodes.GENERATION_FAILED, async (logger, options) => {
        const { generateCommand } = await import("./commands/generate.js");
        await generateCommand(
          logger,
          withConfigPath(options as Omit<GenerateOptions, "configPath"> & { config?: string }),
        );
      }),
    );

  program
    .command("doctor")
    .description(
      "Diagnose the rulesync configuration for common problems (read-only, never writes files)",
    )
    .option("-c, --config <path>", "Path to configuration file")
    .option("--strict", "Treat warnings as errors (exit with code 1)")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand("doctor", ErrorCodes.DOCTOR_FAILED, async (logger, options) => {
        const { doctorCommand } = await import("../lib/doctor.js");
        await doctorCommand(
          logger,
          withConfigPath(options as Omit<DoctorOptions, "configPath"> & { config?: string }),
        );
      }),
    );

  program
    .command("docs [document]")
    .description(
      "Print bundled documentation: a document by identifier (e.g. guide/configuration), the list of documents, or --search results",
    )
    .option("--search <text>", "Search the bundled documentation and print ranked matches")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand(
        "docs",
        ErrorCodes.DOCS_FAILED,
        async (logger, options, globalOpts, positionalArgs) => {
          // The command's product is raw Markdown on stdout; mixing it with the
          // global --json envelope would break both consumers.
          if (globalOpts.json) {
            throw new Error("The docs command prints raw Markdown and does not support --json.");
          }
          const document = positionalArgs[0] as string | undefined;
          const { docsCommand } = await import("./commands/docs.js");
          await docsCommand(logger, document, options as DocsOptions);
        },
      ),
    );

  program
    .command("release-notes <source>")
    .description("Print GitHub release notes for a repository (e.g., 'owner/repo')")
    .option(
      "--latest <count>",
      `Print the most recent <count> releases (default: ${DEFAULT_LATEST_COUNT})`,
    )
    .option("--since <date>", "Only releases published on or after this date (e.g., 2026-01-01)")
    .option("--until <date>", "Only releases published on or before this date (e.g., 2026-06-30)")
    .option("--tag <tag>", "Print a single release by tag name (e.g., v16.11.0)")
    .option("--from <tag>", "Start tag of a version range (requires --to)")
    .option("--to <tag>", "End tag of a version range (requires --from)")
    .option("--include-prereleases", "Include prereleases (excluded by default)")
    .option("--token <token>", "GitHub token for private repositories or higher rate limits")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand(
        "release-notes",
        ErrorCodes.RELEASE_NOTES_FAILED,
        async (logger, options, _globalOpts, positionalArgs) => {
          const source = positionalArgs[0] as string;
          const { releaseNotesCommand } = await import("../lib/release-notes-command.js");
          await releaseNotesCommand(logger, {
            ...(options as Omit<ReleaseNotesCommandOptions, "source">),
            source,
          });
        },
      ),
    );

  program
    .command("update")
    .description("Update rulesync to the latest version")
    .option("--check", "Check for updates without installing")
    .option("--force", "Force update even if already at latest version")
    .option("--token <token>", "GitHub token for API access")
    .option("-V, --verbose", "Verbose output")
    .option("-s, --silent", "Suppress all output")
    .action(
      wrapCommand("update", ErrorCodes.UPDATE_FAILED, async (logger, options) => {
        const { updateCommand } = await import("./commands/update.js");
        await updateCommand(logger, version, options as UpdateCommandOptions);
      }),
    );

  return program;
}

function parseInstallMode(raw: string | undefined): InstallMode | undefined {
  if (raw === undefined) return undefined;
  const match = INSTALL_MODES.find((m) => m === raw);
  if (!match) {
    throw new Error(`Invalid --mode value "${raw}". Expected one of: ${INSTALL_MODES.join(", ")}.`);
  }
  return match;
}
