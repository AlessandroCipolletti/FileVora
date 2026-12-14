import type { ResolvedConfig } from '../config/load.js';
import type { Files } from '../server/index.js';
import type { Principal } from '../types/index.js';
import type { McpScope, McpTransportKind } from './catalog.js';

/**
 * SDK-free types shared by the MCP registry, the tool handlers, and the
 * transports. Kept apart from `registry.ts` so the handlers can import them
 * without an import cycle (`pnpm circular` counts type imports).
 */

export interface McpRuntime {
  transport: McpTransportKind;
  /** The server's own resolved config; `null` when it does not resolve (diagnostics still work). */
  config: ResolvedConfig | null;
  /** The server-configured identity (step 02a); `null` until then. */
  identity: { principal: Principal; ownerId?: string } | null;
  /** Granted scopes (step 02a); empty until then. */
  scopes: readonly McpScope[];
  /** Lazily created and closed by the owner of the runtime (stdio: one per process). */
  files?: Files;
  /** Diagnostics sink. Never stdout on stdio. */
  stderr: (line: string) => void;
}

export interface McpProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface McpCallContext {
  runtime: McpRuntime;
  signal: AbortSignal;
  /** Present when the client asked for progress (it sent a progress token). */
  progress?: (update: McpProgress) => Promise<void>;
}

// A type alias (not an interface) so it is assignable to the SDK's indexed result type.
export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
};

export type McpToolHandler = (
  args: Record<string, unknown>,
  ctx: McpCallContext,
) => Promise<McpToolResult>;
