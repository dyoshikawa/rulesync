import { describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import {
  CLAUDECODE_MAX_FRONTMATTER_BYTES,
  measureClaudecodeFrontmatterBytes,
  warnOnOversizedClaudecodeFrontmatter,
} from "./claudecode-frontmatter-size.js";

describe("warnOnOversizedClaudecodeFrontmatter", () => {
  const oversized = { description: "x".repeat(CLAUDECODE_MAX_FRONTMATTER_BYTES + 1) };

  it("warns when a project or plugin frontmatter is over 64 KB", () => {
    const logger = createMockLogger();
    const warnSpy = vi.spyOn(logger, "warn");

    warnOnOversizedClaudecodeFrontmatter({
      kind: "agent",
      name: "reviewer.md",
      frontmatter: oversized,
      logger,
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(
          `^Claude Code agent "reviewer\\.md": its frontmatter is \\d+ bytes, over the ${CLAUDECODE_MAX_FRONTMATTER_BYTES}-byte limit`,
        ),
      ),
    );
  });

  it("does not warn for a frontmatter within the limit or for a user-scope file", () => {
    const logger = createMockLogger();
    const warnSpy = vi.spyOn(logger, "warn");

    warnOnOversizedClaudecodeFrontmatter({
      kind: "skill",
      name: "small",
      frontmatter: { description: "x".repeat(1024) },
      logger,
    });
    warnOnOversizedClaudecodeFrontmatter({
      kind: "skill",
      name: "big",
      frontmatter: oversized,
      global: true,
      logger,
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("measures only the YAML between the fences, warning above exactly 65,536 bytes", () => {
    const logger = createMockLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    // A long string is written as `description: >-\n  xxx…`; that prefix is 18
    // bytes, so this YAML is exactly at the limit.
    const prefixBytes = Buffer.byteLength("description: >-\n  ", "utf8");
    const atLimit = { description: "x".repeat(CLAUDECODE_MAX_FRONTMATTER_BYTES - prefixBytes) };
    const overLimit = {
      description: "x".repeat(CLAUDECODE_MAX_FRONTMATTER_BYTES - prefixBytes + 1),
    };

    expect(measureClaudecodeFrontmatterBytes(atLimit)).toBe(CLAUDECODE_MAX_FRONTMATTER_BYTES);
    expect(measureClaudecodeFrontmatterBytes(overLimit)).toBe(CLAUDECODE_MAX_FRONTMATTER_BYTES + 1);
    expect(measureClaudecodeFrontmatterBytes({})).toBe(0);

    warnOnOversizedClaudecodeFrontmatter({
      kind: "skill",
      name: "at",
      frontmatter: atLimit,
      logger,
    });
    expect(warnSpy).not.toHaveBeenCalled();

    warnOnOversizedClaudecodeFrontmatter({
      kind: "skill",
      name: "over",
      frontmatter: overLimit,
      logger,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`its frontmatter is ${CLAUDECODE_MAX_FRONTMATTER_BYTES + 1} bytes`),
    );
  });

  it("counts multi-byte characters by their UTF-8 size", () => {
    const logger = createMockLogger();
    const warnSpy = vi.spyOn(logger, "warn");

    // 22,000 three-byte characters are 66,000 bytes but fewer than 64 Ki code units.
    warnOnOversizedClaudecodeFrontmatter({
      kind: "command",
      name: "multi-byte",
      frontmatter: { description: "あ".repeat(22_000) },
      logger,
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
