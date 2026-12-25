import { join } from "node:path";

/**
 * The factory root the `warpfactory` target writes into: the directory that
 * holds `factory.yaml`. Warp reads a factory definition from a folder of the
 * repository (the "Factory folder" when the factory is created from an
 * existing definition), and the docs' worked example keeps it in `factory/`
 * next to the product code and its shared `.agents/skills/`.
 *
 * @see https://docs.warp.dev/factories/factory-as-code/
 * @see https://docs.warp.dev/factories/factory-skills/
 */
export const WARPFACTORY_ROOT_DIR = "factory";

/**
 * `factory.yaml`, the factory settings file (schema `v1alpha1`). Its
 * `mcpServers` map grants MCP servers to every worker.
 *
 * @see https://docs.warp.dev/factories/mcp/
 */
export const WARPFACTORY_FACTORY_FILE_NAME = "factory.yaml";
export const WARPFACTORY_MCP_SERVERS_KEY = "mcpServers";

/**
 * Workers: one `workers/<name>/worker.md` per worker, YAML frontmatter plus
 * the worker's prompt as the Markdown body. The worker's name is its
 * directory name, never a frontmatter field.
 *
 * @see https://github.com/warpdotdev/open-factory-spec/blob/main/docs/workers.md
 */
export const WARPFACTORY_WORKERS_DIR_PATH = join(WARPFACTORY_ROOT_DIR, "workers");
export const WARPFACTORY_WORKER_FILE_NAME = "worker.md";
/** `workers/<name>/agent.md`, the other worker file name v1alpha1 accepts (import only). */
export const WARPFACTORY_LEGACY_WORKER_FILE_NAME = "agent.md";

/**
 * `@<alias>/<name>`: the place of an override of a component imported from the
 * shared source `<alias>`. The character rules are those of the v1alpha1
 * `extends` reference (no path or glob delimiters and no `@`; interior spaces
 * in the name only), and a part made only of dots is refused as well, since it
 * would leave the override's own directory.
 *
 * @see https://docs.warp.dev/factories/shared-components/hosting-your-own/
 * @see https://github.com/warpdotdev/open-factory-spec/blob/131a6e04ef01c287967a0470a55a9cf48b05b907/SPEC.md
 */
export const WARPFACTORY_OVERRIDE_PATH_PATTERN =
  /^@(?<alias>(?!\.+\/)[^/\\:*?[\]\s@\p{Cc}]+)\/(?<name>(?!\.+$)[^/\\:*?[\]@\p{Cc}\s](?:[^/\\:*?[\]@\p{Cc}]*[^/\\:*?[\]@\p{Cc}\s])?)$/u;

/**
 * Factory-wide skills: `skills/<name>/SKILL.md`, available to every worker.
 *
 * @see https://docs.warp.dev/factories/factory-skills/
 */
export const WARPFACTORY_SKILLS_DIR_PATH = join(WARPFACTORY_ROOT_DIR, "skills");
