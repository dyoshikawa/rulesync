import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigFileSchema } from "../src/config/config.js";
import {
  RULESYNC_CONFIG_SCHEMA_URL,
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_PERMISSIONS_SCHEMA_URL,
} from "../src/constants/rulesync-paths.js";
import { RulesyncMcpFileSchema } from "../src/features/mcp/rulesync-mcp.js";
import { RulesyncPermissionsFileSchema } from "../src/types/permissions.js";
import type * as v from "../src/utils/valibot.js";
import { toJsonSchema } from "./json-schema.js";

type SchemaMeta = {
  $id: string;
  title: string;
  description: string;
};

function generateSchema(schema: v.GenericSchema, meta: SchemaMeta, outputPath: string): void {
  const generated = toJsonSchema(schema, { closeObjects: true, shareRepeated: true });
  const jsonSchema = {
    ...generated,
    $schema: "http://json-schema.org/draft-07/schema#",
    ...meta,
  };
  writeFileSync(outputPath, JSON.stringify(jsonSchema, null, 2) + "\n");
  // oxlint-disable-next-line no-console
  console.log(`JSON Schema generated: ${outputPath}`);
}

// Generate JSON Schema from the source schemas
const outputPath = join(process.cwd(), "config-schema.json");
generateSchema(
  ConfigFileSchema,
  {
    $id: RULESYNC_CONFIG_SCHEMA_URL,
    title: "Rulesync Configuration",
    description: "Configuration file for Rulesync CLI tool",
  },
  outputPath,
);

const mcpOutputPath = join(process.cwd(), "mcp-schema.json");
generateSchema(
  RulesyncMcpFileSchema,
  {
    $id: RULESYNC_MCP_SCHEMA_URL,
    title: "Rulesync MCP Configuration",
    description: "MCP server configuration file for Rulesync CLI tool",
  },
  mcpOutputPath,
);

const permissionsOutputPath = join(process.cwd(), "permissions-schema.json");
generateSchema(
  RulesyncPermissionsFileSchema,
  {
    $id: RULESYNC_PERMISSIONS_SCHEMA_URL,
    title: "Rulesync Permissions Configuration",
    description: "Permissions configuration file for Rulesync CLI tool",
  },
  permissionsOutputPath,
);

// No oxfmt pass here: since oxfmt 0.62.0, gitignored paths are skipped even
// when passed explicitly, and these schema files are gitignored. The
// JSON.stringify output above is already deterministic, and no drift check
// compares these files, so the formatter pass is unnecessary.
