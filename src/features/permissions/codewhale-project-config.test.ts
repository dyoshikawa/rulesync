import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { writeFileContent } from "../../utils/file.js";
import {
  createCodewhaleProjectConfigFile,
  deniesEveryShellCommand,
  readCodewhaleConfigForImport,
} from "./codewhale-project-config.js";

describe("codewhale project config overlay (.codewhale/config.toml)", () => {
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

  const configPath = (): string => join(testDir, ".codewhale", "config.toml");

  const create = (permission: PermissionsConfig["permission"], logger = createMockLogger()) =>
    createCodewhaleProjectConfigFile({ outputRoot: testDir, config: { permission }, logger });

  describe("deniesEveryShellCommand", () => {
    it.each([
      [{ bash: { "*": "deny" } }, true],
      [{ bash: { " ** ": "deny" } }, true],
      [{ "*": { "*": "deny" } }, true],
      [{ bash: { "*": "deny", "git status": "allow" } }, true],
      [{ bash: { "*": "ask" } }, false],
      [{ bash: { "rm *": "deny" } }, false],
      [{ read: { "*": "deny" } }, false],
      [{}, false],
    ] as const)("%j -> %s", (permission, expected) => {
      expect(deniesEveryShellCommand(permission)).toBe(expected);
    });
  });

  describe("createCodewhaleProjectConfigFile", () => {
    it("writes allow_shell = false when every shell command is denied", async () => {
      const file = await create({ bash: { "*": "deny" } });

      expect(file?.getRelativeDirPath()).toBe(".codewhale");
      expect(file?.getRelativeFilePath()).toBe("config.toml");
      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({ allow_shell: false });
    });

    it("keeps the other overlay keys and replaces allow_shell = true", async () => {
      await writeFileContent(
        configPath(),
        ['model = "deepseek-v4-pro"', "allow_shell = true", "", "[tui]", "theme = 1", ""].join(
          "\n",
        ),
      );

      const file = await create({ "*": { "*": "deny" } });

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        model: "deepseek-v4-pro",
        allow_shell: false,
        tui: { theme: 1 },
      });
    });

    it("leaves the file alone when shell is already disabled", async () => {
      await writeFileContent(configPath(), "# keep me\nallow_shell = false\n");

      expect(await create({ bash: { "*": "deny" } })).toBeNull();
    });

    it("writes nothing when shell is not denied as a whole", async () => {
      expect(await create({ bash: { "rm *": "deny", "*": "ask" } })).toBeNull();
    });

    it("never removes an existing allow_shell = false, and says so", async () => {
      await writeFileContent(configPath(), "allow_shell = false\n");
      const logger = createMockLogger();

      expect(await create({ bash: { "git *": "allow" } }, logger)).toBeNull();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('keeping "allow_shell = false"'),
      );
    });

    it("leaves an invalid file alone when nothing has to be written", async () => {
      await writeFileContent(configPath(), "allow_shell = \n");
      const logger = createMockLogger();

      expect(await create({ bash: { "rm *": "deny" } }, logger)).toBeNull();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining("not reading"));
    });

    it("refuses an existing file that is not valid TOML when it has to be written", async () => {
      await writeFileContent(configPath(), "allow_shell = \n");

      await expect(create({ bash: { "*": "deny" } })).rejects.toThrow(/Failed to parse/);
    });
  });

  describe("codewhale.approval_policy / codewhale.sandbox_mode", () => {
    const createWith = (
      codewhale: Record<string, unknown>,
      permission: PermissionsConfig["permission"] = {},
      logger = createMockLogger(),
    ) =>
      createCodewhaleProjectConfigFile({
        outputRoot: testDir,
        config: { permission, codewhale },
        logger,
      });

    it("writes both keys into the overlay and keeps the other keys", async () => {
      await writeFileContent(configPath(), 'model = "deepseek-v4-pro"\nmax_subagents = 2\n');

      const file = await createWith({ approval_policy: "never", sandbox_mode: "read-only" });

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        model: "deepseek-v4-pro",
        max_subagents: 2,
        approval_policy: "never",
        sandbox_mode: "read-only",
      });
    });

    it("writes them beside allow_shell = false", async () => {
      const file = await createWith({ sandbox_mode: "read-only" }, { bash: { "*": "deny" } });

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        allow_shell: false,
        sandbox_mode: "read-only",
      });
    });

    it("replaces a different existing value", async () => {
      await writeFileContent(configPath(), 'sandbox_mode = "workspace-write"\n');

      const file = await createWith({ sandbox_mode: "read-only" });

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({ sandbox_mode: "read-only" });
    });

    it("leaves the file alone when every key already holds its value", async () => {
      await writeFileContent(
        configPath(),
        '# keep me\napproval_policy = "never"\nallow_shell = false\n',
      );

      expect(await createWith({ approval_policy: "never" }, { bash: { "*": "deny" } })).toBeNull();
    });

    it("treats a value that differs only in case or spaces as already held", async () => {
      await writeFileContent(configPath(), 'approval_policy = " Never "\n');

      expect(await createWith({ approval_policy: "never" })).toBeNull();
    });

    it("leaves an existing key in place when the override is removed", async () => {
      await writeFileContent(configPath(), 'approval_policy = "never"\n');

      expect(await createWith({})).toBeNull();
    });

    it("skips a value Codewhale does not recognize, with a warning", async () => {
      const logger = createMockLogger();

      const file = await createWith(
        { approval_policy: "sometimes", sandbox_mode: "read-only" },
        {},
        logger,
      );

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({ sandbox_mode: "read-only" });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('skipping codewhale.approval_policy = "sometimes"'),
      );
    });

    it("accepts the aliases Codewhale accepts, written as authored", async () => {
      const file = await createWith({ approval_policy: " On-Request " });

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        approval_policy: " On-Request ",
      });
    });

    it("skips the aliases the config loader rejects, but writes suggest", async () => {
      const logger = createMockLogger();

      expect(await createWith({ approval_policy: "deny" }, {}, logger)).toBeNull();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('skipping codewhale.approval_policy = "deny"'),
      );

      const file = await createWith({ approval_policy: "suggest" });
      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({ approval_policy: "suggest" });
    });

    it("writes a posture key and still warns about a kept allow_shell = false", async () => {
      await writeFileContent(configPath(), "allow_shell = false\n");
      const logger = createMockLogger();

      const file = await createWith({ sandbox_mode: "read-only" }, {}, logger);

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        allow_shell: false,
        sandbox_mode: "read-only",
      });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('keeping "allow_shell = false"'),
      );
    });

    it("warns that external-sandbox rarely applies in the overlay", async () => {
      const logger = createMockLogger();

      const file = await createWith({ sandbox_mode: "external-sandbox" }, {}, logger);

      expect(smolToml.parse(file?.getFileContent() ?? "")).toEqual({
        sandbox_mode: "external-sandbox",
      });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('"external-sandbox" in the project overlay'),
      );
    });

    it("refuses an existing file that is not valid TOML when a key has to be written", async () => {
      await writeFileContent(configPath(), "model = \n");

      await expect(createWith({ sandbox_mode: "read-only" })).rejects.toThrow(/Failed to parse/);
    });
  });

  describe("readCodewhaleConfigForImport", () => {
    const read = (global = false, logger = createMockLogger()) =>
      readCodewhaleConfigForImport({ outputRoot: testDir, global, logger });

    it("reads shell as disabled only for allow_shell = false", async () => {
      expect((await read()).shellDisabled).toBe(false);

      await writeFileContent(configPath(), "allow_shell = true\n");
      expect((await read()).shellDisabled).toBe(false);

      await writeFileContent(configPath(), 'model = "x"\nallow_shell = false\n');
      expect((await read()).shellDisabled).toBe(true);
    });

    it("reads the posture keys in project scope, but not [auto_review]", async () => {
      await writeFileContent(
        configPath(),
        'approval_policy = "never"\nsandbox_mode = "read-only"\nmodel = "x"\n[auto_review]\nreviewer_model = "m"\n',
      );

      expect(await read()).toEqual({
        shellDisabled: false,
        overrides: { approval_policy: "never", sandbox_mode: "read-only" },
      });
    });

    it("reads the posture keys and [auto_review] in global scope, but not allow_shell", async () => {
      await writeFileContent(
        configPath(),
        'allow_shell = false\napproval_policy = "on-request"\n[auto_review]\nreviewer_model = "m"\n',
      );

      expect(await read(true)).toEqual({
        shellDisabled: false,
        overrides: { approval_policy: "on-request", auto_review: { reviewer_model: "m" } },
      });
    });

    it("ignores posture keys that are not strings", async () => {
      await writeFileContent(configPath(), "approval_policy = 1\nsandbox_mode = true\n");

      expect((await read()).overrides).toEqual({});
    });

    it("warns and reads nothing for a file that is not valid TOML", async () => {
      await writeFileContent(configPath(), "allow_shell = \n");
      const logger = createMockLogger();

      expect(await read(false, logger)).toEqual({ shellDisabled: false, overrides: {} });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining("not reading"));
    });
  });
});
