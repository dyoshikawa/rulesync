import { createHash } from "node:crypto";

/**
 * Derive an id for a target whose ids are ASCII-only. `sanitize` drops or
 * replaces every other character, which would give `検証` and `設計` the same
 * id, so a name with non-ASCII characters also gets a short hash of the whole
 * name. The hash depends on that name alone: adding another subagent never
 * changes an id. ASCII names keep the id `sanitize` returns.
 *
 * The name is normalized to NFC first, because macOS can store a file name
 * decomposed (NFD) while Git there commits it as NFC by default.
 */
export function toAsciiSubagentId({
  name,
  sanitize,
}: {
  name: string;
  sanitize: (name: string) => string;
}): string {
  const normalized = name.normalize("NFC");
  const id = sanitize(normalized);
  if (/^\p{ASCII}*$/u.test(normalized)) return id;
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `${id}-${hash}`;
}
