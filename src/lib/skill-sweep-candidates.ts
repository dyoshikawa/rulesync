import type { PreservedSkillNames } from "../features/skills/preserved-skill-names.js";
import type { AiDir } from "../types/ai-dir.js";
import type { DirFeatureProcessor } from "../types/dir-feature-processor.js";
import type { OrphanSweepPlan } from "./orphan-sweep.js";

/**
 * The skills one processor's sweep may remove: every skill directory — or, for
 * `kind: "flatFile"`, every flat `<name>.md` file of a flattening tool such as
 * Takt — the processor lists for deletion, minus what this run claimed, minus
 * the skills the list form of `preserveUnownedSkills` names.
 *
 * `isSourceOwned` exempts a listed skill from that last filter when the
 * current sources generate it: retirement uses it, since the list is meant for
 * third-party skills, and a skill the sources own is Rulesync's to remove from
 * a retired tool whatever the list says. It must compare paths exactly, not
 * case-folded: a listed third-party skill whose name differs from a source
 * skill's only in case is a different directory on a case-sensitive file
 * system, and the one the list protects.
 */
export async function loadSkillSweepCandidates({
  processor,
  sweepPlan,
  kind,
  preserved,
  isSourceOwned,
}: {
  processor: DirFeatureProcessor;
  sweepPlan: OrphanSweepPlan;
  kind: "directory" | "flatFile";
  preserved: PreservedSkillNames;
  isSourceOwned?: (aiDir: AiDir) => boolean;
}): Promise<AiDir[]> {
  const listed =
    kind === "directory"
      ? await processor.loadToolDirsToDelete()
      : await processor.loadToolFlatFilesToDelete();
  const unclaimed = await sweepPlan.rejectClaimed({
    items: listed,
    // The directory stands in for a flat candidate that names no file, so the
    // key is always a real path. Nothing is lost by it: such a candidate is
    // not deletable either way — the sweep refuses it, and a claim on the
    // shared root drops it before that.
    getPath:
      kind === "directory" ? (d) => d.getDirPath() : (d) => d.getFlatFilePath() ?? d.getDirPath(),
  });
  if (!preserved.hasNames()) {
    return unclaimed;
  }
  return unclaimed.filter(
    (d) => !preserved.isPreserved(d.getDirName()) || (isSourceOwned?.(d) ?? false),
  );
}
