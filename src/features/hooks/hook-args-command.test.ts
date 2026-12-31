import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vite-plus/test";

import {
  commandLineWithArgs,
  needsShellDespiteArgs,
  withArgsInCommandLine,
} from "./hook-args-command.js";

describe("commandLineWithArgs", () => {
  it.each([
    [{ command: "bash", args: ["guard.sh", "two words"] }, 'bash guard.sh "two words"'],
    [
      { command: "./guard.sh", args: ["--strict", "-n", "a/b.ts"] },
      "./guard.sh --strict -n a/b.ts",
    ],
    // PowerShell splits `-x.y` and expands `@x`, and `,` builds an array there.
    [{ command: "node", args: ["-x.y", "@x", "a,b", "a=b"] }, 'node "-x.y" "@x" "a,b" "a=b"'],
    [{ command: "node", args: ["*.ts", "a;b", "(x)", "it's"] }, `node "*.ts" "a;b" "(x)" "it's"`],
    // These mean what they mean without args.
    [{ command: "~/guard.sh", args: ["--strict"] }, "~/guard.sh --strict"],
    [{ command: "${DIR}/guard.sh", args: ["a"] }, "${DIR}/guard.sh a"],
    [{ command: "C:\\tools\\guard.exe", args: ["a"] }, "C:\\tools\\guard.exe a"],
    [{ command: "npx prettier --write", args: [] }, "npx prettier --write"],
  ])("writes %j as one command line", (hook, expected) => {
    expect(commandLineWithArgs(hook)).toBe(expected);
  });

  it.each([
    "$HOME",
    "`id`",
    'a"b',
    "a\\b",
    "%PATH%",
    "a&b",
    "a|b",
    "a>b",
    "a^b",
    "\u201Cx\u201D",
    "it\u2019s",
    "\uFF02",
    "a\tb",
    "a\nb",
    "",
  ])("refuses the argument %j, which not every shell reads alike", (arg) => {
    expect(commandLineWithArgs({ command: "node", args: ["a.js", arg] })).toBeUndefined();
  });

  it.each([
    "my guard.sh",
    '"$DIR"/guard.sh',
    "$(id)",
    "a;b",
    "a&b",
    "-x",
    "!",
    "#g",
    "FOO=1",
    "C:\\dir\\",
    "",
  ])("refuses the command %j", (command) => {
    expect(commandLineWithArgs({ command, args: ["a"] })).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("reaches the program unchanged through sh", () => {
    const args = ["two words", "it's", "*", "a;b", "#x", "!x", "{a,b}", "~", "日本 語"];
    const output = execFileSync("sh", [
      "-c",
      `show() { for a in "$@"; do printf '%s\\n' "$a"; done; }; ${commandLineWithArgs({ command: "show", args })}`,
    ]);
    expect(output.toString().trimEnd().split("\n")).toEqual(args);
  });
});

describe("withArgsInCommandLine", () => {
  it("writes the arguments into commandWindows too", () => {
    expect(
      withArgsInCommandLine(
        {
          command: "python3",
          commandWindows: "python",
          args: ["guard.py"],
          timeout: 5,
        },
        { writesCommandWindows: true },
      ),
    ).toEqual({ command: "python3 guard.py", commandWindows: "python guard.py", timeout: 5 });
  });

  it("refuses a hook when only commandWindows cannot take the arguments", () => {
    expect(
      withArgsInCommandLine(
        { command: "python3", commandWindows: "py -3", args: ["x"] },
        { writesCommandWindows: true },
      ),
    ).toBeUndefined();
  });

  it("ignores commandWindows for a target that does not write it", () => {
    expect(
      withArgsInCommandLine(
        { command: "python3", commandWindows: "py -3", args: ["x"] },
        { writesCommandWindows: false },
      ),
    ).toEqual({ command: "python3 x" });
  });

  it("refuses arguments next to a fetched script", () => {
    const hook = { command: "bash", source: { source: "github:o/r/x.sh" } };
    expect(
      withArgsInCommandLine({ ...hook, args: ["a"] }, { writesCommandWindows: false }),
    ).toBeUndefined();
    expect(withArgsInCommandLine({ ...hook, args: [] }, { writesCommandWindows: false })).toEqual(
      hook,
    );
  });
});

describe("needsShellDespiteArgs", () => {
  it.each([
    "~/guard.sh",
    "$DIR/guard.sh",
    "${CLAUDE_PROJECT_DIR}/guard.sh",
    "./guard.sh --strict",
    "node guard.js",
  ])("is true for %j", (command) => {
    expect(needsShellDespiteArgs({ command, args: [] })).toBe(true);
    expect(needsShellDespiteArgs({ command })).toBe(false);
  });

  it.each(["bash", "./my guard.sh", "C:\\Program Files\\guard.exe"])(
    "is false for %j",
    (command) => {
      expect(needsShellDespiteArgs({ command, args: ["x"] })).toBe(false);
    },
  );
});
