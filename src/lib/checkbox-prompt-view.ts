import type { Key } from "node:readline";
import { styleText } from "node:util";

import { stripControlCharacters } from "../utils/control-characters.js";
import { ELLIPSIS_WIDTH, displayWidthOf, shortenToWidth } from "../utils/display-width.js";

/**
 * The checkbox prompt without its terminal: what a key does to the selection,
 * and what a selection looks like. Nothing here reads the environment or
 * touches a stream, so all of it is tested as plain functions;
 * `checkbox-prompt.ts` is the part that owns the terminal.
 */

/** The letters that act on the whole list. */
export type CheckboxShortcuts = Readonly<{ all: string; invert: string }>;

export type CheckboxState = Readonly<{
  /** The row the pointer is on. */
  active: number;
  /** One entry per row. */
  checked: readonly boolean[];
}>;

export type CheckboxAction =
  | Readonly<{ kind: "update"; state: CheckboxState }>
  | Readonly<{ kind: "submit" | "cancel" | "suspend" | "ignore" }>;

/** Move the pointer by one row, coming out at the other end of the list. */
function moveActive(params: { state: CheckboxState; offset: 1 | -1 }): CheckboxAction {
  const { state, offset } = params;
  const count = state.checked.length;
  if (count === 0) {
    return { kind: "ignore" };
  }
  return { kind: "update", state: { ...state, active: (state.active + offset + count) % count } };
}

/** Move the pointer to a row and flip its box; a row that does not exist is ignored. */
function toggleRow(params: { state: CheckboxState; row: number }): CheckboxAction {
  const { state, row } = params;
  if (row >= state.checked.length) {
    return { kind: "ignore" };
  }
  return {
    kind: "update",
    state: {
      active: row,
      checked: state.checked.map((isChecked, index) => (index === row ? !isChecked : isChecked)),
    },
  };
}

/** What Ctrl held together with a letter does. */
function applyControlKey(params: { state: CheckboxState; name: string }): CheckboxAction {
  const { state, name } = params;
  switch (name) {
    case "c":
    case "d":
      return { kind: "cancel" };
    case "z":
      return { kind: "suspend" };
    case "n":
      return moveActive({ state, offset: 1 });
    case "p":
      return moveActive({ state, offset: -1 });
    default:
      return { kind: "ignore" };
  }
}

/**
 * What one key press does.
 *
 * Escape is deliberately not a way out: it does nothing, so an arrow key whose
 * bytes arrive too far apart to be read as one key cannot close the prompt.
 * `meta` is not looked at for the same reason, since that is how a key typed
 * right after Escape arrives.
 */
export function applyKey(params: {
  state: CheckboxState;
  key: Key;
  shortcuts: CheckboxShortcuts;
}): CheckboxAction {
  const { state, key, shortcuts } = params;
  const name = key.name ?? "";
  if (name === "return" || name === "enter") {
    return { kind: "submit" };
  }
  if (name === "up" || name === "down") {
    return moveActive({ state, offset: name === "up" ? -1 : 1 });
  }
  if (name === "space") {
    return toggleRow({ state, row: state.active });
  }
  if (key.ctrl === true) {
    return applyControlKey({ state, name });
  }
  if (name === shortcuts.all) {
    // Everything, unless everything is what is checked already.
    const next = !state.checked.every(Boolean);
    return { kind: "update", state: { ...state, checked: state.checked.map(() => next) } };
  }
  if (name === shortcuts.invert) {
    return {
      kind: "update",
      state: { ...state, checked: state.checked.map((isChecked) => !isChecked) },
    };
  }
  if (name === "j" || name === "k") {
    return moveActive({ state, offset: name === "k" ? -1 : 1 });
  }
  if (/^[1-9]$/u.test(name)) {
    return toggleRow({ state, row: Number(name) - 1 });
  }
  return { kind: "ignore" };
}

type Glyphs = Readonly<{
  pointer: string;
  checked: string;
  unchecked: string;
  done: string;
  arrows: string;
  enter: string;
  separator: string;
}>;

const UNICODE_GLYPHS: Glyphs = {
  pointer: "❯",
  checked: "◉",
  unchecked: "◯",
  done: "✔",
  arrows: "↑↓",
  enter: "⏎",
  separator: " • ",
};

const ASCII_GLYPHS: Glyphs = {
  pointer: ">",
  checked: "(*)",
  unchecked: "( )",
  done: "*",
  arrows: "up/down",
  enter: "enter",
  separator: ", ",
};

/**
 * The widest a row can come to in front of its label, in columns: the pointer,
 * the box, and the space between the box and the label.
 *
 * The widest the three can come to rather than the width they usually are, and
 * what sets that is the ASCII spelling, whose box alone is three columns, for
 * five in all. The Unicode spelling comes to four at its widest: of the three
 * glyphs only `◯` is East Asian Ambiguous, which a terminal set to draw the
 * ambiguous characters wide draws at two columns, while the pointer `❯` and the
 * checked box `◉` are Neutral and stay at one either way.
 *
 * One number for both spellings, because two columns spent on a prefix that
 * turned out to be narrower is two characters of a name, while a budget two
 * columns short is a label cut twice.
 */
export const CHOICE_PREFIX_WIDTH = Math.max(
  ...[UNICODE_GLYPHS, ASCII_GLYPHS].flatMap(({ pointer, checked, unchecked }) =>
    [checked, unchecked].map((box) => displayWidthOf(`${pointer}${box} `)),
  ),
);

/** How many rows of the list are drawn at once, room permitting. */
const MAX_VISIBLE_ROWS = 7;

type Style = "bold" | "dim" | "cyan" | "green" | "blue";

type Segment = Readonly<{ text: string; style?: Style }>;

/** One line of a frame, with the columns it takes: SGR codes have no width. */
export type FrameLine = Readonly<{ text: string; width: number }>;

export type ViewOptions = Readonly<{
  columns: number;
  rows: number;
  unicode: boolean;
  color: boolean;
}>;

/**
 * Compose one line, cut to the terminal.
 *
 * This is the last thing that happens to a text before it is written, and the
 * two promises the prompt makes about untrusted labels are kept here whatever
 * the caller handed over: no control character survives, so the only escape
 * sequences in a frame are the prompt's own, and the line is never wider than
 * the terminal, so it is never broken onto a line that carries no pointer and
 * no checkbox of the prompt's.
 */
function composeLine(params: { segments: readonly Segment[]; options: ViewOptions }): FrameLine {
  const { segments, options } = params;
  let width = 0;
  let line = "";
  for (const { text, style } of segments) {
    const printable = stripControlCharacters(text);
    const room = options.columns - width;
    const fits = displayWidthOf(printable) <= room;
    if (!fits && room < ELLIPSIS_WIDTH) {
      break;
    }
    const shown = fits ? printable : shortenToWidth({ text: printable, budget: room });
    line +=
      options.color && style !== undefined && shown !== ""
        ? styleText(style, shown, { validateStream: false })
        : shown;
    width += displayWidthOf(shown);
    if (!fits) {
      break;
    }
  }
  return { text: line, width };
}

/** The key help, broken between two entries where the terminal is too narrow for it. */
function helpLines(params: {
  shortcuts: CheckboxShortcuts;
  glyphs: Glyphs;
  options: ViewOptions;
}): FrameLine[] {
  const { shortcuts, glyphs, options } = params;
  const entries: Array<[key: string, effect: string]> = [
    [glyphs.arrows, "navigate"],
    ["space", "select"],
    [shortcuts.all, "all"],
    [shortcuts.invert, "invert"],
    [glyphs.enter, "submit"],
  ];
  const lines: Segment[][] = [];
  let width = 0;
  for (const [key, effect] of entries) {
    const entryWidth = displayWidthOf(`${key} ${effect}`);
    const joinedWidth = width + displayWidthOf(glyphs.separator) + entryWidth;
    const current = lines.at(-1);
    const entry: Segment[] = [
      { text: key, style: "bold" },
      { text: ` ${effect}`, style: "dim" },
    ];
    if (current !== undefined && joinedWidth <= options.columns) {
      current.push({ text: glyphs.separator, style: "dim" }, ...entry);
      width = joinedWidth;
    } else {
      lines.push(entry);
      width = entryWidth;
    }
  }
  return lines.map((segments) => composeLine({ segments, options }));
}

/**
 * Draw the open prompt.
 *
 * The frame is never taller than the terminal, since a frame that scrolls
 * cannot be erased again: the list is cut to a window that follows the pointer,
 * and a terminal with no room for the help or for the question goes without
 * them. The row under the pointer is always drawn.
 */
export function renderPrompt(params: {
  message: string;
  labels: readonly string[];
  state: CheckboxState;
  shortcuts: CheckboxShortcuts;
  options: ViewOptions;
}): FrameLine[] {
  const { message, labels, state, shortcuts, options } = params;
  const glyphs = options.unicode ? UNICODE_GLYPHS : ASCII_GLYPHS;
  const compose = (segments: readonly Segment[]): FrameLine => composeLine({ segments, options });

  const header =
    options.rows >= 2
      ? [compose([{ text: "?", style: "blue" }, { text: " " }, { text: message, style: "bold" }])]
      : [];
  const help = helpLines({ shortcuts, glyphs, options });
  // The question, one row, the blank line, and the help.
  const footer = options.rows >= 3 + help.length ? [compose([]), ...help] : [];

  const visible = Math.max(
    1,
    Math.min(MAX_VISIBLE_ROWS, labels.length, options.rows - header.length - footer.length),
  );
  const first = Math.max(
    0,
    Math.min(state.active - Math.floor(visible / 2), labels.length - visible),
  );
  const list = labels.slice(first, first + visible).map((label, offset) => {
    const index = first + offset;
    const isActive = index === state.active;
    const isChecked = state.checked[index] === true;
    const rowStyle = isActive ? { style: "cyan" as const } : {};
    return compose([
      { text: isActive ? glyphs.pointer : " ", ...rowStyle },
      {
        text: isChecked ? glyphs.checked : glyphs.unchecked,
        ...(isChecked ? { style: "green" as const } : rowStyle),
      },
      { text: ` ${label}`, ...rowStyle },
    ]);
  });
  return [...header, ...list, ...footer];
}

/** Draw what is left on screen once the selection is submitted. */
export function renderSubmitted(params: {
  message: string;
  labels: readonly string[];
  state: CheckboxState;
  options: ViewOptions;
}): FrameLine[] {
  const { message, labels, state, options } = params;
  const glyphs = options.unicode ? UNICODE_GLYPHS : ASCII_GLYPHS;
  const selected = labels.filter((_label, index) => state.checked[index] === true);
  return [
    composeLine({
      segments: [
        { text: glyphs.done, style: "green" },
        { text: " " },
        { text: message, style: "bold" },
      ],
      options,
    }),
    composeLine({
      segments: [
        { text: `  ${selected.length} selected` },
        ...(selected.length > 0
          ? [{ text: ": " }, { text: selected.join(", "), style: "cyan" as const }]
          : []),
      ],
      options,
    }),
  ];
}

/**
 * The control sequence that puts the cursor back on the first line of a frame
 * and clears everything from there down.
 *
 * Counted in the rows the frame takes at the width the terminal has now, since
 * a window narrowed after the frame was drawn has broken its lines in two.
 */
export function eraseFrame(params: { frame: readonly FrameLine[]; columns: number }): string {
  const { frame, columns } = params;
  const height = frame.reduce(
    (total, { width }) => total + Math.max(1, Math.ceil(width / columns)),
    0,
  );
  return `\r${height > 1 ? `\u001b[${height - 1}A` : ""}\u001b[J`;
}
