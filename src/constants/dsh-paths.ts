import { join } from "node:path";

/**
 * DeepSeek Harness (`dsh`) configuration-layout conventions.
 *
 * The harness home is `$DSH_HOME`, which defaults to `~/.dsh`; rulesync follows
 * the variable in global scope (see `src/utils/dsh.ts`). Project-scoped assets
 * live under a `.dsh/` directory at the project root.
 *
 * Rules: `dsh-agent-instructions` loads the user-global chain —
 * `$DSH_HOME/AGENTS.md`, then `<agentsHome>/AGENTS.md` (`$DSH_AGENTS_HOME`,
 * default `~/.agents`, since dsh-v0.2.1-alpha.2) — then the project chain of
 * `AGENTS.md` / `CLAUDE.md` files plus their `AGENTS.local.md` /
 * `CLAUDE.local.md` overlays from the project root (the nearest ancestor
 * holding `.git`) down to the session cwd, broad to specific. Neither
 * user-global root has a `.local.md` overlay. The two user-global roots share
 * one dedupe group, so the shared-root file collapses behind the harness-home
 * file only when both match after trimming; otherwise both load. Rulesync
 * writes only `$DSH_HOME/AGENTS.md` globally (never the shared
 * `~/.agents/AGENTS.md`), and `AGENTS.md` / `AGENTS.local.md` in the project;
 * `CLAUDE.md` is the `claudecode` target's file, and a `CLAUDE.md` duplicating
 * its sibling `AGENTS.md` renders once.
 *
 * Skills: `dsh-skill-filesystem` scans `<projectRoot>/.dsh/skills` (rank 100),
 * `<projectRoot>/.agents/skills` (200), `<dshHome>/skills` (400) and
 * `<agentsHome>/skills` (500), each holding top-level `<name>/SKILL.md`
 * bundles or flat `<name>.md` files; nested `SKILL.md` files are deliberately
 * not discovered. Rulesync writes only the `dsh`-specific roots — the
 * `.agents/skills` roots are the `agentsskills` target's output.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.md
 */

/**
 * Project-scoped `.dsh/` directory, and the harness home relative to the home
 * directory (`$DSH_HOME` default).
 */
export const DSH_DIR = ".dsh";

/** Moves the harness home; dsh treats a blank value as unset and expands `~`. */
export const DSH_HOME_ENV = "DSH_HOME";

/** Skills root, relative to the project root or the harness home. */
export const DSH_SKILLS_DIR_PATH = join(DSH_DIR, "skills");

/**
 * Home-level Cordis patch layer (`$DSH_HOME/cordis.patch.yml`), the
 * "machine-local preferences shared by every profile" that outranks each
 * profile's own `cordis.patch.yml`. Its root is a YAML list of patch entries;
 * MCP servers are persisted there as `insert` rows of
 * {@link DSH_MCP_CLIENT_PLUGIN_NAME}. Rulesync writes only this home file: the
 * per-profile `profiles/<name>/cordis.patch.yml` is also written by the app
 * itself (the GUI Plugin Manager and settings, since v0.1.6-alpha.2).
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/mcp-memory.md
 */
export const DSH_CORDIS_PATCH_FILE_NAME = "cordis.patch.yml";

/** The Cordis plugin that connects one MCP server per `insert` row. */
export const DSH_MCP_CLIENT_PLUGIN_NAME = "@deepseek-ai/dsh-mcp-client";

/**
 * The plugin that registers one MCP server per `insert` row with the MCP
 * manager, which connects it. The row waits until the profile also loads
 * {@link DSH_MCP_MANAGER_PLUGIN_NAME}.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/mcp/mcp-manager/README.md#declaring-a-server-as-its-own-row
 */
export const DSH_MCP_SERVER_PLUGIN_NAME = "@deepseek-ai/dsh-mcp-manager/server";

/** The MCP manager, which the web, desktop and sdk profiles load, once per host. */
export const DSH_MCP_MANAGER_PLUGIN_NAME = "@deepseek-ai/dsh-mcp-manager";

/** The `id` of the manager row in the shipped profiles, which a home patch entry targets. */
export const DSH_MCP_MANAGER_ROW_ID = "mcp-manager";

/**
 * Prefix of the `id` of the server rows rulesync writes, followed by the server
 * name. The id is what tells them from the server rows a user wrote.
 */
export const DSH_MCP_SERVER_ROW_ID_PREFIX = "rulesync-mcp-";

/**
 * Directory of the harness home that holds the plugin module generated for the
 * hooks feature. dsh loads nothing from it by itself: the module is mounted by
 * a row in the home `cordis.patch.yml`.
 */
export const DSH_PLUGINS_DIR_PATH = join(DSH_DIR, "plugins");

/**
 * The generated Cordis plugin. `.mjs` because the harness home has no
 * `package.json` that would mark a `.js` file as an ES module.
 */
export const DSH_HOOKS_FILE_NAME = "rulesync-hooks.mjs";

/** The `id` of the patch row that mounts the generated plugin, and its plugin name. */
export const DSH_HOOKS_ROW_ID = "rulesync-hooks";

/**
 * The `name` of that row: a path relative to the patch file, which dsh resolves
 * beside it, so the row stays the same wherever the home is.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/boot/app-boot/src/index.ts
 */
export const DSH_HOOKS_ROW_NAME = `./plugins/${DSH_HOOKS_FILE_NAME}`;
