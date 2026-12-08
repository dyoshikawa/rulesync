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
    expect(agentPluginsSchemaUrl("1.1.0", "mcp")).toBe(
      "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
    );
  });

  it("parses the version of a canonical URL of the requested kind only", () => {
    expect(
      parseAgentPluginsSchemaVersion(
        "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json",
        "plugin",
      ),
    ).toBe("2.0.0");
    expect(
      parseAgentPluginsSchemaVersion(
        "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "plugin",
      ),
    ).toBeUndefined();
    expect(
      parseAgentPluginsSchemaVersion("https://example.com/plugin.schema.json", "plugin"),
    ).toBeUndefined();
    expect(
      parseAgentPluginsSchemaVersion(
        "http://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        "plugin",
      ),
    ).toBeUndefined();
  });
});
