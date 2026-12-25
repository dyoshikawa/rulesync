import { gitignoreCommand } from "../lib/gitignore.js";
import { resolveGitignoreTargets } from "../lib/resolve-gitignore-targets.js";
import { type RulesyncFeatures } from "../types/features.js";
import * as v from "../utils/valibot.js";
import { type McpCommandResult, runCommandForMcp, stringifyResult } from "./command-runner.js";

/**
 * Schema for gitignore options
 * Excluded parameters:
 * - verbose/silent: Meaningless in MCP (no console output)
 */
export const gitignoreOptionsSchema = v.object({
  targets: v.optional(v.array(v.string())),
  features: v.optional(v.array(v.string())),
});

export type GitignoreOptions = v.InferOutput<typeof gitignoreOptionsSchema>;

/**
 * Execute the rulesync gitignore command via MCP. Targets are resolved the same
 * way as on the CLI: explicit targets win, otherwise rulesync.jsonc decides.
 * The command itself refuses to write `.gitignore` or `.gitattributes` through
 * a symbolic link that leads outside the project, as it does on the CLI.
 */
export async function executeGitignore(options: GitignoreOptions = {}): Promise<McpCommandResult> {
  return await runCommandForMcp({
    run: async (logger) => {
      const resolvedTargets = await resolveGitignoreTargets({ cliTargets: options.targets });
      await gitignoreCommand(logger, {
        targets: resolvedTargets ? [...resolvedTargets] : undefined,
        features: options.features as RulesyncFeatures | undefined,
        verbose: false,
        silent: true,
      });
    },
  });
}

export const gitignoreTools = {
  executeGitignore: {
    execute: async (options: GitignoreOptions = {}): Promise<string> =>
      stringifyResult(await executeGitignore(options)),
  },
};
