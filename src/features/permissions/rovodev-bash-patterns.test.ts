import { describe, expect, it } from "vite-plus/test";

import type { PermissionAction } from "../../types/permissions.js";
import {
  fromRovodevBashCommand,
  type RovodevBashCommand,
  toRovodevBashCommands,
} from "./rovodev-bash-patterns.js";

const commandsFor = (pattern: string, permission: PermissionAction): string[] =>
  toRovodevBashCommands([[pattern, permission]]).map(({ command }) => command);

/** Rovo Dev matches an expression against the whole command. */
const fullMatch = (source: string, text: string): boolean =>
  new RegExp(`^(?:${source})$`).test(text);

const covers = (commands: string[], text: string): boolean =>
  commands.some((command) => fullMatch(command, text));

describe("toRovodevBashCommands", () => {
  it.each([
    ["git status", ["git status"]],
    ["rm *", ["^rm( [\\s\\S]*)?$"]],
    // Also matched, as before, what the pattern means as an expression.
    ["git push*", ["^git push[\\s\\S]*$", "git push*"]],
    ["rm * /etc", ["^rm [\\s\\S]* /etc$", "rm * /etc"]],
    ["*secret*", ["^[\\s\\S]*secret[\\s\\S]*$"]],
    ["rm -rf .*", ["^rm -rf \\.[\\s\\S]*$", "rm -rf .*"]],
    // Escaped and bracketed characters can be repeated.
    ["rm .*[?*].*", ["^rm \\.[\\s\\S]*\\[[\\s\\S][\\s\\S]*\\]\\.[\\s\\S]*$", "rm .*[?*].*"]],
    ["echo \\**", ["^echo \\\\[\\s\\S]*$", "echo \\**"]],
    // One `*` for a run of them.
    ["rm **/*x", ["^rm [\\s\\S]*/[\\s\\S]*x$"]],
    ["a*?**b", ["^a[\\s\\S][\\s\\S]*b$"]],
    // Reads as an expression that covers the glob.
    ["cat .env", ["cat .env"]],
    ["^rm .*$", ["^rm .*$"]],
    ["(?i)rm .*", ["^\\([\\s\\S]i\\)rm \\.[\\s\\S]*$", "(?i)rm .*"]],
  ])("writes the restriction %j as %j", (pattern, expected) => {
    expect(commandsFor(pattern, "deny")).toEqual(expected);
    expect(commandsFor(pattern, "ask")).toEqual(expected);
  });

  it.each([
    ["git status", "git status"],
    ["git *", "^git( .*)?$"],
    ["npm run test:*", "^npm run test:.*$"],
    ["cat .env", "^cat \\.env$"],
    ["g++ *", "^g\\+\\+( .*)?$"],
    // Authored as an expression, as rulesync's docs used to ask for.
    ["ls.*", "ls.*"],
    ["git (status|diff)", "git (status|diff)"],
    ["^ls ", "^ls "],
  ])("writes the allow %j as %j", (pattern, expected) => {
    expect(commandsFor(pattern, "allow")).toEqual([expected]);
  });

  it("covers what the glob means and what the plain copy matched, for a restriction", () => {
    const commands = [
      "rm",
      "rm ",
      "rm -rf x",
      "rm -rf a\nb",
      "rmdir x",
      "git push",
      "git pus",
      "git push origin",
      "git push --force",
      "cat .env",
      "cat x.env",
      "rm -rf /etc",
      "rm /etc",
    ];
    const globs: [pattern: string, matched: string[]][] = [
      ["rm *", ["rm", "rm -rf x", "rm -rf a\nb", "rm /etc"]],
      ["rm*", ["rm", "rmdir x", "rm -rf a\nb"]],
      ["git push*", ["git push", "git push origin"]],
      ["git push *", ["git push", "git push --force"]],
      ["cat .env", ["cat .env"]],
      ["rm * /etc", ["rm -rf /etc"]],
      ["r? -rf ?", ["rm -rf x"]],
      ["rm -rf .*", ["rm -rf .", "rm -rf .a\nb"]],
    ];
    for (const [pattern, matched] of globs) {
      const written = commandsFor(pattern, "deny");
      const before = commands.filter((command) => fullMatch(pattern, command));
      for (const command of [...matched, ...before]) {
        expect({ pattern, command, denied: covers(written, command) }).toEqual({
          pattern,
          command,
          denied: true,
        });
      }
    }
  });

  it("lets the stricter rule win whether the first or the last match decides", () => {
    const rules: [string, PermissionAction][] = [
      ["git *", "allow"],
      ["ls *", "allow"],
      ["git push *", "ask"],
      ["git push --force *", "deny"],
      ["rm *", "deny"],
    ];
    const entries = toRovodevBashCommands(rules);
    const decide = (command: string, list: RovodevBashCommand[]) =>
      list.find((entry) => fullMatch(entry.command, command))?.permission;

    for (const list of [entries, entries.toReversed()]) {
      expect(decide("git status", list)).toBe("allow");
      expect(decide("git push origin", list)).toBe("ask");
      expect(decide("git push --force origin", list)).toBe("deny");
      expect(decide("rm -rf x", list)).toBe("deny");
    }
    // `rm *` shares nothing with a looser rule, so it is written once.
    expect(entries.filter(({ command }) => command.startsWith("^rm"))).toHaveLength(1);
  });
});

describe("fromRovodevBashCommand", () => {
  it.each([
    "git status",
    "rm *",
    "rm*",
    "git push * --force",
    "a?b *",
    "ls (x) [y] *",
    "*x*",
    "cat .env.*",
  ])("reads every command written for %j back as that pattern", (pattern) => {
    for (const permission of ["allow", "ask", "deny"] as const) {
      const read = toRovodevBashCommands([[pattern, permission]]).map(fromRovodevBashCommand);
      expect(new Set(read)).toEqual(new Set([pattern]));
    }
  });

  it.each([
    "ls.*",
    "^ls ",
    "^(rm|mv) .*$",
    "^rm \\*$",
    "^.*$",
    "^\\w+$",
    "^ls x{2}$",
    // As globs these would be copied as other expressions.
    "^cat docs/README\\..*$",
    "^ls src/\\[id\\]$",
    "^cat a\\|b$",
    "^echo \\(x\\)$",
    // Without the anchors these would match other commands.
    "^|b $",
    "^b |$",
  ])("keeps the hand-written expression %j, which generates itself again", (command) => {
    const pattern = fromRovodevBashCommand({ command, permission: "allow" });

    expect(pattern).toBe(command);
    expect(commandsFor(pattern, "allow")).toEqual([command]);
  });

  it.each([
    "^cat \\.env\\.[\\s\\S]*$",
    "^cat docs/README\\..*$",
    "^ls src/\\[id\\]$",
    "^cat a\\|b$",
    "^rm \\(x\\)( [\\s\\S]*)?$",
    "^cat \\.env$",
    "^[\\s\\S]*$",
    "^pwd$",
  ])("never narrows the hand-written restriction %j in a round trip", (command) => {
    const written = commandsFor(fromRovodevBashCommand({ command, permission: "deny" }), "deny");

    expect(written.includes(command) || written.includes("pwd")).toBe(true);
  });

  it("reads a restriction on everything back as a glob", () => {
    const [command] = toRovodevBashCommands([["**", "deny"]]);

    expect(command?.command).toBe("^[\\s\\S]*$");
    expect(fromRovodevBashCommand(command!)).toBe("**");
  });
});
