import type { FileOperation } from '../../types/index.js';

export type McpScope = 'read' | 'write' | 'delivery';
/**
 * `diag`: always listed, never takes identity or config arguments, checks the
 * server's own configuration. `data`: listed when its scope is granted, acts
 * on the server-configured (stdio) or authenticated (HTTP) identity.
 */
export type McpToolMode = 'diag' | 'data';
export type McpTransportKind = 'stdio' | 'http';

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** A JSON Schema (2020-12) object schema, as sent in `tools/list`. */
export interface JsonSchemaObject {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [keyword: string]: unknown;
}

export interface McpToolSpec {
  name: string;
  title: string;
  description: string;
  mode: McpToolMode;
  /** `null` for `diag` tools. */
  scope: McpScope | null;
  /** The `authorize()` operation; `null` for `diag` tools. */
  operation: FileOperation | null;
  /** `true` when the description carries the `[Experimental]` prefix. */
  experimental: boolean;
  transports: readonly McpTransportKind[];
  /** Counts toward `maxConcurrentOperations`. */
  long?: boolean;
  /**
   * Registered only when the operator configured an upload root
   * (`upload_local_file`, stdio only, D18): `toolSpecs` drops it unless
   * `uploadRoot: true` is passed.
   */
  requiresUploadRoot?: boolean;
  annotations: McpToolAnnotations;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
}
