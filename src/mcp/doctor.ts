import { z } from "zod/mini";

import {
  doctorCommand,
  listDeclaredInputRootPaths,
  resolveConfigQuietly,
  resolveDoctorConfigFilePaths,
} from "../lib/doctor.js";
import { CLIError, ErrorCodes } from "../types/json-output.js";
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
export const doctorOptionsSchema = z.object({
  configPath: z.optional(z.string()),
  strict: z.optional(z.boolean()),
});

export type DoctorOptions = z.infer<typeof doctorOptionsSchema>;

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
      if (options.configPath !== undefined) {
        await assertChosenConfigWithinCwd(options.configPath);
      }
      await doctorCommand(logger, {
        configPath: options.configPath,
        strict: options.strict,
        verbose: false,
        silent: true,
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
 * `assertConfigRootsWithinCwd`). Checked before `doctor` reads anything, in
 * the order it would: the file beside the chosen one, then the input roots
 * both declare, which `doctor` stats even when the configuration does not
 * resolve, then the resolved roots its generated-output checks read. The
 * project's own default configuration is the user's, and is left alone as on
 * the CLI.
 */
async function assertChosenConfigWithinCwd(configPath: string): Promise<void> {
  await assertPathOptionWithinCwd({
    path: resolveDoctorConfigFilePaths(configPath).localConfigFilePath,
    label: "The rulesync.local.jsonc beside configPath",
  });
  await assertPathOptionsWithinCwd({
    paths: await listDeclaredInputRootPaths(configPath),
    label: "inputRoots (as declared in the configuration file)",
  });
  const resolution = await resolveConfigQuietly(configPath);
  // A configuration that does not resolve is reported by `doctor` itself,
  // which then skips every check that reads a resolved root.
  if ("config" in resolution) {
    await assertConfigRootsWithinCwd({ config: resolution.config });
  }
}

export const doctorTools = {
  executeDoctor: {
    execute: async (options: DoctorOptions = {}): Promise<string> =>
      stringifyResult(await executeDoctor(options)),
  },
};
