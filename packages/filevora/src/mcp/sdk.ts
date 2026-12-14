import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fail } from '../errors/error.js';

/**
 * Synchronous lazy loader for the optional `@modelcontextprotocol/server` peer
 * (ADR 0038, D1). This is the only module under `src/` that loads the MCP SDK;
 * every other MCP module receives it as an argument or imports types only. The
 * CommonJS build is loaded through `createRequire`, so nothing resolves the SDK
 * until `filevora mcp` (or the HTTP handler) actually runs. Tests simulate a
 * missing SDK with `test/fixtures/block-mcp-sdk.mjs`.
 */

export const MCP_SDK_PACKAGE = '@modelcontextprotocol/server';
export const MCP_SDK_PEER_RANGE = '^2.5.0';
export const MCP_SDK_INSTALL_HINT = `filevora mcp needs the optional peer ${MCP_SDK_PACKAGE} (${MCP_SDK_PEER_RANGE}). Install it: npm i ${MCP_SDK_PACKAGE}`;

/**
 * The install hint, as a function so modules outside this file (doctor) never
 * inline the package name into their `dist` file.
 */
export function mcpSdkInstallHint(): string {
  return MCP_SDK_INSTALL_HINT;
}

/**
 * The optional peer's package name and range, for the manifest
 * (`catalog.mcp.sdk`). A function for the same reason as `mcpSdkInstallHint`:
 * the package name stays in this module's `dist` file.
 */
export function mcpSdkPeer(): { package: string; peerRange: string } {
  return { package: MCP_SDK_PACKAGE, peerRange: MCP_SDK_PEER_RANGE };
}

export interface McpSdk {
  server: typeof import('@modelcontextprotocol/server');
  stdio: typeof import('@modelcontextprotocol/server/stdio');
}

let cached: McpSdk | null | undefined;

function requireFromHere(): NodeJS.Require {
  return createRequire(import.meta.url);
}

/** The SDK modules, or `null` when the peer is not installed. Never throws, never logs. */
export function loadMcpSdk(): McpSdk | null {
  if (cached !== undefined) return cached;
  try {
    const load = requireFromHere();
    cached = {
      server: load(MCP_SDK_PACKAGE) as McpSdk['server'],
      stdio: load(`${MCP_SDK_PACKAGE}/stdio`) as McpSdk['stdio'],
    };
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * The SDK modules. Throws `INVALID_CONFIG` with the install hint when the peer
 * is absent or outside `MCP_SDK_PEER_RANGE`.
 */
export function requireMcpSdk(): McpSdk {
  const loaded = loadSupportedMcpSdk();
  if ('problem' in loaded)
    throw fail('INVALID_CONFIG', { message: loaded.problem });
  return loaded.sdk;
}

/** The SDK modules when installed in range, otherwise the reason (`mcpSdkProblem`). */
export function loadSupportedMcpSdk(): { sdk: McpSdk } | { problem: string } {
  const problem = mcpSdkProblem();
  const sdk = loadMcpSdk();
  if (problem === null && sdk) return { sdk };
  return { problem: problem ?? MCP_SDK_INSTALL_HINT };
}

/** Whether the SDK resolves from Filevora, and its installed version. */
export function mcpSdkInfo(): { installed: boolean; version: string | null } {
  let entry: string;
  try {
    entry = requireFromHere().resolve(MCP_SDK_PACKAGE);
  } catch {
    return { installed: false, version: null };
  }
  let dir = path.dirname(entry);
  for (;;) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
      ) as { name?: unknown; version?: unknown };
      if (manifest.name === MCP_SDK_PACKAGE) {
        return {
          installed: true,
          version:
            typeof manifest.version === 'string' ? manifest.version : null,
        };
      }
    } catch {
      // No package.json at this level; keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { installed: true, version: null };
    dir = parent;
  }
}

/**
 * Whether an installed SDK version satisfies `MCP_SDK_PEER_RANGE` (`^2.5.0`).
 * Older 2.x releases lack APIs Filevora uses (`serveStdio` with `legacy`);
 * prereleases are refused.
 */
export function mcpSdkVersionSupported(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  return Number(match[1]) === 2 && Number(match[2]) >= 5;
}

/**
 * Why `filevora mcp` cannot run on the installed SDK, or `null` when it can:
 * the install hint when the peer is absent, a version hint when it is outside
 * `MCP_SDK_PEER_RANGE`. An unreadable version is not refused.
 */
export function mcpSdkProblem(): string | null {
  if (!loadMcpSdk()) return MCP_SDK_INSTALL_HINT;
  const { version } = mcpSdkInfo();
  if (version !== null && !mcpSdkVersionSupported(version)) {
    return `filevora mcp needs ${MCP_SDK_PACKAGE} ${MCP_SDK_PEER_RANGE}; found ${version}. Install it: npm i ${MCP_SDK_PACKAGE}@${MCP_SDK_PEER_RANGE}`;
  }
  return null;
}

/** @internal tests only: forget the cached modules so the next load resolves again. */
export function resetMcpSdkForTests(): void {
  cached = undefined;
}
