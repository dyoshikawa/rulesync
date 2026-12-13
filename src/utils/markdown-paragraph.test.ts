import { describe, expect, it } from "vite-plus/test";

import {
  deriveDescriptionFromBody,
  firstNonHeadingParagraph,
  isMissingText,
} from "./markdown-paragraph.js";

describe("firstNonHeadingParagraph", () => {
  it("skips leading headings and blank lines", () => {
    expect(firstNonHeadingParagraph("# Title\n\n## Sub\nFirst line\nsecond line\n\nNext")).toBe(
      "First line second line",
    );
  });

  it("ends the paragraph at a heading", () => {
    expect(firstNonHeadingParagraph("Intro text\n# Heading\nmore")).toBe("Intro text");
  });

  it("returns an empty string when the body has only headings", () => {
    expect(firstNonHeadingParagraph("# Only\n\n## Headings\n")).toBe("");
  });
});

describe("isMissingText", () => {
  it("treats undefined, null, empty, and whitespace-only strings as missing", () => {
    expect(isMissingText(undefined)).toBe(true);
    expect(isMissingText(null)).toBe(true);
    expect(isMissingText("")).toBe(true);
    expect(isMissingText("   \t\n  ")).toBe(true);
  });

  it("returns false for non-empty strings and non-string values", () => {
    expect(isMissingText("hello")).toBe(false);
    expect(isMissingText(2024)).toBe(false);
    expect(isMissingText(false)).toBe(false);
  });
});

describe("deriveDescriptionFromBody", () => {
  it("returns undefined when there is no non-heading paragraph", () => {
    expect(deriveDescriptionFromBody({ body: "# Title\n\n## Only headings", maxLength: 100 })).toBe(
      undefined,
    );
  });

  it("truncates to maxLength by default and supports a custom truncation function", () => {
    expect(deriveDescriptionFromBody({ body: "# Title\n\nabcdef", maxLength: 4 })).toBe("abcd");
    expect(
      deriveDescriptionFromBody({
        body: "# Title\n\nFirst sentence. Second sentence.",
        maxLength: 20,
        truncate: (paragraph) => paragraph.split(".")[0] ?? "",
      }),
    ).toBe("First sentence");
  });
});
