/**
 * WorkBuddy (Tencent) user-data directories.
 *
 * The Chinese desktop build stores its profile in `~/.workbuddy`. WorkBuddy AI,
 * the English build, stores its profile in `~/.workbuddy-ai`. Both names come
 * from the shipped `product.json` `dataFolderName`. The user-level instruction
 * file in each profile is `CODEBUDDY.md`. The project-level `CODEBUDDY.md` is
 * already written by the `codebuddy` target, and a WorkBuddy project also reads
 * `AGENTS.md`, so these targets are global-only.
 */
export const WORKBUDDY_DIR = ".workbuddy";
export const WORKBUDDY_AI_DIR = ".workbuddy-ai";
export const WORKBUDDY_RULE_FILE_NAME = "CODEBUDDY.md";
