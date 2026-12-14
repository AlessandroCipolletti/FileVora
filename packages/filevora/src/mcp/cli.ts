import { resolveMcpConfig, type ResolvedMcp } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { fail } from '../errors/error.js';
import { CLI_COMMANDS } from '../cli/commands.js';
import {
  type McpScope,
  type McpToolAnnotations,
  toolSpecs,
} from './catalog.js';
import { loadAuthorizeModule } from './authorize-module.js';
import {
  assertMcpIdentifier,
  type McpIdentity,
  type McpIdentityFlags,
  parseScopes,
  resolveStdioIdentity,
} from './identity.js';
import type { McpUploadRoot } from './types.js';

/**
 * `filevora mcp` argument handling (ADR 0038). SDK-free: `--help` and
 * `--list-tools` work without the optional peer; only serving loads it.
 */

export interface McpCliFlags extends McpIdentityFlags {
  scopes?: string;
  authorize?: string;
  uploadRoot?: string;
  listTools: boolean;
  help: boolean;
}

const VALUE_FLAGS = {
  '--tenant': 'tenant',
  '--principal': 'principal',
  '--owner': 'owner',
  '--scopes': 'scopes',
  '--authorize': 'authorize',
  '--upload-root': 'uploadRoot',
} as const;

type ValueFlag = keyof typeof VALUE_FLAGS;

function isValueFlag(name: string): name is ValueFlag {
  return Object.hasOwn(VALUE_FLAGS, name);
}

/** Every flag `filevora mcp` accepts (`--json` is the global CLI flag). */
const MCP_CLI_FLAGS = [
  ...Object.keys(VALUE_FLAGS),
  '--list-tools',
  '--json',
  '--help',
] as const;

/** A flag name safe to repeat in an error: short, no value attached. */
const ECHOABLE_FLAG = /^--?[a-z][a-z0-9-]{0,39}$/i;

function unknownArgument(name: string): ReturnType<typeof fail> {
  const subject = ECHOABLE_FLAG.test(name)
    ? `unknown flag ${name}`
    : 'an unexpected argument';
  return fail('INVALID_CONFIG', {
    message: `filevora mcp got ${subject}. Valid flags: ${MCP_CLI_FLAGS.join(', ')}.`,
  });
}

/**
 * Parses the arguments after `mcp` (`--json` already removed). Accepts
 * `--flag value` and `--flag=value`. A value flag without a value, or given
 * twice, an unknown flag (a typo such as `--tenat` would otherwise start a
 * server without the intended identity), and a positional argument are
 * `INVALID_CONFIG`: identity settings are never silently dropped. Errors never
 * echo a value: only a plain flag name is repeated.
 */
export function parseMcpArgs(args: readonly string[]): McpCliFlags {
  const flags: McpCliFlags = { listTools: false, help: false };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--list-tools') {
      flags.listTools = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!isValueFlag(name)) throw unknownArgument(name);
    let value: string | undefined;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
    } else {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value.length === 0) {
      throw fail('INVALID_CONFIG', { message: `${name} needs a value.` });
    }
    if (seen.has(name)) {
      throw fail('INVALID_CONFIG', { message: `${name} is given twice.` });
    }
    seen.add(name);
    flags[VALUE_FLAGS[name]] = value;
  }
  return flags;
}

export interface McpSetup {
  /** `FilesOptions` overlay built from the flags; flags override `FILEVORA_MCP_*`. */
  overlay: FilesOptions;
  mcp: ResolvedMcp;
  identity: McpIdentity | null;
  scopes: McpScope[];
  /**
   * The resolved upload root (`--upload-root` / `FILEVORA_MCP_UPLOAD_ROOT`);
   * set by `runMcpCommand`, which refuses a root that is not a directory.
   */
  uploadRoot?: McpUploadRoot;
}

/**
 * Validates the flags, merges them over `FILEVORA_MCP_*`, and resolves the
 * stdio identity and scopes. Needs neither the SDK nor a resolvable full
 * configuration. Throws `INVALID_CONFIG`; messages never echo a value.
 */
export function resolveMcpSetup(
  flags: McpCliFlags,
  env: NodeJS.ProcessEnv,
): McpSetup {
  if (flags.tenant !== undefined) assertMcpIdentifier(flags.tenant, '--tenant');
  if (flags.principal !== undefined)
    assertMcpIdentifier(flags.principal, '--principal');
  if (flags.owner !== undefined) assertMcpIdentifier(flags.owner, '--owner');
  const scopes =
    flags.scopes !== undefined ? parseScopes(flags.scopes, []) : undefined;
  const mcpOverlay = {
    ...(flags.tenant !== undefined ? { tenant: flags.tenant } : {}),
    ...(flags.principal !== undefined ? { principal: flags.principal } : {}),
    ...(flags.owner !== undefined ? { owner: flags.owner } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
    ...(flags.uploadRoot !== undefined ? { uploadRoot: flags.uploadRoot } : {}),
  };
  const overlay: FilesOptions =
    Object.keys(mcpOverlay).length > 0 ? { mcp: mcpOverlay } : {};
  const mcp = resolveMcpConfig(overlay, env);
  const identity = resolveStdioIdentity({ flags, config: { mcp } });
  return { overlay, mcp, identity, scopes: [...mcp.scopes] };
}

const ANNOTATION_LABELS: Array<[keyof McpToolAnnotations, string]> = [
  ['readOnlyHint', 'read-only'],
  ['destructiveHint', 'destructive'],
  ['idempotentHint', 'idempotent'],
  ['openWorldHint', 'open-world'],
];

/**
 * `filevora mcp --list-tools`: the tools a stdio server started with the same
 * flags and environment would list. Never prints the tenant or owner value.
 */
export function listTools(setup: McpSetup, json: boolean): string {
  const specs = toolSpecs({
    scopes: setup.scopes,
    transport: 'stdio',
    uploadRoot: setup.uploadRoot !== undefined,
  });
  if (!json) {
    return specs
      .map((spec) => {
        const hints = ANNOTATION_LABELS.filter(
          ([key]) => spec.annotations[key],
        ).map(([, label]) => label);
        return `${spec.name}  ${spec.scope ?? '-'}  [${hints.join(', ')}]\n`;
      })
      .join('');
  }
  return `${JSON.stringify(
    {
      ok: true,
      identity: {
        tenantConfigured: setup.identity !== null,
        principal: setup.identity?.principal.id ?? null,
        ownerConfigured: setup.identity?.ownerId !== undefined,
      },
      scopes: setup.scopes,
      transport: 'stdio',
      tools: specs.map((spec) => ({
        name: spec.name,
        title: spec.title,
        mode: spec.mode,
        scope: spec.scope,
        operation: spec.operation,
        experimental: spec.experimental,
        annotations: spec.annotations,
        inputSchema: spec.inputSchema,
        ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
      })),
    },
    null,
    2,
  )}\n`;
}

function mcpHelp(): string {
  return [
    'Usage:',
    ...CLI_COMMANDS.filter((command) => command.startsWith('mcp')).map(
      (command) => `  filevora ${command}`,
    ),
    '',
    'Serves MCP over stdio until stdin closes. Data tools act on the tenant set',
    'with --tenant or FILEVORA_MCP_TENANT; tools never take a tenant argument.',
    'Flags win over FILEVORA_MCP_*. An unknown flag exits 1 with INVALID_CONFIG.',
    '',
  ].join('\n');
}

/** Runs `filevora mcp ...` (arguments after `mcp`). Returns the exit code. */
export async function runMcpCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  json: boolean,
): Promise<number> {
  const flags = parseMcpArgs(args);
  if (flags.help) {
    io.stdout(mcpHelp());
    return 0;
  }
  const setup = resolveMcpSetup(flags, env);
  // Fail fast (both modes): a configured upload root must be a directory.
  // The path comes only from the operator, never from a tool call.
  if (setup.mcp.uploadRoot !== undefined) {
    const { resolveUploadRoot } = await import('./tools/upload-local.js');
    setup.uploadRoot = await resolveUploadRoot(setup.mcp.uploadRoot);
  }
  // The module path comes only from the operator's flag, never from a tool call.
  // Loaded for --list-tools too, so a bad module is refused in both modes.
  const hooks =
    flags.authorize !== undefined
      ? await loadAuthorizeModule(flags.authorize, process.cwd())
      : undefined;
  if (flags.listTools) {
    io.stdout(listTools(setup, json));
    return 0;
  }
  const { serveMcp } = await import('./stdio.js');
  return serveMcp({
    env,
    stderr: io.stderr,
    setup: { ...setup, ...(hooks ?? {}) },
  });
}
