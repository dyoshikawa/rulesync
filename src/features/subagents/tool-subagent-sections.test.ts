import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { AugmentcodeSubagent } from "./augmentcode-subagent.js";
import { ClaudecodeSubagent } from "./claudecode-subagent.js";
import { ClineSubagent } from "./cline-subagent.js";
import { CodebuddySubagent } from "./codebuddy-subagent.js";
import { CodewhaleSubagent } from "./codewhale-subagent.js";
import { CodexCliSubagent } from "./codexcli-subagent.js";
import { CopilotSubagent } from "./copilot-subagent.js";
import { CopilotcliSubagent } from "./copilotcli-subagent.js";
import { CursorSubagent } from "./cursor-subagent.js";
import { DeepagentsSubagent } from "./deepagents-subagent.js";
import { DeepcodeSubagent } from "./deepcode-subagent.js";
import { DevinSubagent } from "./devin-subagent.js";
import { FactorydroidSubagent } from "./factorydroid-subagent.js";
import { GooseSubagent } from "./goose-subagent.js";
import { JunieSubagent } from "./junie-subagent.js";
import { KiloSubagent } from "./kilo-subagent.js";
import { KimiCodeSubagent } from "./kimi-code-subagent.js";
import { KiroCliSubagent } from "./kiro-cli-subagent.js";
import { KiroIdeSubagent } from "./kiro-ide-subagent.js";
import { KiroSubagent } from "./kiro-subagent.js";
import { LettacodeSubagent } from "./lettacode-subagent.js";
import { OmpSubagent } from "./omp-subagent.js";
import { OpenbitfunSubagent } from "./openbitfun-subagent.js";
import { OpenCodeSubagent } from "./opencode-subagent.js";
import { QoderSubagent } from "./qoder-subagent.js";
import { ReasonixSubagent } from "./reasonix-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import { VibePluginSubagent } from "./vibe-plugin-subagent.js";
import { VibeSubagent } from "./vibe-subagent.js";
import { XumSubagent } from "./xum-subagent.js";
import { ZcodeSubagent } from "./zcode-subagent.js";

describe.each([
  { target: "augmentcode", section: "augmentcode", adapter: AugmentcodeSubagent, format: "md" },
  { target: "claudecode", section: "claudecode", adapter: ClaudecodeSubagent, format: "md" },
  { target: "cline", section: "cline", adapter: ClineSubagent, format: "md" },
  { target: "codebuddy", section: "codebuddy", adapter: CodebuddySubagent, format: "md" },
  {
    target: "codewhale",
    section: "codewhale",
    adapter: CodewhaleSubagent,
    format: "toml",
    dropsUnknownFields: true,
  },
  { target: "codexcli", section: "codexcli", adapter: CodexCliSubagent, format: "toml" },
  { target: "copilot", section: "copilot", adapter: CopilotSubagent, format: "md" },
  { target: "copilotcli", section: "copilotcli", adapter: CopilotcliSubagent, format: "md" },
  { target: "cursor", section: "cursor", adapter: CursorSubagent, format: "md" },
  { target: "deepagents", section: "deepagents", adapter: DeepagentsSubagent, format: "md" },
  { target: "deepcode", section: "deepcode", adapter: DeepcodeSubagent, format: "md" },
  { target: "devin", section: "devin", adapter: DevinSubagent, format: "md" },
  { target: "factorydroid", section: "factorydroid", adapter: FactorydroidSubagent, format: "md" },
  { target: "goose", section: "goose", adapter: GooseSubagent, format: "md" },
  { target: "junie", section: "junie", adapter: JunieSubagent, format: "md" },
  { target: "kilo", section: "kilo", adapter: KiloSubagent, format: "md" },
  { target: "kimi-code", section: "kimi-code", adapter: KimiCodeSubagent, format: "md" },
  { target: "kiro", section: "kiro", adapter: KiroSubagent, format: "json" },
  { target: "kiro-cli", section: "kiro", adapter: KiroCliSubagent, format: "json" },
  { target: "kiro-ide", section: "kiro-ide", adapter: KiroIdeSubagent, format: "md" },
  { target: "lettacode", section: "lettacode", adapter: LettacodeSubagent, format: "md" },
  { target: "omp", section: "omp", adapter: OmpSubagent, format: "md" },
  { target: "openbitfun", section: "openbitfun", adapter: OpenbitfunSubagent, format: "md" },
  { target: "opencode", section: "opencode", adapter: OpenCodeSubagent, format: "md" },
  { target: "qoder", section: "qoder", adapter: QoderSubagent, format: "md" },
  { target: "reasonix", section: "reasonix", adapter: ReasonixSubagent, format: "md" },
  { target: "vibe", section: "vibe", adapter: VibeSubagent, format: "toml", bodyInFile: false },
  {
    target: "vibe-plugin",
    section: "vibe",
    adapter: VibePluginSubagent,
    format: "toml",
    dropsUnknownFields: true,
  },
  { target: "xum", section: "xum", adapter: XumSubagent, format: "md" },
  { target: "zcode", section: "zcode", adapter: ZcodeSubagent, format: "md" },
])(
  "$target subagent sections",
  ({
    target,
    section: sectionKey,
    adapter,
    format,
    dropsUnknownFields = false,
    bodyInFile = true,
  }) => {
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

    const parse = (fileContent: string): Record<string, unknown> => {
      if (format === "toml") return smolToml.parse(fileContent);
      if (format === "json") return JSON.parse(fileContent);
      return parseFrontmatter(fileContent).frontmatter;
    };

    const convert = (section: unknown) => {
      const logger = createMockLogger();
      const rulesyncSubagent = new RulesyncSubagent({
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "reviewer.md",
        frontmatter: {
          targets: ["*"],
          name: "reviewer",
          description: "Reviews code",
          [sectionKey]: section,
        },
        body: "Review the changes.",
        // Some targets' sections are already typed as objects in the Rulesync
        // schema; skipping validation exercises the adapter's own guard.
        validate: false,
      });
      const result = adapter.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        rulesyncSubagent,
        logger,
      });
      const fileContent = result.getFileContent();
      return { logger, fileContent, fields: parse(fileContent) };
    };

    it.each(["fast", ["fast"], [], 42, true].map((section) => ({ section })))(
      "ignores a non-mapping section $section and reports the source and target",
      ({ section }) => {
        const { logger, fileContent, fields } = convert(section);
        expect(fields).toMatchObject({ description: "Reviews code" });
        expect(Object.keys(fields).some((key) => /^\d+$/.test(key))).toBe(false);
        // Vibe writes the body to a separate prompt file.
        if (bodyInFile) expect(fileContent).toContain("Review the changes.");
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
          `Subagent reviewer.md has a "${sectionKey}" section that is not a mapping; ignoring it for ${sectionKey}.`,
        );
      },
    );

    it.each([undefined, null, {}])("accepts an empty section %j without warning", (section) => {
      expect(convert(section).logger.warn).not.toHaveBeenCalled();
    });

    // codewhale and vibe-plugin write only the fields their tool reads.
    it.skipIf(dropsUnknownFields)(
      `preserves unknown fields of a mapping section for ${target}`,
      () => {
        const { logger, fields } = convert({ custom: "kept" });
        expect(fields.custom).toBe("kept");
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );
  },
);
