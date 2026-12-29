import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { ToolFile } from "../../types/tool-file.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import {
  CLINE_HOOK_SCRIPT_MARKER,
  generateClineHookPowerShellScript,
} from "./cline-hooks-generator.js";
import { ClineHooks } from "./cline-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (json: Record<string, unknown>): RulesyncHooks =>
  new RulesyncHooks({
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.jsonc",
    fileContent: JSON.stringify(json),
  });

const scriptOf = (files: ToolFile[], relativeFilePath: string): ToolFile | undefined =>
  files.find((file) => file.getRelativeFilePath() === relativeFilePath);

describe("ClineHooks", () => {
  let testDir: string;

  beforeEach(async () => {
    ({ testDir } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  describe("getSettablePaths", () => {
    it("uses the project hooks directory and the global one", () => {
      expect(ClineHooks.getSettablePaths()).toEqual({
        relativeDirPath: join(".clinerules", "hooks"),
        relativeFilePath: "rulesync-hooks.json",
      });
      expect(ClineHooks.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join("Documents", "Cline", "Hooks"),
        relativeFilePath: "rulesync-hooks.json",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("records the mapped events in the manifest", () => {
      const hooks = ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: {
            sessionStart: [{ type: "command", command: "echo start" }],
            preToolUse: [{ type: "command", command: "echo pre" }],
            // No Cline hook script name corresponds to this event.
            stop: [{ type: "command", command: "echo stop" }],
          },
        }),
      });

      expect(JSON.parse(hooks.getFileContent())).toEqual({
        generatedBy: "rulesync",
        events: ["PreToolUse", "TaskStart"],
      });
    });

    it("maps the SDK-only script names for afterError and sessionEnd", async () => {
      const hooks = ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: {
            afterError: [{ type: "command", command: "echo failed" }],
            sessionEnd: [{ type: "command", command: "echo end" }],
          },
        }),
      });

      expect(JSON.parse(hooks.getFileContent())).toEqual({
        generatedBy: "rulesync",
        events: ["SessionShutdown", "TaskError"],
      });

      const files = await hooks.getScriptFiles();
      expect(files.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "SessionShutdown",
        "SessionShutdown.ps1",
        "TaskError",
        "TaskError.ps1",
      ]);
      expect(scriptOf(files, "TaskError")?.getFileContent()).toContain("echo failed");
      expect(scriptOf(files, "SessionShutdown")?.getFileContent()).toContain("echo end");
    });

    it("maps stopCancelled onto TaskCancel in both spellings (issue #2405)", async () => {
      const hooks = ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: {
            stopCancelled: [{ type: "command", command: "echo aborted" }],
            taskCompleted: [{ type: "command", command: "echo done" }],
          },
        }),
      });

      expect(JSON.parse(hooks.getFileContent())).toEqual({
        generatedBy: "rulesync",
        events: ["TaskCancel", "TaskComplete"],
      });

      const files = await hooks.getScriptFiles();
      expect(files.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "TaskCancel",
        "TaskCancel.ps1",
        "TaskComplete",
        "TaskComplete.ps1",
      ]);
      expect(scriptOf(files, "TaskCancel")?.getFileContent()).toContain("echo aborted");
      expect(scriptOf(files, "TaskCancel.ps1")?.getFileContent()).toContain("echo aborted");
      expect(scriptOf(files, "TaskComplete")?.getFileContent()).not.toContain("echo aborted");
    });

    it("layers the cline override block over the shared hooks", async () => {
      const hooks = ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: { sessionStart: [{ type: "command", command: "echo shared" }] },
          cline: { hooks: { sessionStart: [{ type: "command", command: "echo override" }] } },
        }),
      });

      const files = await hooks.getScriptFiles();
      expect(scriptOf(files, "TaskStart")?.getFileContent()).toContain("echo override");
      expect(scriptOf(files, "TaskStart")?.getFileContent()).not.toContain("echo shared");
    });
  });

  describe("getScriptFiles", () => {
    const hooksFor = (commands: Record<string, { type: string; command: string }[]>) =>
      ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ hooks: commands }),
      });

    it("emits a POSIX script and a PowerShell twin per event", async () => {
      const files = await hooksFor({
        sessionStart: [{ type: "command", command: "echo start" }],
      }).getScriptFiles();

      expect(files.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "TaskStart",
        "TaskStart.ps1",
      ]);
      const posix = scriptOf(files, "TaskStart");
      expect(posix?.getFileContent()).toContain("#!/bin/bash");
      expect(posix?.getFileContent().startsWith("#!/bin/bash")).toBe(true);
      expect(posix?.getFileContent()).toContain("echo start");
      expect(posix?.getFileContent()).toContain(CLINE_HOOK_SCRIPT_MARKER);
      expect(posix?.getRelativeDirPath()).toBe(join(".clinerules", "hooks"));
      // Cline spawns the POSIX file itself; the .ps1 twin runs via powershell -File.
      expect(posix?.getFileMode()).toBe(0o755);
      const ps1 = scriptOf(files, "TaskStart.ps1");
      expect(ps1?.getFileMode()).toBeUndefined();
      // Windows PowerShell 5.1 reads scripts without a BOM in the system code page.
      expect(ps1?.getFileContent().startsWith("\uFEFF")).toBe(true);
    });

    it("writes a UTF-8 byte order mark on disk for the PowerShell twin and preserves non-ASCII commands", async () => {
      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "cline",
        logger: createMockLogger(),
      });
      const rulesyncHooks = buildRulesyncHooks({
        hooks: {
          sessionStart: [{ type: "command", command: "echo café 日本語" }],
        },
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      await processor.writeAiFiles(toolFiles);

      const ps1Path = join(testDir, ".clinerules", "hooks", "TaskStart.ps1");
      const rawBytes = await readFile(ps1Path);
      expect([...rawBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(rawBytes.toString("utf-8")).toContain("echo café 日本語");

      // Re-running with the same config should detect no changes (idempotent for --check).
      const secondRunFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      const secondWrite = await processor.writeAiFiles(secondRunFiles);
      expect(secondWrite.count).toBe(0);
    });

    it("upgrades an existing rulesync-owned .ps1 script without a BOM", async () => {
      const hooksDir = join(testDir, ".clinerules", "hooks");
      const withoutBom = generateClineHookPowerShellScript({
        event: "TaskStart",
        commands: ["echo café"],
      }).replace(/^\uFEFF/, "");
      await writeFileContent(join(hooksDir, "TaskStart.ps1"), withoutBom);

      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "cline",
        logger: createMockLogger(),
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([
        buildRulesyncHooks({
          hooks: { sessionStart: [{ type: "command", command: "echo café" }] },
        }),
      ]);
      const writeResult = await processor.writeAiFiles(toolFiles);

      expect(writeResult.paths).toContain(".clinerules/hooks/TaskStart.ps1");
      const upgraded = await readFileContent(join(hooksDir, "TaskStart.ps1"));
      expect(upgraded.startsWith("\uFEFF")).toBe(true);
      expect(upgraded).toContain("echo café");
    });

    it("guards the POSIX script so it is a no-op under a Windows POSIX shell", async () => {
      // The mirror of the .ps1 guard. On Windows the SDK/CLI normalizes this
      // file's `#!/bin/bash` shebang to a bare `bash`, so with Git Bash on PATH
      // both spellings really do run the commands — the one quadrant where the
      // duplication is real rather than noise.
      const files = await hooksFor({
        sessionStart: [{ type: "command", command: "echo start" }],
      }).getScriptFiles();

      const posix = scriptOf(files, "TaskStart")?.getFileContent() ?? "";
      const guardIndex = posix.indexOf('case "${OSTYPE:-$(uname -s 2>/dev/null || true)}" in');
      expect(guardIndex).toBeGreaterThan(-1);
      expect(posix).toContain("msys*|MSYS*|cygwin*|CYGWIN*|MINGW*|mingw*)");
      // The guard has to precede any work, including reading stdin.
      expect(guardIndex).toBeLessThan(posix.indexOf("payload=$(cat)"));
      expect(guardIndex).toBeLessThan(posix.indexOf("echo start"));
    });

    it("guards the PowerShell twin so it is a no-op off Windows", async () => {
      // The SDK/CLI runtime lists hook files per path, not per event, and spawns
      // a .ps1 through pwsh on Unix too — so without this guard both spellings
      // run and every command fires twice. The test pins the exact condition:
      // `-not $IsWindows` alone would be true under Windows PowerShell 5.1,
      // where the variable does not exist, disabling the script on Windows.
      const files = await hooksFor({
        sessionStart: [{ type: "command", command: "echo start" }],
      }).getScriptFiles();

      const ps1 = scriptOf(files, "TaskStart.ps1")?.getFileContent() ?? "";
      const guardIndex = ps1.indexOf("if ($null -ne $IsWindows -and -not $IsWindows) {");
      expect(guardIndex).toBeGreaterThan(-1);
      expect(ps1).toContain('Write-Output \'{"cancel": false, "contextModification": "", ');
      // The guard has to precede any work, including reading stdin.
      expect(guardIndex).toBeLessThan(ps1.indexOf("[Console]::In.ReadToEnd()"));
      expect(guardIndex).toBeLessThan(ps1.indexOf("echo start"));
    });

    it("runs several commands for one event in source order", async () => {
      const files = await hooksFor({
        preToolUse: [
          { type: "command", command: "echo first" },
          { type: "command", command: "echo second" },
        ],
      }).getScriptFiles();

      const content = scriptOf(files, "PreToolUse")?.getFileContent() ?? "";
      expect(content.indexOf("echo first")).toBeGreaterThan(-1);
      expect(content.indexOf("echo first")).toBeLessThan(content.indexOf("echo second"));
    });

    it("never overwrites a hand-authored hook script", async () => {
      const handWritten = "#!/bin/bash\necho mine\n";
      await writeFileContent(join(testDir, ".clinerules", "hooks", "TaskStart"), handWritten);

      const hooks = hooksFor({ sessionStart: [{ type: "command", command: "echo start" }] });
      const files = await hooks.getScriptFiles();

      expect(scriptOf(files, "TaskStart")).toBeUndefined();
      // The .ps1 twin does not exist yet, so it is still generated.
      expect(scriptOf(files, "TaskStart.ps1")).toBeDefined();
      expect(await readFileContent(join(testDir, ".clinerules", "hooks", "TaskStart"))).toBe(
        handWritten,
      );
    });

    it("neutralizes a script whose event is no longer configured", async () => {
      await writeFileContent(
        join(testDir, ".clinerules", "hooks", "rulesync-hooks.json"),
        JSON.stringify({ generatedBy: "rulesync", events: ["TaskStart", "PreToolUse"] }),
      );
      await writeFileContent(
        join(testDir, ".clinerules", "hooks", "PreToolUse"),
        `#!/bin/bash\n# ${CLINE_HOOK_SCRIPT_MARKER}\necho stale\n`,
      );

      const files = await hooksFor({
        sessionStart: [{ type: "command", command: "echo start" }],
      }).getScriptFiles();

      const stale = scriptOf(files, "PreToolUse")?.getFileContent() ?? "";
      expect(stale).toContain(CLINE_HOOK_SCRIPT_MARKER);
      expect(stale).not.toContain("echo stale");
      expect(stale).toContain('"cancel": %s');
    });

    it("ignores a manifest event that is not one of Cline's hook types", async () => {
      await writeFileContent(
        join(testDir, ".clinerules", "hooks", "rulesync-hooks.json"),
        JSON.stringify({
          generatedBy: "rulesync",
          events: ["../../.git/hooks/pre-commit", "NotAnEvent", "PreToolUse"],
        }),
      );

      const files = await hooksFor({
        sessionStart: [{ type: "command", command: "echo start" }],
      }).getScriptFiles();

      expect(files.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "PreToolUse",
        "PreToolUse.ps1",
        "TaskStart",
        "TaskStart.ps1",
      ]);
    });

    it("warns instead of silently skipping a hand-authored collision", async () => {
      await writeFileContent(
        join(testDir, ".clinerules", "hooks", "TaskStart"),
        "#!/bin/bash\necho mine\n",
      );
      const logger = createMockLogger();

      await hooksFor({ sessionStart: [{ type: "command", command: "echo start" }] }).getScriptFiles(
        { logger },
      );

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("TaskStart"));
    });
  });

  describe("getDeletableAuxiliaryFiles", () => {
    it("collects the rulesync-marked scripts and leaves hand-authored ones", async () => {
      const hooksDir = join(testDir, ".clinerules", "hooks");
      await writeFileContent(
        join(hooksDir, "TaskStart"),
        `#!/bin/bash\n# ${CLINE_HOOK_SCRIPT_MARKER}\necho generated\n`,
      );
      await writeFileContent(
        join(hooksDir, "TaskError"),
        `#!/bin/bash\n# ${CLINE_HOOK_SCRIPT_MARKER}\necho generated\n`,
      );
      await writeFileContent(join(hooksDir, "PreToolUse"), "#!/bin/bash\necho mine\n");

      const files = await ClineHooks.getDeletableAuxiliaryFiles({ outputRoot: testDir });

      expect(files.map((file) => file.getRelativeFilePath())).toEqual(["TaskError", "TaskStart"]);
    });
  });

  describe("toRulesyncHooks", () => {
    it("refuses to import generated scripts", () => {
      const hooks = ClineHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({ hooks: {} }),
      });
      expect(() => hooks.toRulesyncHooks()).toThrow(/cannot be imported/);
    });
  });

  describe("file mode", () => {
    it.runIf(process.platform !== "win32")(
      "writes the POSIX script with the executable bit",
      async () => {
        const processor = new HooksProcessor({
          outputRoot: testDir,
          toolTarget: "cline",
          logger: createMockLogger(),
        });
        const toolFiles = await processor.convertRulesyncFilesToToolFiles([
          buildRulesyncHooks({
            hooks: { sessionStart: [{ type: "command", command: "echo start" }] },
          }),
        ]);
        await processor.writeAiFiles(toolFiles);

        const mode = (await stat(join(testDir, ".clinerules", "hooks", "TaskStart"))).mode;
        expect(mode & 0o111).not.toBe(0);
      },
    );
  });
});
