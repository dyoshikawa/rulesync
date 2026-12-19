import type { AiDir } from "../../types/ai-dir.js";
import { caseFoldIdentity } from "../../types/feature-processor.js";

/**
 * Drop the sweep candidates the list form of `preserveUnownedSkills` names.
 *
 * A candidate is matched on its skill name — the directory name for a target
 * that writes one directory per skill, the `<name>.md` stem for a flattening
 * target such as Takt — never on a path, so the list can only keep entries
 * directly under a skills directory the sweep already manages; it never widens
 * what the sweep looks at.
 *
 * Names are compared case-folded, the way the sweeps compare paths: on a
 * case-insensitive filesystem `Lark-Doc` and `lark-doc` are one directory, and
 * keeping too much is the safe side of a mismatch for a list whose whole
 * purpose is to keep someone else's skills.
 */
export function rejectPreservedSkills<T extends AiDir>({
  items,
  preservedSkillNames,
}: {
  items: T[];
  preservedSkillNames: string[];
}): T[] {
  if (preservedSkillNames.length === 0) {
    return items;
  }
  const preserved = new Set(preservedSkillNames.map((name) => caseFoldIdentity(name)));
  return items.filter((item) => !preserved.has(caseFoldIdentity(item.getDirName())));
}
