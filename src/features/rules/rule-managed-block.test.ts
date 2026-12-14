import { describe, expect, it } from "vite-plus/test";

import {
  describeRuleManagedBlockGuess,
  describeUnclosedRuleManagedBlock,
  findRuleManagedBlockEndInCode,
  extractRuleManagedBlock,
  hasRuleManagedBlock,
  removeRuleManagedBlock,
  RULE_MANAGED_BLOCK_END,
  RULE_MANAGED_BLOCK_START,
  spliceRuleManagedBlock,
} from "./rule-managed-block.js";

const fenced = (body: string) => `${RULE_MANAGED_BLOCK_START}\n${body}${RULE_MANAGED_BLOCK_END}\n`;

describe("spliceRuleManagedBlock", () => {
  it("writes only the fenced body when the file does not exist", () => {
    expect(spliceRuleManagedBlock({ existingContent: null, generatedContent: "# Rules\n" })).toBe(
      fenced("# Rules\n"),
    );
  });

  it("treats an existing file without a fence as rulesync's and replaces it", () => {
    expect(
      spliceRuleManagedBlock({
        existingContent: "# Old rules written before the option\n",
        generatedContent: "# Rules\n",
      }),
    ).toBe(fenced("# Rules\n"));
  });

  it("keeps the content before and after the fence byte for byte", () => {
    const existing = `My top note\n\n${fenced("# Old\n")}\n# My local note\n\n- keep me\n`;
    expect(spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# New\n" })).toBe(
      `My top note\n\n${fenced("# New\n")}\n# My local note\n\n- keep me\n`,
    );
  });

  it("is idempotent", () => {
    const existing = `before\n${fenced("# Old\n")}after\n`;
    const once = spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# New\n" });
    expect(spliceRuleManagedBlock({ existingContent: once, generatedContent: "# New\n" })).toBe(
      once,
    );
  });

  it("treats a start marker without an end marker as no fence", () => {
    expect(
      spliceRuleManagedBlock({
        existingContent: `note\n${RULE_MANAGED_BLOCK_START}\n# Old\n`,
        generatedContent: "# New\n",
      }),
    ).toBe(fenced("# New\n"));
  });

  it("recognizes markers on CRLF lines and keeps the file's CRLF line endings", () => {
    const existing = `note\r\n${RULE_MANAGED_BLOCK_START}\r\n# Old\r\n${RULE_MANAGED_BLOCK_END}`;
    const once = spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# New\n" });
    expect(once).toBe(`note\r\n${fenced("# New\n").replaceAll("\n", "\r\n")}`);
    expect(spliceRuleManagedBlock({ existingContent: once, generatedContent: "# New\n" })).toBe(
      once,
    );
  });

  it("ignores markers quoted inside code blocks and stays stable across runs", () => {
    const generatedContent = [
      "# Rules",
      "",
      "```md",
      RULE_MANAGED_BLOCK_START,
      "example",
      RULE_MANAGED_BLOCK_END,
      "```",
      "",
      "~~~~",
      RULE_MANAGED_BLOCK_END,
      "~~~~",
      "",
    ].join("\n");
    const first = spliceRuleManagedBlock({ existingContent: null, generatedContent });
    const withNote = `${first}\n# My note\n`;
    const second = spliceRuleManagedBlock({ existingContent: withNote, generatedContent });
    expect(second).toBe(withNote);
    expect(spliceRuleManagedBlock({ existingContent: second, generatedContent })).toBe(withNote);
    expect(extractRuleManagedBlock(second)).toBe(generatedContent);
  });

  it("closes a code block the body leaves open inside the fence, so the rest survives", () => {
    const generatedContent = "# Rules\n\n```sh\necho unclosed\n";
    const first = spliceRuleManagedBlock({ existingContent: null, generatedContent });
    expect(first).toBe(fenced("# Rules\n\n```sh\necho unclosed\n```\n"));
    // Without the closing line the end marker would sit in the code block, and
    // the next run would take the whole file for rulesync's and drop the note.
    const withNote = `${first}\n# My note\n`;
    expect(spliceRuleManagedBlock({ existingContent: withNote, generatedContent })).toBe(withNote);
    expect(extractRuleManagedBlock(withNote)).toBe("# Rules\n\n```sh\necho unclosed\n```\n");
  });

  it("finds the end marker an earlier run left inside an unclosed code block", () => {
    // The layout an earlier rulesync wrote: the body's code block was not
    // closed, so the end marker sits in it, and the note after it is the user's.
    const existing = `# Before\n${RULE_MANAGED_BLOCK_START}\n# Rules\n\n\`\`\`sh\necho unclosed\n${RULE_MANAGED_BLOCK_END}\n\n# My note\n`;
    const generatedContent = "# Rules\n\n```sh\necho unclosed\n";

    expect(
      describeUnclosedRuleManagedBlock({ existingContent: existing, generatedContent }),
    ).toBeUndefined();
    // The guess is warned about, naming the line taken.
    expect(
      describeRuleManagedBlockGuess({ existingContent: existing, generatedContent, preview: true }),
    ).toContain("rulesync takes line 7, inside a code block, as the end marker");
    expect(extractRuleManagedBlock(existing)).toBe("# Rules\n\n```sh\necho unclosed\n");
    const spliced = spliceRuleManagedBlock({ existingContent: existing, generatedContent });
    expect(spliced).toBe(
      `# Before\n${fenced("# Rules\n\n```sh\necho unclosed\n```\n")}\n# My note\n`,
    );
    // Stable from then on, and nothing is guessed any more.
    expect(spliceRuleManagedBlock({ existingContent: spliced, generatedContent })).toBe(spliced);
    expect(
      describeRuleManagedBlockGuess({ existingContent: spliced, generatedContent, preview: true }),
    ).toBeUndefined();
  });

  it("does not take an end marker from inside a code block when it removes the fence", () => {
    // The end marker was deleted by hand; a later note quotes one in code.
    const quotedLater = `# Before\n${RULE_MANAGED_BLOCK_START}\n# Rules\n# My note\n\`\`\`\n${RULE_MANAGED_BLOCK_END}\n\`\`\`\n# Tail\n`;
    const quotedAtEof = `# Before\n${RULE_MANAGED_BLOCK_START}\n# Rules\n# My note\n\`\`\`\n${RULE_MANAGED_BLOCK_END}`;
    // An earlier rulesync's open code block, as above.
    const olderOpenBody = `${RULE_MANAGED_BLOCK_START}\n\`\`\`sh\necho\n${RULE_MANAGED_BLOCK_END}\n# My note\n`;

    for (const existing of [quotedLater, quotedAtEof, olderOpenBody]) {
      expect(removeRuleManagedBlock(existing)).toBeUndefined();
      // A rewrite still takes it, with a warning.
      expect(
        describeRuleManagedBlockGuess({
          existingContent: existing,
          generatedContent: "# Rules\n",
          preview: true,
        }),
      ).toContain("inside a code block, as the end marker");
    }
    expect(
      describeRuleManagedBlockGuess({
        existingContent: quotedLater,
        generatedContent: "# Rules\n",
        preview: true,
      }),
    ).toContain("(line 2), so rulesync takes line 6");
  });

  it("words a guess for a write that has already replaced the text", () => {
    const quotedLater = `# Before\n${RULE_MANAGED_BLOCK_START}\n# Rules\n# My note\n\`\`\`\n${RULE_MANAGED_BLOCK_END}\n\`\`\`\n# Tail\n`;
    expect(
      describeRuleManagedBlockGuess({
        existingContent: quotedLater,
        generatedContent: "# Rules\n",
        preview: false,
      }),
    ).toContain("so rulesync took line 6, inside a code block, as the end marker");
    expect(findRuleManagedBlockEndInCode(quotedLater)).toEqual({ startLine: 2, endLine: 6 });
    expect(findRuleManagedBlockEndInCode(fenced("# Rules\n"))).toBeUndefined();
    const hidden = `\`\`\`bash\n${RULE_MANAGED_BLOCK_START}\n# Rules\n${RULE_MANAGED_BLOCK_END}\n`;
    expect(
      describeRuleManagedBlockGuess({
        existingContent: hidden,
        generatedContent: "# Rules\n",
        preview: false,
      }),
    ).toContain("restore the file from version control");
  });

  it("refuses a start marker with no end marker after it", () => {
    const existing = `${RULE_MANAGED_BLOCK_START}\n# Rules\n\n# My note\n`;

    expect(
      describeUnclosedRuleManagedBlock({
        existingContent: existing,
        generatedContent: "# Rules\n",
      }),
    ).toContain(`no \`${RULE_MANAGED_BLOCK_END}\` line after it`);
    expect(removeRuleManagedBlock(existing)).toBeUndefined();
    // A quoted start marker is not a fence, and is not refused.
    expect(
      describeUnclosedRuleManagedBlock({
        existingContent: `\`\`\`\n${RULE_MANAGED_BLOCK_START}\n\`\`\`\n`,
        generatedContent: "# Rules\n",
      }),
    ).toBeUndefined();
  });

  it("warns about a start marker a code block left open above it hides", () => {
    const existing = `# Before\n\`\`\`bash\necho\n${RULE_MANAGED_BLOCK_START}\n# Rules\n${RULE_MANAGED_BLOCK_END}\n# After\n`;

    expect(
      describeRuleManagedBlockGuess({
        existingContent: existing,
        generatedContent: "# Rules\n",
        preview: true,
      }),
    ).toContain(`its \`${RULE_MANAGED_BLOCK_START}\` line (line 4) is inside a code block`);
    expect(
      describeUnclosedRuleManagedBlock({
        existingContent: existing,
        generatedContent: "# Rules\n",
      }),
    ).toBeUndefined();
    // The whole file is still replaced, as before.
    expect(
      spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# Rules\n" }),
    ).toBe(fenced("# Rules\n"));
    // A file with no marker line at all is replaced without a word.
    expect(
      describeRuleManagedBlockGuess({
        existingContent: "# Old\n",
        generatedContent: "# Rules\n",
        preview: true,
      }),
    ).toBeUndefined();
  });

  it("counts the lines it names from the top of the file, frontmatter included", () => {
    const existing = `---\nold: true\n---\n${RULE_MANAGED_BLOCK_START}\n\`\`\`sh\n${RULE_MANAGED_BLOCK_END}\n`;
    expect(
      describeRuleManagedBlockGuess({
        existingContent: existing,
        generatedContent: "---\nnew: true\n---\n# Rules\n",
        preview: true,
      }),
    ).toContain("(line 4), so rulesync takes line 6");
  });

  it("does not take markers inside a code block for a fence", () => {
    const existing = `\`\`\`\n${fenced("# quoted\n")}\`\`\`\n`;
    expect(hasRuleManagedBlock(existing)).toBe(false);
  });

  it("keeps generated frontmatter first and replaces the existing frontmatter", () => {
    const existing = `---\nold: true\n---\nnote\n${fenced("# Old\n")}`;
    expect(
      spliceRuleManagedBlock({
        existingContent: existing,
        generatedContent: "---\ninclusion: always\n---\n\n# New\n",
      }),
    ).toBe(`---\ninclusion: always\n---\nnote\n${fenced("# New\n")}`);
  });

  it("keeps a hand-written leading frontmatter when the generated content has none", () => {
    const existing = `---\nmine: true\n---\n${fenced("# Old\n")}`;
    expect(spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# New\n" })).toBe(
      `---\nmine: true\n---\n${fenced("# New\n")}`,
    );
  });

  it("keeps a leading frontmatter from an earlier run stable when the generated content has none", () => {
    // What rulesync wrote while the root output still had frontmatter.
    const existing = spliceRuleManagedBlock({
      existingContent: null,
      generatedContent: "---\ndescription: old\n---\n\n# Old\n",
    });
    const first = spliceRuleManagedBlock({
      existingContent: existing,
      generatedContent: "# New\n",
    });
    expect(first).toBe(`---\ndescription: old\n---\n${fenced("# New\n")}`);
    const second = spliceRuleManagedBlock({ existingContent: first, generatedContent: "# New\n" });
    expect(second).toBe(first);
    // Removing the fence leaves the block, so the file is not deleted.
    expect(removeRuleManagedBlock(second)).toBe("---\ndescription: old\n---\n");
  });
});

describe("extractRuleManagedBlock", () => {
  it("returns the fenced part without the markers", () => {
    expect(extractRuleManagedBlock(`before\n${fenced("# Rules\n\n- a\n")}after\n`)).toBe(
      "# Rules\n\n- a\n",
    );
  });

  it("returns undefined without a complete fence", () => {
    expect(extractRuleManagedBlock("# Rules\n")).toBeUndefined();
    expect(extractRuleManagedBlock(`${RULE_MANAGED_BLOCK_START}\n# Rules\n`)).toBeUndefined();
    expect(hasRuleManagedBlock("# Rules\n")).toBe(false);
    expect(hasRuleManagedBlock(fenced("# Rules\n"))).toBe(true);
  });
});

describe("removeRuleManagedBlock", () => {
  it("takes out the fence and keeps the rest", () => {
    expect(removeRuleManagedBlock(`before\n${fenced("# Rules\n")}after\n`)).toBe("before\nafter\n");
  });

  it("returns undefined without a fence", () => {
    expect(removeRuleManagedBlock("# Rules\n")).toBeUndefined();
  });
});
