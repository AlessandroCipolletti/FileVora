import type { McpToolSpec } from './types.js';
import {
  READ_ONLY,
  STDIO_ONLY,
  ALL_TRANSPORTS,
  LIST_QUERY_FIELDS,
} from './fragments.js';

export const MCP_DIAG_TOOL_SPECS: readonly McpToolSpec[] = [
  {
    name: 'manifest_lookup',
    title: 'Look up the Filevora manifest',
    description:
      'Read the Filevora capability manifest, or one section of it by dotted path (for example catalog.errors or catalog.mcp.tools). Without a section the whole manifest is returned, which is large (well over 100 KB of JSON): prefer a section.',
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          maxLength: 200,
          description:
            'A dotted path such as features, catalog.exports, catalog.endpoints, catalog.config, catalog.env, catalog.errors, catalog.progress, catalog.telemetry, catalog.mcp, or catalog.mcp.tools',
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        section: { type: ['string', 'null'] },
        value: {},
      },
      required: ['section', 'value'],
    },
  },
  {
    name: 'validate_config',
    title: 'Validate the Filevora configuration',
    description:
      "Validate this MCP server's own Filevora configuration (its environment and flags). Returns the resolved configuration with secrets redacted, or the validation error. Takes no arguments.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        config: { type: 'object' },
        error: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['code', 'message'],
        },
      },
      required: ['ok'],
    },
  },
  {
    name: 'doctor',
    title: 'Run filevora doctor',
    description:
      "Run filevora doctor against this MCP server's own configuration and return the check report (secrets redacted). Takes no arguments.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    // Not read-only: doctor applies idempotent migrations.
    annotations: { ...READ_ONLY, readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'validate_list_query',
    title: 'Validate a file list query',
    description:
      "Validate GET /files filters against this server's configuration and return the parsed query. Does not open the database. Tag filters do not need a Gemini key. q, descriptionStatus, and hasDescription need FILEVORA_GEMINI_API_KEY. favorited is per principal. Use trashed=only to list trash, trashed=include to include trashed with live files (default exclude).",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'object', description: LIST_QUERY_FIELDS },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        endpoint: { type: 'string' },
        descriptions: { type: 'boolean' },
        query: { type: 'object' },
        trash: { type: 'string' },
        examples: { type: 'array', items: { type: 'string' } },
      },
      required: ['endpoint', 'descriptions', 'query'],
    },
  },
  {
    name: 'descriptions_status',
    title: 'File description status',
    description:
      "Say whether Gemini file descriptions can run with this server's configuration, and the POST /files/:fileId/describe contract. Does not call Gemini or upload a file.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ready: { type: 'boolean' },
        model: { type: 'string' },
        describeAssets: { type: 'boolean' },
        endpoint: { type: 'string' },
        privacy: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ready'],
    },
  },
];
