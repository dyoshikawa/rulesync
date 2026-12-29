import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vite-plus/test";

import { commandLineWithArgs, needsShellDespiteArgs } from "./hook-args-command.js";

describe("commandLineWithArgs", () => {
  it.each([
    [{ command: "bash", args: ["guard.sh", "two words"] }, 'bash guard.sh "two words"'],
    [
      { command: "./guard.sh", args: ["--strict", "-n", "a/b.ts"] },
      "./guard.sh --strict -n a/b.ts",
    ],
    // PowerShell splits `-x.y` and expands `@x`, and `,` builds an array there.
    [{ command: "node", args: ["-x.y", "@x", "a,b", "a=b"] }, 'node "-x.y" "@x" "a,b" "a=b"'],
    [
      { command: "node", args: ["*.ts", "a;b", "a|b", "(x)", "it's"] },
      `node "*.ts" "a;b" "a|b" "(x)" "it's"`,
    ],
    [{ command: "npx prettier --write", args: [] }, "npx prettier --write"],
  ])("writes %j as one command line", (hook, expected) => {
    expect(commandLineWithArgs(hook)).toBe(expected);
  });

  it.each(["$HOME", "`id`", 'a"b', "a\\b", "%PATH%", "\u201Cx\u201D", "a\tb", "a\nb", ""])(
    "refuses the argument %j, which not every shell reads alike",
    (arg) => {
      expect(commandLineWithArgs({ command: "node", args: ["a.js", arg] })).toBeUndefined();
    },
  );

  it.each(["my guard.sh", "~/guard.sh", "$DIR/guard.sh", "C:\\guard.exe", "-x", ""])(
    "refuses the command %j",
    (command) => {
      expect(commandLineWithArgs({ command, args: ["a"] })).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32")("reaches the program unchanged through sh", () => {
    const args = ["two words", "it's", "*", "a;b&c|d", "#x", "!x", "{a,b}", "<x>", "~", "日本 語"];
    const output = execFileSync("sh", [
      "-c",
      `show() { for a in "$@"; do printf '%s\\n' "$a"; done; }; ${commandLineWithArgs({ command: "show", args })}`,
    ]);
    expect(output.toString().trimEnd().split("\n")).toEqual(args);
  });
});

describe("needsShellDespiteArgs", () => {
  it.each(["~/guard.sh", "$DIR/guard.sh", "${CLAUDE_PROJECT_DIR}/guard.sh", "./guard.sh --strict"])(
    "is true for %j",
    (command) => {
      expect(needsShellDespiteArgs({ command, args: [] })).toBe(true);
      expect(needsShellDespiteArgs({ command })).toBe(false);
    },
  );

  it.each(["bash", "./my guard.sh", "C:\\Program Files\\guard.exe"])(
    "is false for %j",
    (command) => {
      expect(needsShellDespiteArgs({ command, args: ["x"] })).toBe(false);
    },
  );
});
