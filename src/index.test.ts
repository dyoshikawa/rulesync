import { dirname } from "node:path";
import { inspect } from "node:util";

import { load as loadYaml } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "./config/config-resolver.js";
import type { Config } from "./config/config.js";
import { convertFromTool, generate, importFromTool, watch, type WatchHandle } from "./index.js";
import type { ConvertResult } from "./lib/convert.js";
import { convertFromTool as coreConvertFromTool } from "./lib/convert.js";
import type { GenerateResult } from "./lib/generate.js";
import { generate as coreGenerate, inspectInputRoots } from "./lib/generate.js";
import type { ImportResult } from "./lib/import.js";
import { importFromTool as coreImportFromTool } from "./lib/import.js";
import { watchTargets } from "./lib/watch.js";
import { ConsoleLogger } from "./utils/logger.js";

vi.mock("./config/config-resolver.js");
vi.mock("./lib/generate.js");
vi.mock("./lib/import.js");
vi.mock("./lib/convert.js");
vi.mock("./lib/watch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/watch.js")>()),
  watchTargets: vi.fn(),
}));
vi.mock("./utils/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./utils/logger.js")>();
  const MockConsoleLogger = vi.fn().mockImplementation(function () {
    return {
      configure: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
  });
  return {
    ...actual,
    ConsoleLogger: MockConsoleLogger,
  };
});

const mockConfig = {
  getConfigFilePath: () => "/project/rulesync.jsonc",
  getOutputRoots: () => ["/project"],
  getInputRoots: () => [process.cwd()],
} as unknown as Config;

const mockGenerateResult: GenerateResult = {
  rulesCount: 1,
  rulesPaths: ["/project/.cursorrules"],
  ignoreCount: 0,
  ignorePaths: [],
  mcpCount: 0,
  mcpPaths: [],
  modelsCount: 0,
  modelsPaths: [],
  commandsCount: 0,
  commandsPaths: [],
  subagentsCount: 0,
  subagentsPaths: [],
  skillsCount: 0,
  skillsPaths: [],
  hooksCount: 0,
  hooksPaths: [],
  permissionsCount: 0,
  permissionsPaths: [],
  checksCount: 0,
  checksPaths: [],
  workflowsCount: 0,
  workflowsPaths: [],
  activationCount: 0,
  activationPaths: [],
  pluginManifestCount: 0,
  pluginManifestPaths: [],
  skills: [],
  hasDiff: false,
  sourceLoadFailed: false,
  sourceLoadFailedFeatures: [],
  skippedTargets: [],
  unknownFeatures: [],
  hasFailedRemoval: false,
  deletedPathsByFeature: {},
  keyOperationsByFeature: {},
  refusedPathsByFeature: {},
};

const mockImportResult: ImportResult = {
  rulesCount: 1,
  ignoreCount: 0,
  mcpCount: 0,
  modelsCount: 0,
  commandsCount: 0,
  subagentsCount: 0,
  skillsCount: 0,
  hooksCount: 0,
  permissionsCount: 0,
  checksCount: 0,
  workflowsCount: 0,
};

const mockConvertResult: ConvertResult = {
  rulesCount: 1,
  ignoreCount: 0,
  mcpCount: 0,
  modelsCount: 0,
  commandsCount: 0,
  subagentsCount: 0,
  skillsCount: 0,
  hooksCount: 0,
  permissionsCount: 0,
  checksCount: 0,
  workflowsCount: 0,
  refusedPathsByFeature: {},
};

beforeEach(() => {
  vi.mocked(ConfigResolver.resolve).mockResolvedValue(mockConfig as never);
  vi.mocked(inspectInputRoots).mockResolvedValue({
    existing: [process.cwd()],
    missing: [],
    message: undefined,
  });
  vi.mocked(coreGenerate).mockResolvedValue(mockGenerateResult);
  vi.mocked(coreImportFromTool).mockResolvedValue(mockImportResult);
  vi.mocked(coreConvertFromTool).mockResolvedValue(mockConvertResult);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("generate", () => {
  it("should default silent to true", async () => {
    await generate();

    expect(ConsoleLogger).toHaveBeenCalledWith({ verbose: false, silent: true });
  });

  it("should allow overriding silent to false", async () => {
    await generate({ silent: false });

    expect(ConsoleLogger).toHaveBeenCalledWith({ verbose: false, silent: false });
  });

  it("should pass options to ConfigResolver.resolve", async () => {
    await generate({
      targets: ["claudecode", "cursor"],
      features: ["rules", "mcp"],
      verbose: true,
      silent: false,
    });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: ["claudecode", "cursor"],
        features: ["rules", "mcp"],
        verbose: true,
        silent: false,
      }),
    );
  });

  it("should throw if .rulesync directory does not exist", async () => {
    vi.mocked(inspectInputRoots).mockResolvedValue({
      existing: [],
      missing: ["/project/.rulesync"],
      message:
        "Rulesync source directory '/project/.rulesync' does not exist. Run 'rulesync init' first.",
    });

    await expect(generate()).rejects.toThrow("Run 'rulesync init' first");
  });

  it("should call core generate and return result", async () => {
    const result = await generate();

    expect(coreGenerate).toHaveBeenCalledWith(expect.objectContaining({ config: mockConfig }));
    expect(result).toEqual(mockGenerateResult);
  });

  it("should inspect config.getInputRoots() rather than each outputRoot", async () => {
    const inputRootsMock = ["/some/input-root"] as const;
    vi.mocked(ConfigResolver.resolve).mockResolvedValue({
      getOutputRoots: () => ["/project-a", "/project-b"],
      getInputRoots: () => inputRootsMock,
    } as unknown as Config as never);

    await generate();

    // Single check, scoped to the input roots, not per outputRoot.
    expect(inspectInputRoots).toHaveBeenCalledTimes(1);
    expect(inspectInputRoots).toHaveBeenCalledWith(inputRootsMock);
  });

  it("should forward inputRoot to ConfigResolver.resolve", async () => {
    await generate({ inputRoot: "./central-rules" });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ inputRoot: "./central-rules" }),
    );
  });

  it("should forward inputRoots to ConfigResolver.resolve", async () => {
    await generate({ inputRoots: ["./base", "./overlay"] });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ inputRoots: ["./base", "./overlay"] }),
    );
  });

  it("should generate when inspection reports only a missing optional overlay", async () => {
    const inputRootsMock = ["/some/input-root", "/another/root"] as const;
    vi.mocked(ConfigResolver.resolve).mockResolvedValue({
      getOutputRoots: () => ["/project"],
      getInputRoots: () => inputRootsMock,
    } as unknown as Config as never);
    vi.mocked(inspectInputRoots).mockResolvedValue({
      existing: [inputRootsMock[0]],
      missing: [inputRootsMock[1]],
      message: undefined,
    });

    await expect(generate()).resolves.toEqual(mockGenerateResult);
    expect(coreGenerate).toHaveBeenCalledTimes(1);
  });
});

describe("watch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Makes the next `watchTargets` call return a watcher closed by `close`. */
  function mockWatcher(close: () => Promise<void> = vi.fn(async () => {})) {
    vi.mocked(watchTargets).mockReturnValueOnce({ close, ready: Promise.resolve() });
    return close;
  }

  /** The parameters `watch` passed to the latest `watchTargets` call. */
  function lastWatcherParams() {
    const params = vi.mocked(watchTargets).mock.lastCall?.[0];
    expect.assert(params);
    return params;
  }

  it("reports a failed run with its paths and redacts the parser input", async () => {
    vi.useFakeTimers();
    const close = mockWatcher();
    const run = vi.fn(async () => loadYaml("description: private-marker\n  bad: [\n"));
    const onError = vi.fn();
    const handle = await watch({ run, onError });

    const path = mockConfig.getConfigFilePath();
    const watcher = lastWatcherParams();
    watcher.onChange({ path });
    await vi.runAllTimersAsync();
    expect(run).toHaveBeenCalledWith({ triggers: [path], signal: expect.any(AbortSignal) });
    expect(onError).toHaveBeenCalledWith({
      kind: "run",
      error: expect.any(Error),
      triggers: [path],
    });
    expect(inspect(onError.mock.calls, { depth: 10 })).not.toContain("private-marker");

    watcher.onChange({ path });
    await handle.close();
    await vi.runAllTimersAsync();
    expect(close).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("passes configPath, inputRoots and debounceMs through", async () => {
    vi.useFakeTimers();
    mockWatcher();
    const run = vi.fn(async () => {});
    const handle = await watch({
      configPath: "/project/custom.jsonc",
      inputRoots: ["/project/rules-source"],
      debounceMs: 50,
      run,
      onError: vi.fn(),
    });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith({
      configPath: "/project/custom.jsonc",
      inputRoots: ["/project/rules-source"],
      silent: true,
    });
    expect(inspectInputRoots).toHaveBeenCalledWith([process.cwd()]);
    const watcher = lastWatcherParams();
    expect(watcher.targets.map((target) => target.directory)).toEqual([
      process.cwd(),
      dirname(mockConfig.getConfigFilePath()),
    ]);

    watcher.onChange({ path: "/project/a.md" });
    await vi.advanceTimersByTimeAsync(49);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();

    await handle.close();
  });

  it("rejects before watching when the primary input root is missing", async () => {
    vi.mocked(inspectInputRoots).mockResolvedValue({
      existing: [],
      missing: [process.cwd()],
      message: "Input root not found",
    });

    await expect(watch({ run: vi.fn(), onError: vi.fn() })).rejects.toThrow("Input root not found");
    expect(watchTargets).not.toHaveBeenCalled();
  });

  it("reports a filesystem error with its directory", async () => {
    mockWatcher();
    const onError = vi.fn();
    const handle = await watch({ run: vi.fn(), onError });

    const error = new Error("EACCES");
    lastWatcherParams().onError({ error, directory: "/project/.rulesync" });
    expect(onError).toHaveBeenCalledWith({
      kind: "filesystem",
      error,
      directory: "/project/.rulesync",
    });

    await handle.close();
  });

  it("keeps watching when onError throws", async () => {
    vi.useFakeTimers();
    mockWatcher();
    const run = vi.fn(async () => {
      if (run.mock.calls.length === 1) {
        throw new Error("run failed");
      }
    });
    const onError = vi.fn(() => {
      throw new Error("onError failed");
    });
    const handle = await watch({ run, onError });

    const watcher = lastWatcherParams();
    watcher.onChange({ path: "/project/a.md" });
    await vi.runAllTimersAsync();
    expect(() =>
      watcher.onError({ error: new Error("EACCES"), directory: "/project" }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(2);
    const logger = vi.mocked(ConsoleLogger).mock.results.at(-1)?.value as { error: unknown };
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("onError failed"));

    watcher.onChange({ path: "/project/b.md" });
    await vi.runAllTimersAsync();
    expect(run).toHaveBeenCalledTimes(2);
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("closes after the active run and the file watchers finish", async () => {
    vi.useFakeTimers();
    const { promise: watcherClosed, resolve: finishWatcherClose } = Promise.withResolvers<void>();
    mockWatcher(() => watcherClosed);
    const { promise: runReleased, resolve: releaseRun } = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const handle = await watch({
      run: async (params) => {
        signal = params.signal;
        await runReleased;
      },
      onError: vi.fn(),
    });

    lastWatcherParams().onChange({ path: "/project/a.md" });
    await vi.runAllTimersAsync();
    expect(signal?.aborted).toBe(false);

    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false);

    releaseRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false);

    finishWatcherClose();
    await closing;
    expect(closed).toBe(true);
  });

  it("keeps watching when onError throws a value that cannot be printed", async () => {
    mockWatcher();
    const handle = await watch({
      run: vi.fn(),
      onError: () => {
        throw Object.create(null);
      },
    });

    expect(() =>
      lastWatcherParams().onError({ error: new Error("EACCES"), directory: "/project" }),
    ).not.toThrow();
    const logger = vi.mocked(ConsoleLogger).mock.results.at(-1)?.value as { error: unknown };
    expect(logger.error).toHaveBeenCalledWith(
      "watch: onError threw a value that cannot be printed",
    );

    await handle.close();
  });

  it("keeps watching when onError throws and logging the failure throws too", async () => {
    mockWatcher();
    const onError = vi.fn(() => {
      throw new Error("onError failed");
    });
    const handle = await watch({ run: vi.fn(), onError });
    const logger = vi.mocked(ConsoleLogger).mock.results.at(-1)?.value as {
      error: ReturnType<typeof vi.fn>;
    };
    logger.error.mockImplementation(() => {
      throw new Error("console.error failed");
    });

    expect(() =>
      lastWatcherParams().onError({ error: new Error("EACCES"), directory: "/project" }),
    ).not.toThrow();
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("onError failed"));

    await handle.close();
  });

  it("waits for the active run even when closing a file watcher fails", async () => {
    vi.useFakeTimers();
    const closeError = new Error("close failed");
    mockWatcher(async () => {
      throw closeError;
    });
    const { promise: runReleased, resolve: releaseRun } = Promise.withResolvers<void>();
    const handle = await watch({ run: () => runReleased, onError: vi.fn() });

    lastWatcherParams().onChange({ path: "/project/a.md" });
    await vi.runAllTimersAsync();

    let outcome: unknown;
    const closing = handle.close().catch((error: unknown) => {
      outcome = error;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBeUndefined();

    releaseRun();
    await closing;
    expect(outcome).toBe(closeError);
  });

  it("aborts the signal when run closes the handle before its first await", async () => {
    vi.useFakeTimers();
    mockWatcher();
    let handle: WatchHandle | undefined;
    let abortedAfterClose: boolean | undefined;
    handle = await watch({
      run: async ({ signal }) => {
        void handle?.close();
        abortedAfterClose = signal.aborted;
      },
      onError: vi.fn(),
    });

    lastWatcherParams().onChange({ path: "/project/a.md" });
    await vi.runAllTimersAsync();

    expect(abortedAfterClose).toBe(true);
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("does not wait for the active run when closed from inside it", async () => {
    vi.useFakeTimers();
    mockWatcher();
    let handle: WatchHandle | undefined;
    let closedInside = false;
    handle = await watch({
      run: async () => {
        await Promise.resolve();
        await handle?.close();
        closedInside = true;
      },
      onError: vi.fn(),
    });

    lastWatcherParams().onChange({ path: "/project/a.md" });
    await vi.runAllTimersAsync();

    expect(closedInside).toBe(true);
    await expect(handle.close()).resolves.toBeUndefined();
  });
});

describe("importFromTool", () => {
  it("should default silent to true", async () => {
    await importFromTool({ target: "claudecode" });

    expect(ConsoleLogger).toHaveBeenCalledWith({ verbose: false, silent: true });
  });

  it("should wrap target in array for ConfigResolver", async () => {
    await importFromTool({ target: "cursor" });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: ["cursor"],
      }),
    );
  });

  it("should call core importFromTool with correct tool", async () => {
    const result = await importFromTool({ target: "claudecode" });

    expect(coreImportFromTool).toHaveBeenCalledWith(
      expect.objectContaining({ config: mockConfig, tool: "claudecode" }),
    );
    expect(result).toEqual(mockImportResult);
  });

  it("should pass features and other options through", async () => {
    await importFromTool({
      target: "claudecode",
      features: ["rules", "commands"],
      verbose: true,
      silent: false,
    });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: ["claudecode"],
        features: ["rules", "commands"],
        verbose: true,
        silent: false,
      }),
    );
  });
});

describe("convertFromTool", () => {
  it("should throw when from is empty", async () => {
    await expect(
      convertFromTool({ from: "" as unknown as "claudecode", to: ["cursor"] }),
    ).rejects.toThrow("from is required");
  });

  it("should throw when to is empty", async () => {
    await expect(convertFromTool({ from: "claudecode", to: [] })).rejects.toThrow("to is required");
  });

  it("should throw when to includes from (self-conversion)", async () => {
    await expect(
      convertFromTool({ from: "claudecode", to: ["cursor", "claudecode"] }),
    ).rejects.toThrow("Destination tools must not include the source tool 'claudecode'");
  });

  it("should deduplicate to array before forwarding to core convertFromTool", async () => {
    await convertFromTool({
      from: "claudecode",
      to: ["cursor", "cursor", "copilot", "cursor"],
    });

    expect(coreConvertFromTool).toHaveBeenCalledWith(
      expect.objectContaining({
        fromTool: "claudecode",
        toTools: ["cursor", "copilot"],
      }),
    );
  });

  it("should default silent to true", async () => {
    await convertFromTool({ from: "claudecode", to: ["cursor"] });

    expect(ConsoleLogger).toHaveBeenCalledWith({ verbose: false, silent: true });
  });

  it("should pass from as a single-element targets array to ConfigResolver", async () => {
    await convertFromTool({ from: "claudecode", to: ["cursor"] });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: ["claudecode"],
      }),
    );
  });

  it("should default features to ['*'] when not provided (matches CLI behavior)", async () => {
    await convertFromTool({ from: "claudecode", to: ["cursor"] });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        features: ["*"],
      }),
    );
  });

  it("should call core convertFromTool with correct arguments and return result", async () => {
    const result = await convertFromTool({
      from: "claudecode",
      to: ["cursor", "copilot"],
    });

    expect(coreConvertFromTool).toHaveBeenCalledWith(
      expect.objectContaining({
        config: mockConfig,
        fromTool: "claudecode",
        toTools: ["cursor", "copilot"],
      }),
    );
    expect(result).toEqual(mockConvertResult);
  });

  it("should pass features and other options through", async () => {
    await convertFromTool({
      from: "claudecode",
      to: ["cursor"],
      features: ["rules", "commands"],
      verbose: true,
      silent: false,
      dryRun: true,
    });

    expect(ConfigResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: ["claudecode"],
        features: ["rules", "commands"],
        verbose: true,
        silent: false,
        dryRun: true,
      }),
    );
  });
});

describe("parser errors thrown out of the API", () => {
  const SECRET = "sk-live-SECRET-0123456789";

  function wrappedYamlError(): Error {
    let cause: unknown;
    try {
      loadYaml(`model: x\napi_key: ${SECRET}\n  bad: [\n`);
    } catch (error) {
      cause = error;
    }
    return new Error("Failed to parse config.yaml: YAMLException: bad indentation", { cause });
  }

  it.each([
    ["generate", () => generate()],
    ["importFromTool", () => importFromTool({ target: "claudecode" })],
    ["convertFromTool", () => convertFromTool({ from: "claudecode", to: ["cursor"] })],
  ])("%s rethrows the same error with the parser error's input redacted", async (_name, run) => {
    const thrown = wrappedYamlError();
    // Guard: the cause does carry the input before redaction.
    expect(inspect(thrown, { depth: 10 })).toContain(SECRET);
    vi.mocked(coreGenerate).mockRejectedValue(thrown);
    vi.mocked(coreImportFromTool).mockRejectedValue(thrown);
    vi.mocked(coreConvertFromTool).mockRejectedValue(thrown);

    const error = await run().then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBe(thrown);
    expect(inspect(error, { depth: 10 })).not.toContain(SECRET);
  });
});
