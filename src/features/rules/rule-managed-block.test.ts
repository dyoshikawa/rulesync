import { describe, expect, it } from "vite-plus/test";

import {
  extractRuleManagedBlock,
  hasRuleManagedBlock,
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

  it("recognizes markers on CRLF lines and an end marker without a trailing newline", () => {
    const existing = `note\r\n${RULE_MANAGED_BLOCK_START}\r\n# Old\r\n${RULE_MANAGED_BLOCK_END}`;
    expect(spliceRuleManagedBlock({ existingContent: existing, generatedContent: "# New\n" })).toBe(
      `note\r\n${fenced("# New\n")}`,
    );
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
