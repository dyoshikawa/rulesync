import { isPlainObject, isStringArray } from "../../utils/type-guards.js";

/**
 * Words that sh, cmd.exe and PowerShell all read as one literal word without
 * quotes. A `-name.ext` word is left out: PowerShell splits it at the dot.
 */
const BARE_WORD_PATTERN = /^(?:--?[A-Za-z0-9][A-Za-z0-9-]*|[A-Za-z0-9_./][A-Za-z0-9_./-]*)$/;

/**
 * Words that stay literal between double quotes in all three shells. Left out:
 * - `"`, `$`, `` ` `` and `\` (sh, PowerShell), and `%` (cmd.exe)
 * - `&`, `|`, `<`, `>` and `^`: PowerShell passes a word without blanks on
 *   unquoted, and a `.cmd` file then has cmd.exe read them
 * - the typographic quotes PowerShell takes for `"` or `'`, and the fullwidth
 *   `"` and `\` that older Windows programs read as the ASCII ones
 * - control characters, and the empty word, which Windows PowerShell drops
 */
const QUOTABLE_WORD_PATTERN = /^[^"$`\\%&|<>^\u2018-\u201F\uFF02\uFF3C\p{Cc}\p{Zl}\p{Zp}]+$/u;

/**
 * What stops a command from being started without a shell as its author wrote
 * it: a `~`, a variable, an operator, or arguments (`node guard.js`). A blank
 * after a path separator may belong to the path (`C:\Program Files\x.exe`).
 */
const NEEDS_SHELL_PATTERN = /^~|[$`|&;<>]|\s-|^[^\s/\\]+\s/;

/**
 * Commands that are one word in a shell, so arguments can follow. `~`, a
 * variable and `\` mean there what they mean for the same command without
 * `args`. A command with blanks is refused: it may be one path or a program
 * with arguments of its own.
 */
const COMMAND_WORD_PATTERN = /^(?![-!#]|\w+=)(?:\$\{\w+\}|[^\s"'`;&|<>^%(){}])+(?<!\\)$/;

/**
 * The command line that runs `command` with exactly these `args` in sh, cmd.exe
 * and PowerShell alike, or `undefined` when there is none. Which of the three a
 * tool uses often depends on the platform, so an argument whose quoting differs
 * between them is refused rather than guessed.
 */
export function commandLineWithArgs({
  command,
  args,
}: {
  command: string;
  args: readonly string[];
}): string | undefined {
  // Nothing would be lost, so the command stays the shell string it always was.
  if (args.length === 0) return command;
  if (!COMMAND_WORD_PATTERN.test(command)) return undefined;
  const words = args.map((arg) => {
    if (BARE_WORD_PATTERN.test(arg)) return arg;
    return QUOTABLE_WORD_PATTERN.test(arg) ? `"${arg}"` : undefined;
  });
  return words.includes(undefined) ? undefined : [command, ...words].join(" ");
}

type ExecFormHook = Record<string, unknown> & { command: string; args: string[] };

/** Whether a definition is a command hook with an argument list. */
export function isExecFormHook(def: unknown): def is ExecFormHook {
  if (!isPlainObject(def)) return false;
  const { type = "command", command, args } = def;
  return type === "command" && typeof command === "string" && isStringArray(args);
}

/**
 * The hook with its `args` written into `command`, or `undefined` when there is
 * no such command line. With `writesCommandWindows` the Windows-only
 * `commandWindows` takes the arguments too; other targets never write that
 * field, so it is left out. A script fetched through `source` runs after
 * `command`, so where arguments would have to go is not known.
 */
export function withArgsInCommandLine(
  def: ExecFormHook,
  { writesCommandWindows }: { writesCommandWindows: boolean },
): Record<string, unknown> | undefined {
  const { args, commandWindows, ...hook } = def;
  if (args.length > 0 && hook.source !== undefined) return undefined;
  const command = commandLineWithArgs({ command: def.command, args });
  if (command === undefined) return undefined;
  if (!writesCommandWindows || typeof commandWindows !== "string") return { ...hook, command };
  const windowsLine = commandLineWithArgs({ command: commandWindows, args });
  return windowsLine === undefined ? undefined : { ...hook, command, commandWindows: windowsLine };
}

/**
 * Whether a hook with `args` has a `command` only a shell can run (`~/guard.sh`,
 * `$DIR/guard.sh`, `./guard.sh --strict`). Started directly, it is looked up
 * as a file of that literal name.
 */
export function needsShellDespiteArgs(def: unknown): boolean {
  return isExecFormHook(def) && NEEDS_SHELL_PATTERN.test(def.command.trim());
}

/**
 * Whether a hook with `args` has a `command` that starts with `~`, which only a
 * shell expands. With `allowsEmpty` an empty list does not count.
 */
export function startsWithTildeDespiteArgs(
  def: unknown,
  { allowsEmpty }: { allowsEmpty: boolean },
): boolean {
  if (!isExecFormHook(def) || (allowsEmpty && def.args.length === 0)) return false;
  return def.command.trimStart().startsWith("~");
}
