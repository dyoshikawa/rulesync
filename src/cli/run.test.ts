import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vite-plus/test";

import { run } from "./run.js";

describe("run", () => {
  let printError: MockInstance<typeof console.error>;

  beforeEach(() => {
    printError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(
      (() => undefined) as unknown as typeof process.exit,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should parse the command line with the loaded program", async () => {
    const parse = vi.fn();

    await run({ loadProgram: () => ({ createProgram: () => ({ parse }) }) as never });

    expect(parse).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("should report a program that cannot be loaded and exit with 1", async () => {
    await run({ loadProgram: () => Promise.reject(new Error("no program")) });

    expect(printError).toHaveBeenCalledWith(expect.stringContaining("no program"));
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
