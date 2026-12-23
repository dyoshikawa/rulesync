import { type DoctorPathGuard, doctorCommand } from "../lib/doctor.js";
import { CLIError, ErrorCodes } from "../types/json-output.js";
import * as v from "../utils/valibot.js";
import { type McpCommandResult, runCommandForMcp, stringifyResult } from "./command-runner.js";
import {
  assertConfigRootsWithinCwd,
  assertOptionalPathOptionWithinCwd,
  assertPathOptionsWithinCwd,
  assertPathOptionWithinCwd,
} from "./path-options.js";

/**
 * Schema for doctor options
 * Excluded parameters:
 * - verbose/silent: Meaningless in MCP (no console output)
 */
export const doctorOptionsSchema = v.object({
  configPath: v.optional(v.string()),
  strict: v.optional(v.boolean()),
});

export type DoctorOptions = v.InferOutput<typeof doctorOptionsSchema>;

/**
 * Execute the rulesync doctor command via MCP. `success` says the diagnosis
 * ran; `result.passed` says whether the configuration passed it (no errors,
 * and no warnings under `strict`). `result.diagnostics` lists every finding
 * with its severity, code, file and hint.
 */
export async function executeDoctor(options: DoctorOptions = {}): Promise<McpCommandResult> {
  return await runCommandForMcp({
    run: async (logger) => {
      await assertOptionalPathOptionWithinCwd({ path: options.configPath, label: "configPath" });
      await doctorCommand(logger, {
        configPath: options.configPath,
        strict: options.strict,
        verbose: false,
        silent: true,
        // The project's own default configuration is the user's, and is left
        // alone as on the CLI.
        ...(options.configPath !== undefined && { pathGuard: CHOSEN_CONFIG_PATH_GUARD }),
      });
    },
    recover: ({ error }) => {
      if (
        !(error instanceof CLIError) ||
        error.code !== ErrorCodes.DOCTOR_FAILED ||
        typeof error.details !== "object" ||
        error.details === null
      ) {
        return undefined;
      }
      return {
        success: true,
        message: error.message,
        result: { ...error.details, passed: false },
      };
    },
    extraResult: { passed: true },
  });
}

/**
 * When the caller chose the configuration file, what it and the
 * `rulesync.local.jsonc` beside it point `doctor` at is caller-supplied too,
 * and is held inside the project the way MCP `generate` holds it (see
 * `assertConfigRootsWithinCwd`): the file beside the chosen one, the input
 * roots both declare (which `doctor` stats even when the configuration does
 * not resolve), and the resolved roots its generated-output checks read.
 * `doctor` runs each check on the value it goes on to use, before using it.
 */
const CHOSEN_CONFIG_PATH_GUARD: DoctorPathGuard = {
  checkLocalConfigFile: async (filePath) => {
    await assertPathOptionWithinCwd({
      path: filePath,
      label: "The rulesync.local.jsonc beside configPath",
    });
  },
  checkInputRoots: async ({ paths, field }) => {
    await assertPathOptionsWithinCwd({
      paths,
      label: `${field} (as declared in the configuration file)`,
    });
  },
  checkConfig: async (config) => {
    await assertConfigRootsWithinCwd({ config });
  },
};

export const doctorTools = {
  executeDoctor: {
    execute: async (options: DoctorOptions = {}): Promise<string> =>
      stringifyResult(await executeDoctor(options)),
  },
};
