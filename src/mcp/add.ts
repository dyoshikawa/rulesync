import { addCommand } from "../lib/add.js";
import * as v from "../utils/valibot.js";
import { type McpCommandResult, runCommandForMcp, stringifyResult } from "./command-runner.js";
import { assertFileSourceWithinCwd, assertOptionalPathOptionWithinCwd } from "./path-options.js";

/**
 * Schema for add options
 * Excluded parameters:
 * - token: Secrets stay out of tool arguments; GITHUB_TOKEN / GH_TOKEN from the
 *   environment is used instead (npm tokens are named through tokenEnv)
 * - verbose/silent: Meaningless in MCP (no console output)
 * Without `force`, an existing scaffold file is never overwritten (there is no
 * prompt to confirm it).
 */
export const addOptionsSchema = v.object({
  source: v.string(),
  name: v.optional(v.string()),
  force: v.optional(v.boolean()),
  skills: v.optional(v.array(v.string())),
  rules: v.optional(v.array(v.string())),
  commands: v.optional(v.array(v.string())),
  subagents: v.optional(v.array(v.string())),
  transport: v.optional(v.picklist(["github", "git", "npm"])),
  ref: v.optional(v.string()),
  path: v.optional(v.string()),
  rulesPath: v.optional(v.string()),
  commandsPath: v.optional(v.string()),
  subagentsPath: v.optional(v.string()),
  registry: v.optional(v.string()),
  tokenEnv: v.optional(v.string()),
  configPath: v.optional(v.string()),
});

export type AddOptions = v.InferOutput<typeof addOptionsSchema>;

/**
 * Execute the rulesync add command via MCP: scaffold a feature file (when
 * `source` is a feature keyword such as `rule`) or declare and install a
 * source in rulesync.jsonc.
 */
export async function executeAdd(options: AddOptions): Promise<McpCommandResult> {
  return await runCommandForMcp({
    run: async (logger) => {
      if (!options.source) {
        throw new Error("source is required.");
      }
      await assertFileSourceWithinCwd(options.source);
      await assertOptionalPathOptionWithinCwd({ path: options.configPath, label: "configPath" });
      await addCommand(logger, { ...options, verbose: false, silent: true });
    },
  });
}

export const addTools = {
  executeAdd: {
    execute: async (options: AddOptions): Promise<string> =>
      stringifyResult(await executeAdd(options)),
  },
};
