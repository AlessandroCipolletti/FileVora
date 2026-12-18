import type { McpScope } from '../dist/mcp/catalog.js';

const ALL_SCOPES: McpScope[] = ['read', 'write', 'delivery'];
const VALID_FLAGS =
  '--tenant, --principal, --owner, --scopes, --authorize, --upload-root, --list-tools, --json, --help';
const unknownFlag = (name: string): string =>
  `filevora mcp got unknown flag ${name}. Valid flags: ${VALID_FLAGS}.`;
const UNEXPECTED_ARGUMENT = `filevora mcp got an unexpected argument. Valid flags: ${VALID_FLAGS}.`;

export { ALL_SCOPES, UNEXPECTED_ARGUMENT, unknownFlag };
