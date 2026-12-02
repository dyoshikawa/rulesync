import { join } from "node:path";

import type { OmpLayout } from "./omp-paths.js";

/**
 * Gajae-Code (`gjc`), a descendant of pi-mono and oh-my-pi, reads its native
 * configuration from the project's `.gjc/` directory and from the user agent
 * directory `~/.gjc/agent/`. Claude Code and Codex layouts are explicit import
 * sources only and are never loaded by a session.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/customization.md
 */
export const GAJAECODE_DIR = ".gjc";
export const GAJAECODE_GLOBAL_DIR = join(GAJAECODE_DIR, "agent");

export const GAJAECODE_LAYOUT: OmpLayout = {
  toolTarget: "gajaecode",
  toolName: "Gajae-Code",
  dir: GAJAECODE_DIR,
  globalDir: GAJAECODE_GLOBAL_DIR,
  commandsDirName: "commands",
};

/**
 * Gajae-Code auto-discovers extension modules from the user agent directory's
 * `extensions/` (`~/.gjc/agent/extensions/*.ts`). A repository
 * `.gjc/extensions/` module is discovered but never loaded by an ordinary
 * session, so hooks are generated in global mode only.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/extensions/loader.ts
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/examples/extensions/README.md
 */
export const GAJAECODE_GLOBAL_EXTENSIONS_DIR_PATH = join(GAJAECODE_GLOBAL_DIR, "extensions");
export const GAJAECODE_HOOKS_FILE_NAME = "rulesync-hooks.ts";
