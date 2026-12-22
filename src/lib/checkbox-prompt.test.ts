import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type CheckboxInput,
  type CheckboxOutput,
  checkboxPrompt,
  CheckboxPromptCancelledError,
  supportsUnicode,
  terminalColumns,
} from "./checkbox-prompt.js";

const SHOW_CURSOR = "\u001b[?25h";
const HIDE_CURSOR = "\u001b[?25l";

/** A terminal that records what is done to it. */
class FakeTerminal {
  readonly rawModes: boolean[] = [];
  readonly input: PassThrough & CheckboxInput;
  readonly output: PassThrough & CheckboxOutput;
  written = "";

  constructor(params: { isTTY?: boolean; columns?: number; rows?: number } = {}) {
    const { isTTY = true, columns = 80, rows = 24 } = params;
    const input: PassThrough & CheckboxInput = new PassThrough();
    input.isTTY = isTTY;
    input.isRaw = false;
    input.setRawMode = (mode: boolean): void => {
      input.isRaw = mode;
      this.rawModes.push(mode);
    };
    this.input = input;
    this.output = Object.assign(new PassThrough(), { columns, rows });
    this.output.on("data", (chunk: Buffer) => {
      this.written += chunk.toString();
    });
  }

  resize(size: { columns: number; rows?: number }): void {
    Object.assign(this.output, size);
    this.output.emit("resize");
  }
}

const PROCESS_EVENTS = ["exit", "SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK", "SIGCONT"];

function listenerCounts(terminal: FakeTerminal): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const event of PROCESS_EVENTS) {
    counts[event] = process.listenerCount(event);
  }
  for (const event of ["data", "end", "close", "error", "keypress"]) {
    counts[`input ${event}`] = terminal.input.listenerCount(event);
  }
  for (const event of ["resize", "error"]) {
    counts[`output ${event}`] = terminal.output.listenerCount(event);
  }
  return counts;
}

/** Let the streams deliver what was written to them. */
async function settleStreams(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const NAMES = ["pdf", "docx", "xlsx"];

function open(params: {
  terminal: FakeTerminal;
  names?: string[];
  checked?: string[];
  labelsAt?: (columns: number) => string[];
}): Promise<string[]> {
  const { terminal, names = NAMES, checked = [], labelsAt = () => names } = params;
  return checkboxPrompt({
    message: "Pick",
    choices: names.map((value) => ({ value, checked: checked.includes(value) })),
    labelsAt,
    shortcuts: { all: "a", invert: "i" },
    input: terminal.input,
    output: terminal.output,
  });
}

describe("checkboxPrompt", () => {
  let terminal: FakeTerminal;
  let before: Record<string, number>;

  beforeEach(() => {
    terminal = new FakeTerminal();
    before = listenerCounts(terminal);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** What every way out of the prompt has to leave behind. */
  async function expectRestored(): Promise<void> {
    await settleStreams();
    expect(terminal.input.isRaw).toBe(false);
    expect(terminal.input.readableFlowing).toBe(false);
    expect(terminal.written.lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(
      terminal.written.lastIndexOf(HIDE_CURSOR),
    );
    expect(listenerCounts(terminal)).toEqual(before);
  }

  it("should return the checked values in the order of the list", async () => {
    const answer = open({ terminal, checked: ["xlsx"] });
    expect(terminal.input.isRaw).toBe(true);
    terminal.input.write(" \r");

    await expect(answer).resolves.toEqual(["pdf", "xlsx"]);
    await expectRestored();
    expect(terminal.rawModes).toEqual([true, false]);
  });

  it("should return nothing for an enter pressed before anything else", async () => {
    const answer = open({ terminal });
    terminal.input.write("\r");
    await expect(answer).resolves.toEqual([]);
  });

  it("should read a key whose bytes arrive one at a time", async () => {
    const answer = open({ terminal });
    for (const byte of Buffer.from("\u001b[B é\u001bOB")) {
      terminal.input.write(Buffer.from([byte]));
      await settleStreams();
    }
    terminal.input.write(" \r");
    await expect(answer).resolves.toEqual(["docx", "xlsx"]);
  });

  it("should ignore Escape and take the key after it", async () => {
    const answer = open({ terminal });
    terminal.input.write("\u001b");
    // Past the time an escape sequence is waited for.
    await new Promise((resolve) => setTimeout(resolve, 600));
    terminal.input.write("a\r");
    await expect(answer).resolves.toEqual(NAMES);
  });

  it.each([
    ["Ctrl+C", "\u0003"],
    ["Ctrl+D", "\u0004"],
  ])("should be cancelled by %s", async (_description, bytes) => {
    const answer = open({ terminal });
    terminal.input.write(`a${bytes}\r`);
    await expect(answer).rejects.toBeInstanceOf(CheckboxPromptCancelledError);
    await expectRestored();
  });

  it("should be cancelled by the end of the input", async () => {
    const answer = open({ terminal });
    terminal.input.end("a");
    await expect(answer).rejects.toBeInstanceOf(CheckboxPromptCancelledError);
    await settleStreams();
    expect(listenerCounts(terminal)).toEqual(before);
    expect(terminal.input.isRaw).toBe(false);
  });

  it("should be cancelled when the input was over before it opened", async () => {
    terminal.input.destroy();
    await expect(open({ terminal })).rejects.toBeInstanceOf(CheckboxPromptCancelledError);
    expect(terminal.rawModes).not.toContain(true);
    expect(listenerCounts(terminal)).toEqual(before);
  });

  it("should take an answer that is followed by the end of the input", async () => {
    const answer = open({ terminal });
    terminal.input.end(" \r");
    await expect(answer).resolves.toEqual(["pdf"]);
  });

  it("should read an input that is not a terminal without touching its mode", async () => {
    terminal = new FakeTerminal({ isTTY: false });
    before = listenerCounts(terminal);
    const answer = open({ terminal });
    terminal.input.write("a\r");
    await expect(answer).resolves.toEqual(NAMES);
    expect(terminal.rawModes).toEqual([]);
  });

  it("should leave a terminal raw that was raw already", async () => {
    terminal.input.isRaw = true;
    const answer = open({ terminal });
    terminal.input.write("\r");
    await answer;
    expect(terminal.input.isRaw).toBe(true);
  });

  it.each([
    ["input", (): unknown => terminal.input.emit("error", new Error("EIO"))],
    ["output", (): unknown => terminal.output.emit("error", new Error("EIO"))],
  ])("should fail with the error of its %s", async (_stream, breakStream) => {
    const answer = open({ terminal });
    breakStream();
    await expect(answer).rejects.toThrow("EIO");
    await expectRestored();
  });

  it("should restore the terminal when drawing the first frame throws", async () => {
    const answer = open({
      terminal,
      labelsAt: () => {
        throw new Error("no labels");
      },
    });
    await expect(answer).rejects.toThrow("no labels");
    await expectRestored();
  });

  it("should restore the terminal when drawing after a resize throws", async () => {
    const answer = open({
      terminal,
      labelsAt: (columns) => {
        if (columns < 80) {
          throw new Error("too narrow");
        }
        return NAMES;
      },
    });
    terminal.resize({ columns: 40 });
    await expect(answer).rejects.toThrow("too narrow");
    await expectRestored();
  });

  it("should ask for the labels again when the width changes, and only then", async () => {
    const labelsAt = vi.fn((columns: number) => NAMES.map((name) => `${name}@${columns}`));
    const answer = open({ terminal, labelsAt });
    terminal.resize({ columns: 80, rows: 10 });
    terminal.resize({ columns: 40 });
    await settleStreams();
    expect(labelsAt.mock.calls).toEqual([[80], [40]]);
    expect(terminal.written).toContain("pdf@40");
    terminal.input.write("\r");
    await answer;
  });

  it("should die of a signal nobody else handles, with the terminal restored", async () => {
    vi.spyOn(process, "listenerCount").mockReturnValue(0);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    void open({ terminal });
    process.emit("SIGTERM", "SIGTERM");

    expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM");
    vi.mocked(process.listenerCount).mockRestore();
    await expectRestored();
  });

  it("should leave the process to another handler of the signal", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const other = vi.fn();
    process.on("SIGINT", other);
    try {
      const answer = open({ terminal });
      process.emit("SIGINT", "SIGINT");
      await expect(answer).rejects.toBeInstanceOf(CheckboxPromptCancelledError);
    } finally {
      process.off("SIGINT", other);
    }
    expect(other).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    await expectRestored();
  });

  it.skipIf(process.platform === "win32")(
    "should hand the terminal back while it is stopped by Ctrl+Z",
    async () => {
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        terminal.rawModes.push(terminal.input.isRaw === true);
        return true;
      });
      const answer = open({ terminal });
      terminal.input.write(" \u001a");
      await settleStreams();
      expect(kill).toHaveBeenCalledExactlyOnceWith(0, "SIGTSTP");
      // Cooked while stopped, and raw again once continued.
      expect(terminal.rawModes).toEqual([true, false, false, false, true]);
      terminal.input.write("\r");
      await expect(answer).resolves.toEqual(["pdf"]);
      await expectRestored();
    },
  );
});

describe("terminalColumns", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [100, "60", 100],
    [0, "60", 60],
    [undefined, "60", 60],
    [0, "-5", 80],
    [0, "wide", 80],
    [undefined, undefined, 80],
  ])("should take %s columns and CLI_WIDTH=%s for %i", (columns, cliWidth, expected) => {
    vi.stubEnv("CLI_WIDTH", cliWidth);
    expect(terminalColumns(Object.assign(new PassThrough(), { columns }))).toBe(expected);
  });
});

describe("supportsUnicode", () => {
  it.each<[NodeJS.Platform, NodeJS.ProcessEnv, boolean]>([
    ["linux", { TERM: "xterm-256color" }, true],
    ["linux", { TERM: "linux" }, false],
    ["linux", { TERM: "dumb" }, false],
    ["darwin", {}, true],
    ["win32", {}, false],
    ["win32", { WT_SESSION: "1" }, true],
    ["win32", { TERM_PROGRAM: "vscode" }, true],
    ["win32", { TERM: "xterm-256color" }, true],
  ])("should answer for %s with %o", (platform, env, expected) => {
    expect(supportsUnicode({ platform, env })).toBe(expected);
  });
});

/**
 * Runs a command on a pseudo-terminal and types the scripted keys into it, each
 * once the text it waits for has been drawn. Prints what the terminal showed as
 * JSON, with the exit status and whether the terminal was left as it was found.
 */
const PTY_DRIVER = `
import json, os, pty, select, sys, termios, time
steps = json.loads(sys.argv[1])
primary, secondary = pty.openpty()
before = termios.tcgetattr(secondary)
pid = os.fork()
if pid == 0:
    os.setsid()
    os.close(primary)
    for fd in (0, 1, 2):
        os.dup2(secondary, fd)
    os.execvp(sys.argv[2], sys.argv[2:])
output, seen, deadline, status = b"", 0, time.time() + 30, None
while time.time() < deadline:
    if select.select([primary], [], [], 0.05)[0]:
        output += os.read(primary, 65536)
        continue
    if status is not None:
        break
    if steps:
        at = output.find(steps[0][0].encode(), seen)
        if at >= 0:
            seen = len(output)
            keys = steps.pop(0)[1]
            if keys.startswith("signal "):
                os.kill(pid, int(keys[7:]))
            else:
                os.write(primary, keys.encode())
    done, code = os.waitpid(pid, os.WNOHANG)
    if done:
        status = code
if status is None:
    os.kill(pid, 9)
print(json.dumps({"output": output.decode(), "status": status,
    "restored": termios.tcgetattr(secondary)[:4] == before[:4]}))
`;

const hasPty =
  process.platform !== "win32" &&
  spawnSync("python3", ["-I", "-c", "import pty, termios; pty.openpty()"], { stdio: "ignore" })
    .status === 0;

type PtyResult = { output: string; status: number | null; restored: boolean };

async function runOnPty(steps: Array<[waitFor: string, keys: string]>): Promise<PtyResult> {
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "lib", "skill-prompt.ts")).href;
  const script = `
    import { promptSkillSelection } from ${JSON.stringify(moduleUrl)};
    promptSkillSelection({
      availableSkills: ["pdf", "docx", "xlsx"], preselectedSkills: [], localSkillNames: [],
    }).then(
      (selected) => console.log("selected " + JSON.stringify(selected)),
      (error) => console.log("failed " + error.name),
    );`;
  const child = spawn("python3", [
    "-I",
    "-c",
    PTY_DRIVER,
    JSON.stringify(steps),
    process.execPath,
    "--import",
    "tsx",
    "--input-type=module",
    "-e",
    script,
  ]);
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  await new Promise((resolve) => child.on("close", resolve));
  return JSON.parse(stdout);
}

describe.skipIf(!hasPty)("checkboxPrompt on a pseudo-terminal", { timeout: 40_000 }, () => {
  it("should select, submit, and let the process end", async () => {
    const result = await runOnPty([
      ["submit", "\u001b[B"],
      ["submit", " "],
      ["submit", "\r"],
    ]);
    expect(result.output).toContain('selected ["docx"]');
    expect(result.output.lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(
      result.output.lastIndexOf(HIDE_CURSOR),
    );
    expect(result).toMatchObject({ status: 0, restored: true });
  });

  it("should turn Ctrl+C into a cancelled selection", async () => {
    const result = await runOnPty([["submit", "\u0003"]]);
    expect(result.output).toContain("failed SkillSelectionCancelledError");
    expect(result).toMatchObject({ status: 0, restored: true });
  });

  it("should leave a usable terminal behind when it is killed", async () => {
    const result = await runOnPty([["submit", "signal 15"]]);
    expect(result.output.endsWith(SHOW_CURSOR)).toBe(true);
    expect(result).toMatchObject({ status: 15, restored: true });
  });
});
