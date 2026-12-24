import { parseFrontmatter } from "../../utils/frontmatter.js";

/** Amp `globs:` frontmatter: accepted only as a list of strings. */
function parseAmpGlobs(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((glob): glob is string => typeof glob === "string")
    ? value
    : undefined;
}

/**
 * Read a rule file's `globs:` gate, the frontmatter by which Amp decides when
 * to load it. Other targets that write the same file as Amp (`agentsmd`, the
 * nested `AGENTS.md` of `codexcli`) write the gate too, so their import reads
 * it the same way. The gate is the ONLY thing treated as frontmatter: a leading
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
