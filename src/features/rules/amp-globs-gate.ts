import { parseFrontmatter } from "../../utils/frontmatter.js";

/** Amp `globs:` frontmatter: accepted only as a list of strings. */
function parseAmpGlobs(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((glob): glob is string => typeof glob === "string")
    ? value
    : undefined;
}

/**
 * Read the `globs:` gate of one of Amp's own rule files, the frontmatter by
 * which Amp decides when to load it. The gate is the ONLY thing treated as frontmatter: a leading
 * `---` block without a valid `globs` list — a markdown horizontal rule, a
 * hand-written block of something else, or YAML that does not parse at all —
 * is rule content and is returned untouched, because stripping it would
 * silently destroy the body on import.
 */
export function parseAmpGlobsGate({
  fileContent,
  filePath,
}: {
  fileContent: string;
  filePath: string;
}): { globs?: string[]; description?: string; body: string } {
  try {
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);
    const globs = parseAmpGlobs(frontmatter.globs);
    if (globs === undefined) {
      return { body: fileContent };
    }
    return {
      globs,
      ...(typeof frontmatter.description === "string" && {
        description: frontmatter.description,
      }),
      body: body.trim(),
    };
  } catch {
    return { body: fileContent };
  }
}

/**
 * The gate of a file that Amp shares with another target (`agentsmd`, the
 * nested `AGENTS.md` of `codexcli`), for the import of that target. Generate
 * writes it there when `amp` is enabled too, but such a file may as well be
 * hand-written, so only the form generate writes is read as the gate: a block
 * of nothing but a non-empty `globs` list, and for a nested file globs that
 * stay below its folder, since any other would let the rule apply outside it.
 * Everything else is content.
 */
export function parseGeneratedAmpGlobsGate({
  fileContent,
  filePath,
  subprojectPath,
}: {
  fileContent: string;
  filePath: string;
  subprojectPath?: string;
}): { globs?: string[]; body: string } {
  const content = { body: fileContent };
  try {
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);
    const globs = parseAmpGlobs(frontmatter.globs);
    if (globs === undefined || globs.length === 0 || Object.keys(frontmatter).length !== 1) {
      return content;
    }
    const isBelowSubproject = (glob: string): boolean =>
      glob.startsWith(`${subprojectPath}/`) && !glob.split("/").includes("..");
    if (subprojectPath !== undefined && !globs.every(isBelowSubproject)) {
      return content;
    }
    return { globs, body: body.trim() };
  } catch {
    return content;
  }
}
