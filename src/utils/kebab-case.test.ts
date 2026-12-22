import { describe, expect, it } from "vite-plus/test";

import { kebabCase } from "./kebab-case.js";

describe("kebabCase", () => {
  // Generated file names depend on these results, so a change here renames
  // files users already have. The expected values are es-toolkit 1.54.0's,
  // which this function replaced.
  it.each([
    ["CodingGuidelines", "coding-guidelines"],
    ["API_Reference", "api-reference"],
    ["HTTPServerError", "http-server-error"],
    ["camelCaseURL", "camel-case-url"],
    ["already-kebab-case", "already-kebab-case"],
    ["with spaces.and.dots", "with-spaces-and-dots"],
    ["v2Beta10", "v-2-beta-10"],
    ["ABC123def", "abc-123-def"],
    ["A", "a"],
    ["aB", "a-b"],
    ["__private__", "private"],
    ["\u00C9a\u00C9b\u00C9", "\u00E9a-\u00E9b-\u00E9"],
    ["a\u00DFName", "a\u00DF-name"],
    ["設定ファイル", "設定ファイル"],
    ["Rule設定v2", "rule-設定v-2"],
    ["launch🚀Now", "launch-🚀-now"],
    ["cafe\u0301", "cafe"],
    ["---", ""],
    ["", ""],
  ])("turns %j into %j", (input, expected) => {
    expect(kebabCase(input)).toBe(expected);
  });
});
