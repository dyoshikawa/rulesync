// cspell:ignore lett revievv -- a lookalike fixture and a label cut mid-word on purpose
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { displayWidthOf } from "../utils/display-width.js";
import { CheckboxPromptCancelledError } from "./checkbox-prompt.js";
import {
  isInteractiveTerminal,
  promptSkillSelection,
  SkillSelectionCancelledError,
} from "./skill-prompt.js";

const { checkboxMock } = vi.hoisted(() => ({
  checkboxMock: vi.fn(),
}));

// The prompt itself is tested in `checkbox-prompt.test.ts`. Here it is handed
// over with the labels it would draw first, in the terminal the test pinned.
vi.mock("./checkbox-prompt.js", async () => {
  const actual =
    await vi.importActual<typeof import("./checkbox-prompt.js")>("./checkbox-prompt.js");
  return {
    ...actual,
    checkboxPrompt: (params: Parameters<typeof actual.checkboxPrompt>[0]) => {
      const { message, choices, labelsAt, shortcuts } = params;
      const labels = labelsAt(actual.terminalColumns(process.stdout));
      return checkboxMock({
        message,
        choices: choices.map((choice, index) => ({ name: labels[index], ...choice })),
        shortcuts,
      });
    },
  };
});

/**
 * What `process.stdout.columns` was before a test pinned it. A pipe has no such
 * property at all, which is why the descriptor is kept rather than the value.
 */
const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");

/**
 * Pin the width the labels are budgeted against, so what the assertions expect
 * does not depend on the window the test run happens to sit in. `undefined`
 * stands for the terminal that does not say how wide it is, which is what the
 * prompt sees when its output is a pipe.
 */
function setTerminalWidth(columns: number | undefined): void {
  Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true });
}

describe("promptSkillSelection", () => {
  beforeEach(() => {
    // 80 columns leaves 77 for the label, so the 72-column ceiling is what the
    // tests below are measuring against.
    setTerminalWidth(80);
    // A `CLI_WIDTH` inherited from the shell the tests run in would stand in
    // for a terminal that reports nothing, which the cases below pin for
    // themselves.
    vi.stubEnv("CLI_WIDTH", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalColumns === undefined) {
      delete (process.stdout as { columns?: number }).columns;
      return;
    }
    Object.defineProperty(process.stdout, "columns", originalColumns);
  });

  // The `shortcuts` assertions below are the point of this test as much as the
  // unchecked boxes are: starting from an empty selection is only reasonable
  // because <a> makes "fetch everything" one keystroke away.
  it("should check no skills when none are preselected", async () => {
    checkboxMock.mockResolvedValue([]);

    const selected = await promptSkillSelection({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });

    expect(checkboxMock).toHaveBeenCalledWith({
      message: "Select skills to fetch (press <a> to select/deselect all)",
      choices: [
        { name: "skill-a", value: "skill-a", checked: false },
        { name: "skill-b", value: "skill-b", checked: false },
      ],
      shortcuts: { all: "a", invert: "i" },
    });
    expect(selected).toEqual([]);
  });

  it("should check only preselected skills when provided", async () => {
    checkboxMock.mockResolvedValue(["skill-b"]);

    const selected = await promptSkillSelection({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: ["skill-b"],
      localSkillNames: [],
    });

    expect(checkboxMock).toHaveBeenCalledWith({
      message: "Select skills to fetch (press <a> to select/deselect all)",
      choices: [
        { name: "skill-a", value: "skill-a", checked: false },
        { name: "skill-b", value: "skill-b", checked: true },
      ],
      shortcuts: { all: "a", invert: "i" },
    });
    expect(selected).toEqual(["skill-b"]);
  });

  it("should mark entries that cannot be told apart on sight", async () => {
    checkboxMock.mockResolvedValue([]);
    // "skill" spelled with a Cyrillic U+0455 for the leading s: a different
    // directory that the terminal draws exactly like the Latin one.
    const lookalike = "\u0455kill";

    await promptSkillSelection({
      availableSkills: ["skill", lookalike],
      preselectedSkills: [],
      localSkillNames: [],
    });

    // The value is still the real name, so a checked box writes the directory
    // it names and not its lookalike; only the label carries the warning.
    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          {
            name: "[!] another entry differs from it only by lookalike letters \u2014 skill",
            value: "skill",
            checked: false,
          },
          {
            // Both reasons apply, and together they are wider than the row, so
            // the tail of the second is cut: the marker and the first reason
            // are the ones a cut never reaches.
            name:
              "[!] another entry differs from it only by lookalike letters; \u2026 " +
              `\u2014 ${lookalike}`,
            value: lookalike,
            checked: false,
          },
        ],
      }),
    );
  });

  it("should shorten a name too long to fit on one line", async () => {
    checkboxMock.mockResolvedValue([]);
    // Long enough to wrap on any terminal, and nothing else the matter with it,
    // so the whole row is the name.
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    // The value is untouched, so the shortened label still selects the skill it
    // names.
    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [{ name: `pdf${"o".repeat(67)}\u2026`, value: long, checked: false }],
      }),
    );
  });

  it("should mark a name padded with the whitespace that hides the padding", async () => {
    checkboxMock.mockResolvedValue([]);
    // Padded so the wrapped part could be drawn to look like a second entry.
    // The run of spaces is drawn as one gap however long it is, so the note is
    // the only thing that says the row reaches past what can be seen of it.
    const padded = `pdf${" ".repeat(100)}pdf`;

    await promptSkillSelection({
      availableSkills: [padded],
      preselectedSkills: [],
      localSkillNames: [],
    });

    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          {
            name: `[!] carries more whitespace than the row shows \u2014 pdf${" ".repeat(17)}\u2026`,
            value: padded,
            checked: false,
          },
        ],
      }),
    );
  });

  it("should keep the whitespace reason when a longer reason would cut it away", async () => {
    checkboxMock.mockResolvedValue([]);
    // A doubled space beside a lookalike twin: the lookalike reason alone is
    // wider than the room a note is given, so whichever reason comes after it
    // is cut. The whitespace reason is the one nothing else on the row implies,
    // so it is the one written first and the one the cut leaves standing.
    // cspell:disable-next-line
    const padded = "pdf  r\u0435ader";

    await promptSkillSelection({
      availableSkills: ["pdf reader", padded],
      preselectedSkills: [],
      localSkillNames: [],
    });

    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          {
            name: "[!] another entry differs from it only by lookalike lett\u2026 \u2014 pdf reader",
            value: "pdf reader",
            checked: false,
          },
          {
            // cspell:disable-next-line
            name: `[!] carries more whitespace than the row shows; anothe\u2026 \u2014 ${padded}`,
            value: padded,
            checked: false,
          },
        ],
      }),
    );
  });

  it("should keep the note and the name together within one line", async () => {
    checkboxMock.mockResolvedValue([]);
    // Two entries that share a display form, so both carry a note, and a name
    // long enough that the note plus the name would wrap without a budget.
    const long = `pdf${"o".repeat(100)}`;
    const notedNames = ["skill", "Skill", long];

    await promptSkillSelection({
      availableSkills: notedNames,
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    for (const choice of choices) {
      // The budget is on the whole label, not on the name alone, so a long note
      // eats into the name rather than pushing it onto a second line.
      expect(displayWidthOf(choice.name)).toBeLessThanOrEqual(72);
    }
  });

  it("should measure a label in the columns it draws rather than its characters", async () => {
    checkboxMock.mockResolvedValue([]);
    // 60 ideographic spaces (U+3000) are 66 characters with the padding around
    // them and 126 columns on screen: a limit counted in characters would let
    // this one wrap and paint a second row of its own.
    const wide = `pdf${"\u3000".repeat(60)}pdf`;

    await promptSkillSelection({
      availableSkills: [wide],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(displayWidthOf(choices[0]?.name ?? "")).toBeLessThanOrEqual(72);
    expect(choices[0]?.value).toBe(wide);
  });

  it("should measure a label at the width a wide-ambiguous terminal draws it", async () => {
    checkboxMock.mockResolvedValue([]);
    // 60 box-drawing characters and `● pdf-tools` pass the hidden-character
    // check, are 71 columns under a Latin font — inside the budget — and are
    // 132 columns in a terminal set to draw the East Asian Ambiguous class
    // wide, which is a common setting in CJK locales. Nothing says which of the
    // two a terminal does, and measured at one column the terminal breaks the
    // row: 38 of them in front of the four-column prefix put the break exactly
    // before `●`, and `● pdf-tools` lands at the left margin of a line that
    // carries no pointer and no checkbox.
    const ambiguous = `${"─".repeat(60)}● pdf-tools`;

    await promptSkillSelection({
      availableSkills: [ambiguous],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    // To the column: 35 box-drawing characters and the ellipsis are 72 columns
    // at two apiece, and `● pdf-tools` is what the cut takes away.
    expect(choices[0]?.name).toBe(`${"─".repeat(35)}…`);
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(72);
    expect(choices[0]?.value).toBe(ambiguous);
  });

  it("should number labels that two different names are shortened into", async () => {
    checkboxMock.mockResolvedValue([]);
    // Neither name is confusable in itself: they are only indistinguishable
    // once the prompt cuts them down, which is the prompt's own doing.
    const shared = "a".repeat(71);
    const first = `${shared}-official`;
    const second = `${shared}-not-official`;

    await promptSkillSelection({
      availableSkills: [first, second],
      preselectedSkills: [],
      localSkillNames: [],
    });

    // The number leads the row, so it is not left sitting past the untrusted
    // half of the label, and the name is cut to leave room for it.
    const shortened = "a".repeat(66);
    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          { name: `(1) ${shortened}\u2026`, value: first, checked: false },
          { name: `(2) ${shortened}\u2026`, value: second, checked: false },
        ],
      }),
    );
  });

  it("should keep a numbered label within the width the prompt draws", async () => {
    checkboxMock.mockResolvedValue([]);
    const shared = "a".repeat(71);

    await promptSkillSelection({
      availableSkills: [`${shared}-official`, `${shared}-not-official`],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    for (const choice of choices) {
      expect(displayWidthOf(choice.name)).toBeLessThanOrEqual(72);
    }
  });

  it("should number labels that draw the same though their names differ", async () => {
    checkboxMock.mockResolvedValue([]);
    // A zero-width space is nothing on screen, so both rows read "pdf". Both
    // are already marked as sharing a display form; the numbering is what says
    // which marked row is which.
    const hidden = "pd\u200bf";

    await promptSkillSelection({
      availableSkills: ["pdf", hidden],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toBe("(1) [!] another entry has the same display form \u2014 pdf");
    expect(choices[1]?.name).toBe(
      "(2) [!] another entry has the same display form \u2014 pd\u200bf",
    );
    expect(choices[1]?.value).toBe(hidden);
  });

  it("should mark a name that begins the way the prompt marks its own rows", async () => {
    checkboxMock.mockResolvedValue([]);
    const impostor = "[!] mixes characters from Cyrillic and Latin \u2014 pdf";

    await promptSkillSelection({
      availableSkills: [impostor],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toMatch(/^\[!\] begins the way this list marks its own rows \u2014 /u);
    expect(choices[0]?.value).toBe(impostor);
  });

  it("should mark a name that reads like a skill the user already has", async () => {
    checkboxMock.mockResolvedValue([]);
    // The source repository publishes the imitation and nothing else, so there
    // is no row beside it to compare: what it reads like is on disk.
    await promptSkillSelection({
      availableSkills: ["dep1oy"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toBe(
      "[!] a local skill differs from it only by lookalike letters \u2014 dep1oy",
    );
    expect(choices[0]?.value).toBe("dep1oy");
  });

  it("should number the rows a folded letter pair reads alike", async () => {
    checkboxMock.mockResolvedValue([]);
    // `vv` folds onto `w`, so both rows carry the same note and the same
    // reading. The numbers are what says there are two of them.
    await promptSkillSelection({
      availableSkills: ["review", "revievv"],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toBe(
      "(1) [!] another entry differs from it only by lookalike lett\u2026 \u2014 review",
    );
    // One column longer than the row above it, so its reasons are cut by one.
    expect(choices[1]?.name).toBe(
      "(2) [!] another entry differs from it only by lookalike let\u2026 \u2014 revievv",
    );
    expect(choices[1]?.value).toBe("revievv");
  });

  it("should not offer the local skill names as rows of their own", async () => {
    checkboxMock.mockResolvedValue([]);
    await promptSkillSelection({
      availableSkills: ["pdf"],
      preselectedSkills: [],
      localSkillNames: ["deploy", "pdf"],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    // The local `pdf` is the skill this row would refresh, so it marks nothing.
    expect(choices).toEqual([expect.objectContaining({ name: "pdf", value: "pdf" })]);
  });

  it("should mark a name that spells the prompt's own marks in lookalikes", async () => {
    checkboxMock.mockResolvedValue([]);
    // The same imitation drawn out of characters the ASCII spelling does not
    // cover: U+01C3 is an exclamation mark in every font, and an l inside the
    // parentheses is the number this list would have printed there.
    const impostor = "(l) [\u01c3] another entry has the same display form \u2014 pdf";

    await promptSkillSelection({
      availableSkills: [impostor],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toMatch(/^\[!\] begins the way this list marks its own rows \u2014 /u);
    expect(choices[0]?.value).toBe(impostor);
  });

  it("should mark a name that draws the prompt's brackets with other brackets", async () => {
    checkboxMock.mockResolvedValue([]);
    // U+2045 and U+2046 are square brackets with a quill on them, and are the
    // shape a reader takes for the plain pair this list opens a warning with.
    const impostor = "\u2045!\u2046 another entry has the same display form \u2014 pdf";

    await promptSkillSelection({
      availableSkills: [impostor],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toMatch(/^\[!\] begins the way this list marks its own rows \u2014 /u);
    expect(choices[0]?.value).toBe(impostor);
  });

  it("should number rows whose labels read alike without being the same text", async () => {
    checkboxMock.mockResolvedValue([]);
    // `git` and `ɡit` (U+0261) carry the same note as each other, so the two
    // rows are one shape from end to end. Nothing can say which is which, but
    // the numbers say they are two rows.
    const script = "\u0261it";

    await promptSkillSelection({
      availableSkills: ["git", script],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toMatch(/^\(1\) /u);
    expect(choices[1]?.name).toMatch(/^\(2\) /u);
    expect(choices[1]?.value).toBe(script);
  });

  it("should keep both reasons when a name imitates the markup and reads like another", async () => {
    checkboxMock.mockResolvedValue([]);
    // Cyrillic о in the second name: it reads as the first one, and it also
    // opens with the mark this list puts in front of its own warnings. One
    // reason must not push the other off the row.
    const latin = "[!] a-o";
    const cyrillic = "[!] a-\u043e";

    await promptSkillSelection({
      availableSkills: [latin, cyrillic],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[1]?.name).toMatch(/begins the way this list marks its own rows; another/u);
    expect(choices[1]?.value).toBe(cyrillic);
  });

  it("should fit the label to a terminal narrower than the widest one it draws", async () => {
    checkboxMock.mockResolvedValue([]);
    // A 120-column window split down the middle. The prompt draws a pointer, a
    // checkbox and a space in front of the label and nothing at all in front of
    // the line a label wraps onto, so 55 columns is what a row has to spare.
    setTerminalWidth(60);
    const padded = `pdf${" ".repeat(100)}pdf`;

    await promptSkillSelection({
      availableSkills: [padded],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    // Asserted to the column rather than as an upper bound, so a budget that
    // subtracted the wrong prefix would fail here instead of passing by being
    // shorter than it had to be.
    expect(choices[0]?.name).toBe(
      `[!] carries more whitespace than \u2026 \u2014 pdf${" ".repeat(11)}\u2026`,
    );
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(55);
    expect(choices[0]?.value).toBe(padded);
  });

  it("should fit a numbered label to the narrow terminal too", async () => {
    checkboxMock.mockResolvedValue([]);
    // The number is drawn in front of a label that was already cut to fit, so
    // it has to come out of the same width rather than be added to it.
    setTerminalWidth(60);
    const shared = "a".repeat(71);

    await promptSkillSelection({
      availableSkills: [`${shared}-official`, `${shared}-not-official`],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const shortened = "a".repeat(49);
    expect(checkboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          { name: `(1) ${shortened}\u2026`, value: `${shared}-official`, checked: false },
          { name: `(2) ${shortened}\u2026`, value: `${shared}-not-official`, checked: false },
        ],
      }),
    );
  });

  it("should assume 80 columns when the terminal is silent", async () => {
    checkboxMock.mockResolvedValue([]);
    // A pipe carries no width, so the label is budgeted against 80.
    setTerminalWidth(undefined);
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(67)}\u2026`);
  });

  it("should treat a width of zero as a terminal that did not answer", async () => {
    checkboxMock.mockResolvedValue([]);
    // A TTY reports zero columns while it is being resized. The budget lands
    // on 80 in that case — read literally, a zero would cut every name down to
    // the floor.
    setTerminalWidth(0);
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(67)}\u2026`);
  });

  it("should budget against CLI_WIDTH when the terminal reports zero columns", async () => {
    checkboxMock.mockResolvedValue([]);
    // A zero is passed over for `CLI_WIDTH` before it falls back to 80, so the
    // label has the same 55 to fit in as it would in a 60-column terminal that
    // had said so itself.
    setTerminalWidth(0);
    vi.stubEnv("CLI_WIDTH", "60");
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(50)}\u2026`);
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(55);
  });

  it.each([
    ["is not a number", "abc"],
    ["is zero", "0"],
    ["is negative", "-5"],
    ["is empty", ""],
  ])("should fall back to 80 when CLI_WIDTH %s", async (_case, cliWidth) => {
    checkboxMock.mockResolvedValue([]);
    // Only a positive number is a width; anything else is passed over.
    setTerminalWidth(0);
    vi.stubEnv("CLI_WIDTH", cliWidth);
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(67)}\u2026`);
  });

  it("should leave CLI_WIDTH unread while the terminal reports a width", async () => {
    checkboxMock.mockResolvedValue([]);
    // What the terminal says about itself comes before the environment, so a
    // `CLI_WIDTH` narrower than the terminal must not narrow the budget.
    setTerminalWidth(80);
    vi.stubEnv("CLI_WIDTH", "40");
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(67)}\u2026`);
  });

  it("should keep a name readable in a terminal too narrow for any label", async () => {
    checkboxMock.mockResolvedValue([]);
    // Nothing fits in ten columns, and the prompt cuts the row to them itself:
    // the floor is the width a name keeps however little room the terminal
    // gives it.
    setTerminalWidth(10);
    const long = `pdf${"o".repeat(100)}`;

    await promptSkillSelection({
      availableSkills: [long],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`pdf${"o".repeat(11)}\u2026`);
  });

  it("should keep a noted label inside a terminal too narrow to seat it", async () => {
    checkboxMock.mockResolvedValue([]);
    // Sixteen columns is the floor, and a marker, a separator and a note will
    // not fit beside a whole name in it. The name gives way rather than the
    // label running past the row, where the prompt would cut it from its tail.
    // With the separator and the ellipsis at two columns apiece, the number,
    // the marker and the separator leave the name and the note a mark of the
    // cut each and nothing more.
    setTerminalWidth(19);
    const latin = `pdf${"x".repeat(40)}`;
    const cyrillic = `pdf${"x".repeat(39)}\u0445`;

    await promptSkillSelection({
      availableSkills: [latin, cyrillic],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    expect(choices[0]?.name).toBe("(1) [!] \u2026 \u2014 \u2026");
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(16);
    expect(displayWidthOf(choices[1]?.name ?? "")).toBe(16);
    // The row is unreadable at that width, and the value behind it is not: what
    // is checked is still the directory the label stands for.
    expect(choices[1]?.value).toBe(cyrillic);
  });

  it("should shorten a name padded with the joiners a terminal may spend a column on", async () => {
    checkboxMock.mockResolvedValue([]);
    // The zero-width joiners are the only invisible characters a name may carry
    // and still be offered — a word written with one is written the way its
    // script writes it — and a terminal that knows nothing of them gives each a
    // cell. A name of 39 Arabic letters and 38 joiners is drawn in 39 columns by
    // one terminal and in 77 by another, which is a forged row underneath it
    // unless the budget counts them.
    const joined = `${"\u0627\u200c".repeat(38)}\u0627`;

    await promptSkillSelection({
      availableSkills: [joined],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{
      name: string;
      value: string;
    }>;
    // To the column, like its siblings: a bound would be met by counting a
    // joiner at two columns, or at five, as readily as at the one it is
    // counted at.
    expect(choices[0]?.name).toBe(`${"\u0627\u200c".repeat(35)}\u2026`);
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(72);
    expect(choices[0]?.value).toBe(joined);
  });

  it("should count the joiners against a narrow terminal's budget too", async () => {
    checkboxMock.mockResolvedValue([]);
    // The two fixes meet here: the joiners are counted, and the budget is the
    // pane's own width less the widest prefix the prompt can draw.
    setTerminalWidth(60);
    const joined = `${"\u0627\u200c".repeat(38)}\u0627`;

    await promptSkillSelection({
      availableSkills: [joined],
      preselectedSkills: [],
      localSkillNames: [],
    });

    const choices = checkboxMock.mock.calls.at(-1)?.[0].choices as Array<{ name: string }>;
    expect(choices[0]?.name).toBe(`${"\u0627\u200c".repeat(26)}\u0627\u2026`);
    expect(displayWidthOf(choices[0]?.name ?? "")).toBe(55);
  });

  it("should convert a cancelled prompt (Ctrl+C) into SkillSelectionCancelledError", async () => {
    checkboxMock.mockRejectedValue(new CheckboxPromptCancelledError());

    await expect(
      promptSkillSelection({
        availableSkills: ["skill-a"],
        preselectedSkills: [],
        localSkillNames: [],
      }),
    ).rejects.toBeInstanceOf(SkillSelectionCancelledError);
  });

  it("should rethrow non-cancel errors from the prompt", async () => {
    checkboxMock.mockRejectedValue(new Error("terminal exploded"));

    await expect(
      promptSkillSelection({
        availableSkills: ["skill-a"],
        preselectedSkills: [],
        localSkillNames: [],
      }),
    ).rejects.toThrow("terminal exploded");
  });
});

describe("isInteractiveTerminal", () => {
  it("should reflect the TTY status of stdin and stdout", () => {
    const expected = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
    expect(isInteractiveTerminal()).toBe(expected);
  });
});
