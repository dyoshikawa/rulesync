import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { PiPermissions } from "./pi-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissionsFrom(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(config),
  });
}

describe("PiPermissions", () => {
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

  it("should write .pi/settings.json at project scope and .pi/agent/settings.json at global scope", () => {
    expect(PiPermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".pi",
      relativeFilePath: "settings.json",
    });
    expect(PiPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".pi", "agent"),
      relativeFilePath: "settings.json",
    });
  });

  it("should author defaultTools from the pi override", async () => {
    const permissions = await PiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        pi: { defaultTools: ["bash", "edit", "write"] },
      }),
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      defaultTools: ["bash", "edit", "write"],
    });
  });

  it("should emit an empty defaultTools array verbatim", async () => {
    const permissions = await PiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: {}, pi: { defaultTools: [] } }),
    });

    // Upstream reads `[]` as "no built-in tools, extension and SDK tools kept",
    // which is different from omitting the key.
    expect(JSON.parse(permissions.getFileContent()).defaultTools).toEqual([]);
  });

  it("should preserve unrelated hand-written settings keys", async () => {
    const dir = join(testDir, ".pi");
    await ensureDir(dir);
    await writeFileContent(
      join(dir, "settings.json"),
      JSON.stringify({ theme: "dark", defaultModel: "sonnet", defaultTools: ["read"] }),
    );

    const permissions = await PiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        pi: { defaultTools: ["bash"] },
      }),
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      theme: "dark",
      defaultModel: "sonnet",
      defaultTools: ["bash"],
    });
  });

  it("should leave defaultTools untouched when the config does not state it", async () => {
    const dir = join(testDir, ".pi");
    await ensureDir(dir);
    await writeFileContent(
      join(dir, "settings.json"),
      JSON.stringify({ theme: "dark", defaultTools: ["read"] }),
    );

    const permissions = await PiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: {} }),
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      theme: "dark",
      defaultTools: ["read"],
    });
  });

  it("should round-trip defaultTools back into the pi override", async () => {
    const dir = join(testDir, ".pi");
    await ensureDir(dir);
    await writeFileContent(
      join(dir, "settings.json"),
      JSON.stringify({ theme: "dark", defaultTools: ["bash", "read"] }),
    );

    const loaded = await PiPermissions.fromFile({ outputRoot: testDir });
    const json = loaded.toRulesyncPermissions().getJson() as { pi?: Record<string, unknown> };

    expect(json.pi).toEqual({ defaultTools: ["bash", "read"] });
  });

  it("should omit the override when the settings file has no defaultTools", async () => {
    const dir = join(testDir, ".pi");
    await ensureDir(dir);
    await writeFileContent(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));

    const loaded = await PiPermissions.fromFile({ outputRoot: testDir });
    const json = loaded.toRulesyncPermissions().getJson() as { pi?: Record<string, unknown> };

    expect(json.pi).toBeUndefined();
  });

  it("should write the global scope independently of the project one", async () => {
    const permissions = await PiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        pi: { defaultTools: ["bash"] },
      }),
      global: true,
    });

    // Pi layers the project array on the global one itself, so the two scopes
    // are never combined; each is written from the same authored list.
    expect(permissions.getRelativeDirPath()).toBe(join(".pi", "agent"));
    expect(JSON.parse(permissions.getFileContent())).toEqual({ defaultTools: ["bash"] });
  });

  describe("enforceDeny", () => {
    const permission = { read: { ".env": "deny" } };

    function auxiliaryFiles(
      config: Record<string, unknown>,
      global = false,
      logger = createMockLogger(),
    ) {
      return PiPermissions.getAuxiliaryFiles({
        outputRoot: testDir,
        config: rulesyncPermissionsFrom(config).getJson(),
        global,
        logger,
      });
    }

    it("should write the extension only under the opt-in", async () => {
      expect(await auxiliaryFiles({ permission })).toEqual([]);
      expect(await auxiliaryFiles({ permission, pi: { enforceDeny: false } })).toEqual([]);

      const config = { permission, pi: { enforceDeny: true } };
      expect((await auxiliaryFiles(config)).map((file) => file.getFilePath())).toEqual([
        join(testDir, ".pi", "extensions", "rulesync-permissions.ts"),
      ]);
      expect((await auxiliaryFiles(config, true)).map((file) => file.getFilePath())).toEqual([
        join(testDir, ".pi", "agent", "extensions", "rulesync-permissions.ts"),
      ]);
    });

    it("should keep a hand-written file of that name and warn", async () => {
      const config = { permission, pi: { enforceDeny: true } };
      const [file] = await auxiliaryFiles(config);
      const path = file?.getFilePath() ?? "";
      await ensureDir(dirname(path));
      await writeFileContent(path, "export default function () {}\n");
      const logger = createMockLogger();
      expect(await auxiliaryFiles(config, false, logger)).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("NOT enforced"));

      await writeFileContent(path, file?.getFileContent() ?? "");
      expect(await auxiliaryFiles(config)).toHaveLength(1);
    });

    it("should not write the opt-in to settings.json, and keep it on import", async () => {
      const permissions = await PiPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission, pi: { enforceDeny: true } }),
      });
      expect(JSON.parse(permissions.getFileContent())).toEqual({});
      expect(
        permissions.getOverrideValuesNotRead({ existingBlock: { enforceDeny: true } }),
      ).toEqual({ enforceDeny: true });
      expect(permissions.getOverrideValuesNotRead({ existingBlock: {} })).toEqual({});
    });

    it.each([false, true])(
      "should list only a generated extension for deletion (global: %s)",
      async (global) => {
        const list = () =>
          PiPermissions.getDeletableAuxiliaryFiles({ outputRoot: testDir, global });
        expect(await list()).toEqual([]);

        const [file] = await auxiliaryFiles({ permission, pi: { enforceDeny: true } }, global);
        const path = file?.getFilePath() ?? "";
        await ensureDir(dirname(path));
        await writeFileContent(path, "export default function () {}\n");
        expect(await list()).toEqual([]);

        await writeFileContent(path, file?.getFileContent() ?? "");
        expect((await list()).map((found) => found.getFilePath())).toEqual([path]);
      },
    );
  });
});
