import * as v from "../utils/valibot.js";

/**
 * Supported Git providers for fetch command
 */
export const ALL_GIT_PROVIDERS = ["github", "gitlab"] as const;

const GitProviderSchema = v.picklist(ALL_GIT_PROVIDERS);

export type GitProvider = v.InferOutput<typeof GitProviderSchema>;
