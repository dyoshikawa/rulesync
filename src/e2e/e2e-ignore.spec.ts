import { join } from "node:path";

import { load } from "js-yaml";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../constants/claudecode-paths.js";
import {
  DEVIN_GLOBAL_IGNORE_DIR_PATH,
  DEVIN_GLOBAL_IGNORE_FILE_NAME,
} from "../constants/devin-paths.js";
import { GROKBUILD_DIR, GROKBUILD_SANDBOX_FILE_NAME } from "../constants/grokbuild-paths.js";
import { KILO_IGNORE_FILE_NAME, KILO_LEGACY_GLOBAL_DIR } from "../constants/kilo-paths.js";
import {
  KIRO_GLOBAL_IGNORE_FILE_NAME,
  KIRO_IGNORE_FILE_NAME,
  KIRO_SETTINGS_DIR_PATH,
} from "../constants/kiro-paths.js";
import {
  REASONIX_GLOBAL_DIR,
  REASONIX_GLOBAL_PERMISSIONS_FILE_NAME,
  REASONIX_PROJECT_PERMISSIONS_FILE_NAME,
} from "../constants/reasonix-paths.js";
import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { TAKT_CONFIG_FILE_NAME, TAKT_DIR } from "../constants/takt-paths.js";
import { getZedGlobalDir, ZED_SETTINGS_FILE_NAME } from "../constants/zed-paths.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const ignoreGenerateTargets = [
  { target: "cursor", outputPath: ".cursorignore", format: "plaintext" as const },
  {
    target: "claudecode",
    outputPath: join(".claude", "settings.json"),
    format: "json" as const,
  },
  { target: "antigravity-cli", outputPath: ".geminiignore", format: "plaintext" as const },
  {
    target: "hermesagent",
    outputPath: join(".hermes", "plugins", "rulesync-ignore", "patterns.gitignore"),
    format: "plaintext" as const,
  },
  { target: "cline", outputPath: ".clineignore", format: "plaintext" as const },
  { target: "crush", outputPath: ".crushignore", format: "plaintext" as const },
  { target: "kilo", outputPath: ".kilocodeignore", format: "plaintext" as const },
  { target: "roo", outputPath: ".rooignore", format: "plaintext" as const },
  { target: "zoocode", outputPath: ".rooignore", format: "plaintext" as const },
  { target: "qoder", outputPath: ".qoderignore", format: "plaintext" as const },
  { target: "trae", outputPath: join(".trae", ".ignore"), format: "plaintext" as const },
  { target: "qwencode", outputPath: ".qwenignore", format: "plaintext" as const },
  { target: "kiro", outputPath: KIRO_IGNORE_FILE_NAME, format: "plaintext" as const },
  { target: "kiro-cli", outputPath: KIRO_IGNORE_FILE_NAME, format: "plaintext" as const },
  { target: "kiro-ide", outputPath: KIRO_IGNORE_FILE_NAME, format: "plaintext" as const },
  {
    target: "lettacode",
    outputPath: join(".letta", ".lettaignore"),
    format: "plaintext" as const,
  },
  { target: "junie", outputPath: ".aiignore", format: "plaintext" as const },
  { target: "aiassistant", outputPath: ".aiignore", format: "plaintext" as const },
  { target: "androidstudio", outputPath: ".aiexclude", format: "plaintext" as const },
  { target: "augmentcode", outputPath: ".augmentignore", format: "plaintext" as const },
  { target: "codebuff", outputPath: ".codebuffignore", format: "plaintext" as const },
  { target: "bob", outputPath: ".bobignore", format: "plaintext" as const },
  { target: "tabnine", outputPath: ".tabnineignore", format: "plaintext" as const },
  { target: "continue", outputPath: ".continueignore", format: "plaintext" as const },
  { target: "devin", outputPath: ".devinignore", format: "plaintext" as const },
  {
    target: "zed",
    outputPath: join(".zed", "settings.json"),
    format: "json" as const,
  },
  { target: "vibe", outputPath: ".vibeignore", format: "plaintext" as const },
  { target: "warp", outputPath: ".warpindexingignore", format: "plaintext" as const },
  {
    target: "reasonix",
    outputPath: REASONIX_PROJECT_PERMISSIONS_FILE_NAME,
    format: "toml" as const,
  },
  {
    target: "grokbuild",
    outputPath: join(GROKBUILD_DIR, GROKBUILD_SANDBOX_FILE_NAME),
    format: "toml" as const,
  },
  {
    target: "takt",
    outputPath: join(TAKT_DIR, TAKT_CONFIG_FILE_NAME),
    format: "yaml" as const,
  },
] as const;

describe("E2E: ignore", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native ignore tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: IgnoreProcessor,
      testedTargets: ignoreGenerateTargets.map((e) => e.target),
    });
  });

  it.each(ignoreGenerateTargets)(
    "should generate $target ignore",
    async ({ target, outputPath, format }) => {
      const testDir = getTestDir();

      const ignoreContent = `tmp/
credentials/
*.secret
`;
      await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ignoreContent);

      const homeDir = join(testDir, "home");
      const hermesHome = join(testDir, "hermes-profile");
      await runGenerate({
        target,
        features: "ignore",
        env: {
          HOME_DIR: homeDir,
          ...(target === "hermesagent" ? { HERMES_HOME: hermesHome } : {}),
        },
      });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      if (format === "plaintext") {
        expect(generatedContent).toContain("tmp/");
        expect(generatedContent).toContain("credentials/");
      } else if (format === "json" && target === "claudecode") {
        // Claude Code uses JSON format with permissions.deny, and the gateway
        // points the settings file at the published schema.
        const parsed = JSON.parse(generatedContent);
        expect(Object.keys(parsed)[0]).toBe("$schema");
        expect(parsed.$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
        expect(parsed.permissions.deny).toBeDefined();
        expect(parsed.permissions.deny).toEqual(
          expect.arrayContaining([expect.stringContaining("tmp/")]),
        );
      } else if (format === "toml" && target === "reasonix") {
        // Reasonix writes read_file(<pattern>) entries into the [permissions]
        // table: its rules name registered tools, and `Read` is not one.
        const parsed = parseToml(generatedContent) as {
          permissions?: { deny?: string[] };
        };
        expect(parsed.permissions?.deny).toEqual(
          expect.arrayContaining([
            "read_file(tmp/)",
            "read_file(credentials/)",
            "read_file(*.secret)",
          ]),
        );
      } else if (format === "toml" && target === "grokbuild") {
        // Grok Build writes a deny list into the rulesync sandbox profile,
        // anchoring unanchored gitignore patterns with a leading `**`.
        const parsed = parseToml(generatedContent) as {
          profiles?: { rulesync?: { extends?: string; deny?: string[] } };
        };
        expect(parsed.profiles?.rulesync).toEqual({
          extends: "workspace",
          deny: ["**/tmp/**", "**/credentials/**", "**/*.secret", "**/*.secret/**"],
        });
      } else if (format === "yaml" && target === "takt") {
        // Takt has no ignore file: the patterns become Claude `Read(...)` denies
        // for the default claude-sdk provider.
        const parsed = load(generatedContent) as {
          provider_options?: { claude?: { permissions?: { deny?: string[] } } };
        };
        expect(parsed.provider_options?.claude?.permissions?.deny).toEqual([
          "Read(tmp/)",
          "Read(credentials/)",
          "Read(*.secret)",
        ]);
      } else if (format === "json" && target === "zed") {
        // Zed uses JSON format with private_files
        const parsed = JSON.parse(generatedContent);
        expect(parsed.private_files).toBeDefined();
        expect(parsed.private_files).toEqual(
          expect.arrayContaining([expect.stringContaining("tmp/")]),
        );
      }

      if (target === "hermesagent") {
        expect(await readFileContent(join(hermesHome, "config.yaml"))).toContain("rulesync-ignore");
        expect(await fileExists(join(hermesHome, ".env"))).toBe(false);
        expect(await fileExists(join(homeDir, getHermesagentGlobalDir(), "config.yaml"))).toBe(
          false,
        );
      }
    },
  );

  it("should leave a Takt full generate of ignore and permissions clean under --check", async () => {
    const testDir = getTestDir();
    const homeDir = join(testDir, "home");
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), "credentials/\n");
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { read: { ".env": "deny" } },
        takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
      }),
    );

    await runGenerate({
      target: "takt",
      features: "ignore,permissions",
      env: { HOME_DIR: homeDir },
    });
    const parsed = load(await readFileContent(join(testDir, TAKT_DIR, TAKT_CONFIG_FILE_NAME))) as {
      provider_options?: { claude?: { permissions?: { deny?: string[] } } };
    };
    expect(parsed.provider_options?.claude?.permissions?.deny).toEqual([
      "Bash(curl *)",
      "Read(credentials/)",
      "Read(.env)",
    ]);

    await runGenerate({
      target: "takt",
      features: "ignore,permissions",
      check: true,
      env: { HOME_DIR: homeDir },
    });
  });

  it("should remove a pattern taken out of .aiignore when permissions is enabled but has no source", async () => {
    const testDir = getTestDir();
    const homeDir = join(testDir, "home");
    const configPath = join(testDir, TAKT_DIR, TAKT_CONFIG_FILE_NAME);
    const readDeny = async (): Promise<unknown> =>
      (
        load(await readFileContent(configPath)) as {
          provider_options?: { claude?: { permissions?: { deny?: string[] } } };
        }
      ).provider_options?.claude?.permissions?.deny;

    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), "a/\nb/\n");
    await runGenerate({
      target: "takt",
      features: "ignore,permissions",
      env: { HOME_DIR: homeDir },
    });
    expect(await readDeny()).toEqual(["Read(a/)", "Read(b/)"]);

    // No `.rulesync/permissions.*`: the permissions step runs nothing, so the
    // ignore step must remove the stale entry itself.
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), "a/\n");
    await runGenerate({
      target: "takt",
      features: "ignore,permissions",
      env: { HOME_DIR: homeDir },
    });
    expect(await readDeny()).toEqual(["Read(a/)"]);
  });

  it("should check Hermes project plugin activation without writing", async () => {
    const testDir = getTestDir();
    const homeDir = join(testDir, "home");
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), "tmp/\n");

    await expect(
      runGenerate({
        target: "hermesagent",
        features: "ignore",
        check: true,
        env: { HOME_DIR: homeDir },
      }),
    ).rejects.toMatchObject({ code: 1 });

    expect(
      await fileExists(join(testDir, ".hermes", "plugins", "rulesync-ignore", "__init__.py")),
    ).toBe(false);
    expect(await fileExists(join(homeDir, getHermesagentGlobalDir(), "config.yaml"))).toBe(false);
    expect(await fileExists(join(homeDir, getHermesagentGlobalDir(), ".env"))).toBe(false);

    await runGenerate({
      target: "hermesagent",
      features: "ignore",
      env: { HOME_DIR: homeDir },
    });
    await runGenerate({
      target: "hermesagent",
      features: "ignore",
      check: true,
      env: { HOME_DIR: homeDir },
    });
  });

  it.each([
    { target: "cursor", orphanPath: ".cursorignore" },
    // claudecode uses settings.json (isDeletable=false) — excluded
    { target: "antigravity-cli", orphanPath: ".geminiignore" },
    { target: "cline", orphanPath: ".clineignore" },
    { target: "crush", orphanPath: ".crushignore" },
    { target: "kilo", orphanPath: ".kilocodeignore" },
    { target: "roo", orphanPath: ".rooignore" },
    { target: "qoder", orphanPath: ".qoderignore" },
    { target: "trae", orphanPath: join(".trae", ".ignore") },
    { target: "qwencode", orphanPath: ".qwenignore" },
    { target: "kiro", orphanPath: KIRO_IGNORE_FILE_NAME },
    { target: "kiro-cli", orphanPath: KIRO_IGNORE_FILE_NAME },
    { target: "kiro-ide", orphanPath: KIRO_IGNORE_FILE_NAME },
    { target: "lettacode", orphanPath: join(".letta", ".lettaignore") },
    { target: "junie", orphanPath: ".aiignore" },
    { target: "androidstudio", orphanPath: ".aiexclude" },
    { target: "augmentcode", orphanPath: ".augmentignore" },
    { target: "codebuff", orphanPath: ".codebuffignore" },
    { target: "bob", orphanPath: ".bobignore" },
    { target: "tabnine", orphanPath: ".tabnineignore" },
    { target: "continue", orphanPath: ".continueignore" },
    { target: "devin", orphanPath: ".devinignore" },
    { target: "vibe", orphanPath: ".vibeignore" },
    { target: "warp", orphanPath: ".warpindexingignore" },
    // zed ignore uses .zed/settings.json which is not deletable by rulesync,
    // and grokbuild's .grok/sandbox.toml holds the user's own sandbox profiles
  ])(
    "should fail in check mode when delete would remove an orphan $target ignore file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(join(testDir, orphanPath), "# orphan\n");

      await expect(
        runGenerate({
          target,
          features: "ignore",
          deleteFiles: true,
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "Files are not up to date. Run 'rulesync generate' to update.",
        ),
      });

      expect(await readFileContent(join(testDir, orphanPath))).toBe("# orphan\n");
    },
  );

  it("should succeed in check mode when a claudecode ignore file is non-deletable", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      JSON.stringify({ permissions: { deny: ["tmp/"] }, theme: "dark" }, null, 2),
    );

    const { stdout } = await runGenerate({
      target: "claudecode",
      features: "ignore",
      deleteFiles: true,
      check: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stdout).toContain("All files are up to date.");
  });
});

describe("E2E: ignore (import)", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    { target: "cursor", sourcePath: ".cursorignore" },
    { target: "antigravity-cli", sourcePath: ".geminiignore" },
    {
      target: "hermesagent",
      sourcePath: join(".hermes", "plugins", "rulesync-ignore", "patterns.gitignore"),
    },
    { target: "cline", sourcePath: ".clineignore" },
    { target: "crush", sourcePath: ".crushignore" },
    { target: "kilo", sourcePath: ".kilocodeignore" },
    { target: "roo", sourcePath: ".rooignore" },
    { target: "qoder", sourcePath: ".qoderignore" },
    { target: "trae", sourcePath: join(".trae", ".ignore") },
    { target: "qwencode", sourcePath: ".qwenignore" },
    { target: "kiro", sourcePath: KIRO_IGNORE_FILE_NAME },
    { target: "kiro-cli", sourcePath: KIRO_IGNORE_FILE_NAME },
    { target: "kiro-ide", sourcePath: KIRO_IGNORE_FILE_NAME },
    { target: "lettacode", sourcePath: join(".letta", ".lettaignore") },
    { target: "junie", sourcePath: ".aiignore" },
    { target: "androidstudio", sourcePath: ".aiexclude" },
    { target: "augmentcode", sourcePath: ".augmentignore" },
    { target: "codebuff", sourcePath: ".codebuffignore" },
    { target: "bob", sourcePath: ".bobignore" },
    { target: "tabnine", sourcePath: ".tabnineignore" },
    { target: "continue", sourcePath: ".continueignore" },
    { target: "devin", sourcePath: ".devinignore" },
    { target: "vibe", sourcePath: ".vibeignore" },
    { target: "warp", sourcePath: ".warpindexingignore" },
  ])("should import $target ignore", async ({ target, sourcePath }) => {
    const testDir = getTestDir();

    const ignoreContent = `tmp/
credentials/
*.secret
`;
    await writeFileContent(join(testDir, sourcePath), ignoreContent);

    await runImport({ target, features: "ignore" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
    );
    expect(importedContent).toContain("tmp/");
    expect(importedContent).toContain("credentials/");
  });

  it("should import reasonix ignore from the [permissions] deny table", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, REASONIX_PROJECT_PERMISSIONS_FILE_NAME),
      '[permissions]\ndeny = ["read_file(tmp/)", "Read(credentials/)", "Bash(rm *)"]\n',
    );

    await runImport({ target: "reasonix", features: "ignore" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
    );
    expect(importedContent).toContain("tmp/");
    expect(importedContent).toContain("credentials/");
    expect(importedContent).not.toContain("Bash(rm *)");
  });

  it("should import grokbuild ignore from the rulesync sandbox profile", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, GROKBUILD_DIR, GROKBUILD_SANDBOX_FILE_NAME),
      '[profiles.mine]\ndeny = ["mine-only"]\n\n[profiles.rulesync]\ndeny = ["**/tmp/**", "**/*.secret", "**/*.secret/**"]\n',
    );

    await runImport({ target: "grokbuild", features: "ignore" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
    );
    expect(importedContent.trim().split("\n")).toEqual(["tmp/", "*.secret"]);
  });
});

describe("E2E: ignore (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();
  const globalTargets = [
    { target: "continue", outputPath: join(".continue", ".continueignore") },
    {
      target: "devin",
      outputPath: join(DEVIN_GLOBAL_IGNORE_DIR_PATH, DEVIN_GLOBAL_IGNORE_FILE_NAME),
    },
    // Kilo's global ignore file stays in the legacy `~/.kilocode/` tree.
    { target: "kilo", outputPath: join(KILO_LEGACY_GLOBAL_DIR, KILO_IGNORE_FILE_NAME) },
    { target: "kiro", outputPath: join(KIRO_SETTINGS_DIR_PATH, KIRO_GLOBAL_IGNORE_FILE_NAME) },
    // Kiro CLI V3 reads the same user-level file as the IDE.
    { target: "kiro-cli", outputPath: join(KIRO_SETTINGS_DIR_PATH, KIRO_GLOBAL_IGNORE_FILE_NAME) },
    { target: "kiro-ide", outputPath: join(KIRO_SETTINGS_DIR_PATH, KIRO_GLOBAL_IGNORE_FILE_NAME) },
    {
      target: "reasonix",
      outputPath: join(REASONIX_GLOBAL_DIR, REASONIX_GLOBAL_PERMISSIONS_FILE_NAME),
    },
    {
      target: "zed",
      outputPath: join(getZedGlobalDir(), ZED_SETTINGS_FILE_NAME),
    },
    { target: "grokbuild", outputPath: join(GROKBUILD_DIR, GROKBUILD_SANDBOX_FILE_NAME) },
  ] as const;

  it("global matrix must cover every native global ignore tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: IgnoreProcessor,
      testedTargets: globalTargets.map((entry) => entry.target),
      global: true,
    });
  });

  it.each(globalTargets)(
    "should generate $target ignore in the home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      await writeFileContent(
        join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
        "credentials/\n*.secret\n",
      );

      await runGenerate({
        target,
        features: "ignore",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      // Grok Build's sandbox deny globs drop the trailing `/` Grok rejects.
      expect(generatedContent).toContain(
        target === "grokbuild" ? "**/credentials/**" : "credentials/",
      );
      expect(generatedContent).toContain("*.secret");
    },
  );

  it("should import the Zed user-level private_files list", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getZedGlobalDir(), ZED_SETTINGS_FILE_NAME),
      JSON.stringify({ theme: "One Dark", private_files: ["private/", "*.pem"] }, null, 2),
    );

    await runImport({
      target: "zed",
      features: "ignore",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = await readFileContent(join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH));
    expect(imported).toContain("private/");
    expect(imported).toContain("*.pem");
  });

  it("should import the Reasonix user-level read denies into the project", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, REASONIX_GLOBAL_DIR, REASONIX_GLOBAL_PERMISSIONS_FILE_NAME),
      '[permissions]\ndeny = ["read_file(private/)", "Bash(rm *)"]\n',
    );

    await runImport({
      target: "reasonix",
      features: "ignore",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = await readFileContent(join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH));
    expect(imported).toContain("private/");
    expect(imported).not.toContain("rm *");
    expect(await fileExists(join(homeDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH))).toBe(false);
  });

  it.each(["kiro-cli", "kiro-ide"])(
    "should import the user-level kiroignore for %s",
    async (target) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      await writeFileContent(
        join(homeDir, KIRO_SETTINGS_DIR_PATH, KIRO_GLOBAL_IGNORE_FILE_NAME),
        "private/\n",
      );

      await runImport({
        target,
        features: "ignore",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      expect(
        await readFileContent(join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH)),
      ).toContain("private/");
    },
  );

  it("should write the shared user-level kiroignore once for kiro-cli and kiro-ide", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
      "credentials/\n",
    );

    const { stdout } = await runGenerate({
      target: "kiro-cli,kiro-ide",
      features: "ignore",
      global: true,
      // Lift the test-env log suppression so the write summary is printed.
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    // Each write replaces the whole file, so its content cannot reveal a
    // second write; the reported write count does.
    expect(stdout).toContain("Written 1 ignore file\n");
    expect(stdout).toContain("Written 1 file(s) total (1 ignore files)");
    const generatedContent = await readFileContent(
      join(homeDir, KIRO_SETTINGS_DIR_PATH, KIRO_GLOBAL_IGNORE_FILE_NAME),
    );
    expect(generatedContent.match(/credentials\//g)).toHaveLength(1);
  });
});
