import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import type { PermissionAction } from "../../types/permissions.js";
import { protectFilesOutsideProject } from "./amp-outside-project.js";

type Rules = Record<string, PermissionAction>;

describe("protectFilesOutsideProject", () => {
  // Each case is an import whose `tool` entry has a `path` deny on
  // `**/.ssh/**` that reaches outside the project, beside the given allows.
  it.each<{
    name: string;
    tool: string;
    permission: Record<string, Rules>;
    expected: Record<string, Rules>;
    ampOwn: string[];
  }>([
    {
      name: "copies the deny to the canonical category and caps the tool's allow",
      tool: "Read",
      permission: { Read: { "*": "allow", "**/.ssh/**": "deny" } },
      expected: {
        Read: { "*": "ask", "**/.ssh/**": "deny" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["Read"],
    },
    {
      name: "caps the allow of a category a tool glob matches, and only that one",
      tool: "Re*",
      permission: {
        "Re*": { "**/.ssh/**": "deny" },
        Read: { "*": "allow" },
        Grep: { "*": "allow" },
      },
      expected: {
        "Re*": { "**/.ssh/**": "deny" },
        Read: { "*": "ask" },
        Grep: { "*": "allow" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["Read"],
    },
    {
      name: "caps a category glob that can match a tool the restriction's glob matches",
      tool: "*ead",
      // `*ead` and `R*` both match `Read`; nothing ends in `ead` and in `p`.
      permission: {
        "*ead": { "**/.ssh/**": "deny" },
        "R*": { "*": "allow" },
        "Gr*p": { "*": "allow" },
      },
      expected: {
        "*ead": { "**/.ssh/**": "deny" },
        "R*": { "*": "ask" },
        "Gr*p": { "*": "allow" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["R*"],
    },
    {
      name: "matches a regex tool against a plain name, and takes it to overlap a glob",
      tool: "/^Re/",
      permission: {
        "/^Re/": { "**/.ssh/**": "deny" },
        Read: { "*": "allow" },
        "Gr*": { "*": "allow" },
        Grep: { "*": "allow" },
      },
      expected: {
        "/^Re/": { "**/.ssh/**": "deny" },
        Read: { "*": "ask" },
        "Gr*": { "*": "ask" },
        Grep: { "*": "allow" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["Read", "Gr*"],
    },
    {
      name: "copies to the canonical category of an Amp tool name, in any case",
      tool: "Grep",
      permission: { Grep: { "**/.ssh/**": "deny" } },
      expected: { Grep: { "**/.ssh/**": "deny" }, grep: { "**/.ssh/**": "deny" } },
      ampOwn: [],
    },
    {
      name: "copies edit_file and create_file globs to edit and write",
      tool: "*_file",
      permission: { "*_file": { "**/.ssh/**": "deny" } },
      expected: {
        "*_file": { "**/.ssh/**": "deny" },
        edit: { "**/.ssh/**": "deny" },
        write: { "**/.ssh/**": "deny" },
      },
      ampOwn: [],
    },
    {
      name: "copies to no category Amp reads itself, nor to one that names no path",
      tool: "gl*",
      permission: { "gl*": { "**/.ssh/**": "deny" } },
      expected: { "gl*": { "**/.ssh/**": "deny" } },
      ampOwn: [],
    },
    {
      name: "takes every shell tool name for the same tool",
      tool: "shell_command",
      permission: { shell_command: { "**/.ssh/**": "deny" }, Bash: { "git *": "allow" } },
      expected: { shell_command: { "**/.ssh/**": "deny" }, Bash: { "git *": "ask" } },
      ampOwn: ["Bash"],
    },
    {
      name: "asks for files outside the project beside an all-tools allow",
      tool: "Read",
      permission: { Read: { "**/.ssh/**": "deny" }, "*": { "*": "allow" } },
      expected: {
        Read: { "**/.ssh/**": "deny" },
        read: { "**/.ssh/**": "deny" },
        "*": { "*": "allow" },
        external_directory: { "*": "ask" },
      },
      ampOwn: [],
    },
    {
      name: "caps a lowercase category glob that matches the canonical category",
      tool: "Read",
      permission: {
        Read: { "**/.ssh/**": "deny" },
        "read*": { "*": "allow" },
        "g*": { "*": "allow" },
      },
      expected: {
        Read: { "**/.ssh/**": "deny" },
        "read*": { "*": "ask" },
        "g*": { "*": "allow" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["read*"],
    },
    {
      name: "caps a category glob that matches only the canonical category of the tool",
      tool: "create_file",
      permission: { create_file: { "**/.ssh/**": "deny" }, "wr*": { "*": "allow" } },
      expected: {
        create_file: { "**/.ssh/**": "deny" },
        "wr*": { "*": "ask" },
        write: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["wr*"],
    },
    {
      name: "copies a restriction on every tool to the path categories and caps the all-tools allow",
      tool: "*",
      permission: { "*": { "*": "allow", "**/.ssh/**": "deny" }, Bash: { "git *": "allow" } },
      expected: {
        "*": { "*": "ask", "**/.ssh/**": "deny" },
        Bash: { "git *": "ask" },
        read: { "**/.ssh/**": "deny" },
        edit: { "**/.ssh/**": "deny" },
        write: { "**/.ssh/**": "deny" },
        grep: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["*", "Bash"],
    },
    {
      name: "caps an allow on a glob that matches external_directory",
      tool: "Grep",
      permission: {
        Grep: { "**/.ssh/**": "deny" },
        "e*": { "*": "allow" },
        "*_*": { "*": "allow" },
        "*": { "*": "allow" },
      },
      expected: {
        Grep: { "**/.ssh/**": "deny" },
        "e*": { "*": "ask" },
        "*_*": { "*": "ask" },
        "*": { "*": "allow" },
        grep: { "**/.ssh/**": "deny" },
        external_directory: { "*": "ask" },
      },
      ampOwn: ["e*", "*_*"],
    },
    {
      name: "caps a glob on external_directory without an all-tools allow",
      tool: "Read",
      permission: { Read: { "**/.ssh/**": "deny" }, "Ext*": { "*": "allow" } },
      expected: {
        Read: { "**/.ssh/**": "deny" },
        "Ext*": { "*": "ask" },
        read: { "**/.ssh/**": "deny" },
      },
      ampOwn: ["Ext*"],
    },
  ])("$name", ({ tool, permission, expected, ampOwn }) => {
    const logger = createMockLogger();

    const changed = protectFilesOutsideProject({
      permission,
      restrictions: [{ tool, rules: { "**/.ssh/**": "deny" } }],
      logger,
    });

    expect(permission).toEqual(expected);
    // Amp needs its own rules only for its categories the cap changed.
    expect([...changed].toSorted()).toEqual(ampOwn.toSorted());
  });

  it("warns only when it changes something", () => {
    const logger = createMockLogger();

    protectFilesOutsideProject({
      permission: { "gl*": { "**/.ssh/**": "deny" } },
      restrictions: [{ tool: "gl*", rules: { "**/.ssh/**": "deny" } }],
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
