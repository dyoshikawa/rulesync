import { describe, expect, it } from "vite-plus/test";

import { toAsciiSubagentId } from "./ascii-subagent-id.js";

const sanitize = (name: string) => name.replace(/[^a-z]/g, "_");

describe("toAsciiSubagentId", () => {
  it("returns the sanitized id unchanged for an ASCII name", () => {
    expect(toAsciiSubagentId({ name: "code reviewer!", sanitize })).toBe("code_reviewer_");
  });

  it("adds a stable hash of the name when it has non-ASCII characters", () => {
    expect(toAsciiSubagentId({ name: "検証", sanitize })).toBe("__-30f9a0e7");
    expect(toAsciiSubagentId({ name: "設計", sanitize })).toBe("__-19f4b272");
  });

  it("tells apart names that only share their ASCII part", () => {
    const ids = ["api検証", "api設計", "api🚀", "api🐛"].map((name) =>
      toAsciiSubagentId({ name, sanitize: (value) => value.replace(/[^a-z]+/g, "") }),
    );
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^api-[0-9a-f]{8}$/);
  });

  it("gives a decomposed (NFD) name the id of the composed one", () => {
    const composed = "デプロイ".normalize("NFC");
    const decomposed = composed.normalize("NFD");
    expect(decomposed).not.toBe(composed);
    expect(toAsciiSubagentId({ name: decomposed, sanitize })).toBe(
      toAsciiSubagentId({ name: composed, sanitize }),
    );
  });
});
