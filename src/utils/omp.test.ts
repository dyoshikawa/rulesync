import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { GAJAECODE_LAYOUT } from "../constants/gajaecode-paths.js";
import { OMP_LAYOUT } from "../constants/omp-paths.js";
import { PI_LAYOUT } from "../constants/pi-paths.js";
import {
  getOmpAgentDir,
  getOmpRelativeDirPath,
  getOmpRulesyncOutputRoot,
  getPiLayoutDir,
} from "./omp.js";

const ENV_KEYS = [
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "HOME_DIR",
] as const;

describe("oh-my-pi agent directory", () => {
  const original = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const home = resolve("/rulesync-home");

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.HOME_DIR = home;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = original[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe("getOmpAgentDir", () => {
    it("is unset when no override is present or every override is blank", () => {
      expect(getOmpAgentDir()).toBeUndefined();

      process.env.OMP_PROFILE = "";
      process.env.PI_PROFILE = "  ";
      process.env.PI_CODING_AGENT_DIR = "";
      process.env.PI_CONFIG_DIR = "";
      expect(getOmpAgentDir()).toBeUndefined();
    });

    it("is unset for the explicit default profile and for the default agent dir", () => {
      process.env.OMP_PROFILE = "default";
      expect(getOmpAgentDir()).toBeUndefined();

      delete process.env.OMP_PROFILE;
      process.env.PI_CODING_AGENT_DIR = join(home, ".omp", "agent");
      expect(getOmpAgentDir()).toBeUndefined();
    });

    it("uses the named profile's agent dir from OMP_PROFILE", () => {
      process.env.OMP_PROFILE = " work ";
      expect(getOmpAgentDir()).toBe(join(home, ".omp", "profiles", "work", "agent"));
    });

    it("falls back to PI_PROFILE only when OMP_PROFILE is undefined", () => {
      process.env.PI_PROFILE = "legacy";
      expect(getOmpAgentDir()).toBe(join(home, ".omp", "profiles", "legacy", "agent"));

      // An explicitly empty OMP_PROFILE selects the default profile.
      process.env.OMP_PROFILE = "";
      expect(getOmpAgentDir()).toBeUndefined();

      process.env.OMP_PROFILE = "work";
      expect(getOmpAgentDir()).toBe(join(home, ".omp", "profiles", "work", "agent"));
    });

    it("ignores PI_CODING_AGENT_DIR while a named profile is active", () => {
      process.env.OMP_PROFILE = "work";
      process.env.PI_CODING_AGENT_DIR = resolve("/custom-agent");
      expect(getOmpAgentDir()).toBe(join(home, ".omp", "profiles", "work", "agent"));
    });

    it("uses PI_CODING_AGENT_DIR in the default profile, resolved like path.resolve", () => {
      process.env.PI_CODING_AGENT_DIR = resolve("/custom-agent");
      expect(getOmpAgentDir()).toBe(resolve("/custom-agent"));

      process.env.PI_CODING_AGENT_DIR = "relative-agent";
      expect(getOmpAgentDir()).toBe(resolve("relative-agent"));
    });

    it("ignores a PI_CODING_AGENT_DIR that a parent derived from PI_PROFILE", () => {
      // OMP_PROFILE explicitly selects the default profile, so PI_PROFILE is
      // bypassed and its propagated agent dir is not an override.
      process.env.OMP_PROFILE = "";
      process.env.PI_PROFILE = "work";
      process.env.PI_CODING_AGENT_DIR = join(home, ".omp", "profiles", "work", "agent");
      expect(getOmpAgentDir()).toBeUndefined();
    });

    it("renames the config root with PI_CONFIG_DIR", () => {
      process.env.PI_CONFIG_DIR = ".omp-dev";
      expect(getOmpAgentDir()).toBe(join(home, ".omp-dev", "agent"));

      process.env.OMP_PROFILE = "work";
      expect(getOmpAgentDir()).toBe(join(home, ".omp-dev", "profiles", "work", "agent"));
    });

    it("rejects an agent directory that is the home directory itself", () => {
      process.env.PI_CODING_AGENT_DIR = home;
      expect(() => getOmpAgentDir()).toThrow("resolves to the home directory itself");
    });

    it("rejects a profile name oh-my-pi would refuse", () => {
      for (const name of ["Work", "..", "a.", "con", "-x", "a/b"]) {
        process.env.OMP_PROFILE = name;
        expect(() => getOmpAgentDir()).toThrow("Invalid OMP_PROFILE");
      }

      delete process.env.OMP_PROFILE;
      process.env.PI_PROFILE = "Bad Name";
      expect(() => getOmpAgentDir()).toThrow("Invalid PI_PROFILE");
    });
  });

  describe("getOmpRelativeDirPath", () => {
    it("keeps the path in project scope and without an override", () => {
      expect(
        getOmpRelativeDirPath({ global: true, relativeDirPath: join(".omp", "agent", "skills") }),
      ).toBe(join(".omp", "agent", "skills"));

      process.env.OMP_PROFILE = "work";
      expect(getOmpRelativeDirPath({ global: false, relativeDirPath: ".omp" })).toBe(".omp");
    });

    it("strips the .omp/agent prefix when the agent dir is relocated", () => {
      process.env.OMP_PROFILE = "work";
      expect(
        getOmpRelativeDirPath({ global: true, relativeDirPath: join(".omp", "agent", "skills") }),
      ).toBe("skills");
      expect(getOmpRelativeDirPath({ global: true, relativeDirPath: join(".omp", "agent") })).toBe(
        ".",
      );
    });

    it("rejects a path outside .omp/agent", () => {
      process.env.OMP_PROFILE = "work";
      expect(() =>
        getOmpRelativeDirPath({ global: true, relativeDirPath: join(".omp", "other") }),
      ).toThrow("oh-my-pi global path must be within");
      expect(() =>
        getOmpRelativeDirPath({
          global: true,
          relativeDirPath: join(".omp", "agent", "..", "..", "x"),
        }),
      ).toThrow("oh-my-pi global path must be within");
    });
  });

  describe("getPiLayoutDir", () => {
    it("relocates only the oh-my-pi layout", () => {
      process.env.OMP_PROFILE = "work";
      expect(getPiLayoutDir({ layout: OMP_LAYOUT, global: true })).toBe(".");
      expect(getPiLayoutDir({ layout: OMP_LAYOUT, global: false })).toBe(".omp");
      expect(getPiLayoutDir({ layout: PI_LAYOUT, global: true })).toBe(PI_LAYOUT.globalDir);
      expect(getPiLayoutDir({ layout: GAJAECODE_LAYOUT, global: true })).toBe(
        GAJAECODE_LAYOUT.globalDir,
      );
    });
  });

  describe("getOmpRulesyncOutputRoot", () => {
    it("sends imports to the rulesync home only when the agent dir is relocated", () => {
      expect(getOmpRulesyncOutputRoot({ nativeOutputRoot: "/native", global: true })).toBe(
        "/native",
      );

      process.env.OMP_PROFILE = "work";
      expect(getOmpRulesyncOutputRoot({ nativeOutputRoot: "/native", global: true })).toBe(home);
      expect(getOmpRulesyncOutputRoot({ nativeOutputRoot: "/native", global: false })).toBe(
        "/native",
      );
    });
  });
});
