import { MCP_TOOL_SPECS } from '../../mcp/catalog.js';

/**
 * `filevora.mcp.tool` values: every catalog tool name plus the resource kinds
 * (a closed list, so the attribute is cardinality-safe on metrics).
 */
export const MCP_TELEMETRY_RESOURCE_KINDS = [
  'resource.file',
  'resource.text',
  'resource.list',
  'resource.static',
] as const;
export const MCP_TELEMETRY_TOOLS: readonly string[] = [
  ...MCP_TOOL_SPECS.map((spec) => spec.name),
  ...MCP_TELEMETRY_RESOURCE_KINDS,
];
