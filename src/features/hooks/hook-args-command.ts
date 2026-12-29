import { isStringArray } from "../../utils/type-guards.js";

/**
 * Words that sh, cmd.exe and PowerShell all read as one literal word without
 * quotes. A `-name.ext` word is left out: PowerShell splits it at the dot.
 */
const BARE_WORD_PATTERN = /^(?:--?[A-Za-z0-9][A-Za-z0-9-]*|[A-Za-z0-9_./][A-Za-z0-9_./-]*)$/;

/**
 * Words that stay literal between double quotes in all three shells. Left out:
 * `"`, `$`, `` ` `` and `\` (sh, PowerShell), `%` (cmd.exe), the typographic
 * double quotes PowerShell takes for `"`, and control characters. The empty
 * word is left out too, since Windows PowerShell drops it.
 */
const QUOTABLE_WORD_PATTERN = /^[^"$`\\%\u201C-\u201E\p{Cc}\p{Zl}\p{Zp}]+$/u;

/** What stops a command from being started without a shell as its author wrote it. */
const NEEDS_SHELL_PATTERN = /^~|[$`|&;<>]|\s-/;

/**
 * The one command line that runs `command` with `args` in sh, cmd.exe and
 * PowerShell alike, or `undefined` when there is none. Which of the three a
 * tool uses often depends on the platform, so a word whose quoting differs
 * between them is refused rather than guessed.
 *
 * The command itself is never quoted: PowerShell prints a quoted first word
 * instead of running it.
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
  if (command.startsWith("-") || !BARE_WORD_PATTERN.test(command)) return undefined;
  const words = args.map((arg) => {
    if (BARE_WORD_PATTERN.test(arg)) return arg;
    return QUOTABLE_WORD_PATTERN.test(arg) ? `"${arg}"` : undefined;
  });
  return words.includes(undefined) ? undefined : [command, ...words].join(" ");
}

/** The `command` and `args` of a command hook that has both. */
export function execFormOf(def: unknown): { command: string; args: string[] } | undefined {
  if (typeof def !== "object" || def === null) return undefined;
  const { type = "command", command, args } = def as Record<string, unknown>;
  if (type !== "command" || typeof command !== "string" || !isStringArray(args)) return undefined;
  return { command, args };
}

/**
 * Whether a hook with `args` has a `command` only a shell can run (`~/guard.sh`,
 * `$DIR/guard.sh`, `./guard.sh --strict`). Started directly, it is looked up
 * as a file of that literal name.
 */
export function needsShellDespiteArgs(def: unknown): boolean {
  const execForm = execFormOf(def);
  return execForm !== undefined && NEEDS_SHELL_PATTERN.test(execForm.command.trim());
}
