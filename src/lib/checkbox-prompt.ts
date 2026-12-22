import { constants } from "node:os";
import { type Key, emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";

import {
  type CheckboxShortcuts,
  type CheckboxState,
  type ViewOptions,
  applyKey,
  eraseFrame,
  renderPrompt,
  renderSubmitted,
} from "./checkbox-prompt-view.js";

/** Thrown when the prompt is closed without an answer: Ctrl+C, Ctrl+D, or the end of the input. */
export class CheckboxPromptCancelledError extends Error {
  constructor() {
    super("The prompt was cancelled.");
    this.name = "CheckboxPromptCancelledError";
  }
}

/** The part of `process.stdin` the prompt uses. */
export type CheckboxInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  readableEnded?: boolean;
  readableFlowing?: boolean | null;
  destroyed?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

/** The part of `process.stdout` the prompt uses. */
export type CheckboxOutput = NodeJS.WritableStream & {
  columns?: number;
  rows?: number;
  hasColors?: () => boolean;
};

const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";

/** The size to assume when nothing says how large the terminal is. */
const FALLBACK_COLUMNS = 80;
const FALLBACK_ROWS = 24;

/** How long the keyboard has to be quiet before the prompt is shown. */
const TYPE_AHEAD_QUIET_MS = 50;

/**
 * Listens for the errors of a terminal that is gone. Without a listener, the
 * next thing written to it would end the process with a stack trace.
 */
function ignoreError(): void {}

/**
 * The signals that end the process while the prompt is open. Ctrl+C is not one
 * of them — raw mode delivers it as a key — but a `kill` from outside is, and
 * so are a closed terminal and, on Windows, Ctrl+Break.
 */
const TERMINATION_SIGNALS: readonly NodeJS.Signals[] =
  process.platform === "win32"
    ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]
    : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

/** End the process by a signal nobody handles. */
function dieOf(signal: NodeJS.Signals): void {
  try {
    process.kill(process.pid, signal);
  } catch {
    // Windows can raise only some of the signals it delivers.
    process.exit(128 + constants.signals[signal]);
  }
}

/**
 * The width set by the `CLI_WIDTH` environment variable, for a terminal that
 * reports none. Anything but a positive number is passed over.
 */
function configuredColumns(): number | undefined {
  const width = Number.parseInt(process.env.CLI_WIDTH ?? "", 10);
  return width > 0 ? width : undefined;
}

/**
 * How wide the prompt takes the terminal to be.
 *
 * A width of zero is treated as no width at all rather than as a terminal with
 * no room in it: a TTY reports it while it is being resized. It lands on
 * `CLI_WIDTH` first and on 80 columns after that, exactly as a width that was
 * never reported does.
 */
export function terminalColumns(output: CheckboxOutput): number {
  return output.columns || configuredColumns() || FALLBACK_COLUMNS;
}

/**
 * Whether the terminal can be expected to have the glyphs of the prompt.
 *
 * The Linux console does not, and neither does the console window of older
 * Windows. Anything that replaces the latter names itself in the environment:
 * Windows Terminal, ConEmu, the editors, and whatever sets `TERM`.
 */
export function supportsUnicode(params: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}): boolean {
  const { platform, env } = params;
  if (env.TERM === "linux" || env.TERM === "dumb") {
    return false;
  }
  if (platform !== "win32") {
    return true;
  }
  return [env.WT_SESSION, env.ConEmuTask, env.TERM_PROGRAM, env.TERMINAL_EMULATOR, env.TERM].some(
    Boolean,
  );
}

/**
 * Ask the user to check any number of entries, and return the checked ones in
 * the order they were listed.
 *
 * `labelsAt` is asked for the labels again whenever the width of the terminal
 * changes, so they are cut to the window as it is and not as it was when the
 * prompt opened.
 *
 * However the prompt ends — an answer, a cancel, an error thrown while drawing,
 * a signal, or `process.exit` somewhere else — raw mode, the cursor and every
 * listener are put back first.
 */
export function checkboxPrompt(params: {
  message: string;
  choices: ReadonlyArray<Readonly<{ value: string; checked: boolean }>>;
  labelsAt: (columns: number) => readonly string[];
  shortcuts: CheckboxShortcuts;
  input?: CheckboxInput;
  output?: CheckboxOutput;
}): Promise<string[]> {
  const { message, choices, labelsAt, shortcuts } = params;
  const input: CheckboxInput = params.input ?? process.stdin;
  const output: CheckboxOutput = params.output ?? process.stdout;

  return new Promise((resolve, reject) => {
    let state: CheckboxState = { active: 0, checked: choices.map(({ checked }) => checked) };
    let frame: readonly string[] | undefined;
    let labels: readonly string[] = [];
    let labelledColumns: number | undefined;
    let isOpen = true;
    // Whether the user has the question on screen, and keys can answer it.
    let isShown = false;
    let hasTypedAhead = false;
    let isSuspended = false;
    let expectsContinue = false;

    const wasRaw = input.isRaw === true;
    const wasFlowing = input.readableFlowing === true;
    // Key bytes are decoded on a stream of the prompt's own, because
    // `emitKeypressEvents` leaves its listener on the stream it is given. The
    // decoder holds on to a key whose bytes arrive in several chunks. It is
    // handed the bytes as an event, not through its buffer, so that a key is
    // judged by the moment it was read at.
    const decoder = new PassThrough();

    const setRawMode = (mode: boolean): void => {
      if (input.isTTY === true) {
        input.setRawMode?.(mode);
      }
    };

    const viewOptions = (): ViewOptions => ({
      columns: terminalColumns(output),
      rows: output.rows || FALLBACK_ROWS,
      unicode: supportsUnicode({ platform: process.platform, env: process.env }),
      // Answers for `NO_COLOR`, `FORCE_COLOR` and `TERM=dumb` as well.
      color: output.hasColors?.() ?? false,
    });

    const layOutLabels = (columns: number): void => {
      if (labelledColumns !== columns) {
        labels = labelsAt(columns);
        labelledColumns = columns;
      }
    };

    // One write per frame, so a terminal never shows a half-drawn list.
    const draw = (render: (options: ViewOptions) => readonly string[]): void => {
      const options = viewOptions();
      layOutLabels(options.columns);
      const next = render(options);
      const erase = frame === undefined ? "" : eraseFrame(frame);
      output.write(`${HIDE_CURSOR}${erase}${next.join("\r\n")}`);
      frame = next;
    };

    const drawPrompt = (): void => {
      draw((options) => renderPrompt({ message, labels, state, shortcuts, options }));
    };

    const restoreTerminal = (): void => {
      try {
        setRawMode(wasRaw);
      } catch {
        // The terminal is gone, and its mode with it.
      }
      // The listener stays behind when the write fails: the terminal is gone,
      // and whatever the program writes to it next fails as well.
      output.on("error", ignoreError);
      output.write(`${frame === undefined ? "" : "\r\n"}${SHOW_CURSOR}`, (error) => {
        if (!error) {
          output.off("error", ignoreError);
        }
      });
    };

    /** Put everything back. Only the first call does anything. */
    const close = (): boolean => {
      if (!isOpen) {
        return false;
      }
      isOpen = false;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", fail);
      output.off("resize", onResize);
      process.off("exit", close);
      process.off("SIGCONT", onContinue);
      for (const signal of TERMINATION_SIGNALS) {
        process.off(signal, onSignal);
      }
      if (!wasFlowing) {
        input.pause();
      }
      decoder.destroy();
      restoreTerminal();
      output.off("error", fail);
      return true;
    };

    const fail = (error: unknown): void => {
      if (close()) {
        reject(error);
      }
    };

    /** Run a listener so that what it throws ends the prompt instead of the process. */
    const guarded = (action: () => void): void => {
      if (!isOpen) {
        return;
      }
      try {
        action();
      } catch (error) {
        fail(error);
      }
    };

    const resume = (): void => {
      isSuspended = false;
      // Turned off first: the shell has changed the mode behind Node's back,
      // and Node skips a change to the mode it believes is already set.
      setRawMode(false);
      setRawMode(true);
      if (isShown) {
        drawPrompt();
      }
    };

    /**
     * Ctrl+Z, which raw mode delivers as a key. The whole foreground group is
     * stopped, as the terminal itself would do it, so that a package runner
     * waiting for this process is stopped along with it.
     */
    const suspend = (): void => {
      if (process.platform === "win32" || input.isTTY !== true) {
        return;
      }
      restoreTerminal();
      // The shell prints below the frame, so the next one starts afresh.
      frame = undefined;
      isSuspended = true;
      expectsContinue = true;
      process.kill(0, "SIGTSTP");
      // Runs once the process is continued — or right away where nothing could
      // stop it, which is a process no shell has job control over.
      setImmediate(() => guarded(() => isSuspended && resume()));
    };

    const submit = (): void => {
      draw((options) => renderSubmitted({ message, labels, state, options }));
      if (close()) {
        resolve(choices.filter((_choice, index) => state.checked[index]).map(({ value }) => value));
      }
    };

    const onKey = (key: Key): void => {
      const action = applyKey({ state, key, shortcuts });
      if (!isShown && action.kind !== "cancel") {
        return;
      }
      switch (action.kind) {
        case "update":
          state = action.state;
          drawPrompt();
          return;
        case "submit":
          submit();
          return;
        case "cancel":
          fail(new CheckboxPromptCancelledError());
          return;
        case "suspend":
          suspend();
          return;
        case "ignore":
          return;
      }
    };

    const onData = (chunk: Buffer | string): void => {
      hasTypedAhead = true;
      decoder.emit("data", Buffer.from(chunk));
    };
    const onEnd = (): void => fail(new CheckboxPromptCancelledError());
    const onResize = (): void => guarded(() => isShown && !isSuspended && drawPrompt());
    const onContinue = (): void =>
      guarded(() => {
        if (!expectsContinue) {
          // Stopped by someone else, so the shell has printed below the frame
          // with no chance to let go of it first. The next one takes over the
          // line the cursor is on and nothing above it.
          frame = [];
        }
        expectsContinue = false;
        resume();
      });

    const onSignal = (signal: NodeJS.Signals): void => {
      close();
      if (process.listenerCount(signal) === 0) {
        // Nobody else is listening, so the process ends the way it would have
        // without the prompt, exit status included.
        dieOf(signal);
        return;
      }
      reject(new CheckboxPromptCancelledError());
    };

    const show = (): void => {
      isShown = true;
      drawPrompt();
    };

    /**
     * Show the prompt once nothing typed before it is left to read.
     *
     * Those keys were not meant for a question nobody had seen, and an enter
     * among them would write files on the strength of it. They wait in the
     * terminal until it is read, and nothing says how many there are, so it is
     * read until it stays quiet. The turn after the timer is for a process that
     * was busy meanwhile: its timer fires before the terminal is read again.
     */
    const showOnceQuiet = (): void => {
      hasTypedAhead = false;
      setTimeout(() => {
        setImmediate(() => guarded(hasTypedAhead ? showOnceQuiet : show));
      }, TYPE_AHEAD_QUIET_MS);
    };

    guarded(() => {
      process.on("exit", close);
      process.on("SIGCONT", onContinue);
      for (const signal of TERMINATION_SIGNALS) {
        process.on(signal, onSignal);
      }
      output.on("error", fail);
      output.on("resize", onResize);

      emitKeypressEvents(decoder);
      decoder.on("keypress", (_text: string | undefined, key: Key) => guarded(() => onKey(key)));

      if (input.readableEnded === true || input.destroyed === true) {
        fail(new CheckboxPromptCancelledError());
        return;
      }
      setRawMode(true);
      // Ahead of the wait, so that no key is typed while they are worked out.
      layOutLabels(terminalColumns(output));
      if (input.isTTY !== true) {
        // Piped input is written ahead of the question by nature.
        show();
      }
      input.on("error", fail);
      input.on("end", onEnd);
      input.on("close", onEnd);
      input.on("data", onData);
      input.resume();
      if (!isShown) {
        showOnceQuiet();
      }
    });
  });
}
