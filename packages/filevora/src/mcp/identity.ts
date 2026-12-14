import { normalizeMcpScopes, type ResolvedMcp } from '../config/load.js';
import {
  MCP_IDENTIFIER_FORBIDDEN,
  MCP_IDENTIFIER_MAX,
} from '../config/schema.js';
import { fail } from '../errors/error.js';
import type { Principal } from '../types/index.js';
import type { McpScope } from './catalog.js';

/**
 * MCP identity and scopes (ADR 0038, D5/D8/D23). The tenant, principal, and
 * owner come only from server configuration (stdio flags or `FILEVORA_MCP_*`)
 * or from the host `authenticate` callback (HTTP), never from tool arguments.
 */

export interface McpIdentity {
  principal: Principal;
  /** Owner of files created through MCP; unset → the service default (the principal id). */
  ownerId?: string;
  source: 'stdio-config' | 'http-authenticate';
}

/** Identity flags of `filevora mcp`. */
export interface McpIdentityFlags {
  tenant?: string;
  principal?: string;
  owner?: string;
}

/** The principal id used when none is configured (the actor recorded in events). */
export const MCP_DEFAULT_PRINCIPAL = 'mcp';

const SCOPES_MESSAGE = '--scopes accepts read, write, delivery.';

/**
 * Parses a scope list (`read,write` or an array): trims, drops empty items,
 * deduplicates, and orders read, write, delivery. `undefined` → `fallback`.
 * Throws `INVALID_CONFIG` on an unknown scope or an empty list.
 */
export function parseScopes(
  raw: string | readonly string[] | undefined,
  fallback: readonly McpScope[],
): McpScope[] {
  if (raw === undefined) return [...fallback];
  const items = (typeof raw === 'string' ? raw.split(',') : [...raw])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0)
    throw fail('INVALID_CONFIG', { message: SCOPES_MESSAGE });
  return normalizeMcpScopes(items, SCOPES_MESSAGE);
}

/** Throws `INVALID_CONFIG` naming `label` (never the value) unless `value` is a valid identity id. */
export function assertMcpIdentifier(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.length > MCP_IDENTIFIER_MAX ||
    MCP_IDENTIFIER_FORBIDDEN.test(value)
  ) {
    throw fail('INVALID_CONFIG', {
      message: `${label} must be 1 to ${MCP_IDENTIFIER_MAX} characters without control characters.`,
    });
  }
}

/**
 * The stdio identity: flags win over `config.mcp` (option or `FILEVORA_MCP_*`).
 * `null` when no tenant is configured (only diagnostic tools then work). A
 * principal or owner without a tenant is an error, so an operator never
 * believes an identity is active when it is not.
 */
export function resolveStdioIdentity(input: {
  flags: McpIdentityFlags;
  config: { mcp: Pick<ResolvedMcp, 'tenant' | 'principal' | 'owner'> } | null;
}): McpIdentity | null {
  const { flags } = input;
  const configured = input.config?.mcp;
  if (flags.tenant !== undefined) assertMcpIdentifier(flags.tenant, '--tenant');
  if (flags.principal !== undefined)
    assertMcpIdentifier(flags.principal, '--principal');
  if (flags.owner !== undefined) assertMcpIdentifier(flags.owner, '--owner');
  const tenant = flags.tenant ?? configured?.tenant;
  const principal = flags.principal ?? configured?.principal;
  const owner = flags.owner ?? configured?.owner;
  if (tenant === undefined) {
    if (flags.principal !== undefined || flags.owner !== undefined) {
      throw fail('INVALID_CONFIG', {
        message: '--owner and --principal need --tenant.',
      });
    }
    if (principal !== undefined || owner !== undefined) {
      throw fail('INVALID_CONFIG', {
        message:
          'FILEVORA_MCP_OWNER and FILEVORA_MCP_PRINCIPAL need FILEVORA_MCP_TENANT.',
      });
    }
    return null;
  }
  return {
    principal: { id: principal ?? MCP_DEFAULT_PRINCIPAL, tenantId: tenant },
    ...(owner !== undefined ? { ownerId: owner } : {}),
    source: 'stdio-config',
  };
}
