import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_CONFIG_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "../utils/file.js";
import { executeDoctor } from "./doctor.js";

type Diagnostic = { severity: string; code: string };

describe("executeDoctor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("passes and reports an info finding when there is no config", async () => {
    const result = await executeDoctor();

    expect(result.success).toBe(true);
    expect(result.result?.passed).toBe(true);
    const diagnostics = result.result?.diagnostics as Diagnostic[];
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ severity: "info", code: "config/no-config-file" }),
    );
  });

  it("returns error findings as data instead of failing", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: ["not-a-tool"] }),
    );

    const result = await executeDoctor();

    expect(result.success).toBe(true);
    expect(result.result?.passed).toBe(false);
    expect(result.message).toContain("Doctor found problems");
    const diagnostics = result.result?.diagnostics as Diagnostic[];
    expect(diagnostics.some((diagnostic) => diagnostic.severity === "error")).toBe(true);
    expect(result.result?.summary).toEqual(expect.objectContaining({ errors: expect.any(Number) }));
  });

  it("fails warnings under strict", async () => {
    await writeFileContent(
      join(testDir, "custom.jsonc"),
      JSON.stringify({ targets: ["claudecode"], features: ["rules", "ignore"] }),
    );

    const lenient = await executeDoctor({ configPath: "custom.jsonc" });
    const strict = await executeDoctor({ configPath: "custom.jsonc", strict: true });

    expect(lenient.result?.passed).toBe(true);
    expect(lenient.result?.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "warning", code: "config/deprecated-feature" }),
    );
    expect(strict.success).toBe(true);
    expect(strict.result?.passed).toBe(false);
  });

  it("rejects a config path outside the project", async () => {
    const result = await executeDoctor({ configPath: "../rulesync.jsonc" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("configPath must stay inside the project directory");
  });

  describe("roots declared by a caller-chosen configuration file", () => {
    let outsideDir: string;
    let cleanupOutside: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir: outsideDir, cleanup: cleanupOutside } = await setupTestDirectory());
      await writeFileContent(
        join(outsideDir, ".rulesync", "subagents", "outside-agent.md"),
        ["---", "name: outside-agent", "skills: [outside-skill]", "---", "Body."].join("\n"),
      );
    });

    afterEach(async () => {
      await cleanupOutside();
    });

    it.each([
      ["inputRoots", "inputRoots", (root: string) => ({ inputRoots: [join(root, ".rulesync")] })],
      ["inputRoot", "inputRoot", (root: string) => ({ inputRoot: root })],
      [
        "a missing inputRoots entry",
        "inputRoots",
        (root: string) => ({ inputRoots: [join(root, "missing")] }),
      ],
    ])("refuses %s outside the project before reading it", async (_label, field, declare) => {
      await writeFileContent(
        join(testDir, "nested", "rulesync.jsonc"),
        JSON.stringify({
          targets: ["claudecode"],
          features: ["subagents"],
          ...declare(outsideDir),
        }),
      );

      const result = await executeDoctor({ configPath: join("nested", "rulesync.jsonc") });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        `${field} (as declared in the configuration file) must stay inside the project directory`,
      );
      expect(JSON.stringify(result)).not.toContain(outsideDir);
    });

    it("refuses inputRoots outside the project declared by the rulesync.local.jsonc beside it", async () => {
      await writeFileContent(
        join(testDir, "nested", "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], features: ["subagents"] }),
      );
      await writeFileContent(
        join(testDir, "nested", "rulesync.local.jsonc"),
        JSON.stringify({ inputRoots: [join(outsideDir, ".rulesync")] }),
      );

      const result = await executeDoctor({ configPath: join("nested", "rulesync.jsonc") });

      expect(result.success).toBe(false);
      expect(result.error).toContain("must stay inside the project directory");
      expect(JSON.stringify(result)).not.toContain(outsideDir);
    });

    it.skipIf(process.platform === "win32")(
      "refuses a rulesync.local.jsonc beside it that links outside the project",
      async () => {
        await writeFileContent(
          join(outsideDir, "local.jsonc"),
          JSON.stringify({ OUTSIDE_SECRET_KEY: true }),
        );
        await writeFileContent(
          join(testDir, "nested", "rulesync.jsonc"),
          JSON.stringify({ targets: ["claudecode"], features: ["rules"] }),
        );
        await symlink(
          join(outsideDir, "local.jsonc"),
          join(testDir, "nested", "rulesync.local.jsonc"),
        );

        const result = await executeDoctor({ configPath: join("nested", "rulesync.jsonc") });

        expect(result.success).toBe(false);
        expect(result.error).toContain("must stay inside the project directory");
        expect(JSON.stringify(result)).not.toContain("OUTSIDE_SECRET_KEY");
      },
    );

    it("refuses outputRoots outside the project", async () => {
      await writeFileContent(
        join(testDir, "nested", "rulesync.jsonc"),
        JSON.stringify({
          targets: ["claudecode"],
          features: ["subagents"],
          outputRoots: [outsideDir],
        }),
      );

      const result = await executeDoctor({ configPath: join("nested", "rulesync.jsonc") });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "outputRoots (as resolved from the configuration file) must stay inside the project directory",
      );
    });

    it("still diagnoses roots inside the project", async () => {
      await writeFileContent(
        join(testDir, "nested", "rulesync.jsonc"),
        JSON.stringify({
          targets: ["claudecode"],
          features: ["subagents"],
          inputRoots: [join("nested", ".rulesync")],
          outputRoots: ["nested"],
        }),
      );
      await writeFileContent(
        join(testDir, "nested", ".rulesync", "subagents", "agent.md"),
        ["---", "name: agent", "---", "Body."].join("\n"),
      );

      const result = await executeDoctor({ configPath: join("nested", "rulesync.jsonc") });

      expect(result.success).toBe(true);
      expect(result.result?.passed).toBe(true);
    });

    it("leaves the project's own configuration file to declare roots outside the project", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          targets: ["claudecode"],
          features: ["subagents"],
          inputRoots: [join(outsideDir, ".rulesync")],
        }),
      );

      const result = await executeDoctor();

      expect(result.success).toBe(true);
    });
  });
});
