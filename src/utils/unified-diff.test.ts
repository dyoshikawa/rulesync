import { describe, expect, it } from "vite-plus/test";

import { formatUnifiedDiff } from "./unified-diff.js";

function diff(before: string | Buffer | null, after: string | Buffer | null): string[] {
  const toBuffer = (content: string | Buffer | null) =>
    typeof content === "string" ? Buffer.from(content) : content;
  return formatUnifiedDiff({
    path: "dir/f.md",
    before: toBuffer(before),
    after: toBuffer(after),
  }).split("\n");
}

const numbered = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}\n`);

describe("formatUnifiedDiff", () => {
  it("should show a changed line with three lines of context", () => {
    const lines = numbered(9);

    expect(diff(lines.join(""), lines.with(4, "changed\n").join(""))).toEqual([
      "--- a/dir/f.md",
      "+++ b/dir/f.md",
      "@@ -2,7 +2,7 @@",
      " line 2",
      " line 3",
      " line 4",
      "-line 5",
      "+changed",
      " line 6",
      " line 7",
      " line 8",
    ]);
  });

  it("should start a second hunk, numbered past earlier inserts, when contexts do not touch", () => {
    const lines = numbered(20);
    const hunksFor = (second: number): string[] =>
      diff(lines.join(""), lines.with(1, "x\nnew\n").with(second, "y\n").join("")).filter((line) =>
        line.startsWith("@@"),
      );

    expect(hunksFor(8)).toEqual(["@@ -1,12 +1,13 @@"]);
    expect(hunksFor(9)).toEqual(["@@ -1,5 +1,6 @@", "@@ -7,7 +8,7 @@"]);
  });

  it("should use /dev/null for a new and a removed file", () => {
    expect(diff(null, "a\n")).toEqual(["--- /dev/null", "+++ b/dir/f.md", "@@ -0,0 +1 @@", "+a"]);
    expect(diff("a\n", null)).toEqual(["--- a/dir/f.md", "+++ /dev/null", "@@ -1 +0,0 @@", "-a"]);
  });

  it("should mark a missing final newline", () => {
    expect(diff("b", "b\n").slice(3)).toEqual(["-b", "\\ No newline at end of file", "+b"]);
  });

  it("should not print binary content", () => {
    const summary = ["Binary files a/dir/f.md and b/dir/f.md differ"];

    expect(diff(Buffer.from([0x61, 0x00]), Buffer.from([0x62, 0x00]))).toEqual(summary);
    expect(diff("text\n", Buffer.from([0xff, 0xfe]))).toEqual(summary);
  });

  it("should spell out control characters and keep tabs", () => {
    expect(diff("a\tb\r\n", "a\tb \u001b[2K\u202e\n").slice(3)).toEqual([
      "-a\tb\\r",
      "+a\tb \\u001b[2K\\u202e",
    ]);
  });

  it("should fall back to one replaced block for very large changes", () => {
    const before = numbered(2_500).map((line) => `old ${line}`);
    const after = numbered(2_500).map((line) => `new ${line}`);

    const lines = diff(["same\n", ...before].join(""), ["same\n", ...after].join(""));

    expect(lines[2]).toBe("@@ -1,2501 +1,2501 @@");
    expect(lines.slice(3, 5)).toEqual([" same", "-old line 1"]);
    expect(lines.at(-1)).toBe("+new line 2500");
  });
});
