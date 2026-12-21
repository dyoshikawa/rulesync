import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_PLUGINS_MCP_SCHEMA_URL,
  AGENT_PLUGINS_PLUGIN_SCHEMA_URL,
  agentPluginsSchemaUrl,
  parseAgentPluginsSchemaVersion,
} from "./agent-plugins-schemas.js";

describe("agent-plugins-schemas", () => {
  it("builds the canonical 1.0.0 URLs", () => {
    expect(AGENT_PLUGINS_PLUGIN_SCHEMA_URL).toBe(
      "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    );
    expect(AGENT_PLUGINS_MCP_SCHEMA_URL).toBe(
      "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    );
    expect(agentPluginsSchemaUrl({ version: "1.1.0", kind: "mcp" })).toBe(
      "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
    );
  });

  it("parses the version of a canonical URL of the requested kind only", () => {
    expect(
      parseAgentPluginsSchemaVersion({
        schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json",
        kind: "plugin",
      }),
    ).toBe("2.0.0");
    expect(
      parseAgentPluginsSchemaVersion({
        schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        kind: "plugin",
      }),
    ).toBeUndefined();
    expect(
      parseAgentPluginsSchemaVersion({
        schema: "https://example.com/plugin.schema.json",
        kind: "plugin",
      }),
    ).toBeUndefined();
    expect(
      parseAgentPluginsSchemaVersion({
        schema: "http://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        kind: "plugin",
      }),
    ).toBeUndefined();
  });
});
