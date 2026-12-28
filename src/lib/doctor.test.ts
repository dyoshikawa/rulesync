// cspell:ignore cursorr rulez somethingelse -- deliberate typos used as fixtures
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_CONFIG_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { ensureDir, writeFileContent } from "../utils/file.js";
import {
  collectConfigFileDiagnostics,
  collectMergedConfigDiagnostics,
  doctorCommand,
  levenshteinDistance,
  offsetToPosition,
  suggestNearest,
} from "./doctor.js";
import { ALLOWED_NPM_TOKEN_ENV_NAMES_HINT } from "./npm-client.js";

const FILE = "rulesync.jsonc";

function codesOf(diagnostics: ReturnType<typeof collectConfigFileDiagnostics>): string[] {
  return diagnostics.map((diagnostic) => diagnostic.code);
}

describe("levenshteinDistance", () => {
  it("returns 0 for identical strings", () => {
    expect(levenshteinDistance({ a: "targets", b: "targets" })).toBe(0);
  });

  it("counts insertions, deletions and substitutions", () => {
    expect(levenshteinDistance({ a: "target", b: "targets" })).toBe(1);
    expect(levenshteinDistance({ a: "cursor", b: "cursorr" })).toBe(1);
    expect(levenshteinDistance({ a: "kitten", b: "sitting" })).toBe(3);
    expect(levenshteinDistance({ a: "", b: "abc" })).toBe(3);
  });
});

describe("suggestNearest", () => {
  it("suggests the closest candidate for a plausible typo", () => {
    expect(suggestNearest({ input: "target", candidates: ["targets", "features"] })).toBe(
      "targets",
    );
    expect(suggestNearest({ input: "cursorr", candidates: ["cursor", "copilot"] })).toBe("cursor");
  });

  it("returns undefined when nothing is close enough", () => {
    expect(
      suggestNearest({ input: "somethingelse", candidates: ["targets", "features"] }),
    ).toBeUndefined();
  });

  it("is case-insensitive", () => {
    expect(suggestNearest({ input: "Targets", candidates: ["targets"] })).toBe("targets");
  });
});

describe("offsetToPosition", () => {
  it("computes 1-based line and column", () => {
    const content = '{\n  "a": 1,\n  "b": }\n';
    expect(offsetToPosition({ content, offset: 0 })).toEqual({ line: 1, column: 1 });
    expect(offsetToPosition({ content, offset: content.indexOf('"b"') })).toEqual({
      line: 3,
      column: 3,
    });
  });

  it("clamps offsets beyond the content length", () => {
    expect(offsetToPosition({ content: "ab", offset: 100 })).toEqual({ line: 1, column: 3 });
  });
});

describe("collectConfigFileDiagnostics", () => {
  it("returns no diagnostics for a clean config", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode", "copilot"],
      features: ["rules", "mcp"],
    });
    expect(collectConfigFileDiagnostics({ file: FILE, content })).toEqual([]);
  });

  it("reports JSONC parse errors with line and column", () => {
    const content = '{\n  "targets": [,]\n}\n';
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]).toMatchObject({
      severity: "error",
      code: "config/parse-error",
      file: FILE,
      line: 2,
    });
  });

  it("accepts comments and trailing commas (JSONC)", () => {
    const content = `{
      // comment
      "$schema": "${RULESYNC_CONFIG_SCHEMA_URL}",
      "targets": ["claudecode",],
    }`;
    expect(collectConfigFileDiagnostics({ file: FILE, content })).toEqual([]);
  });

  it("accepts a byte order mark without moving error positions", () => {
    const content = JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL });
    expect(collectConfigFileDiagnostics({ file: FILE, content: `\uFEFF${content}` })).toEqual([]);

    const broken = '{"targets": [}';
    expect(collectConfigFileDiagnostics({ file: FILE, content: `\uFEFF${broken}` })).toEqual(
      collectConfigFileDiagnostics({ file: FILE, content: ` ${broken}` }),
    );
    expect(collectConfigFileDiagnostics({ file: FILE, content: "\uFEFF{,}" })).toMatchObject([
      { code: "config/parse-error", line: 1, column: 3 },
    ]);
  });

  it("warns on an empty file", () => {
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content: "" });
    expect(codesOf(diagnostics)).toEqual(["config/empty-file"]);
    expect(collectConfigFileDiagnostics({ file: FILE, content: "\uFEFF" })).toEqual(diagnostics);
  });

  it("errors when the root is not an object", () => {
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content: '["claudecode"]' });
    expect(codesOf(diagnostics)).toEqual(["config/not-an-object"]);
  });

  it("reports unknown top-level keys with a did-you-mean hint", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      target: ["claudecode"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    const unknownKey = diagnostics.find((d) => d.code === "config/unknown-key");
    expect(unknownKey).toMatchObject({
      severity: "error",
      message: expect.stringContaining("'target'"),
      hint: "Did you mean 'targets'?",
    });
  });

  it("reports unknown targets in array form with a suggestion", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["cursorr"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/unknown-target",
        severity: "error",
        hint: "Did you mean 'cursor'?",
      }),
    ]);
  });

  it("reports a deprecated target alias as a warning naming its replacement", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["grokcli"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/deprecated-target",
        severity: "warning",
        hint: "Use 'grokbuild' instead.",
      }),
    ]);
  });

  it("reports a deprecated target alias used as an outputRoots key", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["grokbuild"],
      outputRoots: { grokcli: "." },
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/deprecated-target", severity: "warning" }),
    ]);
  });

  it("accepts the wildcard target in array form", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["*"],
    });
    expect(collectConfigFileDiagnostics({ file: FILE, content })).toEqual([]);
  });

  it("rejects the wildcard key in object-form targets", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: { "*": ["rules"] },
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(codesOf(diagnostics)).toEqual(["config/invalid-value"]);
  });

  it("reports unknown feature names inside object-form targets", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: { claudecode: ["rulez"] },
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/unknown-feature",
        hint: "Did you mean 'rules'?",
      }),
    ]);
  });

  it("accepts per-feature object form including gitignoreDestination", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: { claudecode: { rules: true, gitignoreDestination: "gitattributes" } },
    });
    expect(collectConfigFileDiagnostics({ file: FILE, content })).toEqual([]);
  });

  it("warns on the deprecated ignore feature", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      features: ["rules", "ignore"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/deprecated-feature",
        severity: "warning",
        hint: "Use the 'permissions' feature instead.",
      }),
    ]);
  });

  it("errors when object-form targets is combined with features", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: { claudecode: ["rules"] },
      features: ["rules"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(codesOf(diagnostics)).toContain("config/targets-features-conflict");
  });

  it("errors on conflicting target pairs", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode", "claudecode-legacy"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(codesOf(diagnostics)).toContain("config/conflicting-targets");
  });

  it("emits an info when $schema is missing", () => {
    const content = JSON.stringify({ targets: ["claudecode"] });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/missing-schema", severity: "info" }),
    ]);
  });

  it("warns when $schema points elsewhere", () => {
    const content = JSON.stringify({
      $schema: "https://example.com/old-schema.json",
      targets: ["claudecode"],
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/outdated-schema", severity: "warning" }),
    ]);
  });

  it("warns when a source tokenEnv variable is not set", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [
        {
          source: "org/pkg",
          transport: "npm",
          registry: "https://registry.example.com",
          tokenEnv: "MY_UNSET_NPM_TOKEN",
        },
      ],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: { RULESYNC_NPM_TRUSTED_REGISTRIES: "https://registry.example.com" },
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/token-env-not-set", severity: "warning" }),
    ]);
  });

  it.each(["MY_NPM_TOKEN", "NODE_AUTH_TOKEN"])("does not warn when %s is set", (tokenEnv) => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [
        {
          source: "org/pkg",
          transport: "npm",
          registry: "https://registry.example.com",
          tokenEnv,
        },
      ],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: {
        [tokenEnv]: "secret",
        RULESYNC_NPM_TRUSTED_REGISTRIES: "https://registry.example.com",
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it("reports a tokenEnv sent to a registry the environment does not trust", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [
        {
          source: "org/pkg",
          transport: "npm",
          registry: "https://registry.example.com",
          tokenEnv: "MY_NPM_TOKEN",
        },
      ],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: { MY_NPM_TOKEN: "secret" },
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/token-registry-not-trusted", severity: "error" }),
    ]);
  });

  it("keeps the credentials of a source or registry URL out of its diagnostics", () => {
    const secret = "s3cr3t-t0ken";
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [
        {
          source: "org/pkg",
          transport: "npm",
          registry: `https://ci-user:${secret}@registry.example.com`,
          tokenEnv: "MY_NPM_TOKEN",
        },
        {
          // A dotted token with an unencoded "/" reads as a host with a path.
          source: "org/other",
          transport: "npm",
          registry: `https://to.invalid/${secret}@registry.invalid`,
          tokenEnv: "MY_NPM_TOKEN",
        },
        {
          source: `https://ci-user:${secret}@example.com/team/skills.git`,
          transport: "git",
          tokenEnv: "GITHUB_TOKEN",
        },
      ],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: { MY_NPM_TOKEN: "secret" },
    });
    const messages = diagnostics.map((diagnostic) => diagnostic.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "to registry https://***@registry.example.com, which is not trusted",
        ),
        expect.stringContaining("to registry https://***@registry.invalid, which is not trusted"),
        expect.stringContaining("Source 'https://***@example.com/team/skills.git' sets tokenEnv"),
      ]),
    );
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
  });

  it("reports a tokenEnv that names a non-npm secret", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [
        {
          source: "org/pkg",
          transport: "npm",
          registry: "https://registry.example.com",
          tokenEnv: "GITHUB_TOKEN",
        },
      ],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: { GITHUB_TOKEN: "secret" },
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/token-env-not-allowed",
        severity: "error",
        hint: ALLOWED_NPM_TOKEN_ENV_NAMES_HINT,
      }),
    ]);
  });

  it("surfaces schema violations on other keys as invalid-value errors", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      verbose: "yes",
    });
    const diagnostics = collectConfigFileDiagnostics({ file: FILE, content });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "config/invalid-value",
        message: expect.stringContaining("'verbose'"),
      }),
    ]);
  });

  it("reports source entry violations (registry without npm transport)", () => {
    const content = JSON.stringify({
      $schema: RULESYNC_CONFIG_SCHEMA_URL,
      targets: ["claudecode"],
      sources: [{ source: "org/repo", registry: "https://registry.example.com" }],
    });
    const diagnostics = collectConfigFileDiagnostics({
      file: FILE,
      content,
      env: {},
    });
    expect(codesOf(diagnostics)).toContain("config/invalid-value");
  });
});

describe("collectMergedConfigDiagnostics", () => {
  const baseFile = "rulesync.jsonc";
  const localFile = "rulesync.local.jsonc";

  it("reports a conflict produced only by merging the two files", () => {
    const diagnostics = collectMergedConfigDiagnostics({
      baseConfig: { features: ["rules"] },
      localConfig: { targets: { claudecode: ["rules"] } },
      baseFile,
      localFile,
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "config/targets-features-conflict", severity: "error" }),
    ]);
  });

  it("returns nothing when either file is missing", () => {
    expect(
      collectMergedConfigDiagnostics({
        baseConfig: undefined,
        localConfig: { targets: { claudecode: ["rules"] } },
        baseFile,
        localFile,
      }),
    ).toEqual([]);
  });

  it("returns nothing when the merged state is valid", () => {
    expect(
      collectMergedConfigDiagnostics({
        baseConfig: { targets: ["claudecode"] },
        localConfig: { features: ["rules"] },
        baseFile,
        localFile,
      }),
    ).toEqual([]);
  });

  it("skips the merge diagnostic when one file already carries the conflict", () => {
    expect(
      collectMergedConfigDiagnostics({
        baseConfig: { targets: { claudecode: ["rules"] }, features: ["rules"] },
        localConfig: {},
        baseFile,
        localFile,
      }),
    ).toEqual([]);
  });
});

describe("doctorCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let mockLogger: ReturnType<typeof createMockLogger>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    mockLogger = createMockLogger();
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it("succeeds on a clean configuration (end-to-end happy path)", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode", "copilot"],
        features: ["rules", "mcp"],
      }),
    );

    await doctorCommand(mockLogger, {});

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.success).toHaveBeenCalledWith(expect.stringContaining("No problems found"));
  });

  describe("pathGuard", () => {
    const createGuard = () => ({
      checkLocalConfigFile: vi.fn().mockResolvedValue(undefined),
      checkInputRoots: vi.fn().mockResolvedValue(undefined),
      checkConfig: vi.fn().mockResolvedValue(undefined),
    });

    it("checks the very values doctor goes on to read", async () => {
      await ensureDir(join(testDir, "src", RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], features: ["rules"], inputRoot: "src" }),
      );
      const pathGuard = createGuard();

      await doctorCommand(mockLogger, { pathGuard });

      expect(pathGuard.checkLocalConfigFile).toHaveBeenCalledExactlyOnceWith(
        join(testDir, "rulesync.local.jsonc"),
      );
      expect(pathGuard.checkInputRoots).toHaveBeenCalledExactlyOnceWith({
        paths: [join(testDir, "src", RULESYNC_RELATIVE_DIR_PATH)],
        field: "inputRoot",
      });
      expect(pathGuard.checkConfig).toHaveBeenCalledOnce();
      expect(pathGuard.checkConfig.mock.calls[0]?.[0].getInputRoots()).toEqual([
        join(testDir, "src", RULESYNC_RELATIVE_DIR_PATH),
      ]);
    });

    it("stops before the input roots are looked at when the guard refuses them", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], features: ["rules"], inputRoots: ["elsewhere"] }),
      );
      const pathGuard = createGuard();
      pathGuard.checkInputRoots.mockRejectedValue(new Error("refused by the guard"));

      await expect(doctorCommand(mockLogger, { pathGuard })).rejects.toThrow(
        "refused by the guard",
      );
      expect(pathGuard.checkConfig).not.toHaveBeenCalled();
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  it("reports defaults info when no config file exists and still succeeds", async () => {
    await doctorCommand(mockLogger, {});

    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining("config/no-config-file"));
    expect(mockLogger.success).toHaveBeenCalled();
  });

  it("reports a config that does not resolve instead of silently skipping the output checks", async () => {
    const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
    vi.stubEnv("HOME_DIR", homeDir);
    // KIRO_HOME inside the rulesync source directory makes a global kiro-cli
    // run refuse to resolve.
    vi.stubEnv("KIRO_HOME", join(testDir, ".rulesync"));
    try {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          $schema: RULESYNC_CONFIG_SCHEMA_URL,
          targets: ["kiro-cli"],
          features: ["rules"],
          global: true,
        }),
      );

      await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining("config/resolve-failed"),
      );
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("KIRO_HOME"));
    } finally {
      vi.unstubAllEnvs();
      await cleanupHome();
    }
  });

  it("reports a missing CODEX_HOME, which generate refuses", async () => {
    const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
    vi.stubEnv("HOME_DIR", homeDir);
    vi.stubEnv("CODEX_HOME", join(homeDir, "missing"));
    try {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          $schema: RULESYNC_CONFIG_SCHEMA_URL,
          targets: ["codexcli"],
          features: ["rules"],
          global: true,
        }),
      );

      await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("CODEX_HOME"));
    } finally {
      vi.unstubAllEnvs();
      await cleanupHome();
    }
  });

  it("throws a CLIError when the config contains errors", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ target: ["claudecode"] }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("config/unknown-key"));
  });

  it("treats warnings as errors with --strict", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        features: ["ignore"],
      }),
    );

    await doctorCommand(mockLogger, {});
    await expect(doctorCommand(mockLogger, { strict: true })).rejects.toThrow(CLIError);
  });

  it("detects conflicts produced by merging base and local config files", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, features: ["rules"] }),
    );
    await writeFileContent(
      join(testDir, "rulesync.local.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, targets: { claudecode: ["rules"] } }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/targets-features-conflict"),
    );
  });

  it("errors when inputRoot does not exist", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoot: join(testDir, "does-not-exist"),
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("accepts an existing inputRoot", async () => {
    await ensureDir(join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH));
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoot: join(testDir, "central"),
      }),
    );

    await doctorCommand(mockLogger, {});
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it("preserves the inputRoots field name for a one-element array", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [join(testDir, "missing")],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("'inputRoots' entry"));
  });

  it("uses merged-field precedence when base inputRoots and local inputRoot coexist", async () => {
    const baseRoot = join(testDir, "base");
    await ensureDir(baseRoot);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [baseRoot],
      }),
    );
    await writeFileContent(
      join(testDir, "rulesync.local.jsonc"),
      JSON.stringify({ inputRoot: join(testDir, "missing-local-parent") }),
    );

    await doctorCommand(mockLogger, {});

    expect(mockLogger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("diagnoses inputRoot and inputRoots in the same config file", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoot: join(testDir, "parent"),
        inputRoots: [join(testDir, "source")],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/input-roots-conflict"),
    );
  });

  it("accepts a missing optional overlay input root", async () => {
    await ensureDir(join(testDir, "base"));
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [join(testDir, "base"), join(testDir, "missing")],
      }),
    );

    await doctorCommand(mockLogger, {});
    expect(mockLogger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("errors when the primary inputRoots entry does not exist", async () => {
    const overlay = join(testDir, "overlay");
    await ensureDir(overlay);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [join(testDir, "missing"), overlay],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("errors when an optional overlay exists but is not a directory", async () => {
    const base = join(testDir, "base");
    const overlayFile = join(testDir, "overlay-file");
    await ensureDir(base);
    await writeFileContent(overlayFile, "not a directory");
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [base, overlayFile],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("warns on duplicate inputRoots entries", async () => {
    const shared = join(testDir, "shared");
    await ensureDir(shared);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [shared, shared],
      }),
    );

    await doctorCommand(mockLogger, {});
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("config/input-roots-duplicate"),
    );
  });

  it("reports an empty inputRoots entry, which the config schema accepts", async () => {
    const base = join(testDir, "base");
    await ensureDir(base);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [base, ""],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("'inputRoots[1]' is an empty string"),
    );
  });

  it("reports an empty inputRoot, which the config schema accepts", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoot: "",
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("'inputRoot' is an empty string"),
    );
  });

  // A wrong type is already reported by the schema check, so `doctor` must not
  // print a second `config/input-root-invalid` line for the same mistake.
  it("does not duplicate the schema error for a non-string inputRoots entry", async () => {
    const base = join(testDir, "base");
    await ensureDir(base);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [base, 42],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("Invalid value at 'inputRoots.1'"),
    );
    expect(mockLogger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-invalid"),
    );
  });

  // Reporting an empty entry must not suppress the existence checks that ran
  // before the entry was reported at all.
  it("still reports a missing primary root alongside an empty entry", async () => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [join(testDir, "missing-base"), ""],
      }),
    );

    await expect(doctorCommand(mockLogger, {})).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("'inputRoots[1]' is an empty string"),
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("config/input-root-not-found"),
    );
  });

  it("accepts an inputRoots array of existing directories", async () => {
    const base = join(testDir, "base");
    const overlay = join(testDir, "overlay");
    await ensureDir(base);
    await ensureDir(overlay);
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        inputRoots: [base, overlay],
      }),
    );

    await doctorCommand(mockLogger, {});
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("config/input-roots-duplicate"),
    );
  });

  it("honors the --config option", async () => {
    await ensureDir(join(testDir, "nested"));
    await writeFileContent(
      join(testDir, "nested", "custom.jsonc"),
      JSON.stringify({ target: ["claudecode"] }),
    );

    await expect(
      doctorCommand(mockLogger, { configPath: join("nested", "custom.jsonc") }),
    ).rejects.toThrow(CLIError);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("config/unknown-key"));
  });

  it("captures diagnostics in JSON mode", async () => {
    const jsonLogger = { ...createMockLogger(), jsonMode: true };
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, targets: ["cursorr"] }),
    );

    await expect(doctorCommand(jsonLogger, {})).rejects.toThrow(CLIError);
    expect(jsonLogger.captureData).toHaveBeenCalledWith(
      "diagnostics",
      expect.arrayContaining([expect.objectContaining({ code: "config/unknown-target" })]),
    );
    expect(jsonLogger.captureData).toHaveBeenCalledWith(
      "summary",
      expect.objectContaining({ errors: 1 }),
    );
  });

  it("keeps the closing summary off the JSON document, where the counts already are", async () => {
    const jsonLogger = { ...createMockLogger(), jsonMode: true };
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({
        $schema: RULESYNC_CONFIG_SCHEMA_URL,
        targets: ["claudecode"],
        features: ["ignore"],
      }),
    );

    await doctorCommand(jsonLogger, {});

    // `warn` now reaches the `--json` document's `warnings` array, so a line
    // that only restates `data.summary` would show up twice.
    expect(jsonLogger.captureData).toHaveBeenCalledWith(
      "summary",
      expect.objectContaining({ warnings: 1 }),
    );
    expect(jsonLogger.warn).not.toHaveBeenCalled();
  });

  describe("codexcli AGENTS.md size", () => {
    const writeCodexConfig = async (extra: Record<string, unknown> = {}) => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          $schema: RULESYNC_CONFIG_SCHEMA_URL,
          targets: ["codexcli"],
          features: ["rules"],
          ...extra,
        }),
      );
    };

    it("warns when the root AGENTS.md exceeds the default budget, and fails with --strict", async () => {
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));

      await doctorCommand(mockLogger, {});
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("codexcli/agents-md-size"),
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("is 40000 bytes, over the 32768-byte default limit"),
      );

      await expect(doctorCommand(mockLogger, { strict: true })).rejects.toThrow(CLIError);
    });

    it("reports the diagnostic against the root file with the remedy as the hint", async () => {
      const jsonLogger = { ...createMockLogger(), jsonMode: true };
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));

      await doctorCommand(jsonLogger, {});

      expect(jsonLogger.captureData).toHaveBeenCalledWith("diagnostics", [
        expect.objectContaining({
          severity: "warning",
          code: "codexcli/agents-md-size",
          file: "AGENTS.md",
          hint: expect.stringContaining("project_doc_max_bytes"),
        }),
      ]);
    });

    it("measures a nested AGENTS.md together with the root file on its chain", async () => {
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(20_000));
      await writeFileContent(join(testDir, "packages", "app", "AGENTS.md"), "b".repeat(20_000));

      await doctorCommand(mockLogger, {});

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("loaded while working in 'packages/app'"),
      );
    });

    it("points a nested-chain finding at the nested file whose directory it names", async () => {
      const jsonLogger = { ...createMockLogger(), jsonMode: true };
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(100));
      await writeFileContent(join(testDir, "packages", "app", "AGENTS.md"), "b".repeat(40_000));

      await doctorCommand(jsonLogger, {});

      expect(jsonLogger.captureData).toHaveBeenCalledWith("diagnostics", [
        expect.objectContaining({
          code: "codexcli/agents-md-size",
          file: join("packages", "app", "AGENTS.md"),
          message: expect.stringContaining("The on-disk codexcli instruction files"),
        }),
      ]);
    });

    it("reports nothing when no AGENTS.md exists on disk", async () => {
      await writeCodexConfig();

      await doctorCommand(mockLogger, { strict: true });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("skips the check in global mode", async () => {
      // Global scope resolves the output root to the home directory, so give it
      // a real one: without it the config fails to resolve and the check is
      // skipped for the wrong reason.
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      vi.stubEnv("HOME_DIR", homeDir);
      try {
        await writeCodexConfig({ global: true });
        await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));
        await writeFileContent(join(homeDir, "AGENTS.md"), "a".repeat(40_000));
        await writeFileContent(join(homeDir, ".codex", "AGENTS.md"), "a".repeat(40_000));

        await doctorCommand(mockLogger, { strict: true });

        expect(mockLogger.warn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        await cleanupHome();
      }
    });

    it("stays quiet when the files fit the budget", async () => {
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(1_000));

      await doctorCommand(mockLogger, { strict: true });

      expect(mockLogger.success).toHaveBeenCalledWith(expect.stringContaining("No problems found"));
    });

    it("uses project_doc_max_bytes from .codex/config.toml", async () => {
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        "project_doc_max_bytes = 65536\n",
      );

      await doctorCommand(mockLogger, { strict: true });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("warns that project docs are disabled when project_doc_max_bytes is 0", async () => {
      await writeCodexConfig();
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(10));
      await writeFileContent(join(testDir, ".codex", "config.toml"), "project_doc_max_bytes = 0\n");

      await doctorCommand(mockLogger, {});

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("codexcli/project-docs-disabled"),
      );
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("codexcli/agents-md-size"),
      );
    });

    it("skips the check when codexcli is not a target", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          $schema: RULESYNC_CONFIG_SCHEMA_URL,
          targets: ["agentsmd"],
          features: ["rules"],
        }),
      );
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));

      await doctorCommand(mockLogger, { strict: true });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("skips the check when codexcli does not generate rules", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          $schema: RULESYNC_CONFIG_SCHEMA_URL,
          targets: { codexcli: ["mcp"] },
        }),
      );
      await writeFileContent(join(testDir, "AGENTS.md"), "a".repeat(40_000));

      await doctorCommand(mockLogger, { strict: true });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });
});
