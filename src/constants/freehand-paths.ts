import { join } from "node:path";

/**
 * Freehand (`microsoft/FreeHand`) configuration-layout conventions.
 *
 * Freehand keeps everything of the person's under `~/.freehand/` (or
 * `$FREEHAND_HOME`). A repository can give it only instructions (the shared
 * `AGENTS.md`), skills (`.agents/skills/` and `.freehand/skills/`) and commands
 * (`.freehand/commands/`), and only in a folder the person trusts: there is no
 * project configuration, so MCP servers and hooks live in the user
 * `config.json` alone. The user tree shares the `.freehand/` layout, so the
 * paths below are relative to the project root in project mode and to the home
 * directory in global mode (`src/utils/freehand.ts` re-anchors them under
 * `FREEHAND_HOME` when it is set).
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md
 */
export const FREEHAND_DIR = ".freehand";

// The environment variable Freehand reads its home from (`auth.home()`).
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/runtime/auth.py
export const FREEHAND_HOME_ENV = "FREEHAND_HOME";

// Rules: the person's own instructions `~/.freehand/AGENTS.md`. In a project
// Freehand reads the shared `AGENTS.md` files (`CLAUDE.md` where a directory
// has none), which the agentsmd target writes.
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#what-the-model-is-given
export const FREEHAND_RULE_FILE_NAME = "AGENTS.md";

// Commands: one Markdown file per command, `<name>.md`, directly under
// `.freehand/commands/` (project, trusted folders only) and
// `~/.freehand/commands/` (user).
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/usercommands.py
export const FREEHAND_COMMANDS_DIR_NAME = "commands";
export const FREEHAND_COMMANDS_DIR_PATH = join(FREEHAND_DIR, FREEHAND_COMMANDS_DIR_NAME);

// Skills: `<name>/SKILL.md` directories under `~/.freehand/skills/`. In a
// project Freehand also reads `.agents/skills/` and `.freehand/skills/`.
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#skills
export const FREEHAND_SKILLS_DIR_NAME = "skills";
export const FREEHAND_SKILLS_DIR_PATH = join(FREEHAND_DIR, FREEHAND_SKILLS_DIR_NAME);

// MCP servers (`mcp_servers`) and hooks (`hooks`) are keys of the user
// settings file `~/.freehand/config.json`, which also holds the model,
// provider, interface settings and folder trust.
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
export const FREEHAND_CONFIG_FILE_NAME = "config.json";

// `config.json` can hold MCP secrets (`env`, `headers`). Freehand keeps its home
// at 0700 and tightens a wider one when it starts, but a generate can create the
// directory with the default umask before Freehand has ever run.
// @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/runtime/auth.py
export const FREEHAND_CONFIG_FILE_MODE = 0o600;
