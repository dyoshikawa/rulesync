import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import {
  createPluginNameCollisionTracker,
  mergePluginManifestResults,
  toKebabCasePluginName,
  toPluginManifestResult,
} from "./plugin-manifest-writer.js";

describe("plugin-manifest-writer", () => {
  it("normalizes a directory name to kebab case", () => {
    expect(toKebabCasePluginName("__My__Plugin_")).toBe("my-plugin");
  });

  it("warns once two manifests name the same plugin", () => {
    const logger = createMockLogger();
    const noteName = createPluginNameCollisionTracker({ logger, toolName: "Example" });

    noteName({ name: "tools", manifestPath: "a/plugin.json" });
    noteName({ name: "other", manifestPath: "b/plugin.json" });
    expect(logger.warn).not.toHaveBeenCalled();

    noteName({ name: "tools", manifestPath: "c/plugin.json" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("collide in Example"));
  });

  it("merges the results of several targets", () => {
    expect(
      mergePluginManifestResults([
        toPluginManifestResult(["plugin.json"]),
        toPluginManifestResult([]),
        toPluginManifestResult(["plugin.json"]),
      ]),
    ).toEqual({
      count: 2,
      paths: ["plugin.json", "plugin.json"],
      hasDiff: true,
      sourceLoadFailed: false,
    });
    expect(mergePluginManifestResults([toPluginManifestResult([])]).hasDiff).toBe(false);
  });

  it("counts a refused manifest as a difference", () => {
    expect(
      mergePluginManifestResults([
        toPluginManifestResult([]),
        toPluginManifestResult([], ["plugin.json"]),
      ]),
    ).toEqual({
      count: 0,
      paths: [],
      refusedPaths: ["plugin.json"],
      hasDiff: true,
      sourceLoadFailed: false,
    });
  });
});
