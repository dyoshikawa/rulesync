import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { matchesGlob } from "../../utils/glob.js";
import { toRecord } from "../../utils/type-guards.js";
import { parseSharedConfig } from "../shared/shared-config-gateway.js";
import { HermesagentPermissions } from "./hermesagent-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

type Source = {
  permission: Record<string, Record<string, string>>;
  hermes?: Record<string, unknown>;
};

function generate({
  source,
  existing,
  logger = createMockLogger(),
}: {
  source: Source;
  existing?: string;
  logger?: ReturnType<typeof createMockLogger>;
}): string {
  const generated = HermesagentPermissions.fromRulesyncPermissions({
    outputRoot: ".",
    rulesyncPermissions: new RulesyncPermissions({
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify(source),
    }),
    logger,
  });
  if (existing !== undefined) generated.setFileContent(existing);
  return generated.getFileContent();
}

function configOf(fileContent: string): Record<string, unknown> {
  return parseSharedConfig({ format: "yaml", fileContent });
}

function toolsOf(fileContent: string): unknown {
  return toRecord(configOf(fileContent).approvals).tools;
}

function importFrom(fileContent: string) {
  return new HermesagentPermissions({ outputRoot: ".", fileContent })
    .toRulesyncPermissions()
    .getJson();
}

/** What a user does to the file between two runs: `edit` changes `approvals.tools`. */
function withTools(
  fileContent: string,
  edit: (tools: Record<string, unknown>) => Record<string, unknown> | undefined,
): string {
  const config = configOf(fileContent);
  const approvals = toRecord(config.approvals);
  return JSON.stringify({
    ...config,
    approvals: { ...approvals, tools: edit({ ...toRecord(approvals.tools) }) },
  });
}

const NO_RULES: Source = { permission: { bash: { "git *": "allow" } } };

describe("Hermes Agent approvals.tools (#4503)", () => {
  describe("generate", () => {
    it("writes whole-tool deny and ask rules, and no allow", () => {
      const logger = createMockLogger();
      const content = generate({
        source: {
          permission: {
            read: { "*": "deny" },
            write: { "*": "ask" },
            edit: { "*": "ask" },
            grep: { "*": "ask" },
            glob: { "*": "deny" },
            websearch: { "*": "allow" },
            mcp__gmail__send_email: { "*": "deny" },
          },
        },
        logger,
      });

      expect(toolsOf(content)).toEqual({
        read_file: "deny",
        write_file: "ask",
        patch: "ask",
        // One Hermes tool serves both categories: the stricter rule wins.
        search_files: "deny",
        mcp__gmail__send_email: "deny",
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("names MCP rules the way Hermes registers the tools", () => {
      const content = generate({
        source: {
          permission: {
            "mcp__my-server__list.items": { "*": "deny" },
            mcp__github: { "*": "ask" },
            "mcp__*hub": { "*": "ask" },
            "mcp__git*": { "*": "ask" },
            "mcp__gmail__*send*": { "*": "ask" },
            "mcp__box[12]__x": { "*": "ask" },
            [`mcp__server__${"a".repeat(60)}`]: { "*": "deny" },
            mcp: { "jira__*": "deny" },
          },
        },
      });

      expect(toolsOf(content)).toEqual({
        mcp__my_server__list_items: "deny",
        "mcp__github__*": "ask",
        "mcp__*hub": "ask",
        "mcp__*hub__*": "ask",
        "mcp__git*": "ask",
        "mcp__gmail__*send*": "ask",
        "mcp__box?__x": "ask",
        // `mcp_prefixed_tool_name("server", "a" * 60)` at v1.1.1.
        [`mcp__server__${"a".repeat(42)}_cfdb976d`]: "deny",
        "mcp__jira__*": "deny",
      });
    });

    it("reaches the names Hermes cuts when an MCP glob starts with a long server name", () => {
      const server = "plugin-acme-integrations-portable-acme-integrations-github";
      // `mcp_prefixed_tool_name(server, "delete_repo")` at v1.1.1.
      const registered = "mcp__plugin_acme_integrations_portable_acme_integration_15ab6edc";
      const cut = "mcp__plugin_acme_integrations_portable_acme_integration*";
      for (const category of [
        `mcp__${server}`,
        `mcp__${server}__`,
        `mcp__${server}*`,
        `mcp__${server}?`,
        `mcp__${server}__*`,
        `mcp__${server}__delete_*`,
      ]) {
        const tools = toolsOf(
          generate({ source: { permission: { [category]: { "*": "deny" } } } }),
        );
        expect(tools).toEqual({ [cut]: "deny" });
      }
      expect(matchesGlob(cut, registered)).toBe(true);
      expect(
        toolsOf(
          generate({
            source: { permission: { [`mcp__${server}__delete_repo`]: { "*": "deny" } } },
          }),
        ),
      ).toEqual({ [registered]: "deny" });
    });

    it("warns that a whole-tool rule overrides the narrower allows beside it", () => {
      const logger = createMockLogger();
      const content = generate({
        source: {
          permission: {
            read: { "*": "ask", "docs/**": "allow", "src/**": "allow" },
            grep: { "*": "allow", "src/**": "allow" },
          },
        },
        logger,
      });
      expect(toolsOf(content)).toEqual({ read_file: "ask" });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'read' '*' ask rule holds for docs/**, src/** too"),
      );
    });

    it("skips patterns that narrow a tool, and categories without one, with a warning", () => {
      const logger = createMockLogger();
      const content = generate({
        source: {
          permission: {
            read: { "*": "ask", "secrets/**": "deny" },
            mcp__github__delete: { "repo-*": "deny" },
            notebookedit: { "*": "deny" },
          },
        },
        logger,
      });

      expect(toolsOf(content)).toEqual({ read_file: "ask" });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain("the rule(s) for secrets/** were skipped");
      expect(warnings[1]).toContain("the rule(s) for repo-* were skipped");
      expect(warnings[2]).toContain("'notebookedit' deny and ask rules");
      expect(warnings[2]).toContain("none covers this category");
    });

    it("does not turn the all-tools '*' category into a rule for every tool", () => {
      expect(toolsOf(generate({ source: { permission: { "*": { "*": "ask" } } } }))).toBe(
        undefined,
      );
    });

    it.each<Source & { expected: string }>([
      { permission: { write: { "*": "deny" } }, expected: "'patch' tool can create files too" },
      {
        permission: { write: { "*": "ask" }, edit: { "*": "deny" } },
        expected: "'write_file' tool can replace existing files",
      },
    ])("warns that the other file tool stays open: $expected", ({ permission, expected }) => {
      const logger = createMockLogger();
      generate({ source: { permission }, logger });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(expected));
    });

    it("merges the hermes.approvals.tools override without loosening either side", () => {
      const logger = createMockLogger();
      const content = generate({
        source: {
          permission: { read: { "*": "deny" }, websearch: { "*": "ask" } },
          hermes: {
            approvals: {
              mode: "smart",
              tools: {
                read_file: "allow",
                web_search: "deny",
                send_message: " Ask ",
                "send_message(target=discord:*)": "deny",
              },
            },
          },
        },
        logger,
      });

      expect(configOf(content).approvals).toEqual({
        mode: "smart",
        tools: {
          read_file: "deny",
          web_search: "deny",
          send_message: "ask",
          "send_message(target=discord:*)": "deny",
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'read_file: deny'"));
    });

    it.each([
      { tools: { send_message: "block" }, reason: "the value is not allow, ask or deny" },
      { tools: { send_message: true }, reason: "the value is not allow, ask or deny" },
      { tools: { "send_message(discord)": "deny" }, reason: "tool(argument=glob)" },
      { tools: { " ": "deny" }, reason: "the rule is not a tool name" },
      // Hermes' YAML 1.1 loader reads the key as a boolean.
      { tools: { on: "deny" }, reason: "the rule is not a tool name" },
      { tools: ["send_message"], reason: "must be an object of tool rules" },
    ])("refuses an override that would make Hermes block every call: $tools", (entry) => {
      expect(() =>
        generate({
          source: { permission: {}, hermes: { approvals: { tools: entry.tools } } },
        }),
      ).toThrow(entry.reason);
    });
  });

  describe("merge into an existing config.yaml", () => {
    it("removes the rows of a removed rule and keeps the user's", () => {
      const existing = "approvals:\n  mode: manual\n  tools:\n    send_message: ask\n";
      const first = generate({
        source: {
          permission: { read: { "*": "deny" } },
          hermes: { approvals: { tools: { delegate_task: "deny" } } },
        },
        existing,
      });
      expect(toolsOf(first)).toEqual({
        send_message: "ask",
        read_file: "deny",
        delegate_task: "deny",
      });

      const second = generate({ source: NO_RULES, existing: first });
      expect(configOf(second).approvals).toEqual({
        mode: "manual",
        tools: { send_message: "ask" },
      });
    });

    it("removes the mapping with its last row", () => {
      const first = generate({ source: { permission: { read: { "*": "deny" } } }, existing: "" });
      expect(configOf(generate({ source: NO_RULES, existing: first })).approvals).toEqual({});
    });

    it("is stable when nothing changed", () => {
      const source = { permission: { read: { "*": "ask" }, websearch: { "*": "ask" } } };
      const first = generate({
        source,
        existing: "approvals:\n  tools:\n    read_file: deny\n    memory: ask\n",
      });
      expect(generate({ source, existing: first })).toBe(first);
    });

    it.each([
      { user: "ask", rule: "deny", written: "deny" },
      { user: "deny", rule: "ask", written: "deny" },
      { user: "deny", rule: "deny", written: "deny" },
      { user: "allow", rule: "ask", written: "ask" },
      // Hermes blocks every call on such a value; it is the user's to repair.
      { user: "never", rule: "ask", written: "never" },
    ])(
      "gives a user's '$user' row back after a '$rule' rule on the same tool",
      ({ user, rule, written }) => {
        const existing = `approvals:\n  tools:\n    read_file: ${user}\n`;
        const source = { permission: { read: { "*": rule } } };
        const first = generate({ source, existing });
        expect(toolsOf(first)).toEqual({ read_file: written });
        const second = generate({ source, existing: first });
        expect(toolsOf(generate({ source: NO_RULES, existing: second }))).toEqual({
          read_file: user,
        });
      },
    );

    it("says when a user's row is stricter than the source, and names every unreadable row", () => {
      const generated = HermesagentPermissions.fromRulesyncPermissions({
        outputRoot: ".",
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "*": "ask" }, websearch: { "*": "deny" } },
          }),
        }),
      });
      generated.setFileContent(
        "approvals:\n  tools: { read_file: deny, web_search: ask, memory: no way, x(: ask }\n",
      );
      const warning = generated.describeWriteWarning({
        generatedContent: generated.getFileContent(),
      });
      expect(warning).toContain("keeps your own row(s) for read_file, which");
      expect(warning).toContain('"memory" (');
      expect(warning).toContain('"x(" (');
    });

    it("treats a generated row the user edited as the user's", () => {
      const source = { permission: { read: { "*": "ask" } } };
      const edited = withTools(generate({ source, existing: "" }), () => ({ read_file: "deny" }));
      const second = generate({ source, existing: edited });
      expect(toolsOf(second)).toEqual({ read_file: "deny" });
      expect(toolsOf(generate({ source: NO_RULES, existing: second }))).toEqual({
        read_file: "deny",
      });
    });

    it("knows the override rows an older rulesync wrote, and no canonical ones", () => {
      const existing = JSON.stringify({
        approvals: { tools: { send_message: "ask", read_file: "deny" } },
        permissions: {
          rulesync: {
            permission: { read: { "*": "deny" } },
            hermes: { approvals: { tools: { send_message: "ask" } } },
          },
        },
      });
      // v55.0.0 never wrote a row for `read`, so this one was written by hand.
      expect(toolsOf(generate({ source: NO_RULES, existing }))).toEqual({ read_file: "deny" });
    });

    it.each(["approvals:\n  tools: [read_file]\n", "approvals:\n  tools: strict\n"])(
      "leaves a mapping Hermes cannot read alone and says so: %j",
      (existing) => {
        const source = { permission: { read: { "*": "deny" } } };
        const content = generate({ source, existing });
        expect(toolsOf(content)).toEqual(toolsOf(existing));
        const warning = new HermesagentPermissions({
          outputRoot: ".",
          fileContent: content,
        }).describeWriteWarning({ generatedContent: content });
        expect(warning).toContain("blocks every tool call");
        // Once repaired, the rule is written and owned as usual.
        const repaired = generate({ source, existing: withTools(content, () => ({})) });
        expect(toolsOf(repaired)).toEqual({ read_file: "deny" });
        expect(toolsOf(generate({ source: NO_RULES, existing: repaired }))).toBe(undefined);
      },
    );
  });

  describe("import", () => {
    it("restores the authored source from an untouched file", () => {
      const source = {
        permission: {
          read: { "*": "deny", "docs/**": "allow" },
          grep: { "*": "ask" },
          glob: { "*": "deny" },
          "mcp__my-server__x": { "*": "deny" },
          "mcp__*hub": { "*": "ask" },
          websearch: { "*": "allow" },
        },
        hermes: { approvals: { tools: { read_file: "allow", send_message: "ask" } } },
      };
      expect(importFrom(generate({ source }))).toEqual(source);
    });

    it("maps hand-written rows to canonical rules only where they say the same", () => {
      const imported = importFrom(`approvals:
  tools:
    read_file: deny
    search_files: ask
    write_file: allow
    "mcp__gmail__*send*": ask
    send_message: ask
    "send_message(target=discord:*)": deny
    "*": ask
    patch: sometimes
`);
      expect(imported.permission).toEqual({
        read: { "*": "deny" },
        grep: { "*": "ask" },
        glob: { "*": "ask" },
        "mcp__gmail__*send*": { "*": "ask" },
      });
      // An `allow` in the shared block would grant the tool to other targets.
      expect(imported.hermes).toEqual({
        approvals: {
          tools: {
            write_file: "allow",
            send_message: "ask",
            "send_message(target=discord:*)": "deny",
            "*": "ask",
            patch: "sometimes",
          },
        },
      });
    });

    it("follows the rows the user edited or removed", () => {
      const generated = generate({
        source: {
          permission: {
            read: { "*": "ask" },
            websearch: { "*": "deny" },
            "mcp__*hub": { "*": "ask" },
            grep: { "*": "ask" },
          },
        },
      });
      const edited = withTools(generated, (tools) => {
        delete tools.web_search;
        delete tools["mcp__*hub"];
        return { ...tools, read_file: "deny" };
      });
      expect(importFrom(edited).permission).toEqual({
        read: { "*": "deny" },
        grep: { "*": "ask" },
        // The other half of the split rule is still in force.
        "mcp__*hub__*": { "*": "ask" },
      });
    });

    it("keeps an edited rule under its own category", () => {
      const generated = generate({
        source: {
          permission: {
            "mcp__my-server__t": { "*": "deny" },
            "mcp__my-server__u": { "*": "deny" },
            "mcp__my-server__v": { "*": "ask" },
            "mcp__*hub": { "*": "ask" },
            grep: { "*": "ask" },
          },
          hermes: { approvals: { tools: { search_files: "deny" } } },
        },
      });
      const edited = withTools(generated, (tools) => {
        delete tools.mcp__my_server__u;
        return {
          ...tools,
          mcp__my_server__t: "ask",
          mcp__my_server__v: "allow",
          "mcp__*hub": "deny",
          "mcp__*hub__*": "deny",
          search_files: "ask",
        };
      });
      const imported = importFrom(edited);
      expect(imported.permission).toEqual({
        "mcp__my-server__t": { "*": "ask" },
        "mcp__*hub": { "*": "deny" },
        grep: { "*": "ask" },
      });
      expect(imported.hermes).toEqual({
        approvals: { tools: { mcp__my_server__v: "allow", search_files: "ask" } },
      });
    });

    it("imports the user's stricter row over the rule generated on the same tool", () => {
      const content = generate({
        source: { permission: { read: { "*": "ask" } } },
        existing: "approvals:\n  tools:\n    read_file: deny\n",
      });
      expect(importFrom(content).permission).toEqual({ read: { "*": "deny" } });
    });

    it("keeps a rule an older rulesync recorded but could not write", () => {
      const imported = importFrom(
        JSON.stringify({
          permissions: { rulesync: { permission: { read: { "*": "deny" } } } },
        }),
      );
      expect(imported.permission).toEqual({ read: { "*": "deny" } });
    });

    it("does not let an MCP grant overturn an ask row", () => {
      const imported = importFrom(
        "command_allowlist: ['mcp:gmail/send']\napprovals:\n  tools:\n    mcp__gmail__send: ask\n",
      );
      expect(imported.permission).toEqual({ mcp__gmail__send: { "*": "ask" } });
    });
  });
});
