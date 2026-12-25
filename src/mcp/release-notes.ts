import { releaseNotesCommand } from "../lib/release-notes-command.js";
import * as v from "../utils/valibot.js";
import { type McpCommandResult, runCommandForMcp, stringifyResult } from "./command-runner.js";

/**
 * Schema for release-notes options
 * Excluded parameters:
 * - token: Secrets stay out of tool arguments; GITHUB_TOKEN / GH_TOKEN from the
 *   environment is used instead
 * - verbose/silent: Meaningless in MCP (no console output)
 */
export const releaseNotesOptionsSchema = v.object({
  source: v.string(),
  latest: v.optional(v.union([v.string(), v.number()])),
  since: v.optional(v.string()),
  until: v.optional(v.string()),
  tag: v.optional(v.string()),
  from: v.optional(v.string()),
  to: v.optional(v.string()),
  includePrereleases: v.optional(v.boolean()),
});

export type ReleaseNotesOptions = v.InferOutput<typeof releaseNotesOptionsSchema>;

/**
 * Execute the rulesync release-notes command via MCP. `result.releases` holds
 * the matching releases (tag, name, date, URL and Markdown body).
 */
export async function executeReleaseNotes(options: ReleaseNotesOptions): Promise<McpCommandResult> {
  return await runCommandForMcp({
    run: async (logger) => {
      if (!options.source) {
        throw new Error("source is required.");
      }
      await releaseNotesCommand(logger, {
        ...options,
        latest: options.latest === undefined ? undefined : String(options.latest),
      });
    },
  });
}

export const releaseNotesTools = {
  executeReleaseNotes: {
    execute: async (options: ReleaseNotesOptions): Promise<string> =>
      stringifyResult(await executeReleaseNotes(options)),
  },
};
