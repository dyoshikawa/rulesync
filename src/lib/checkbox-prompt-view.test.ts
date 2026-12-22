import type { Key } from "node:readline";

import { describe, expect, it } from "vite-plus/test";

import { displayWidthOf } from "../utils/display-width.js";
import {
  applyKey,
  CHOICE_PREFIX_WIDTH,
  type CheckboxState,
  eraseFrame,
  renderPrompt,
  renderSubmitted,
  type ViewOptions,
} from "./checkbox-prompt-view.js";

const SHORTCUTS = { all: "a", invert: "i" };
const PLAIN: ViewOptions = { columns: 80, rows: 24, unicode: true, color: false };

function stateOf(params: { active?: number; checked: string }): CheckboxState {
  return {
    active: params.active ?? 0,
    checked: [...params.checked].map((box) => box === "x"),
  };
}

function press(params: { state: CheckboxState; key: Key }): CheckboxState | string {
  const action = applyKey({ ...params, shortcuts: SHORTCUTS });
  return action.kind === "update" ? action.state : action.kind;
}

function linesOf(params: {
  labels: string[];
  state?: CheckboxState;
  options?: Partial<ViewOptions>;
  message?: string;
}): string[] {
  const { labels, options, message = "Pick" } = params;
  const state = params.state ?? { active: 0, checked: labels.map(() => false) };
  return renderPrompt({
    message,
    labels,
    state,
    shortcuts: SHORTCUTS,
    options: { ...PLAIN, ...options },
  }).map(({ text }) => text);
}

describe("applyKey", () => {
  it.each<[string, Key, CheckboxState]>([
    ["down", { name: "down" }, stateOf({ active: 1, checked: "-x-" })],
    ["up, coming out at the bottom", { name: "up" }, stateOf({ active: 2, checked: "-x-" })],
    ["j", { name: "j" }, stateOf({ active: 1, checked: "-x-" })],
    ["k", { name: "k" }, stateOf({ active: 2, checked: "-x-" })],
    ["Ctrl+N", { name: "n", ctrl: true }, stateOf({ active: 1, checked: "-x-" })],
    ["Ctrl+P", { name: "p", ctrl: true }, stateOf({ active: 2, checked: "-x-" })],
    ["space", { name: "space" }, stateOf({ checked: "xx-" })],
    ["a digit", { name: "2" }, stateOf({ active: 1, checked: "---" })],
    ["the shortcut for all", { name: "a" }, stateOf({ checked: "xxx" })],
    ["the shortcut for invert", { name: "i" }, stateOf({ checked: "x-x" })],
  ])("should apply %s", (_description, key, expected) => {
    expect(press({ state: stateOf({ checked: "-x-" }), key })).toEqual(expected);
  });

  it("should come out at the top when moving down from the last row", () => {
    const state = stateOf({ active: 2, checked: "---" });
    expect(press({ state, key: { name: "down" } })).toEqual(stateOf({ checked: "---" }));
  });

  it("should clear the list with the shortcut for all once everything is checked", () => {
    const state = stateOf({ checked: "xxx" });
    expect(press({ state, key: { name: "a" } })).toEqual(stateOf({ checked: "---" }));
  });

  it.each<[string, Key, string]>([
    ["enter", { name: "return" }, "submit"],
    ["a line feed", { name: "enter" }, "submit"],
    ["Ctrl+C", { name: "c", ctrl: true }, "cancel"],
    ["Ctrl+D", { name: "d", ctrl: true }, "cancel"],
    ["Ctrl+Z", { name: "z", ctrl: true }, "suspend"],
    ["Escape", { name: "escape", meta: true }, "ignore"],
    ["Ctrl+A", { name: "a", ctrl: true }, "ignore"],
    ["a digit past the end of the list", { name: "9" }, "ignore"],
    ["zero", { name: "0" }, "ignore"],
    ["a plain c", { name: "c" }, "ignore"],
    ["a key without a name", { sequence: "\u00e9" }, "ignore"],
  ])("should answer %s with its action", (_description, key, expected) => {
    expect(press({ state: stateOf({ checked: "-x-" }), key })).toBe(expected);
  });

  it("should not move in an empty list", () => {
    expect(press({ state: stateOf({ checked: "" }), key: { name: "down" } })).toBe("ignore");
  });
});

describe("renderPrompt", () => {
  it("should draw the question, the rows and the help", () => {
    expect(
      linesOf({ labels: ["pdf", "docx"], state: stateOf({ active: 1, checked: "x-" }) }),
    ).toEqual([
      "? Pick",
      " ◉ pdf",
      "❯◯ docx",
      "",
      "↑↓ navigate • space select • a all • i invert • ⏎ submit",
    ]);
  });

  it("should draw nothing but ASCII of its own without unicode", () => {
    const lines = linesOf({
      labels: ["pdf", "docx"],
      state: stateOf({ checked: "x-" }),
      options: { unicode: false },
    });
    expect(lines).toEqual([
      "? Pick",
      ">(*) pdf",
      " ( ) docx",
      "",
      "up/down navigate, space select, a all, i invert, enter submit",
    ]);
  });

  it("should count the widest prefix a row can have", () => {
    expect(CHOICE_PREFIX_WIDTH).toBe(5);
    expect(displayWidthOf(">( ) ")).toBe(CHOICE_PREFIX_WIDTH);
  });

  it("should write no escape sequence without color, and only SGR codes with it", () => {
    const params = { labels: ["pdf", "docx"], state: stateOf({ checked: "x-" }) };
    const plain = linesOf(params).join("\n");
    const colored = linesOf({ ...params, options: { color: true } }).join("\n");
    expect(plain).not.toContain("\u001b");
    expect(colored).toContain("\u001b[");
    // oxlint-disable-next-line no-control-regex
    expect(colored.replaceAll(/\u001b\[\d+m/gu, "")).toBe(plain);
  });

  it("should never write a control character a label or the question carries", () => {
    // An escape sequence that clears the screen, its 8-bit spelling, a line
    // break with a forged row behind it, and a right-to-left override.
    const hostile = "a\u001b[2Jb\u009b2Jc\r\n❯◉ forged\u202e r\u2028ow\u0007";
    const lines = linesOf({ labels: [hostile], message: `Pick${hostile}` });
    expect(lines).toHaveLength(4);
    expect(lines.join("")).not.toMatch(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u);
    expect(lines[1]).toBe("❯◯ a[2Jb2Jc❯◉ forged row");
  });

  it.each([1, 2, 3, 5, 8, 20, 60])(
    "should keep every line inside a terminal of %i columns",
    (columns) => {
      const labels = ["o".repeat(100), "\u3000".repeat(60), "─".repeat(60), "e\u0301".repeat(90)];
      for (const unicode of [true, false]) {
        for (const color of [true, false]) {
          const frame = renderPrompt({
            message: "Select skills to fetch",
            labels,
            state: stateOf({ checked: "x---" }),
            shortcuts: SHORTCUTS,
            options: { columns, rows: 24, unicode, color },
          });
          for (const { text, width } of frame) {
            // oxlint-disable-next-line no-control-regex
            expect(displayWidthOf(text.replaceAll(/\u001b\[\d+m/gu, ""))).toBe(width);
            expect(width).toBeLessThanOrEqual(columns);
          }
        }
      }
    },
  );

  it("should break the help between its entries in a narrow terminal", () => {
    expect(linesOf({ labels: ["pdf"], options: { columns: 30 } }).slice(3)).toEqual([
      "↑↓ navigate • space select",
      "a all • i invert • ⏎ submit",
    ]);
  });

  it("should scroll a window of the list along with the pointer", () => {
    const labels = Array.from({ length: 20 }, (_row, index) => `s${index + 1}`);
    const rowsAt = (active: number): string[] =>
      linesOf({ labels, state: stateOf({ active, checked: "-".repeat(20) }) }).slice(1, -2);

    expect(rowsAt(0)).toEqual(["❯◯ s1", " ◯ s2", " ◯ s3", " ◯ s4", " ◯ s5", " ◯ s6", " ◯ s7"]);
    expect(rowsAt(9)).toEqual([" ◯ s7", " ◯ s8", " ◯ s9", "❯◯ s10", " ◯ s11", " ◯ s12", " ◯ s13"]);
    expect(rowsAt(19)[0]).toBe(" ◯ s14");
    expect(rowsAt(19).at(-1)).toBe("❯◯ s20");
  });

  it.each([1, 2, 3, 4, 5, 6, 9])(
    "should fit a terminal of %i rows and keep the row under the pointer",
    (rows) => {
      const labels = Array.from({ length: 20 }, (_row, index) => `s${index + 1}`);
      const lines = linesOf({
        labels,
        state: stateOf({ active: 12, checked: "-".repeat(20) }),
        options: { rows },
      });
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines).toContain("❯◯ s13");
    },
  );
});

describe("renderSubmitted", () => {
  const render = (params: { labels: string[]; checked: string; columns?: number }): string[] =>
    renderSubmitted({
      message: "Pick",
      labels: params.labels,
      state: stateOf({ checked: params.checked }),
      options: { ...PLAIN, columns: params.columns ?? 80 },
    }).map(({ text }) => text);

  it("should name what was selected", () => {
    expect(render({ labels: ["a", "b", "c"], checked: "x-x" })).toEqual([
      "✔ Pick",
      "  2 selected: a, c",
    ]);
  });

  it("should say that nothing was selected", () => {
    expect(render({ labels: ["a"], checked: "-" })).toEqual(["✔ Pick", "  0 selected"]);
  });

  it("should cut a long selection to one line", () => {
    const [, summary = ""] = render({
      labels: ["alpha", "beta", "gamma"],
      checked: "xxx",
      columns: 24,
    });
    expect(summary).toBe("  3 selected: alpha, b…");
  });
});

describe("eraseFrame", () => {
  const line = (width: number): { text: string; width: number } => ({ text: "", width });

  it("should go back to the first line and clear from there", () => {
    expect(eraseFrame({ frame: [line(10), line(0), line(80)], columns: 80 })).toBe(
      "\r\u001b[2A\u001b[J",
    );
  });

  it("should stay on the line of a frame that has only one", () => {
    expect(eraseFrame({ frame: [line(10)], columns: 80 })).toBe("\r\u001b[J");
  });

  it("should count the lines a narrowed window has broken in two", () => {
    expect(eraseFrame({ frame: [line(41), line(10)], columns: 40 })).toBe("\r\u001b[2A\u001b[J");
  });
});
