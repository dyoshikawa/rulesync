import { GOOSE_CHECKS_GLOBAL_DIR, GOOSE_CHECKS_PROJECT_DIR } from "../../constants/goose-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
import { AmpCheck, AmpCheckFrontmatter, AmpCheckFrontmatterSchema } from "./amp-check.js";
import type { ToolCheckSettablePaths } from "./tool-check.js";

// Goose's `CheckFrontmatter` is Amp's field set plus `model` and `turn-limit`
// (`Option<usize>`, so a non-negative integer).
// @see https://github.com/aaif-goose/goose/blob/main/crates/goose/src/checks/mod.rs
const GooseCheckFrontmatterSchema = v.looseObject({
  ...AmpCheckFrontmatterSchema.entries,
  model: v.optional(v.string()),
  "turn-limit": v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});

/**
 * Represents a Goose review check, written to the user-wide
 * `~/.config/goose/checks/` (global scope only).
 *
 * Goose v1.60.0 removed the `goose review` subcommand that ran these checks
 * (aaif-goose/goose#13469). Goose still discovers them, but only lists them as
 * agent sources (`properties.kind = "check"`), so `model` and `turn-limit`
 * have no runtime effect there.
 *
 * Goose discovers repository checks in `.agents/checks/*.md`, the same
 * cross-tool directory the `amp` checks target already writes (Goose's
 * `tools` and `severity-default` fields exist for parity with Amp's), so the
 * project scope is left to `amp` rather than having two targets own the same
 * files. Its global discovery reads `~/.config/goose/checks/` first, then
 * `~/.config/agents/checks/`. The file format is Amp's, so this class reuses
 * `AmpCheck` and adds Goose's `model` and `turn-limit`, which live in the
 * `goose:` section of a rulesync check; `name` is derived from the file name.
 *
 * @see https://github.com/aaif-goose/goose/blob/main/crates/goose/src/checks/mod.rs
 */
export class GooseCheck extends AmpCheck {
  protected static override getCheckToolTarget(): ToolTarget {
    return "goose";
  }

  protected static override getFrontmatterSchema(): v.GenericSchema<unknown, AmpCheckFrontmatter> {
    return GooseCheckFrontmatterSchema;
  }

  protected static override getToolOnlyKeys(): readonly string[] {
    return ["model", "turn-limit"];
  }

  static override getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolCheckSettablePaths {
    return {
      relativeDirPath: global ? GOOSE_CHECKS_GLOBAL_DIR : GOOSE_CHECKS_PROJECT_DIR,
    };
  }
}
