import {
  cell,
  codeList,
  fieldTable,
  flag,
  type JsonSchemaJson,
} from './markdown.ts';

interface McpCatalogJson {
  serverName: string;
  protocolVersions: { modern: string[]; legacy: string[] };
  sdk: { package: string; peerRange: string; optional: boolean };
  scopes: Array<{
    name: string;
    default: boolean;
    description: string;
    tools: string[];
    resources: string[];
  }>;
  schemas: Record<string, JsonSchemaJson>;
  tools: Array<{
    name: string;
    title: string;
    description: string;
    mode: string;
    stability: string;
    scope: string | null;
    operation: string | null;
    transports: string[];
    experimental: boolean;
    long?: boolean;
    requiresUploadRoot?: boolean;
    annotations: {
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
    inputSchema: JsonSchemaJson;
    outputSchema?: JsonSchemaJson;
  }>;
  resources: Array<{
    kind: string;
    uri: string;
    name: string;
    mimeType: string;
    scope: string | null;
    operation: string | null;
    listOperation?: string;
    stability: string;
  }>;
  neverExposed: { tools: string[]; operations: string[] };
}

/**
 * Generated MCP catalog for docs/mcp.md (region `mcp-tools`) from
 * `catalog.mcp` (ADR 0038).
 */
export function renderMcpTables(catalog: McpCatalogJson): string {
  const tools = catalog.tools.map((tool) => {
    const a = tool.annotations;
    return `| \`${tool.name}\` | ${tool.mode} | ${tool.scope ?? '—'} | ${tool.operation ? `\`${tool.operation}\`` : '—'} | ${tool.transports.join(', ')} | ${flag(a.readOnlyHint)} | ${flag(a.destructiveHint)} | ${flag(a.idempotentHint)} | ${flag(a.openWorldHint)} | ${flag(tool.long === true)} | ${tool.stability}${tool.experimental ? ' (`[Experimental]`)' : ''} |`;
  });
  const scopes = catalog.scopes.map(
    (scope) =>
      `| \`${scope.name}\` | ${flag(scope.default)} | ${codeList(scope.tools)} | ${codeList(scope.resources)} | ${cell(scope.description)} |`,
  );
  const details = catalog.tools.flatMap((tool) => [
    '',
    `#### \`${tool.name}\``,
    '',
    `${tool.title}.${tool.requiresUploadRoot ? ' Registered only when the operator configured an upload root.' : ''}`,
    '',
    cell(tool.description),
    '',
    'Input:',
    '',
    ...fieldTable(tool.inputSchema),
    '',
    'Output (`structuredContent`):',
    '',
    ...(tool.outputSchema
      ? fieldTable(tool.outputSchema)
      : ['No output schema.']),
  ]);
  const shared = Object.entries(catalog.schemas).flatMap(([name, schema]) => [
    '',
    `#### \`${name}\``,
    '',
    ...fieldTable(schema),
  ]);
  const resources = catalog.resources.map(
    (resource) =>
      `| \`${resource.uri}\` | ${resource.kind} | \`${resource.name}\` | \`${resource.mimeType}\` | ${resource.scope ?? '—'} | ${
        [resource.listOperation, resource.operation]
          .filter(Boolean)
          .map((op) => `\`${op as string}\``)
          .join(', ') || '—'
      } | ${resource.stability} |`,
  );
  return [
    `Server name \`${catalog.serverName}\`. Protocol revisions: ${codeList(catalog.protocolVersions.modern)} (modern) and ${codeList(catalog.protocolVersions.legacy)} (legacy, through \`initialize\`). Optional peer \`${catalog.sdk.package}\` \`${catalog.sdk.peerRange}\`.`,
    '',
    '### Tools',
    '',
    'RO = `readOnlyHint`, D = `destructiveHint`, I = `idempotentHint`, OW = `openWorldHint`. Long tools count toward `maxConcurrentOperations`. Operation = the `authorize()` operation (the HTTP route operation).',
    '',
    '| Tool | Mode | Scope | Operation | Transports | RO | D | I | OW | Long | Stability |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...tools,
    '',
    '### Scopes',
    '',
    '| Scope | Default | Tools | Resources | Grants |',
    '| --- | --- | --- | --- | --- |',
    ...scopes,
    '',
    '### Tool fields',
    '',
    'Top-level properties only; the full JSON Schemas are in `catalog.mcp.tools` of the manifest and in `tools/list`.',
    ...details,
    '',
    '### Shared output schemas',
    '',
    'Referenced from the tool fields above and, as `$ref`, from `catalog.mcp.schemas`.',
    ...shared,
    '',
    '### Resources',
    '',
    '| URI | Kind | Name | MIME type | Scope | Operations | Stability |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...resources,
    '',
    '### Never exposed',
    '',
    `No scope or transport exposes these tools: ${codeList(catalog.neverExposed.tools)}. No tool calls these operations: ${codeList(catalog.neverExposed.operations)}.`,
  ].join('\n');
}
