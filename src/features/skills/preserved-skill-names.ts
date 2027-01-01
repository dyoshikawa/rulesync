import { caseFoldIdentity } from "../../utils/case-fold-identity.js";

/**
 * The list form of `preserveUnownedSkills`: the skill names a sweep keeps, and
 * which of them it has found on disk so far.
 *
 * A name is matched against a candidate's skill name — the directory name for
 * a target that writes one directory per skill, the `<name>.md` stem for a
 * flattening target such as Takt — never against a path, so the list can only
 * keep entries directly under a skills directory the sweep already manages; it
 * never widens what the sweep looks at.
 *
 * Names are compared case-folded, the way the sweeps compare paths: on a
 * case-insensitive filesystem `Lark-Doc` and `lark-doc` are one directory, and
 * keeping too much is the safe side of a mismatch for a list whose whole
 * purpose is to keep someone else's skills.
 */
export class PreservedSkillNames {
  private readonly names: ReadonlyMap<string, string>;
  private readonly seen = new Set<string>();
  private observedAny = false;

  constructor({ names }: { names: readonly string[] }) {
    this.names = new Map(names.map((name) => [caseFoldIdentity(name), name] as const));
  }

  hasNames(): boolean {
    return this.names.size > 0;
  }

  isPreserved(skillName: string): boolean {
    return this.names.has(caseFoldIdentity(skillName));
  }

  /**
   * Record the skill names a sweep found in one skills directory, so a listed
   * name that is nowhere to be found — most likely a typo — can be reported.
   */
  observe(skillNames: Iterable<string>): void {
    this.observedAny = true;
    for (const skillName of skillNames) {
      const key = caseFoldIdentity(skillName);
      if (this.names.has(key)) this.seen.add(key);
    }
  }

  /**
   * The listed names, as written, that no observed skills directory holds.
   * Empty until at least one directory has been observed: a run that swept
   * nothing has found nothing to compare against.
   */
  getUnmatchedNames(): string[] {
    if (!this.observedAny) return [];
    return [...this.names].filter(([key]) => !this.seen.has(key)).map(([, name]) => name);
  }
}
