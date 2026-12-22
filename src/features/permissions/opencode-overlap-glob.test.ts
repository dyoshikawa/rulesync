import { describe, expect, it } from "vite-plus/test";

import { createGlobsOverlap } from "./opencode-overlap-glob.js";

describe("createGlobsOverlap", () => {
  const globsOverlap = createGlobsOverlap();

  it.each([
    // Plain globs.
    ["src/**", "src/a.ts", true],
    [".env", "src/**", false],
    // OpenCode reads `\` as `/` on both sides.
    ["src\\secrets\\*", "src/**", true],
    // A bracket is a literal character to OpenCode, not a class.
    ["[ab].env", "[ab].env", true],
    ["[ab].env", "a.env", false],
    // Letters overlap whatever their case (Windows and macOS).
    [".ENV", ".env", true],
    // Upper-casing must not change the length or map into ASCII.
    ["ß.env", "SS.env", false],
    ["ı.env", "I.env", false],
  ] as const)("reports %j and %j overlapping: %s", (left, right, expected) => {
    expect(globsOverlap(left, right)).toBe(expected);
  });
});
