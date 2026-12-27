import { Command } from "commander";

import { CLIError, type ErrorCode } from "../types/json-output.js";
import { formatError } from "../utils/error.js";
import {
  ConsoleLogger,
  fallbackLogger,
  JsonLogger,
  Logger,
  warnOnConflictingFlags,
  withFallbackLoggerTarget,
} from "../utils/logger.js";
import { formatParseErrorSafely } from "../utils/parse-error.js";

export function createLogger({
  name,
  globalOpts,
  getVersion,
}: {
  name: string;
  globalOpts: Record<string, unknown>;
  getVersion: () => string;
}): Logger {
  return globalOpts.json
    ? new JsonLogger({ command: name, version: getVersion() })
    : new ConsoleLogger();
}

/**
 * Wait until what was written has left the process: `process.exit` drops
 * whatever a pipe has not taken yet, past the first 64 KB. A reader that keeps
 * the pipe open without reading it therefore holds the command up, as it does
 * for a command that succeeds; cutting the JSON document short would be worse.
 */
async function flushOutput(): Promise<void> {
  const streams = [process.stdout, process.stderr];
  // A reader that went away (`| head`) takes nothing more; its write fails.
  for (const stream of streams) stream.on("error", () => {});
  for (const stream of streams) {
    await new Promise<void>((resolve) => stream.write("", () => resolve()));
  }
}

export function wrapCommand({
  name,
  errorCode,
  handler,
  getVersion,
  loggerFactory = createLogger,
}: {
  name: string;
  errorCode: ErrorCode;
  handler: (
    logger: Logger,
    options: unknown,
    globalOpts: Record<string, unknown>,
    positionalArgs: unknown[],
  ) => Promise<void>;
  getVersion: () => string;
  loggerFactory?: (params: {
    name: string;
    globalOpts: Record<string, unknown>;
    getVersion: () => string;
  }) => Logger;
}) {
  return async (...args: unknown[]) => {
    // Commander passes variable args based on command signature:
    // - No positional: (options, command)
    // - With positional: (arg1, arg2, ..., options, command)
    // The last two are always (options, command)
    const command = args[args.length - 1] as Command;
    const options = args[args.length - 2] as Record<string, unknown>;
    const positionalArgs = args.slice(0, -2);
    const globalOpts = command.parent?.opts() ?? {};
    const logger = loggerFactory({ name, globalOpts, getVersion });
    // Configure from CLI flags first; commands that resolve a config file
    // re-configure via `ConfigResolver.resolve` so config-file
    // `verbose`/`silent` also apply (CLI flags still win there).
    const cliLoggerOptions = {
      verbose: Boolean(globalOpts.verbose) || Boolean(options.verbose),
      silent: Boolean(globalOpts.silent) || Boolean(options.silent),
    };
    warnOnConflictingFlags({ ...cliLoggerOptions, jsonMode: logger.jsonMode });
    logger.configure(cliLoggerOptions);
    // Also the default fallback target, which is where warnings go outside the
    // adopted scope below, so `--silent` has to reach it.
    fallbackLogger.configure(cliLoggerOptions);

    try {
      // Adopt the shared fallback for the duration of the command, so a warning
      // raised on a path with no logger threaded through lands wherever this
      // command's other diagnostics land — inside the `--json` document rather
      // than on a stderr that a `--json` consumer never reads.
      await withFallbackLoggerTarget({
        logger,
        operation: async () => {
          await handler(logger, options, globalOpts, positionalArgs);
          logger.outputJson(true);
        },
      });
    } catch (error) {
      const code = error instanceof CLIError ? error.code : errorCode;
      // A YAML, TOML or JSON syntax error that was not wrapped on its way up
      // still carries a code frame of the file (which may hold a credential)
      // in its message and stack; hand the logger the safe text instead.
      const errorArg =
        formatParseErrorSafely(error) ?? (error instanceof Error ? error : formatError(error));
      logger.error(errorArg, code);
      await flushOutput();
      process.exit(error instanceof CLIError ? error.exitCode : 1);
    }
  };
}
