import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { orderOpencodeAgentPermission } from "./opencode-agent-permission-order.js";

const order = ({
  tools,
  permission,
  raisedToV2 = false,
}: {
  tools?: unknown;
  permission?: unknown;
  raisedToV2?: boolean;
}) => {
  const logger = createMockLogger();
  const result = orderOpencodeAgentPermission({
    tools,
    permission,
    toolTarget: "opencodev1",
    source: 'opencodev1 subagent "reviewer.md"',
    raisedToV2,
    logger,
  });
  return { ...result, logger };
};

const entriesOf = (value: unknown) => Object.entries(value as object);

describe("orderOpencodeAgentPermission", () => {
  it("returns an agent whose rules are in a safe order as written", () => {
    const tools = { write: false };
    const permission = { bash: { "*": "ask", "git status": "allow" }, edit: "deny" };
    const result = order({ tools, permission });

    expect(result.tools).toBe(tools);
    expect(result.permission).toBe(permission);
    expect(result.logger.warn).not.toHaveBeenCalled();
  });

  it("moves a deny after the looser rule of its key that overrides it", () => {
    const result = order({ permission: { bash: { "rm *": "deny", "*": "allow" } } });

    expect(entriesOf((result.permission as Record<string, unknown>).bash)).toEqual([
      ["*", "allow"],
      ["rm *", "deny"],
    ]);
    expect(result.logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/^opencodev1 subagent "reviewer\.md": /),
    );
  });

  it("writes the all-tools key first and keeps a bare action a bare action", () => {
    const result = order({ permission: { bash: "deny", "*": "allow" } });

    expect(entriesOf(result.permission)).toEqual([
      ["*", "allow"],
      ["bash", "deny"],
    ]);
  });

  it("keeps tools as written when its keys stay first", () => {
    const tools = { bash: false };
    const result = order({ tools, permission: { read: { "*": "allow", ".env": "deny" } } });

    expect(result).toMatchObject({ tools: { bash: false } });
    expect(result.tools).toBe(tools);
  });

  it("writes the toggles into permission when a later key would override them", () => {
    const result = order({ tools: { bash: false, write: true }, permission: { "*": "allow" } });

    expect(result.tools).toBeUndefined();
    expect(entriesOf(result.permission)).toEqual([
      ["*", "allow"],
      ["bash", "deny"],
      ["edit", "allow"],
    ]);
    expect(result.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('the "tools" toggles were written into "permission"'),
    );
  });

  it("collapses a single-action key to its strictest action unless the fields are raised to OpenCode 2.x", () => {
    const permission = {
      "*": { "*": "allow", "https://evil.example/*": "deny" },
      webfetch: "allow",
    };

    expect((order({ permission }).permission as Record<string, unknown>).webfetch).toBe("deny");
    expect(
      (order({ permission, raisedToV2: true }).permission as Record<string, unknown>).webfetch,
    ).toEqual({ "*": "allow", "https://evil.example/*": "deny" });
  });

  it("keeps a toggle as the catch-all of a patterned permission entry of its key for OpenCode 2.x", () => {
    const result = order({
      tools: { bash: false },
      permission: { "*": "allow", bash: { "git *": "allow" } },
      raisedToV2: true,
    });

    // OpenCode 2.x still applies the toggle to the commands `git *` leaves out.
    expect(result.tools).toBeUndefined();
    expect(entriesOf(result.permission)).toEqual([
      ["*", "allow"],
      ["bash", { "*": "deny", "git *": "allow" }],
    ]);
  });

  it("leaves an agent with values OpenCode does not read as written", () => {
    const permission = { bash: { "rm *": "deny", "*": "sometimes" } };

    expect(order({ permission }).permission).toBe(permission);
    expect(order({ permission: 42 }).permission).toBe(42);
  });
});
