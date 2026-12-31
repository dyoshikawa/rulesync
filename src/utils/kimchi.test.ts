import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getKimchiAgentDir, getKimchiRelativeDirPath, getKimchiSharedFileKey } from "./kimchi.js";
import { resolveToolOutputRoot } from "./tool-output-root.js";

const GLOBAL_DIR = join(".config", "kimchi", "harness");

describe("Kimchi agent directory", () => {
  beforeEach(() => {
    vi.stubEnv("HOME_DIR", resolve("/home/user"));
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "");
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("should use ~/.config/kimchi/harness by default", () => {
    expect(getKimchiAgentDir()).toBeUndefined();
    expect(getKimchiRelativeDirPath({ global: true })).toBe(GLOBAL_DIR);
    expect(getKimchiRelativeDirPath({ global: true, relativeDirPath: "agents" })).toBe(
      join(GLOBAL_DIR, "agents"),
    );
    expect(getKimchiRelativeDirPath({ global: false, relativeDirPath: "agents" })).toBe(
      join(".kimchi", "agents"),
    );
  });

  it("should follow KIMCHI_CODING_AGENT_DIR in global scope only", () => {
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "~/kimchi-work");
    expect(getKimchiAgentDir()).toBe(resolve("/home/user/kimchi-work"));
    expect(getKimchiRelativeDirPath({ global: true })).toBe(".");
    expect(getKimchiRelativeDirPath({ global: true, relativeDirPath: "agents" })).toBe("agents");
    expect(getKimchiRelativeDirPath({ global: false })).toBe(".kimchi");

    const root = (global: boolean) =>
      resolveToolOutputRoot({
        outputRoot: "/root",
        toolTarget: "kimchi",
        feature: "rules",
        global,
      });
    expect(root(true)).toBe(resolve("/home/user/kimchi-work"));
    expect(root(false)).toBe("/root");
  });

  it("should not take a value a parent Kimchi derived for an override", () => {
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/elsewhere/.config/kimchi/harness");
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", "/elsewhere/.config/kimchi/harness");
    expect(getKimchiAgentDir()).toBeUndefined();
  });

  it("should treat the default directory spelled out as no override", () => {
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", resolve("/home/user/.config/kimchi/harness"));
    expect(getKimchiAgentDir()).toBeUndefined();
  });

  it("should refuse the home directory itself", () => {
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "~");
    expect(() => getKimchiAgentDir()).toThrow(/home directory/);
  });

  it("should key a relocated file by its default path", () => {
    vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/custom");
    expect(getKimchiSharedFileKey({ global: true, relativeFilePath: "mcp.json" })).toBe(
      ".config/kimchi/harness/mcp.json",
    );
  });
});
