import { dump } from "js-yaml";

import { quoteFenceLikeKeys } from "../../utils/frontmatter.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";

const FRONTMATTER_FENCE = "---";

/**
 * Parses YAML frontmatter at the head of a SKILL.md, sets/overwrites the
 * three provenance keys (`source`, `repository`, `ref`), and re-serializes.
 *
 * If the file has no frontmatter block, a fresh one is prepended with only
 * the provenance keys + the original body. All other existing frontmatter
 * keys are preserved verbatim (the merge is a shallow object spread on the
 * loaded YAML).
 *
 * Throws `Error("invalid frontmatter")` when an `---` fenced block exists
 * but its body is not a YAML object (e.g. malformed YAML, or a list/scalar
 * at the top level). Callers may choose to fall back to "prepend fresh" on
 * this error, but the function itself does not silently rewrite — silently
 * dropping a corrupted frontmatter could destroy user metadata.
 */
export function injectSourceMetadata(params: {
  content: string;
  source: string;
  repository: string;
  ref: string;
}): string {
  const { content, source, repository, ref } = params;
  const provenance = { source, repository, ref };

  const block = splitFrontmatterBlock(content);
  if (block === undefined) {
    // No frontmatter block. Prepend a fresh one with just the provenance keys.
    return prependSourceMetadata(params);
  }
  const { fmBody, rest } = block;

  let loaded: unknown;
  try {
    loaded = loadYaml(fmBody);
  } catch {
    throw new Error("invalid frontmatter");
  }

  if (loaded === null || loaded === undefined) {
    // Empty frontmatter block (`---\n---\n...`). Use only provenance.
    const yaml = dump(provenance, { noRefs: true, lineWidth: -1, sortKeys: false });
    return `${FRONTMATTER_FENCE}\n${yaml}${FRONTMATTER_FENCE}\n${rest}`;
  }
  if (typeof loaded !== "object" || Array.isArray(loaded)) {
    throw new Error("invalid frontmatter");
  }

  // Shallow merge: existing keys preserved, provenance keys overwritten.
  const existing = loaded as Record<string, unknown>;
  const merged: Record<string, unknown> = {
    ...existing,
    ...provenance,
  };
  const yaml = dump(merged, {
    noRefs: true,
    lineWidth: -1,
    sortKeys: false,
    transform: quoteFenceLikeKeys,
  });
  return `${FRONTMATTER_FENCE}\n${yaml}${FRONTMATTER_FENCE}\n${rest}`;
}

/**
 * Prepends a fresh frontmatter block holding only the provenance keys to
 * `content`, whatever it starts with. Serialized like every other provenance
 * block, so a value such as the tag `1.0` stays a string when read back.
 */
export function prependSourceMetadata(params: {
  content: string;
  source: string;
  repository: string;
  ref: string;
}): string {
  const { content, source, repository, ref } = params;
  const yaml = dump({ source, repository, ref }, { noRefs: true, lineWidth: -1, sortKeys: false });
  return `${FRONTMATTER_FENCE}\n${yaml}${FRONTMATTER_FENCE}\n${content}`;
}

/**
 * The frontmatter of a SKILL.md as a mapping, read the way
 * `injectSourceMetadata` reads it, so the provenance keys it wrote
 * (`source`, `repository`, `ref`) can be checked. `undefined` when the file
 * has no frontmatter block, or one that is not a YAML mapping.
 */
export function readSkillFrontmatter(content: string): Record<string, unknown> | undefined {
  let loaded: unknown;
  try {
    const block = splitFrontmatterBlock(content);
    if (block === undefined) {
      return undefined;
    }
    loaded = loadYaml(block.fmBody);
  } catch {
    // An unclosed fence or malformed YAML: there is no frontmatter to read,
    // which is the answer the caller acts on.
    return undefined;
  }
  return isPlainObject(loaded) ? loaded : undefined;
}

/**
 * Split a SKILL.md into the body of its leading frontmatter block and the
 * rest. Returns `undefined` when the file does not open with a `---` fence,
 * and throws `Error("invalid frontmatter")` when it opens one that never
 * closes.
 */
function splitFrontmatterBlock(content: string): { fmBody: string; rest: string } | undefined {
  // Detect the opening fence in both LF (`---\n`) and CRLF (`---\r\n`) forms.
  // SKILL.md files authored on Windows or by editors that preserve CRLF must
  // round-trip cleanly — without this branch the existing frontmatter would
  // be buried inside a fresh provenance block on the first install.
  let openFenceLen: number;
  if (content.startsWith(`${FRONTMATTER_FENCE}\r\n`)) {
    openFenceLen = 5;
  } else if (content.startsWith(`${FRONTMATTER_FENCE}\n`)) {
    openFenceLen = 4;
  } else if (content === FRONTMATTER_FENCE) {
    openFenceLen = 3;
  } else {
    return undefined;
  }

  // Body starts immediately after the opening fence.
  const afterOpen = content.substring(openFenceLen);

  // Closing fence forms we accept:
  //   - `---` immediately at the start of the body (i.e. `---\n---\n...`,
  //     which yields an empty frontmatter block).
  //   - `\n---` followed by a newline OR end-of-file (the trailing newline
  //     after the closing `---` is optional so the fence may sit at EOF).
  if (afterOpen.startsWith("---\n") || afterOpen.startsWith("---\r\n") || afterOpen === "---") {
    const fenceLen = afterOpen.startsWith("---\r\n") ? 5 : afterOpen === "---" ? 3 : 4;
    return { fmBody: "", rest: afterOpen.substring(fenceLen) };
  }
  const match = /\n---(\r?\n|$)/.exec(afterOpen);
  if (!match) {
    // The file starts with `---\n` but there is no closing `---` line. We
    // refuse to guess where the frontmatter ends; treat as invalid so the
    // caller can decide whether to fall back.
    throw new Error("invalid frontmatter");
  }
  return {
    fmBody: afterOpen.substring(0, match.index),
    rest: afterOpen.substring(match.index + match[0].length),
  };
}
