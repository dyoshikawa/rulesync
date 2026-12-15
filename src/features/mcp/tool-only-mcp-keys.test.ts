import { describe, expect, it } from "vite-plus/test";

import {
  namespaceToolOnlyMcpKeys,
  readToolOnlyMcpKeys,
  takeToolOnlyMcpKeys,
  type ToolOnlyMcpKey,
  writeToolOnlyMcpKeys,
} from "./tool-only-mcp-keys.js";

const isBoolean = (value: unknown): boolean => typeof value === "boolean";

const KEYS: readonly ToolOnlyMcpKey[] = [
  { canonical: "toolFlag", native: "flag", accepts: isBoolean },
  { canonical: "toolName", native: "name", accepts: (value) => typeof value === "string" },
  { canonical: "toolShared", native: "shared", accepts: isBoolean, rawFallback: false },
];

const keysOf = (items: { key: string }[]): string[] => items.map(({ key }) => key);

describe("readToolOnlyMcpKeys", () => {
  it("should find a key under the spelling it was written with, the canonical one first", () => {
    const { found, rejected } = readToolOnlyMcpKeys({
      keys: KEYS,
      rawServer: { toolFlag: false, flag: true, name: "raw", command: "node" },
      invalidCanonical: "reject",
    });

    expect(found.map(({ key, value }) => [key, value])).toEqual([
      ["toolFlag", false],
      ["name", "raw"],
    ]);
    expect(rejected).toEqual([]);
  });

  it("should not read the native spelling of a key without a raw fallback", () => {
    for (const invalidCanonical of ["reject", "fallBackToNative"] as const) {
      const { found, rejected } = readToolOnlyMcpKeys({
        keys: KEYS,
        rawServer: { shared: true },
        invalidCanonical,
      });

      expect(found).toEqual([]);
      expect(keysOf(rejected)).toEqual(["shared"]);
    }
  });

  it("should fall back to a valid native value past a malformed canonical one when asked to", () => {
    const { found, rejected } = readToolOnlyMcpKeys({
      keys: KEYS,
      rawServer: { toolFlag: "yes", flag: true },
      invalidCanonical: "fallBackToNative",
    });

    expect(found.map(({ key, value }) => [key, value])).toEqual([["flag", true]]);
    expect(rejected).toEqual([]);
  });

  it("should reject a malformed canonical value even beside a valid native one when asked to", () => {
    const { found, rejected } = readToolOnlyMcpKeys({
      keys: KEYS,
      rawServer: { toolFlag: "yes", flag: true },
      invalidCanonical: "reject",
    });

    expect(found).toEqual([]);
    expect(keysOf(rejected)).toEqual(["toolFlag"]);
  });

  it("should report a malformed value under the first spelling that is set", () => {
    const { rejected } = readToolOnlyMcpKeys({
      keys: KEYS,
      rawServer: { flag: 1, toolName: 2, name: 3 },
      invalidCanonical: "fallBackToNative",
    });

    expect(keysOf(rejected)).toEqual(["flag", "toolName"]);
  });
});

describe("writeToolOnlyMcpKeys", () => {
  it("should write accepted canonical values under the tool's names only", () => {
    const to: Record<string, unknown> = {};

    writeToolOnlyMcpKeys({ keys: KEYS, from: { toolFlag: true, toolName: 1, name: "raw" }, to });

    expect(to).toEqual({ flag: true });
  });
});

describe("takeToolOnlyMcpKeys", () => {
  it("should split both spellings off the server and keep the authored key", () => {
    const { taken, rest } = takeToolOnlyMcpKeys({
      keys: KEYS,
      server: { command: "node", toolFlag: false, flag: true, name: "raw" },
    });

    expect(taken.map(({ entry, key, value }) => [entry.native, key, value])).toEqual([
      ["flag", "toolFlag", false],
      ["name", "name", "raw"],
    ]);
    expect(rest).toEqual({ command: "node" });
  });
});

describe("namespaceToolOnlyMcpKeys", () => {
  it("should move accepted native values to their canonical keys and keep the others", () => {
    expect(
      namespaceToolOnlyMcpKeys({ keys: KEYS, server: { command: "node", flag: true, name: 1 } }),
    ).toEqual({ command: "node", toolFlag: true, name: 1 });
  });
});
