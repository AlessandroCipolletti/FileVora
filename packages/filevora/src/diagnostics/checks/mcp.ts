import { realpathSync, statSync } from 'node:fs';
import { parse as parsePath } from 'node:path';
import {
  type CreateFilesOptions,
  type ResolvedConfig,
  type ResolvedMcp,
  resolveMcpConfig,
} from '../../config/load.js';
import { mcpSdkInfo, mcpSdkInstallHint } from '../../mcp/sdk.js';
import { described, type DoctorCheck } from '../check.js';

/**
 * Experimental OpenTelemetry checks (ADR 0037): API presence, registered
 * providers, privacy flags, and the worker setup. Never required, never
 * change `ok`, and never print paths or URLs (setup modules by basename).
 */
const MCP_EXPERIMENTAL = 'Experimental MCP.';

/**
 * `filevora mcp` checks (ADR 0038), all optional. They never print the
 * tenant, principal, owner, or upload root value.
 */
export function mcpChecks(
  options: CreateFilesOptions,
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): DoctorCheck[] {
  let mcp: ResolvedMcp;
  try {
    mcp = config?.mcp ?? resolveMcpConfig(options, env);
  } catch {
    // The config check already reports the invalid MCP options.
    return [];
  }
  const production = (config?.env ?? env.FILEVORA_ENV) === 'production';
  return [
    mcpSdkCheck(mcp),
    mcpIdentityCheck(mcp),
    mcpScopesCheck(mcp),
    mcpDeliveryCheck(
      mcp,
      config?.publicBaseUrl ??
        options.publicBaseUrl ??
        env.FILEVORA_PUBLIC_BASE_URL,
      Boolean(
        config
          ? config.signingSecrets.length > 0
          : options.signingSecret ||
              options.signingSecrets?.length ||
              env.FILEVORA_SIGNING_SECRET?.trim(),
      ),
      (config?.env ?? env.FILEVORA_ENV) === 'test',
    ),
    mcpUploadRootCheck(mcp, production),
  ];
}

/**
 * The stdio delivery tools mint links on `FILEVORA_PUBLIC_BASE_URL`; without
 * an absolute http(s) URL they answer INVALID_CONFIG. The links validate only
 * at a files handler with the same `FILEVORA_SIGNING_SECRET`; without one the
 * MCP process signs with a random key (outside production), so every link
 * fails with DELIVERY_BAD_SIGNATURE. Never prints the URL or the secret.
 */
function mcpDeliveryCheck(
  mcp: ResolvedMcp,
  publicBaseUrl: string | undefined,
  hasSigningSecret: boolean,
  testEnv: boolean,
): DoctorCheck {
  if (!mcp.scopes.includes('delivery')) {
    return described({
      id: 'mcp-delivery',
      status: 'pass',
      required: false,
      message: 'delivery scope not granted: no delivery tools',
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} get_delivery_url and get_hls_url are registered only with the delivery scope.`,
      fix: 'No change is required.',
    });
  }
  let usable: boolean;
  try {
    const parsed = new URL(publicBaseUrl ?? '');
    usable =
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash;
  } catch {
    usable = false;
  }
  if (usable && !hasSigningSecret && !testEnv) {
    return described({
      id: 'mcp-delivery',
      status: 'warn',
      required: false,
      message:
        'delivery scope granted, but FILEVORA_SIGNING_SECRET is not set: links minted by filevora mcp will not validate at the files handler',
      code: 'DOCTOR_MCP_SIGNING_SECRET',
      explanation: `${MCP_EXPERIMENTAL} The files handler verifies delivery links with its FILEVORA_SIGNING_SECRET. Without the same secret, filevora mcp signs with a random key outside production (links fail with DELIVERY_BAD_SIGNATURE) and its delivery tools answer INVALID_CONFIG in production.`,
      fix: "Pass the app's own FILEVORA_SIGNING_SECRET in the MCP server environment (the client's env block), or drop the delivery scope.",
    });
  }
  return described({
    id: 'mcp-delivery',
    status: usable ? 'pass' : 'warn',
    required: false,
    message: usable
      ? 'delivery links use the configured public base URL'
      : 'delivery scope granted, but FILEVORA_PUBLIC_BASE_URL is not an absolute http(s) URL: filevora mcp delivery tools answer INVALID_CONFIG',
    code: usable ? 'OK' : 'DOCTOR_MCP_DELIVERY_BASE_URL',
    explanation: `${MCP_EXPERIMENTAL} get_delivery_url and get_hls_url of filevora mcp mint links on FILEVORA_PUBLIC_BASE_URL, which must point at the host's files handler (no credentials, query, or fragment). createFilesMcpHandler can pass deliveryBaseUrl instead.`,
    fix: usable
      ? 'No change is required.'
      : 'Set FILEVORA_PUBLIC_BASE_URL to the absolute URL of the files handler (for example https://app.example.com/api), or drop the delivery scope.',
  });
}

function mcpSdkCheck(mcp: ResolvedMcp): DoctorCheck {
  const sdk = mcpSdkInfo();
  if (sdk.installed) {
    return described({
      id: 'mcp-sdk',
      status: 'pass',
      required: false,
      message: `MCP server SDK ${sdk.version ?? '(unknown version)'} installed`,
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} filevora mcp loads the optional MCP server SDK peer when it starts.`,
      fix: 'No change is required.',
    });
  }
  const wanted =
    mcp.tenant !== undefined || mcp.scopes.some((scope) => scope !== 'read');
  return described({
    id: 'mcp-sdk',
    status: wanted ? 'warn' : 'pass',
    required: false,
    message: wanted
      ? 'MCP server SDK not installed, but FILEVORA_MCP_* settings are configured'
      : 'MCP server SDK not installed; only needed for filevora mcp / createFilesMcpHandler',
    code: wanted ? 'DOCTOR_MCP_SDK' : 'OK',
    explanation: `${MCP_EXPERIMENTAL} The MCP server SDK is an optional peer dependency. Without it filevora mcp prints an install hint and exits 1.`,
    fix: wanted ? mcpSdkInstallHint() : 'No change is required.',
  });
}

function mcpIdentityCheck(mcp: ResolvedMcp): DoctorCheck {
  const configured = mcp.tenant !== undefined;
  return described({
    id: 'mcp-identity',
    status: 'pass',
    required: false,
    message: configured
      ? 'filevora mcp data tools use the configured tenant'
      : 'no FILEVORA_MCP_TENANT: filevora mcp serves diagnostic tools only; data tools return MCP_IDENTITY_REQUIRED.',
    code: 'OK',
    explanation: `${MCP_EXPERIMENTAL} The tenant, principal, and owner of filevora mcp come only from --tenant/--principal/--owner or FILEVORA_MCP_TENANT/PRINCIPAL/OWNER. Tools never accept tenantId, ownerId, or env arguments.`,
    fix: configured
      ? 'No change is required.'
      : 'No change is required unless you run filevora mcp for data tools: then start it with --tenant <id> or set FILEVORA_MCP_TENANT.',
  });
}

function mcpScopesCheck(mcp: ResolvedMcp): DoctorCheck {
  const elevated = mcp.scopes.filter((scope) => scope !== 'read');
  return described({
    id: 'mcp-scopes',
    status: elevated.length > 0 ? 'warn' : 'pass',
    required: false,
    message: `scopes: ${mcp.scopes.join(', ')}`,
    code: elevated.length > 0 ? 'DOCTOR_MCP_SCOPES' : 'OK',
    explanation:
      elevated.length > 0
        ? `${MCP_EXPERIMENTAL} The ${elevated.join(' and ')} scope lets an MCP client change files or mint delivery links. Grant it only to agents you trust with that tenant.`
        : `${MCP_EXPERIMENTAL} filevora mcp registers read tools only (least privilege).`,
    fix:
      elevated.length > 0
        ? 'Set FILEVORA_MCP_SCOPES=read (or --scopes read) unless the agent needs to write or share files.'
        : 'No change is required.',
  });
}

function mcpUploadRootCheck(
  mcp: ResolvedMcp,
  production: boolean,
): DoctorCheck {
  if (mcp.uploadRoot === undefined) {
    return described({
      id: 'mcp-upload-root',
      status: 'pass',
      required: false,
      message: 'upload_local_file disabled',
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} Without FILEVORA_MCP_UPLOAD_ROOT the stdio server never reads local files.`,
      fix: 'No change is required.',
    });
  }
  let directory: boolean;
  try {
    // Same rule as `filevora mcp` at startup: an existing directory that is
    // not the file system root.
    const real = realpathSync(mcp.uploadRoot);
    directory = statSync(real).isDirectory() && parsePath(real).root !== real;
  } catch {
    directory = false;
  }
  if (!directory) {
    return described({
      id: 'mcp-upload-root',
      status: 'fail',
      required: false,
      message:
        'FILEVORA_MCP_UPLOAD_ROOT is not an existing directory (or is the file system root)',
      code: 'DOCTOR_MCP_UPLOAD_ROOT',
      explanation: `${MCP_EXPERIMENTAL} upload_local_file is registered only when the upload root names an existing directory.`,
      fix: 'Point FILEVORA_MCP_UPLOAD_ROOT (or --upload-root) at an existing directory other than the file system root, or unset it.',
    });
  }
  return described({
    id: 'mcp-upload-root',
    status: production ? 'warn' : 'pass',
    required: false,
    message: production
      ? 'upload_local_file enabled in production'
      : 'upload_local_file enabled',
    code: production ? 'DOCTOR_MCP_UPLOAD_ROOT' : 'OK',
    explanation: `${MCP_EXPERIMENTAL} An MCP client can upload any regular file inside the upload root.`,
    fix: production
      ? 'Unset FILEVORA_MCP_UPLOAD_ROOT on production hosts unless an operator runs filevora mcp there on purpose.'
      : 'No change is required.',
  });
}
