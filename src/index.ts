import { ConfigResolver } from "./config/config-resolver.js";
import { convertFromTool as coreConvertFromTool, type ConvertResult } from "./lib/convert.js";
import {
  generate as coreGenerate,
  inspectInputRoots,
  type GenerateResult,
} from "./lib/generate.js";
import { importFromTool as coreImportFromTool, type ImportResult } from "./lib/import.js";
import { buildWatchTargets, closeWatch, WatchScheduler, watchTargets } from "./lib/watch.js";
import type { Feature } from "./types/features.js";
import {
  type DeprecatedToolTargetAlias,
  resolveToolTargetAlias,
  resolveToolTargetAliasesInList,
} from "./types/tool-target-aliases.js";
import type { ToolTarget } from "./types/tool-targets.js";
import { formatError } from "./utils/error.js";
import { ConsoleLogger } from "./utils/logger.js";
import { redactParseErrors } from "./utils/parse-error.js";

export type { Feature } from "./types/features.js";
export type { ToolTarget } from "./types/tool-targets.js";
export { ALL_FEATURES } from "./types/features.js";
export { ALL_TOOL_TARGETS } from "./types/tool-targets.js";
export type { GenerateResult } from "./lib/generate.js";
export type { FileDiff } from "./lib/preview-diff.js";
export type { ImportResult } from "./lib/import.js";
export type { ConvertResult } from "./lib/convert.js";

/**
 * A tool target, or a deprecated alias of one (`grokcli`, now `grokbuild`)
 * that is still accepted and resolved to its replacement with a warning.
 */
type ToolTargetInput = ToolTarget | DeprecatedToolTargetAlias;

type BaseOptions = {
  configPath?: string;
  verbose?: boolean;
  silent?: boolean;
  global?: boolean;
};

export type GenerateOptions = BaseOptions & {
  targets?: ToolTargetInput[];
  features?: Feature[];
  outputRoots?: string[];
  /**
   * Ordered list of rulesync source-tree directories (e.g. `.rulesync`,
   * `.rulesync.local`). Each entry is a source tree itself — the directory
   * that directly contains `rules/`, `skills/`, `mcp.jsonc`, etc. No
   * implicit `.rulesync/` join is applied. Defaults to
   * `[join(process.cwd(), ".rulesync")]`. The first root is required; later
   * roots are optional overlays and may be absent. Later entries override
   * earlier ones when the same relative source path appears in more than one
   * root. Mirrors the CLI's `--input-roots` option.
   *
   * Cannot be combined with `inputRoot`; use one or the other.
   */
  inputRoots?: string[];
  /**
   * @deprecated Use `inputRoots` instead. Kept as a backward-compatibility
   * alias: the value is the PARENT directory of the default `.rulesync/`
   * source tree, and internally expands to
   * `inputRoots: [join(inputRoot, ".rulesync")]`. Mirrors the CLI's
   * `--input-root` option. Cannot be combined with `inputRoots`.
   */
  inputRoot?: string;
  delete?: boolean;
  simulateCommands?: boolean;
  simulateSubagents?: boolean;
  simulateSkills?: boolean;
  dryRun?: boolean;
  check?: boolean;
  /** With `check` or `dryRun`, also return `diffs` on the result. */
  diff?: boolean;
};

/**
 * What `watch`'s `onError` receives: `kind: "run"` when `run` rejected (with
 * the paths that batch was for), `kind: "filesystem"` when watching a
 * directory failed.
 */
export type WatchErrorEvent =
  | { kind: "run"; error: unknown; triggers: string[] }
  | { kind: "filesystem"; error: unknown; directory: string };

/**
 * Options for `watch`. The deprecated `inputRoot` is not accepted: pass
 * `inputRoots: [join(inputRoot, ".rulesync")]` instead.
 */
export type WatchOptions = Pick<GenerateOptions, "configPath" | "inputRoots"> & {
  /**
   * Called once per batch of changed absolute paths. Runs never overlap.
   * `signal` is aborted when the handle is closed. The paths are passed as
   * the filesystem reports them: strip control characters before printing
   * them to a terminal.
   */
  run: (params: { triggers: string[]; signal: AbortSignal }) => Promise<unknown>;
  /**
   * Reports a failed run or a filesystem error; watching continues
   * afterwards. It should not throw: an error it throws is logged to stderr
   * and otherwise ignored.
   */
  onError: (event: WatchErrorEvent) => void;
  /** Wait for this many milliseconds of quiet before running (default 300). */
  debounceMs?: number;
};

export type WatchHandle = {
  /**
   * Stops watching, discards pending changes, aborts the active run's
   * `signal`, and resolves once the file watchers are shut down and the active
   * run has finished. Called from inside `run`, or from work `run` started
   * without awaiting it (a timer, say) while that run is still active, it
   * does not wait for the run.
   */
  close: () => Promise<void>;
};

export type ImportOptions = BaseOptions & {
  target: ToolTargetInput;
  features?: Feature[];
};

export type ConvertOptions = BaseOptions & {
  from: ToolTargetInput;
  to: ToolTargetInput[];
  features?: Feature[];
  dryRun?: boolean;
};

/**
 * Runs a public API operation and, should it throw, strips the input a YAML,
 * TOML or JSON parser error in the thrown error's `cause` chain carries before
 * the error reaches the caller: a parse failure is wrapped with the parser's
 * error as its `cause`, and a caller that logs the error object would print
 * the code frame (and js-yaml's whole document) of a file that may hold a
 * credential.
 */
async function withRedactedParseErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    redactParseErrors(error);
    throw error;
  }
}

export async function generate(options: GenerateOptions = {}): Promise<GenerateResult> {
  return withRedactedParseErrors(() => runGenerate(options));
}

async function runGenerate(options: GenerateOptions): Promise<GenerateResult> {
  const { silent = true, verbose = false, targets: rawTargets, ...rest } = options;
  const logger = new ConsoleLogger({ verbose, silent });
  // Deprecated target aliases (`grokcli`) generate as their replacement.
  const targets = rawTargets && resolveToolTargetAliasesInList({ names: rawTargets, logger });

  const config = await ConfigResolver.resolve({
    ...rest,
    targets,
    verbose,
    silent,
  });

  // The pre-flight check probes the input source roots rather than each output
  // root. This matches the CLI's behavior and the way features load content
  // relative to `config.getInputRoots()`. Empty source roots are allowed so
  // `generate --delete --check` can still detect orphaned outputs.
  await validateInputRoots(config.getInputRoots());
  return coreGenerate({ config, logger, diff: options.diff ? options : undefined });
}

async function validateInputRoots(inputRoots: readonly string[]): Promise<void> {
  const { message } = await inspectInputRoots(inputRoots);
  if (message !== undefined) {
    throw new Error(message);
  }
}

/**
 * Watch the same inputs as `generate --watch` and call `run` on changes. The
 * watched paths are fixed when `watch` is called; call it again after
 * changing `inputRoots` or the configuration file's location.
 */
export async function watch(options: WatchOptions): Promise<WatchHandle> {
  return withRedactedParseErrors(async () => {
    const { configPath, inputRoots, run, onError, debounceMs } = options;
    const config = await ConfigResolver.resolve({ configPath, inputRoots, silent: true });
    const roots = config.getInputRoots();
    await validateInputRoots(roots);
    const targets = buildWatchTargets({
      inputRoots: roots,
      configFilePath: config.getConfigFilePath(),
    });
    // A throwing `onError` would otherwise escape from a timer or a chokidar
    // event listener as an unhandled error and take the process down.
    const logger = new ConsoleLogger({ verbose: false, silent: true });
    const report = (event: WatchErrorEvent): void => {
      try {
        onError(event);
      } catch (error) {
        let message: string;
        try {
          message = `watch: onError threw: ${formatError(error)}`;
        } catch {
          // Formatting can throw too (a value whose `toString` throws); the
          // same listeners must not see that either.
          message = "watch: onError threw a value that cannot be printed";
        }
        try {
          logger.error(message);
        } catch {
          // Logging itself failed (a `console.error` that throws): there is
          // nowhere left to report to, and the watcher keeps running.
        }
      }
    };
    const scheduler = new WatchScheduler({
      run: async (batch) => {
        await withRedactedParseErrors(() => run(batch));
      },
      onError: ({ error, triggers }) => report({ kind: "run", error, triggers }),
      debounceMs,
    });
    const watcher = watchTargets({
      targets,
      onChange: (change) => scheduler.notify(change),
      onError: ({ error, directory }) => report({ kind: "filesystem", error, directory }),
    });
    await watcher.ready;

    return {
      close: () => closeWatch({ watcher, scheduler }),
    };
  });
}

export async function importFromTool(options: ImportOptions): Promise<ImportResult> {
  return withRedactedParseErrors(() => runImportFromTool(options));
}

async function runImportFromTool(options: ImportOptions): Promise<ImportResult> {
  const { target: rawTarget, features, silent = true, verbose = false, ...rest } = options;
  const logger = new ConsoleLogger({ verbose, silent });
  // A deprecated target alias (`grokcli`) is imported as its replacement.
  const target = resolveToolTargetAlias({ name: rawTarget, logger });

  const config = await ConfigResolver.resolve({
    ...rest,
    targets: [target],
    features,
    verbose,
    silent,
  });

  return coreImportFromTool({ config, tool: target, logger });
}

export async function convertFromTool(options: ConvertOptions): Promise<ConvertResult> {
  return withRedactedParseErrors(() => runConvertFromTool(options));
}

async function runConvertFromTool(options: ConvertOptions): Promise<ConvertResult> {
  const { from: rawFrom, to: rawTo, features, silent = true, verbose = false, ...rest } = options;
  const logger = new ConsoleLogger({ verbose, silent });
  // Deprecated target aliases (`grokcli`) convert as their replacement.
  const from = rawFrom && resolveToolTargetAlias({ name: rawFrom, logger });
  const to = rawTo && resolveToolTargetAliasesInList({ names: rawTo, logger });

  if (!from) {
    throw new Error("from is required. Please specify a source tool to convert from.");
  }

  if (!to || to.length === 0) {
    throw new Error("to is required and must not be empty. Please specify destination tools.");
  }

  const toTools = Array.from(new Set(to));

  if (toTools.includes(from)) {
    throw new Error(
      `Destination tools must not include the source tool '${from}'. ` +
        `Converting a tool onto itself is likely a mistake and may cause lossy round-trips.`,
    );
  }

  // NOTE: The CLI and MCP wrappers pass `[from, ...to]` as `targets` so that
  // per-target feature overrides in `rulesync.jsonc` apply to destinations too.
  // The JS API intentionally passes only `[from]` here because the public
  // contract for `convertFromTool` (issue #1557) prescribes this shape:
  // programmatic callers are expected to supply `features` explicitly when
  // they need fine-grained control, rather than relying on config-file
  // per-target maps. Defaulting `features` to `["*"]` below matches the CLI's
  // "attempt every feature both tools support" behavior so callers who omit
  // `features` get the same effective coverage as the CLI.
  const config = await ConfigResolver.resolve({
    ...rest,
    targets: [from],
    features: features ?? ["*"],
    verbose,
    silent,
  });

  return coreConvertFromTool({ config, fromTool: from, toTools, logger });
}
