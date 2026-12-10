import { describe, expect, it } from "vite-plus/test";

import {
  claudeReadDenyPathToIgnorePattern,
  hasIgnorePatternForClaudeReadDenyPath,
} from "./claude-read-deny-pattern.js";

describe("hasIgnorePatternForClaudeReadDenyPath", () => {
  it.each([".env", "secrets/**", "/build/", "./.env", "././x"])(
    "is true for %s, which translates to a pattern",
    (path) => {
      expect(hasIgnorePatternForClaudeReadDenyPath(path)).toBe(true);
      expect(claudeReadDenyPathToIgnorePattern({ path, toolLabel: "Test" })).toBeTruthy();
    },
  );

  it.each(["", "./", "~", "~/.ssh/**", "//etc/passwd"])(
    "is false for %j, which has no pattern",
    (path) => {
      expect(hasIgnorePatternForClaudeReadDenyPath(path)).toBe(false);
      expect(claudeReadDenyPathToIgnorePattern({ path, toolLabel: "Test" }) || null).toBeNull();
    },
  );
});
