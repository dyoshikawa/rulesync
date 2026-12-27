import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_PERMISSIONS_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { PermissionsConfigSchema } from "../../types/permissions.js";
import { permissionsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger, type Logger } from "../../utils/logger.js";
import { PermissionsProcessor } from "./permissions-processor.js";
import {
  PERMISSION_OVERRIDE_KEY_ALIASES,
  RulesyncPermissions,
  type RulesyncPermissionsFromFileParams,
  type RulesyncPermissionsParams,
} from "./rulesync-permissions.js";

const makeInstance = (json: Record<string, unknown>) =>
  new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(json),
  });

const imported = (params: { fileContent: string; sourcePath?: string; logger?: Logger }): string =>
  RulesyncPermissions.fromImportedFileContent({
    outputRoot: ".",
    ...params,
  }).getFileContent();

describe("RulesyncPermissions", () => {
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

  describe("constructor", () => {
    it("should create instance with valid permissions config", () => {
      const validContent = JSON.stringify({
        permission: {
          bash: { "*": "ask", "git *": "allow" },
        },
      });

      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: validContent,
      });

      expect(instance).toBeInstanceOf(RulesyncPermissions);
      expect(instance.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(instance.getRelativeFilePath()).toBe(RULESYNC_PERMISSIONS_FILE_NAME);
      expect(instance.getFileContent()).toBe(validContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validContent = JSON.stringify({
        permission: {},
      });

      const instance = new RulesyncPermissions({
        outputRoot: "/custom/path",
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: validContent,
      });

      expect(instance.getOutputRoot()).toBe("/custom/path");
      expect(instance.getFilePath()).toBe(
        `/custom/path/${RULESYNC_RELATIVE_DIR_PATH}/${RULESYNC_PERMISSIONS_FILE_NAME}`,
      );
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        permission: {
          bash: { "*": "ask", "git *": "allow", "rm *": "deny" },
          edit: { "*": "deny", "src/**": "allow" },
        },
      };
      const validContent = JSON.stringify(jsonData);

      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: validContent,
      });

      expect(instance.getJson()).toEqual(jsonData);
    });

    it("should validate content by default", () => {
      const validContent = JSON.stringify({
        permission: {},
      });

      expect(() => {
        const _instance = new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: validContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validContent = JSON.stringify({
        permission: {},
      });

      expect(() => {
        const _instance = new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: validContent,
          validate: false,
        });
      }).not.toThrow();
    });

    it("should throw error for invalid JSON content", () => {
      expect(() => {
        const _instance = new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: "{ invalid json }",
        });
      }).toThrow(SyntaxError);
    });

    it("should handle validation failure when validate is true", () => {
      class TestRulesyncPermissions extends RulesyncPermissions {
        validate(): ValidationResult {
          return {
            success: false,
            error: new Error("Validation failed"),
          };
        }
      }

      const validContent = JSON.stringify({
        permission: {},
      });

      expect(() => {
        const _instance = new TestRulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: validContent,
          validate: true,
        });
      }).toThrow("Validation failed");
    });

    it("should skip validation failure when validate is false", () => {
      class TestRulesyncPermissions extends RulesyncPermissions {
        validate(): ValidationResult {
          return {
            success: false,
            error: new Error("Validation failed"),
          };
        }
      }

      const validContent = JSON.stringify({
        permission: {},
      });

      expect(() => {
        const _instance = new TestRulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: validContent,
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("validate", () => {
    // A pattern named after a prototype member is removed by the parser before
    // the schema can see it, so it used to produce neither an error nor an
    // entry in any generated file. These pin the report that replaced that
    // silence.
    it("should reject a permission pattern named after a prototype member", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        // Written as raw text: a `__proto__` key in an object literal sets the
        // prototype instead of becoming a property, so it would never survive
        // JSON.stringify to reach the parser under test.
        fileContent: '{"permission": {"bash": {"__proto__": "deny", "git *": "allow"}}}',
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("permission.bash.__proto__");
      expect(result.error?.message).toContain(
        join(RULESYNC_RELATIVE_DIR_PATH, RULESYNC_PERMISSIONS_FILE_NAME),
      );
      expect(result.error?.message).toContain("rename them");
    });

    it("should list every dropped key rather than only the first", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: '{"permission": {"bash": {"__proto__": "deny", "constructor": "allow"}}}',
        validate: false,
      });

      const result = instance.validate();

      expect(result.error?.message).toContain("permission.bash.__proto__");
      expect(result.error?.message).toContain("permission.bash.constructor");
    });

    it("should throw from the constructor when validation is enabled", () => {
      expect(
        () =>
          new RulesyncPermissions({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
            fileContent: '{"permission": {"bash": {"__proto__": "deny"}}}',
            validate: true,
          }),
      ).toThrow("permission.bash.__proto__");
    });

    it.each([
      ["an empty pattern", ""],
      ["a whitespace-only pattern", "   "],
    ])("should reject %s", (_label, pattern) => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { [pattern]: "allow" } } }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(false);
    });

    it("should reject a blank pattern in a tool-scoped permission block", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {},
          claudecode: { permission: { bash: { "": "allow" } } },
        }),
        validate: false,
      });

      expect(instance.validate().success).toBe(false);
    });

    it.each([
      ["an empty category", ""],
      ["a whitespace-only category", "   "],
    ])("should reject %s in the shared block", (_label, category) => {
      // Every translator reads categories by name, so the rules under a blank
      // one reach no tool at all.
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { [category]: { "git *": "allow" } } }),
        validate: false,
      });

      expect(instance.validate().success).toBe(false);
    });

    it("should reject a blank category in a tool-scoped permission block", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {},
          claudecode: { permission: { "": { "git *": "allow" } } },
        }),
        validate: false,
      });

      expect(instance.validate().success).toBe(false);
    });

    it("should reject a blank category in an OpenCode tool-scoped block", () => {
      // OpenCode's tool-scoped categories accept a bare action string as well
      // as a rules map, so they carry their own record schema.
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {},
          opencode: { permission: { "  ": "deny" } },
        }),
        validate: false,
      });

      expect(instance.validate().success).toBe(false);
    });

    it("should reject a blank category in a Vibe tool-scoped block", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {},
          vibe: { permission: { "": { sensitive_patterns: ["rm *"] } } },
        }),
        validate: false,
      });

      expect(instance.validate().success).toBe(false);
    });

    it.each([["roo"], ["zoocode"]])(
      "should reject a blank key in the %s tool-scoped block",
      (toolKey) => {
        // These two targets are permissions-capable and their blocks are read
        // by the central merge, but they had no entry here, so `looseObject`
        // let anything through and a blank pattern reached the generated file
        // — wiping the deny list the tool's own config already had.
        const instance = new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: {},
            [toolKey]: { permission: { bash: { "   ": "deny" } } },
          }),
          validate: false,
        });

        expect(instance.validate().success).toBe(false);
      },
    );

    it("should return successful validation result for valid config", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: {} }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should pass validation when $schema field is present", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          $schema: RULESYNC_PERMISSIONS_SCHEMA_URL,
          permission: {
            bash: { "*": "ask" },
          },
        }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should pass validation with all permission action types", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: {
              "git *": "allow",
              "*": "ask",
              "rm -rf *": "deny",
            },
          },
        }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should fail validation for invalid permission action", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "*": "invalid_action" },
          },
        }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(false);
      expect(result.error).not.toBeNull();
    });

    it("should accept additional unknown top-level fields (looseObject)", () => {
      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {},
          unknownField: "should be accepted",
        }),
        validate: false,
      });

      const result = instance.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("getSettablePaths", () => {
    it("should return correct paths", () => {
      const paths = RulesyncPermissions.getSettablePaths();

      expect(paths.recommended.relativeDirPath).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(paths.recommended.relativeFilePath).toBe(RULESYNC_PERMISSIONS_FILE_NAME);
    });
  });

  describe("getJson", () => {
    it("should return parsed JSON object", () => {
      const jsonData = {
        permission: {
          bash: { "*": "ask", "git *": "allow" },
          edit: { "src/**": "allow" },
        },
      };

      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify(jsonData),
      });

      expect(instance.getJson()).toEqual(jsonData);
    });

    it("should return empty permission object", () => {
      const jsonData = { permission: {} };

      const instance = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify(jsonData),
      });

      expect(instance.getJson()).toEqual(jsonData);
    });
  });

  describe("forTarget", () => {
    it("should return the same instance when no tool-scoped permission exists", () => {
      const instance = makeInstance({ permission: { bash: { "*": "ask" } } });

      expect(instance.forTarget({ toolTarget: "claudecode" })).toBe(instance);
    });

    it("should merge the tool-scoped permission over the shared block per category", () => {
      const instance = makeInstance({
        permission: {
          bash: { "*": "ask", "git *": "allow" },
          edit: { "src/**": "allow" },
        },
        claudecode: {
          permission: { bash: { "git push *": "deny" } },
          permissions: { defaultMode: "acceptEdits" },
        },
      });

      const effective = instance.forTarget({ toolTarget: "claudecode" });
      const json = effective.getJson();

      // Tool-scoped category replaces the shared category wholesale.
      expect(json.permission).toEqual({
        bash: { "git push *": "deny" },
        edit: { "src/**": "allow" },
      });
      // The consumed `permission` key is stripped; other override keys stay.
      expect(json.claudecode).toEqual({ permissions: { defaultMode: "acceptEdits" } });
    });

    it("should not apply another tool's scoped permission", () => {
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        claudecode: { permission: { bash: { "*": "allow" } } },
      });

      const effective = instance.forTarget({ toolTarget: "cursor" });

      expect(effective).toBe(instance);
    });

    it("should drop the override block entirely when permission was its only key", () => {
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        zed: { permission: { bash: { "*": "allow" } } },
      });

      const json = instance.forTarget({ toolTarget: "zed" }).getJson();

      expect(json.permission).toEqual({ bash: { "*": "allow" } });
      expect(json.zed).toBeUndefined();
    });

    it("should alias kiro-cli and kiro-ide to the kiro override key", () => {
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        kiro: { permission: { bash: { "*": "deny" } } },
      });

      expect(instance.forTarget({ toolTarget: "kiro-cli" }).getJson().permission).toEqual({
        bash: { "*": "deny" },
      });
      expect(instance.forTarget({ toolTarget: "kiro-ide" }).getJson().permission).toEqual({
        bash: { "*": "deny" },
      });
      expect(instance.forTarget({ toolTarget: "kiro" }).getJson().permission).toEqual({
        bash: { "*": "deny" },
      });
    });

    it("should warn when a block is authored under an alias source name", () => {
      const logger = { warn: vi.fn() } as any;
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        "kiro-cli": { permission: { bash: { "*": "allow" } } },
      });

      const effective = instance.forTarget({ toolTarget: "kiro-cli", logger });

      // The block under the alias SOURCE name is ignored, but not silently.
      expect(effective.getJson().permission).toEqual({ bash: { "*": "ask" } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"kiro"'));
    });

    it("should read the rovodev block for rovo and warn about a rovo block", () => {
      const logger = createMockLogger();
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        rovodev: { permission: { bash: { "*": "deny" } } },
        rovo: { permission: { bash: { "*": "allow" } } },
      });

      const effective = instance.forTarget({ toolTarget: "rovo", logger });

      expect(effective.getJson().permission).toEqual({ bash: { "*": "deny" } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Author it under the "rovodev" key instead'),
      );
    });

    it("should alias hermesagent to the hermes override key", () => {
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        hermes: { permission: { webfetch: { "*": "deny" } } },
      });

      const json = instance.forTarget({ toolTarget: "hermesagent" }).getJson();

      expect(json.permission).toEqual({ bash: { "*": "ask" }, webfetch: { "*": "deny" } });
      expect(json.hermes).toBeUndefined();
    });

    it("should leave OpenCode/Kilo/Vibe native permission overrides untouched", () => {
      const instance = makeInstance({
        permission: { bash: { "*": "ask" } },
        opencode: { permission: { external_directory: "deny" } },
        kilo: { permission: { doom_loop: "ask" } },
        vibe: { permission: { bash: { sensitive_patterns: ["rm *"] } } },
      });

      expect(instance.forTarget({ toolTarget: "opencode" })).toBe(instance);
      expect(instance.forTarget({ toolTarget: "kilo" })).toBe(instance);
      expect(instance.forTarget({ toolTarget: "vibe" })).toBe(instance);
    });
  });

  describe("fromFile", () => {
    it("should load permissions.jsonc with comments", async () => {
      const jsoncPath = join(testDir, RULESYNC_RELATIVE_DIR_PATH, "permissions.jsonc");
      const jsoncContent = `{
        // canonical shared permission block
        "permission": {
          "bash": { "git *": "allow", },
        },
      }`;

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(jsoncPath, jsoncContent);

      const instance = await RulesyncPermissions.fromFile({ validate: true });

      expect(instance.getRelativeFilePath()).toBe("permissions.jsonc");
      expect(instance.getJson()).toEqual({ permission: { bash: { "git *": "allow" } } });
    });

    it("should prefer permissions.jsonc over permissions.json when both exist", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RELATIVE_DIR_PATH, RULESYNC_PERMISSIONS_FILE_NAME),
        JSON.stringify({ permission: { bash: { "*": "deny" } } }),
      );
      await writeFileContent(
        join(testDir, RULESYNC_RELATIVE_DIR_PATH, "permissions.jsonc"),
        JSON.stringify({ permission: { bash: { "*": "allow" } } }),
      );

      const instance = await RulesyncPermissions.fromFile({ validate: true });

      expect(instance.getRelativeFilePath()).toBe("permissions.jsonc");
      expect(instance.getJson()).toEqual({ permission: { bash: { "*": "allow" } } });
    });

    it("should create RulesyncPermissions from existing file", async () => {
      const permissionsPath = join(
        testDir,
        RULESYNC_RELATIVE_DIR_PATH,
        RULESYNC_PERMISSIONS_FILE_NAME,
      );
      const jsonData = {
        permission: {
          bash: { "*": "ask", "git *": "allow" },
        },
      };

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(permissionsPath, JSON.stringify(jsonData, null, 2));

      const instance = await RulesyncPermissions.fromFile({ validate: true });

      expect(instance).toBeInstanceOf(RulesyncPermissions);
      expect(instance.getJson()).toEqual(jsonData);
      expect(instance.getOutputRoot()).toBe(testDir);
      expect(instance.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(instance.getRelativeFilePath()).toBe(RULESYNC_PERMISSIONS_FILE_NAME);
    });

    it("should create RulesyncPermissions from file with validation disabled", async () => {
      const permissionsPath = join(
        testDir,
        RULESYNC_RELATIVE_DIR_PATH,
        RULESYNC_PERMISSIONS_FILE_NAME,
      );
      const jsonData = {
        permission: {
          edit: { "*": "deny" },
        },
      };

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(permissionsPath, JSON.stringify(jsonData));

      const instance = await RulesyncPermissions.fromFile({ validate: false });

      expect(instance).toBeInstanceOf(RulesyncPermissions);
      expect(instance.getJson()).toEqual(jsonData);
    });

    it("should use validation by default", async () => {
      const permissionsPath = join(
        testDir,
        RULESYNC_RELATIVE_DIR_PATH,
        RULESYNC_PERMISSIONS_FILE_NAME,
      );
      const jsonData = { permission: {} };

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(permissionsPath, JSON.stringify(jsonData));

      const instance = await RulesyncPermissions.fromFile({});

      expect(instance).toBeInstanceOf(RulesyncPermissions);
      expect(instance.getJson()).toEqual(jsonData);
    });

    it("should throw error if file does not exist", async () => {
      await expect(RulesyncPermissions.fromFile({ validate: true })).rejects.toThrow();
    });

    it("should throw error for invalid JSON in file", async () => {
      const permissionsPath = join(
        testDir,
        RULESYNC_RELATIVE_DIR_PATH,
        RULESYNC_PERMISSIONS_FILE_NAME,
      );

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(permissionsPath, "{ invalid json }");

      await expect(RulesyncPermissions.fromFile({ validate: true })).rejects.toThrow(SyntaxError);
    });

    it("should throw error for empty file", async () => {
      const permissionsPath = join(
        testDir,
        RULESYNC_RELATIVE_DIR_PATH,
        RULESYNC_PERMISSIONS_FILE_NAME,
      );

      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(permissionsPath, "");

      await expect(RulesyncPermissions.fromFile({ validate: true })).rejects.toThrow(SyntaxError);
    });
  });

  describe("type exports", () => {
    it("should export RulesyncPermissionsParams type", () => {
      const params: RulesyncPermissionsParams = {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: {} }),
      };

      expect(params).toBeDefined();
    });

    it("should export RulesyncPermissionsFromFileParams type", () => {
      const params: RulesyncPermissionsFromFileParams = {
        validate: true,
      };

      expect(params).toBeDefined();
    });
  });

  describe("RulesyncPermissions.fromImportedFileContent", () => {
    it("should drop a blank pattern so the imported file passes validation", () => {
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "": "allow", "git *": "allow" } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({ permission: { bash: { "git *": "allow" } } });
      expect(
        new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent,
          validate: false,
        }).validate().success,
      ).toBe(true);
    });

    it("should return the content unchanged when no pattern is blank", () => {
      const fileContent = JSON.stringify({ permission: { bash: { "git *": "allow" } } });

      expect(imported({ fileContent })).toBe(fileContent);
    });

    it("should return the content unchanged when there is no permission block", () => {
      const fileContent = JSON.stringify({ claudecode: { defaultMode: "plan" } });

      expect(imported({ fileContent })).toBe(fileContent);
    });

    it("should leave a category whose value is not a rules map alone", () => {
      const fileContent = JSON.stringify({ permission: { bash: "allow" } });

      expect(imported({ fileContent })).toBe(fileContent);
    });

    it("should warn with the count per category for every dropped pattern", () => {
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({
          permission: {
            bash: { "": "allow", "   ": "deny", "git *": "allow" },
            read: { "\t": "allow" },
          },
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0];
      expect(message).toContain('2 in "permission.bash"');
      expect(message).toContain('1 in "permission.read"');
    });

    it("should name the tool config the patterns came out of", () => {
      // One import run reads many tools and the block paths are the same for
      // all of them, so the source file is the first thing the user needs.
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({ permission: { bash: { "": "allow" } } }),
        sourcePath: ".claude/settings.json",
        logger,
      });

      expect(logger.warn.mock.calls[0]?.[0]).toContain('".claude/settings.json"');
    });

    it("should not warn when nothing was dropped", () => {
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should drop a blank pattern from a tool-scoped permission block", () => {
      // A tool-scoped block is a category-to-pattern-map like the shared one,
      // so the same blank pattern can land there.
      const logger = createMockLogger();

      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
          claudecode: { permission: { bash: { "": "deny", "git push *": "deny" } } },
        }),
        logger,
      });

      expect(JSON.parse(fileContent)).toEqual({
        permission: { bash: { "git *": "allow" } },
        claudecode: { permission: { bash: { "git push *": "deny" } } },
      });
      expect(logger.warn.mock.calls[0]?.[0]).toContain('1 in "claudecode.permission.bash"');
      expect(
        new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent,
          validate: false,
        }).validate().success,
      ).toBe(true);
    });

    it("should leave tool-native shapes in a tool-scoped block untouched", () => {
      // A bare action string has no pattern key to inspect and `sandbox` is not
      // a permission block at all.
      const fileContent = JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        opencode: { permission: { external_directory: "deny" } },
        kilo: { sandbox: { enabled: true } },
      });

      expect(imported({ fileContent })).toBe(fileContent);
    });

    it("should leave Vibe's tool-scoped block untouched and unreported", () => {
      // `vibe.permission.<category>` holds `{ sensitive_patterns: [...] }`
      // objects, so a key inside one is a field name, not a pattern. Walking it
      // would drop the field and report it as a removed permission pattern.
      const logger = createMockLogger();
      const fileContent = JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        vibe: { permission: { bash: { sensitive_patterns: ["rm *"], "  ": [] } } },
      });

      expect(imported({ fileContent, logger })).toBe(fileContent);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should drop a category the filter emptied", () => {
      // Writing back `{"bash": {}}` would put an empty category into the tool's
      // own config on the next generate.
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "": "allow" }, read: { "src/**": "allow" } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({ permission: { read: { "src/**": "allow" } } });
    });

    it("should drop a tool key whose whole permission block the filter emptied", () => {
      // Leaving `"claudecode": {"permission": {}}` behind reads as an empty
      // override to whoever opens the file next, and there is nothing else
      // under the key to keep it alive.
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "npm *": "allow" } },
          claudecode: { permission: { bash: { "  ": "deny" } } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({ permission: { bash: { "npm *": "allow" } } });
    });

    it("should keep a tool key that carries more than the emptied permission block", () => {
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "npm *": "allow" } },
          claudecode: { defaultMode: "plan", permission: { bash: { "  ": "deny" } } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({
        permission: { bash: { "npm *": "allow" } },
        claudecode: { defaultMode: "plan" },
      });
    });

    it("should drop a blank category so the imported file passes validation", () => {
      // OpenCode and Kilo copy a category they do not recognize into the
      // tool-scoped block verbatim, so a blank one in the user's own config
      // reaches here. Reproducing it would write a source file the next
      // generate refuses outright, taking every tool's permissions with it.
      const logger = createMockLogger();

      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
          opencode: { permission: { "  ": "deny", external_directory: "deny" } },
        }),
        logger,
      });

      expect(JSON.parse(fileContent)).toEqual({
        permission: { bash: { "git *": "allow" } },
        opencode: { permission: { external_directory: "deny" } },
      });
      expect(logger.warn.mock.calls[0]?.[0]).toContain("Dropped blank permission categories");
      expect(logger.warn.mock.calls[0]?.[0]).toContain('1 in "opencode.permission"');
      expect(
        new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent,
          validate: false,
        }).validate().success,
      ).toBe(true);
    });

    it("should escape control characters in a category name it reports", () => {
      // The block paths embed category names taken from the tool's own config.
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({
          permission: { "ba\nsh": { "  ": "deny", "git *": "allow" } },
        }),
        logger,
      });

      const warning = String(logger.warn.mock.calls[0]?.[0]);
      expect(warning).not.toContain("\nsh");
      expect(warning).toContain('1 in "permission.ba\\nsh"');
    });

    it("should drop a blank category from the shared block", () => {
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { "   ": { "git *": "allow" }, bash: { "npm *": "allow" } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({ permission: { bash: { "npm *": "allow" } } });
    });

    it("should drop a blank category from Vibe's block even though its patterns are left alone", () => {
      // The keys one level down are field names there, but the category names
      // above them are category names like any other.
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
          vibe: { permission: { "": { sensitive_patterns: [] }, bash: { "  ": [] } } },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({
        permission: { bash: { "git *": "allow" } },
        vibe: { permission: { bash: { "  ": [] } } },
      });
    });

    it("should report dropped patterns and dropped categories separately", () => {
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({
          permission: { "": { "git *": "allow" }, bash: { "  ": "deny", "npm *": "allow" } },
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn.mock.calls[0]?.[0]).toContain('1 in "permission.bash"');
      expect(logger.warn.mock.calls[1]?.[0]).toContain('1 in "permission"');
    });

    it("should keep a tool-scoped permission block that was already empty", () => {
      // Nothing here was dropped from it, so it is not this filter's to remove.
      const fileContent = imported({
        fileContent: JSON.stringify({
          permission: { bash: { "": "allow", "npm *": "allow" } },
          claudecode: { permission: {} },
        }),
      });

      expect(JSON.parse(fileContent)).toEqual({
        permission: { bash: { "npm *": "allow" } },
        claudecode: { permission: {} },
      });
    });

    it("should keep a category that was already empty", () => {
      // Nothing here was dropped from it, so it is not this filter's to remove.
      const fileContent = imported({
        fileContent: JSON.stringify({ permission: { bash: { "": "allow" }, read: {} } }),
      });

      expect(JSON.parse(fileContent)).toEqual({ permission: { read: {} } });
    });

    it("should label the shared block in the warning", () => {
      const logger = createMockLogger();

      imported({
        fileContent: JSON.stringify({ permission: { bash: { "": "allow" } } }),
        logger,
      });

      expect(logger.warn.mock.calls[0]?.[0]).toContain('1 in "permission.bash"');
    });

    it("should warn through the shared fallback logger when no logger is supplied", () => {
      // The import direction (`toRulesyncPermissions`) takes no logger
      // parameter, so this is the path every real caller uses today.
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      imported({
        fileContent: JSON.stringify({ permission: { bash: { "": "allow" } } }),
      });

      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});

describe("PermissionsConfigSchema tool keys", () => {
  it("should carry an entry for every permissions target's override key", () => {
    // The schema is a `looseObject`, so a target missing from it is not a type
    // error — its whole tool-scoped block simply goes unvalidated, and a blank
    // pattern underneath reaches the generated file. `roo` and `zoocode` were
    // missing exactly that way. This asserts the two lists cannot drift again.
    const expected = [
      ...new Set(
        permissionsProcessorToolTargetTuple.map(
          (toolTarget) => PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget,
        ),
      ),
    ].toSorted();
    const actual = Object.keys(PermissionsConfigSchema.entries)
      .filter((key) => key !== "permission")
      .toSorted();

    expect(actual).toEqual(expected);
  });
});

describe("RulesyncPermissions.mergeImportedJson", () => {
  it("replaces qoder's own block on a qoder import", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { qoder: { autoMode: { enabled: true }, outputStyle: "terse" } },
      imported: { qoder: { outputStyle: "verbose" } },
      toolTarget: "qoder",
    });

    expect(merged).toEqual({ qoder: { outputStyle: "verbose" } });
  });

  it("leaves the shared qoder block untouched on a qodercn import and warns about its keys", () => {
    const logger = createMockLogger();
    const existing = {
      permission: { read: { ".env": "deny" } },
      qoder: {
        autoMode: { enabled: false },
        security: { disableYoloMode: true },
        permission: { bash: { "rm *": "deny" } },
      },
    };
    const merged = RulesyncPermissions.mergeImportedJson({
      existing,
      imported: {
        permission: { bash: { "git *": "allow" } },
        qoder: { autoMode: { enabled: true }, security: { disableYoloMode: false } },
      },
      toolTarget: "qodercn",
      logger,
    });

    // `qoder.permission` scopes `bash`, so Qoder CN's value for it is written
    // to neither block.
    expect(merged).toEqual({
      permission: { read: { ".env": "deny" } },
      qoder: existing.qoder,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("did not import qoder.autoMode, qoder.security"),
    );
  });

  it("imports a category the shared qoder block scopes nowhere on a qodercn import and warns", () => {
    const logger = createMockLogger();
    const existing = {
      permission: { bash: { "rm *": "deny" } },
      qoder: { permission: { bash: { "rm *": "allow" } } },
    };
    const merged = RulesyncPermissions.mergeImportedJson({
      existing,
      imported: {
        permission: { bash: { "rm *": "allow", "git *": "allow" }, read: { ".env": "deny" } },
      },
      toolTarget: "qodercn",
      logger,
    });

    expect(merged).toEqual({
      permission: { bash: { "rm *": "deny" }, read: { ".env": "deny" } },
      qoder: existing.qoder,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("qoder.permission.bash"));
  });

  it("does not warn about a scoped category whose qodercn value is the qoder block's own", () => {
    const logger = createMockLogger();
    const existing = {
      permission: { bash: { "rm *": "deny" } },
      qoder: { permission: { bash: { "rm *": "allow" } } },
    };
    const merged = RulesyncPermissions.mergeImportedJson({
      existing,
      imported: { permission: { bash: { "rm *": "allow" } } },
      toolTarget: "qodercn",
      logger,
    });

    expect(merged).toEqual(existing);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not create the shared qoder block on a qodercn import", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {},
      imported: { qoder: { outputStyle: "terse" } },
      toolTarget: "qodercn",
    });

    expect(merged).toEqual({});
  });

  it("keeps the shared qoder block when a qodercn import produces none", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { qoder: { autoMode: { enabled: true } } },
      imported: { permission: { bash: { "git *": "allow" } } },
      toolTarget: "qodercn",
    });

    expect(merged.qoder).toEqual({ autoMode: { enabled: true } });
  });

  it("keeps the shared rovodev block on a rovo import", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { rovodev: { permission: { bash: { "rm *": "deny" } } } },
      imported: { permission: { bash: { "git *": "allow" }, read: { "*": "deny" } } },
      toolTarget: "rovo",
    });

    expect(merged).toEqual({
      permission: { read: { "*": "deny" } },
      rovodev: { permission: { bash: { "rm *": "deny" } } },
    });
  });

  it("replaces imported categories wholesale and keeps the others", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {
          bash: { "git *": "allow", "*": "ask" },
          read: { ".env": "deny" },
          webfetch: { "*": "ask" },
        },
      },
      imported: { permission: { bash: { "npm *": "allow" } } },
      toolTarget: "roo",
    });

    expect(merged).toEqual({
      permission: {
        bash: { "npm *": "allow" },
        read: { ".env": "deny" },
        webfetch: { "*": "ask" },
      },
    });
  });

  it("does not let an empty imported category replace an existing one", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { read: { ".env": "deny" } } },
      imported: { permission: { read: {}, toString: {} } },
      toolTarget: "claudecode",
    });

    expect(merged).toEqual({ permission: { read: { ".env": "deny" }, toString: {} } });
  });

  it("replaces the importing tool's own override block wholesale", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        $schema: "https://example.com/schema.json",
        claudecode: {
          permission: { edit: { "src/**": "allow" } },
          permissions: { additionalDirectories: ["../secrets"], defaultMode: "default" },
        },
        opencode: { permission: { external_directory: "deny" } },
      },
      imported: {
        permission: { bash: { "rm *": "deny" } },
        claudecode: { permissions: { defaultMode: "plan" } },
      },
      toolTarget: "claudecode",
    });

    expect(merged).toEqual({
      $schema: "https://example.com/schema.json",
      permission: { bash: { "rm *": "deny" } },
      claudecode: { permissions: { defaultMode: "plan" } },
      opencode: { permission: { external_directory: "deny" } },
    });
  });

  it("removes the importing tool's own override block when the import has none", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { read: { ".env": "deny" } },
        opencode: { permission: { external_directory: "deny" } },
      },
      imported: { permission: { bash: { "*": "ask" } } },
      toolTarget: "opencode",
    });

    expect(merged).toEqual({ permission: { read: { ".env": "deny" }, bash: { "*": "ask" } } });
  });

  it("resolves the importing tool's own block through the override key aliases", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {},
        kiro: { permission: { bash: { "*": "ask" } }, staleSetting: true },
      },
      imported: { permission: { bash: { "git *": "allow" } } },
      toolTarget: "kiro-cli",
    });

    // The aliased `kiro` block is the importing tool's own, so it is replaced:
    // `staleSetting` is gone, and `kiro.permission` scoped `bash` to Kiro, so
    // the imported `bash` goes back there.
    expect(merged).toEqual({
      permission: {},
      kiro: { permission: { bash: { "git *": "allow" } } },
    });
  });

  // Generate overlays a tool-scoped category on the shared one for that tool
  // only, so what the import reads back for it is the tool's own value. Put in
  // the shared block, a tool-only allow would replace the deny every other tool
  // gets.
  it("sends a category the importing tool's own block scopes back into that block", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {
          bash: { "git *": "allow", "rm *": "deny", "*": "ask" },
          read: { ".env": "deny" },
        },
        claudecode: {
          permission: { bash: { "git *": "allow", "rm *": "allow", "*": "ask" } },
          permissions: { defaultMode: "default" },
        },
      },
      imported: {
        permission: {
          bash: { "git *": "allow", "rm *": "allow", "*": "ask" },
          read: { ".env": "deny" },
          webfetch: { "*": "ask" },
        },
        claudecode: { permissions: { defaultMode: "plan" } },
      },
      toolTarget: "claudecode",
    });

    expect(merged).toEqual({
      permission: {
        bash: { "git *": "allow", "rm *": "deny", "*": "ask" },
        read: { ".env": "deny" },
        webfetch: { "*": "ask" },
      },
      claudecode: {
        permissions: { defaultMode: "plan" },
        permission: { bash: { "git *": "allow", "rm *": "allow", "*": "ask" } },
      },
    });
  });

  it("keeps a scoped category beside the tool-only categories OpenCode's import routes into its block", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { bash: { "rm *": "allow" }, external_directory: "deny" } },
      },
      imported: {
        permission: { bash: { "rm *": "allow" } },
        opencode: { permission: { doom_loop: "ask" } },
      },
      toolTarget: "opencode",
    });

    // `external_directory` is gone from OpenCode's config, so it goes here too.
    expect(merged).toEqual({
      permission: { bash: { "rm *": "deny" } },
      opencode: { permission: { doom_loop: "ask", bash: { "rm *": "allow" } } },
    });
  });

  it("sends Hermes's scoped categories back into the hermes block", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { bash: { "rm *": "deny" } },
        hermes: { permission: { bash: { "rm *": "allow" } }, approvals: { mode: "manual" } },
      },
      imported: {
        permission: { bash: { "rm *": "allow" } },
        hermes: { approvals: { mode: "smart" } },
      },
      toolTarget: "hermesagent",
    });

    expect(merged).toEqual({
      permission: { bash: { "rm *": "deny" } },
      hermes: { approvals: { mode: "smart" }, permission: { bash: { "rm *": "allow" } } },
    });
  });

  // Amp's import writes `amp.permission["*"]` to keep the restriction it
  // imports for the other tools from Amp; the shared `*` rules the user or
  // another tool's import put there must still reach Amp.
  it("keeps the shared restrictions of a category the import writes into the tool's block", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { "*": { "curl *": "deny", "*": "allow" }, bash: { "rm *": "deny" } },
      },
      imported: {
        permission: { "*": { "**/.env": "deny" } },
        amp: { permission: { "*": {} } },
      },
      toolTarget: "amp",
      baseline: { full: {}, shared: {} },
    });

    expect(merged).toEqual({
      permission: {
        "*": { "curl *": "deny", "*": "allow", "**/.env": "deny" },
        bash: { "rm *": "deny" },
      },
      amp: { permission: { "*": { "curl *": "deny" } } },
    });
  });

  // The block key is the tool's own value where the import does not write the
  // category to the shared block (OpenCode's `skill`) or where the document's
  // block already holds it: a shared restriction must not override it.
  it.each([
    {
      name: "a block key the document already holds",
      existing: {
        permission: { bash: { "rm *": "deny" }, skill: { "*": "ask", "internal-*": "deny" } },
        opencode: { permission: { skill: { "*": "allow" } } },
      },
      importedJson: {
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { skill: { "*": "allow" } } },
      },
    },
    {
      name: "a tool-only key the import writes to the block only",
      existing: { permission: { skill: { "*": "deny" } } },
      importedJson: { permission: {}, opencode: { permission: { skill: { "*": "allow" } } } },
    },
  ])("leaves $name as the tool has it", ({ existing, importedJson }) => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing,
      imported: importedJson,
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
      baseline: { full: {}, shared: {} },
    });

    expect((merged.opencode as { permission: unknown }).permission).toEqual(
      importedJson.opencode.permission,
    );
  });

  // The file of a tool that applies the last matching rule holds restrictions
  // generate restated into the block's keys, which are not the tool's own.
  it("keeps the document as it is when a last-match tool's file is what generate wrote", () => {
    const existing = {
      permission: { "github_*": { "*": "deny" } },
      kilo: { permission: { "*_search": "allow" }, sandbox: { enabled: true } },
    };
    const importedJson = {
      permission: {},
      kilo: {
        permission: { "github_*": { "*": "deny" }, "*_search": { "*": "deny" } },
        sandbox: { enabled: false },
      },
    };
    const merge = (fullBlock: unknown) =>
      RulesyncPermissions.mergeImportedJson({
        existing,
        imported: importedJson,
        toolTarget: "kilo",
        baseline: { full: {}, fullBlock, shared: {} },
        lastMatchKeyOrder: ["github_*", "*_search"],
      });

    expect(merge(importedJson.kilo.permission)).toEqual({
      ...existing,
      kilo: { permission: { "*_search": "allow" }, sandbox: { enabled: false } },
    });
    // The same rules in another order decide differently, so they are read.
    expect(merge({ "*_search": { "*": "deny" }, "github_*": { "*": "deny" } }).kilo).toEqual(
      importedJson.kilo,
    );
  });

  // MiMo Code's `agent` is read from `task` where the file has no `actor`, so
  // the same rules can come from a file that says something else.
  it("does not take a category read from another key of the file for the baseline's", () => {
    const existing = {
      permission: { read: { "*": "allow" } },
      mimocode: { permission: { task: "deny" } },
    };
    const importedPermission = { read: { "*": "allow" }, agent: { "*": "deny" } };
    const scopeOf = (agentKey: string) => (category: string) => ({
      overrideKey: category === "agent" ? agentKey : category,
      foldedKeys: [],
    });
    const merge = (fullKey: string) =>
      RulesyncPermissions.mergeImportedJson({
        existing,
        imported: { permission: importedPermission },
        toolTarget: "mimocode",
        categoryScope: scopeOf("actor"),
        baseline: {
          full: importedPermission,
          fullScope: scopeOf(fullKey),
          shared: { read: { "*": "allow" } },
        },
        lastMatchKeyOrder: ["read", "actor", "task"],
      });

    expect(merge("actor")).toEqual(existing);
    expect(merge("task").permission).toEqual(importedPermission);
  });

  it("adds no shared restriction the key names, the import carries or the tool removed", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {
          "*": { "curl *": "deny", "wget *": "ask", "rm *": "deny", "ssh *": "ask", "*": "allow" },
        },
      },
      imported: {
        permission: { "*": { "rm *": "deny", "*": "allow" } },
        amp: { permission: { "*": { "curl *": "allow", "wget *": "deny" } } },
      },
      toolTarget: "amp",
      baseline: { full: { "*": { "ssh *": "ask" } }, shared: { "*": { "ssh *": "ask" } } },
    });

    // `curl *` and `wget *` are Amp's own rules, `rm *` is the restriction
    // the import wrote for the other tools, and `ssh *` was in what Amp read
    // back after a generate and is gone from its files now.
    expect(merged.amp).toEqual({ permission: { "*": { "curl *": "allow", "wget *": "deny" } } });
  });

  // OpenCode reads a shared `external_directory` back as its own block key;
  // the import must not freeze that copy of the shared rule into the block.
  it.each([
    {
      name: "leaves out a block key that only reads back the shared rule",
      existingBlock: undefined,
      importedValue: { "*": "ask" },
      expected: undefined,
    },
    {
      name: "keeps a block key the tool changed",
      existingBlock: undefined,
      importedValue: { "*": "allow" },
      expected: { permission: { external_directory: { "*": "allow" } } },
    },
    {
      name: "keeps a block key the document holds",
      existingBlock: { permission: { external_directory: { "*": "ask" } } },
      importedValue: { "*": "ask" },
      expected: { permission: { external_directory: { "*": "ask" } } },
    },
  ])("$name", ({ existingBlock, importedValue, expected }) => {
    const shared = { bash: { "rm *": "deny" }, external_directory: { "*": "ask" } };
    const document = RulesyncPermissions.withoutReadBackBlockKeys({
      document: {
        permission: shared,
        opencode: { permission: { external_directory: importedValue } },
      },
      existing: {
        permission: shared,
        ...(existingBlock === undefined ? {} : { opencode: existingBlock }),
      },
      readBack: {
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { external_directory: { "*": "ask" } } },
      },
      toolTarget: "opencode",
    });

    expect(document.permission).toEqual(shared);
    expect(document.opencode).toEqual(expected);
  });

  // OpenCode restates a `*` restriction into `bash`; once the import loosens
  // `*`, a generate no longer does, so the `bash` rule the file still has
  // must stay.
  it("keeps a restriction the tool has that the merged document would no longer give it", () => {
    const logger = createMockLogger();
    const document = RulesyncPermissions.keepToolRestrictions({
      document: { permission: { "*": { "*": "allow" }, bash: { "*": "ask" } } },
      imported: {
        permission: {
          "*": { "*": "allow" },
          bash: { "*": "ask", "/home/u/.ssh/*": "deny" },
          read: { "*": "allow" },
        },
      },
      readBack: { permission: { "*": { "*": "allow" }, bash: { "*": "ask" } } },
      toolTarget: "opencodev1",
      logger,
    });

    expect(document.permission).toEqual({
      "*": { "*": "allow" },
      bash: { "*": "ask", "/home/u/.ssh/*": "deny" },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('bash "/home/u/.ssh/*"'));
  });

  it("keeps a Rovo CLI bash deny after the default loosens without changing the shared block", () => {
    const logger = createMockLogger();
    const rovodev = { permission: { read: { "*": "allow" } } };
    const document = RulesyncPermissions.keepToolRestrictions({
      document: { permission: { "*": { "*": "ask" }, bash: { "*": "allow" } }, rovodev },
      imported: {
        permission: { "*": { "*": "ask" }, bash: { "*": "deny" }, read: { "*": "deny" } },
      },
      readBack: {
        permission: { "*": { "*": "ask" }, bash: { "*": "ask" }, read: { "*": "allow" } },
      },
      toolTarget: "rovo",
      logger,
    });

    expect(document).toEqual({
      permission: { "*": { "*": "ask" }, bash: { "*": "deny" } },
      rovodev: { permission: { read: { "*": "allow" } } },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('kept bash "*"'));
  });

  it("keeps a Qoder CN deny the merged document loosens without changing the shared qoder block", () => {
    const qoder = { permission: { read: { "*": "allow" } } };
    const document = RulesyncPermissions.keepToolRestrictions({
      document: { permission: { "*": { "*": "ask" }, bash: { "*": "allow" } }, qoder },
      imported: {
        permission: { "*": { "*": "ask" }, bash: { "rm *": "deny" }, read: { ".env": "deny" } },
      },
      readBack: { permission: { "*": { "*": "ask" }, bash: { "*": "ask" } } },
      toolTarget: "qodercn",
      logger: createMockLogger(),
    });

    expect(document).toEqual({
      permission: { "*": { "*": "ask" }, bash: { "*": "allow", "rm *": "deny" } },
      qoder: { permission: { read: { "*": "allow" } } },
    });
  });

  it("puts a kept restriction into the block key of its category", () => {
    const document = RulesyncPermissions.keepToolRestrictions({
      document: {
        permission: { bash: { "*": "ask" } },
        opencode: { permission: { bash: { "git *": "allow" } } },
      },
      imported: { permission: { bash: { "git *": "allow", "rm *": "deny" } } },
      readBack: { permission: { bash: { "git *": "allow" } } },
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
    });

    expect(document).toEqual({
      permission: { bash: { "*": "ask" } },
      opencode: { permission: { bash: { "git *": "allow", "rm *": "deny" } } },
    });
  });

  // Amp's own block key leaves out the restriction its entry enforces, and
  // Amp's generated plugin reads back as nothing.
  it("leaves a block key the import wrote itself alone", () => {
    const document = {
      permission: { "*": { "*": "ask", "**/.ssh/**": "deny" } },
      amp: { permission: { "*": { "*": "allow" } } },
    };
    expect(
      RulesyncPermissions.keepToolRestrictions({
        document,
        imported: {
          permission: { "*": { "*": "ask", "**/.ssh/**": "deny" } },
          amp: { permission: { "*": { "*": "allow" } } },
        },
        readBack: { permission: {} },
        toolTarget: "amp",
      }),
    ).toBe(document);
  });

  it("leaves the document alone when a generate of it gives every restriction back", () => {
    const document = {
      permission: { "*": { "*": "allow", ".env": "deny" }, bash: { "*": "ask" } },
    };
    expect(
      RulesyncPermissions.keepToolRestrictions({
        document,
        imported: {
          permission: {
            "*": { "*": "allow", ".env": "deny" },
            bash: { "*": "ask", ".env": "deny" },
          },
        },
        readBack: {
          permission: {
            "*": { "*": "allow", ".env": "deny" },
            bash: { "*": "ask", ".env": "deny" },
          },
        },
        toolTarget: "opencode",
      }),
    ).toBe(document);
  });

  // The `external_directory` ask Amp's import adds for an all-tools allow
  // only restricts: a stricter rule the document has on that pattern stays,
  // and so do the category's other patterns.
  it.each([
    { name: "a deny", existing: { "*": "deny" } },
    { name: "a deny beside an allow", existing: { "*": "deny", "/tmp/*": "allow" } },
    { name: "a bare deny", existing: "deny" },
  ])("keeps $name the document has where the import adds an ask", ({ existing: rules }) => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { external_directory: rules, bash: { "*": "ask" } } },
      imported: {
        permission: {
          Grep: { "**/.ssh/**": "deny" },
          grep: { "**/.ssh/**": "deny" },
          "*": { "*": "allow" },
          external_directory: { "*": "ask" },
        },
      },
      toolTarget: "amp",
      baseline: { full: {}, shared: {} },
      addedRestrictions: {
        Grep: { "**/.ssh/**": "deny" },
        grep: { "**/.ssh/**": "deny" },
        external_directory: { "*": "ask" },
      },
      logger,
    });

    expect((merged.permission as Record<string, unknown>).external_directory).toEqual(rules);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("external_directory"));
  });

  // Amp's settings never hold the shared restrictions an import copied into
  // `amp.permission`; a repeated import must keep them, and add a shared
  // restriction added since.
  it("keeps the shared restrictions in Amp's own block key on a repeated import", () => {
    const ampImport = {
      permission: { "*": { "*": "ask", "**/.ssh/**": "deny" } },
      amp: { permission: { "*": { "*": "allow" } } },
    };
    // The `*` ask caps Amp's own allow and the `.ssh` deny is its reject.
    const addedRestrictions = { "*": { "*": "ask" as const, "**/.ssh/**": "deny" as const } };
    const first = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { "*": { "curl *": "deny" }, bash: { "*": "ask" } } },
      imported: ampImport,
      toolTarget: "amp",
      baseline: { full: {}, shared: {} },
      addedRestrictions,
    });
    expect(first.amp).toEqual({ permission: { "*": { "*": "allow", "curl *": "deny" } } });

    const firstPermission = first.permission as Record<string, Record<string, unknown>>;
    const withWget = {
      ...first,
      permission: { ...firstPermission, "*": { ...firstPermission["*"], "wget *": "deny" } },
    };
    const second = RulesyncPermissions.mergeImportedJson({
      existing: withWget,
      imported: ampImport,
      toolTarget: "amp",
      baseline: { full: {}, shared: {} },
      addedRestrictions,
    });

    expect(second.amp).toEqual({
      permission: { "*": { "*": "allow", "curl *": "deny", "wget *": "deny" } },
    });
  });

  it("finds the block key of a shared category through the tool's key names", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { agent: { "*": "allow", "reviewer-*": "deny" } } },
      imported: {
        permission: { agent: { "*": "allow" } },
        opencode: { permission: { task: { "*": "ask" } } },
      },
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
      baseline: { full: {}, shared: {} },
    });

    expect(merged.opencode).toEqual({
      permission: { task: { "*": "ask", "reviewer-*": "deny" } },
    });
  });

  it("does not route categories through Vibe's sensitive_patterns block", () => {
    const vibe = { permission: { bash: { sensitive_patterns: ["rm"] } } };
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { bash: { "rm *": "deny" } }, vibe },
      imported: { permission: { bash: { "git *": "allow" } }, vibe },
      toolTarget: "vibe",
    });

    expect(merged).toEqual({ permission: { bash: { "git *": "allow" } }, vibe });
  });

  // OpenCode's block names categories by OpenCode's own keys: `task` is what
  // the shared `agent` is written as, and `github_delete_repo` what
  // `mcp__github__delete_repo` is. The import reads them back under the
  // canonical names, which must still find the block.
  it("sends OpenCode's agent and MCP categories back under the block's task and MCP keys", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {
          agent: { "*": "deny" },
          mcp__github__delete_repo: { "*": "deny" },
        },
        opencode: { permission: { task: "allow", github_delete_repo: "allow" } },
      },
      imported: {
        permission: {
          agent: { "*": "allow" },
          mcp__github__delete_repo: { "*": "allow" },
        },
      },
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
      logger,
    });

    expect(merged).toEqual({
      permission: {
        agent: { "*": "deny" },
        mcp__github__delete_repo: { "*": "deny" },
      },
      // Written back as the bare actions the block held.
      opencode: { permission: { task: "allow", github_delete_repo: "allow" } },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // OpenCode V2 reads `subagent` as the same action as the `task` key the
  // shared `agent` is written as, so the import mixes the two.
  it("splits an OpenCode V2 category between the shared block and a block key it folds", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { agent: { explore: "deny" } },
        opencode: { permission: { subagent: { "*": "allow" } } },
      },
      imported: { permission: { agent: { explore: "deny", "*": "allow" } } },
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
    });

    expect(merged).toEqual({
      permission: { agent: { explore: "deny" } },
      opencode: { permission: { subagent: { "*": "allow" } } },
    });
  });

  // Claude Code writes a `write` path rule as `Edit(...)`, which comes back as
  // `edit` beside the shared `edit` rules.
  it("returns a Claude Code write path rule read back as edit to claudecode.permission.write", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { edit: { "**/.env": "deny", "*": "ask" } },
        claudecode: { permission: { write: { "docs/**": "allow" } } },
      },
      imported: { permission: { edit: { "**/.env": "deny", "*": "ask", "docs/**": "allow" } } },
      toolTarget: "claudecode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("claudecode"),
      logger,
    });

    expect(merged).toEqual({
      permission: { edit: { "**/.env": "deny", "*": "ask" } },
      claudecode: { permission: { write: { "docs/**": "allow" } } },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // A bare action in the block applies to every pattern: it owns `*` of the
  // category it folds into, and is written back as the bare action.
  it.each([
    {
      key: "shell",
      category: "bash",
      shared: { "rm *": "deny" },
    },
    {
      key: "write",
      category: "edit",
      shared: { "**/.env": "deny" },
    },
    {
      key: "subagent",
      category: "agent",
      shared: { explore: "deny" },
    },
  ])(
    "returns an OpenCode $key bare action read back as $category to the block",
    ({ key, category, shared }) => {
      const logger = createMockLogger();
      const merged = RulesyncPermissions.mergeImportedJson({
        existing: {
          permission: { [category]: shared },
          opencode: { permission: { [key]: "allow" } },
        },
        imported: { permission: { [category]: { ...shared, "*": "allow" } } },
        toolTarget: "opencode",
        categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
        logger,
      });

      expect(merged).toEqual({
        permission: { [category]: shared },
        opencode: { permission: { [key]: "allow" } },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  // The pattern is the block's and the shared category's alike: the imported
  // action is the block's (the tool's file has the block's value), and the
  // shared category keeps its own.
  it.each([
    {
      name: "a looser block rule",
      sharedRules: { "*": "ask" },
      blockRules: { "*": "allow" },
    },
    {
      name: "a stricter block rule",
      sharedRules: { "docs/**": "allow" },
      blockRules: { "docs/**": "deny" },
    },
  ])(
    "keeps the shared action of a pattern a Claude Code write rule also carries ($name)",
    ({ sharedRules, blockRules }) => {
      const logger = createMockLogger();
      const existing = {
        permission: { edit: sharedRules },
        claudecode: { permission: { write: blockRules } },
      };
      const merged = RulesyncPermissions.mergeImportedJson({
        existing,
        imported: { permission: { edit: blockRules } },
        toolTarget: "claudecode",
        categoryScope: PermissionsProcessor.getImportedCategoryScope("claudecode"),
        logger,
      });

      expect(merged).toEqual(existing);
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  // Cursor writes the block's `edit` as its `Write` rules, which come back as
  // `write`: no mapping sends them to the block, and the shared block has no
  // `write`, so an absent category counts as the default, not as `allow`.
  it("keeps a Cursor edit block's rules out of an absent shared write category", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { read: { "*": "allow" } },
        cursor: { permission: { edit: { "src/**": "allow" } } },
      },
      imported: { permission: { read: { "*": "allow" }, write: { "src/**": "allow" } } },
      toolTarget: "cursor",
      logger,
    });

    expect(merged).toEqual({
      permission: { read: { "*": "allow" } },
      cursor: { permission: { write: { "src/**": "allow" } } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('went to "cursor.permission.write" instead'),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"src/**": no rule -> allow'));
  });

  // Rovo Dev writes the block's `edit` into a list it reads back as `read`,
  // which would drop the shared `.env` deny every tool reads.
  it("keeps the shared read deny a Rovo Dev edit block would drop", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { read: { "**/.env": "deny" } },
        rovodev: { permission: { edit: { "*": "allow" } } },
      },
      imported: { permission: { read: { "*": "allow" } } },
      toolTarget: "rovodev",
      logger,
    });

    expect(merged).toEqual({
      permission: { read: { "**/.env": "deny" } },
      rovodev: { permission: { read: { "*": "allow" } } },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"**/.env": deny -> no rule'));
  });

  // Antigravity writes an `mcp__server__tool` block key as an `mcp(...)` entry,
  // which comes back as the `mcp` category the shared block does not have.
  it("keeps an Antigravity MCP block rule out of a new shared mcp category", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { bash: { "rm *": "deny" } },
        "antigravity-cli": { permission: { mcp__github__delete_repo: { "*": "allow" } } },
      },
      imported: {
        permission: { bash: { "rm *": "deny" }, mcp: { "github/delete_repo": "allow" } },
      },
      toolTarget: "antigravity-cli",
      logger,
    });

    expect(merged).toEqual({
      permission: { bash: { "rm *": "deny" } },
      "antigravity-cli": { permission: { mcp: { "github/delete_repo": "allow" } } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"antigravity-cli.permission.mcp"'),
    );
  });

  // Without a block there is nothing the looser value could be the tool's own
  // rule for: a new allow is the shared rule the user added in the tool.
  it("lifts a new allow into the shared block for a tool without a block", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { read: { "**/.env": "deny" } } },
      imported: { permission: { read: { "**/.env": "deny" }, write: { "src/**": "allow" } } },
      toolTarget: "cursor",
      logger,
    });

    expect(merged).toEqual({
      permission: { read: { "**/.env": "deny" }, write: { "src/**": "allow" } },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // A stricter import is not the tool's own value: the shared rule follows it.
  it("lets a tightening import replace the shared category while the tool has a block", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { bash: { "*": "ask" } },
        cursor: { permission: { read: { "*": "allow" } } },
      },
      imported: { permission: { bash: { "*": "ask", "rm *": "deny" }, read: { "*": "allow" } } },
      toolTarget: "cursor",
    });

    expect(merged).toEqual({
      permission: { bash: { "*": "ask", "rm *": "deny" } },
      cursor: { permission: { read: { "*": "allow" } } },
    });
  });

  // A tool whose files can no longer show some block keys (Amp's generate
  // removes the legacy list) keeps their existing values.
  it("keeps the block keys the tool's files gave no reading of", () => {
    const amp = {
      permissions: [{ tool: "Read", action: "reject", matches: { path: "*/.env" } }],
      permission: { Read: { "*": "allow" } },
    };
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { Read: { "*": "allow", "**/.env": "deny" } }, amp },
      imported: { permission: {} },
      toolTarget: "amp",
      keptBlock: ({ existingBlock }) => existingBlock,
    });

    expect(merged).toEqual({ permission: { Read: { "*": "allow", "**/.env": "deny" } }, amp });
  });

  // `baseline` is what the import reads back from a generate: `full` of the
  // document as it is, `shared` of the shared block alone.
  describe("with the read-back baseline", () => {
    it("keeps the document as it is when the import reads back what generate wrote", () => {
      const logger = createMockLogger();
      const existing = {
        permission: { edit: { "*": "ask" }, write: { ".env": "deny" } },
        claudecode: { permission: { webfetch: { "*": "deny" } } },
      };
      // Claude Code writes the `write` path rule as `Edit(.env)`.
      const readBack = { edit: { "*": "ask", ".env": "deny" }, webfetch: { "*": "deny" } };
      const merged = RulesyncPermissions.mergeImportedJson({
        existing,
        imported: { permission: readBack },
        toolTarget: "claudecode",
        categoryScope: PermissionsProcessor.getImportedCategoryScope("claudecode"),
        baseline: { full: readBack, shared: { edit: { "*": "ask", ".env": "deny" } } },
        logger,
      });

      expect(merged).toEqual(existing);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // Cursor cannot write `*: ask`: what it lost is no change of the user's.
    it("keeps a shared category the tool's format could not carry", () => {
      const logger = createMockLogger();
      const merged = RulesyncPermissions.mergeImportedJson({
        existing: {
          permission: { bash: { "*": "ask", "rm *": "deny" } },
          cursor: { permission: { webfetch: { "*": "deny" } } },
        },
        imported: {
          permission: {
            bash: { "rm *": "deny" },
            read: { "**/.env": "deny" },
            webfetch: { "*": "deny" },
          },
        },
        toolTarget: "cursor",
        baseline: {
          full: { bash: { "rm *": "deny" }, webfetch: { "*": "deny" } },
          shared: { bash: { "rm *": "deny" } },
        },
        logger,
      });

      expect(merged).toEqual({
        permission: { bash: { "*": "ask", "rm *": "deny" }, read: { "**/.env": "deny" } },
        cursor: { permission: { webfetch: { "*": "deny" } } },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // Only the user's changes count: the stricter one reaches the shared
    // block, and the looser one keeps the tool's value in its block.
    it("splits a tool's changes between the shared block and its own block", () => {
      const logger = createMockLogger();
      const merged = RulesyncPermissions.mergeImportedJson({
        existing: {
          permission: { bash: { "*": "ask", "rm *": "deny" } },
          cursor: { permission: { webfetch: { "*": "deny" } } },
        },
        imported: {
          permission: {
            bash: { "rm *": "deny", "git *": "allow", "curl *": "deny" },
            webfetch: { "*": "deny" },
          },
        },
        toolTarget: "cursor",
        baseline: {
          full: { bash: { "rm *": "deny" }, webfetch: { "*": "deny" } },
          shared: { bash: { "rm *": "deny" } },
        },
        logger,
      });

      expect(merged).toEqual({
        permission: { bash: { "*": "ask", "rm *": "deny", "curl *": "deny" } },
        cursor: {
          permission: {
            webfetch: { "*": "deny" },
            bash: { "git *": "allow", "*": "ask", "rm *": "deny", "curl *": "deny" },
          },
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('went to "cursor.permission.bash" instead'),
      );
    });

    it("says nothing about a merge that fails", () => {
      const logger = createMockLogger();

      expect(() =>
        RulesyncPermissions.mergeImportedJson({
          existing: { permission: { bash: { "rm *": "deny" } }, copilotcli: { sandbox: {} } },
          imported: { permission: { bash: { "*": "allow" } } },
          toolTarget: "copilotcli",
          keptBlock: () => {
            throw new Error("Cannot merge");
          },
          logger,
        }),
      ).toThrow("Cannot merge");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // OpenCode's import writes its tool-only `skill` key into the block; that
    // is no block the user shaped the tool with, so a new native allow is
    // shared, and reported, since every tool gets it.
    it("shares a looser change beside a block key the import created itself", () => {
      const logger = createMockLogger();
      const opencode = { permission: { skill: { "*": "allow" } } };
      const merged = RulesyncPermissions.mergeImportedJson({
        existing: { permission: { bash: { "rm *": "deny" } }, opencode },
        imported: { permission: { bash: { "rm *": "deny", "git *": "allow" } }, opencode },
        toolTarget: "opencode",
        categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
        baseline: { full: { bash: { "rm *": "deny" } }, shared: { bash: { "rm *": "deny" } } },
        logger,
      });

      expect(merged).toEqual({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
        opencode,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('loosened the shared "permission.bash"'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"git *": no rule -> allow'),
      );
    });
  });

  it("adds no empty shared category when every folded rule was the block's", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { claudecode: { permission: { write: { "docs/**": "allow" } } } },
      imported: { permission: { edit: { "docs/**": "allow" } } },
      toolTarget: "claudecode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("claudecode"),
    });

    expect(merged).toEqual({
      permission: {},
      claudecode: { permission: { write: { "docs/**": "allow" } } },
    });
  });

  it("returns a Kiro edit rule read back as write to kiro.permission.edit", () => {
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { write: { "**/.env": "deny" } },
        kiro: { permission: { edit: { "docs/**": "allow" } } },
      },
      imported: { permission: { write: { "**/.env": "deny", "docs/**": "allow" } } },
      toolTarget: "kiro-cli",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("kiro-cli"),
    });

    expect(merged).toEqual({
      permission: { write: { "**/.env": "deny" } },
      kiro: { permission: { edit: { "docs/**": "allow" } } },
    });
  });

  // A tool whose folds the mapping does not know: the scoped `write` came back
  // under some other name, so a looser shared category may be its rules.
  it("keeps a shared category an import would loosen while the tool has a block", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: { edit: { "*": "ask" } },
        copilot: { permission: { write: { "docs/**": "allow" } } },
      },
      imported: { permission: { edit: { "*": "ask", "docs/**": "allow" } } },
      toolTarget: "copilot",
      logger,
    });

    expect(merged).toEqual({
      permission: { edit: { "*": "ask" } },
      copilot: { permission: { edit: { "*": "ask", "docs/**": "allow" } } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('kept the shared "permission.edit" rules'),
    );
  });

  it("warns when an import loosens a shared deny every tool reads", () => {
    const logger = createMockLogger();
    const merged = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { bash: { "rm *": "deny", "*": "ask" } } },
      imported: { permission: { bash: { "*": "ask", "git *": "allow" } } },
      toolTarget: "codexcli",
      logger,
    });

    expect(merged).toEqual({ permission: { bash: { "*": "ask", "git *": "allow" } } });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('loosened the shared "permission.bash"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"rm *": deny -> no rule'));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"git *": allow inside "*": ask'),
    );
  });

  it("does not warn when an import keeps every shared restriction", () => {
    const logger = createMockLogger();
    RulesyncPermissions.mergeImportedJson({
      existing: { permission: { bash: { "rm *": "deny", "git *": "allow" } } },
      imported: { permission: { bash: { "rm*": "deny", "git *": "allow", "npm *": "allow" } } },
      toolTarget: "codexcli",
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  // Amp's import writes its own rules for a category into `amp.permission`
  // when the shared rule it imports for the other tools is wider. On the next
  // import that block key exists, but the shared value still goes to the
  // shared block: the import already said which value is the tool's own.
  it("keeps the shared value beside a category the import put in the tool's own block", () => {
    const firstImport = {
      permission: { edit_file: { "*": "allow", "**/.env": "deny" } },
      amp: { permission: { edit_file: { "*": "allow" } } },
    };
    const once = RulesyncPermissions.mergeImportedJson({
      existing: {},
      imported: firstImport,
      toolTarget: "amp",
    });
    const changed = {
      ...firstImport,
      permission: { edit_file: { "*": "allow", "**/.env": "deny", "**/*.pem": "deny" } },
    };
    const twice = RulesyncPermissions.mergeImportedJson({
      existing: once,
      imported: changed,
      toolTarget: "amp",
    });

    expect(once).toEqual(firstImport);
    expect(twice).toEqual(changed);
  });

  it("is idempotent when the same document is imported twice", () => {
    const importedDocument = {
      permission: { bash: { "git *": "allow" } },
      claudecode: { permissions: { defaultMode: "plan" } },
    };
    const once = RulesyncPermissions.mergeImportedJson({
      existing: { permission: { read: { ".env": "deny" } } },
      imported: importedDocument,
      toolTarget: "claudecode",
    });
    const twice = RulesyncPermissions.mergeImportedJson({
      existing: once,
      imported: importedDocument,
      toolTarget: "claudecode",
    });

    expect(twice).toEqual(once);
  });
});

describe("RulesyncPermissions deprecated target aliases", () => {
  it("reads a grokcli override as the grokbuild override", () => {
    const instance = makeInstance({
      permission: { bash: { "git *": "allow" } },
      grokcli: { permission: { bash: { "rm *": "deny" } } },
    });

    expect(instance.getJson()).toEqual({
      permission: { bash: { "git *": "allow" } },
      grokbuild: { permission: { bash: { "rm *": "deny" } } },
    });
  });
});

describe("RulesyncPermissions.warnHiddenSharedRestrictions", () => {
  it("warns about the shared restrictions a block key keeps from the tool", () => {
    const logger = createMockLogger();
    makeInstance({
      permission: {
        write: { "*": "ask", ".env": "deny", "dist/**": "allow" },
        read: { ".env": "deny" },
      },
      cursor: { permission: { write: { "src/**": "allow" } } },
    }).warnHiddenSharedRestrictions({ toolTarget: "cursor", logger });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'The "cursor.permission.write" rules replace the shared "permission.write" rules for cursor, so cursor does not get the shared "*": ask, ".env": deny',
      ),
    );
  });

  // A rule on the same pattern hides the shared one unless it is as strict.
  it("warns about a shared restriction the block names with a looser action", () => {
    const logger = createMockLogger();
    makeInstance({
      permission: { bash: { "rm *": "deny" } },
      cursor: { permission: { bash: { "npm *": "allow", "*": "ask", "rm *": "ask" } } },
    }).warnHiddenSharedRestrictions({ toolTarget: "cursor", logger });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cursor does not get the shared "rm *": deny'),
    );
  });

  it("does not warn about a restriction the block names or covers as strictly", () => {
    const logger = createMockLogger();
    makeInstance({
      permission: { bash: { "rm *": "deny", "git push *": "ask" } },
      opencode: { permission: { bash: { "rm *": "deny", "git *": "ask" } } },
    }).warnHiddenSharedRestrictions({
      toolTarget: "opencode",
      categoryScope: PermissionsProcessor.getImportedCategoryScope("opencode"),
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
