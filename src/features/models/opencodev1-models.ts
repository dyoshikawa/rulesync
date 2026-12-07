import { OPENCODEV1_LAYOUT } from "../../constants/opencode-paths.js";
import { OpencodeModels } from "./opencode-models.js";

/**
 * Models generator for **OpenCode V1** (OpenCode 1.x). It writes the V1
 * `provider` map (`npm`, `options.baseURL`, `options.apiKey` as an
 * `{env:VAR}` reference) plus the top-level default `model`, reusing
 * {@link OpencodeModels} with the V1 layout.
 *
 * @see https://opencode.ai/v1/docs/providers/
 */
export class Opencodev1Models extends OpencodeModels {
  protected static override readonly layout = OPENCODEV1_LAYOUT;
}
