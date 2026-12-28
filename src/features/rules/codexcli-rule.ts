import { join } from "node:path";

import * as smolToml from "smol-toml";

import { CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME } from "../../constants/codexcli-paths.js";
import { getCodexcliRelativeDirPath } from "../../utils/codex-home.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { NestedAgentsmdRule, NestedAgentsmdRuleFamily } from "./nested-agentsmd-rule.js";

/**
 * Rule generator for OpenAI Codex CLI.
 *
 * Codex CLI loads instructions only from the `AGENTS.md` family: the global
 * `~/.codex/AGENTS.md` (or `AGENTS.override.md`), then one file per directory
 * level from the project root down to the current working directory, joined
 * root-first so deeper files take precedence. Nested per-directory files are
 * therefore a real scoping surface, and Codex's docs recommend splitting large
 * instruction sets across nested directories. It does NOT scan a
 * `.codex/memories/` directory for instruction files — that directory belongs
 * to Codex's separate SQLite-backed auto-memory system.
 *
 * A non-root rule carrying `agentsmd.subprojectPath` is emitted as a nested
 * `<subprojectPath>/AGENTS.md` (project scope only); every other non-root rule
 * folds into the root `AGENTS.md`, since Codex has no modular rules directory.
 * The project files on the root-to-cwd chain share one `project_doc_max_bytes`
 * budget (32 KiB by default, or the value set in the project's
 * `.codex/config.toml`), which the RulesProcessor warns about.
 *
 * @see https://learn.chatgpt.com/docs/agent-configuration/agents-md
 */
export class CodexcliRule extends NestedAgentsmdRule {
  protected static getFamily(): NestedAgentsmdRuleFamily {
    return { globalDir: CODEXCLI_DIR, toolTarget: "codexcli" };
  }

  static override getSettablePaths({
    global = false,
  }: {
    global?: boolean;
  } = {}): ReturnType<typeof NestedAgentsmdRule.getSettablePaths> {
    const { root } = super.getSettablePaths({ global });
    // `CODEX_HOME` relocates `~/.codex/AGENTS.md` in global scope.
    return {
      root: {
        ...root,
        relativeDirPath: getCodexcliRelativeDirPath({
          global,
          relativeDirPath: root.relativeDirPath,
        }),
      },
    };
  }
}

/**
 * Read the `project_doc_max_bytes` value set in the project's
 * `.codex/config.toml`, which Codex loads for trusted projects and which
 * overrides the 32 KiB default budget for project `AGENTS.md` files.
 *
 * Answers `0` when the key is set to `0`, which Codex treats as "project docs
 * disabled" (`codex-rs/core/src/agents_md.rs` loads nothing for a zero
 * budget). Answers `undefined` when the file is missing, is not valid TOML, or
 * does not set the key to a non-negative integer, so the caller falls back to
 * the default.
 *
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 */
export async function readCodexcliProjectDocMaxBytes(
  outputRoot: string,
): Promise<number | undefined> {
  const content = await readFileContentOrNull(
    join(outputRoot, CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME),
  );
  if (content === null) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = smolToml.parse(content);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    return undefined;
  }
  const value = parsed.project_doc_max_bytes;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
