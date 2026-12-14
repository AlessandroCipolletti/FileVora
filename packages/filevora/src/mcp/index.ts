import { MCP_TOOL_SPECS } from './catalog.js';

/**
 * `filevora/mcp` (ADR 0038, D15) — experimental. The Streamable HTTP MCP
 * endpoint behind host authentication. Importing this module never loads the
 * optional MCP SDK peer; `createFilesMcpHandler` does,
 * and throws `INVALID_CONFIG` with the install hint when it is missing.
 */

export {
  createFilesMcpHandler,
  type McpHandlerOptions,
  type McpHttpAuthorizeInput,
  type McpHttpHandler,
  type McpProtectedResourceOptions,
  type McpToolDescriptor,
} from './http.js';
export type { McpLimits } from './limits.js';
export type { McpScope } from './catalog.js';
export type { McpAuthorizeInput } from './types.js';

/** @experimental (ADR 0038) Every catalog tool name (diagnostic and data tools), in `tools/list` order. */
export const MCP_TOOL_NAMES: readonly string[] = Object.freeze(
  MCP_TOOL_SPECS.map((spec) => spec.name),
);
