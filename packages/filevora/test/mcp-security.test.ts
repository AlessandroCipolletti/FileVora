import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  MCP_REMOVED_ARGUMENT_HINT,
  MCP_REMOVED_ARGUMENTS,
  MCP_TOOL_SPECS,
} from '../dist/mcp/catalog.js';
import { fail } from '../dist/errors/error.js';
import { callMcpTool } from '../dist/mcp/registry.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';
import { loadSupportedMcpSdk } from '../dist/mcp/sdk.js';
import { buildMcpServer } from '../dist/mcp/server.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import {
  assertSupportedSchema,
  MCP_SUPPORTED_SCHEMA_KEYWORDS,
  validateMcpArguments,
} from '../dist/mcp/validate.js';
import {
  redactReport,
  redactSecrets,
  redactString,
  scrubSecretValues,
  secretValues,
} from '../dist/redact.js';
import { firstText, serverEnv, spawnMcpStdio } from './mcp-helpers.ts';
import { T } from './mcp-security-helpers.ts';

const SECRETS = {
  signing: 'seed-signing-XYZ',
  s3: 'seed-s3-XYZ',
  gemini: 'seed-gemini-XYZ',
  db: 'seed-db-XYZ',
  redis: 'seed-redis-XYZ',
};

function assertNoSecret(label: string, value: string): void {
  for (const secret of Object.values(SECRETS)) {
    assert.ok(!value.includes(secret), `${label} leaks ${secret}`);
  }
}

/** Every schema object under an input schema (skips `properties` name maps). */
function schemaNodes(
  schema: Record<string, unknown>,
): Record<string, unknown>[] {
  const nodes = [schema];
  const properties = schema.properties as
    Record<string, Record<string, unknown>> | undefined;
  for (const sub of Object.values(properties ?? {}))
    nodes.push(...schemaNodes(sub));
  if (schema.items && typeof schema.items === 'object')
    nodes.push(...schemaNodes(schema.items as Record<string, unknown>));
  return nodes;
}

test('catalog: no tool takes tenantId or env; ownerId only on get_usage; closed schemas', () => {
  const supported = new Set<string>(MCP_SUPPORTED_SCHEMA_KEYWORDS);
  for (const spec of MCP_TOOL_SPECS) {
    const properties = Object.keys(spec.inputSchema.properties ?? {});
    assert.ok(!properties.includes('tenantId'), spec.name);
    assert.ok(!properties.includes('env'), spec.name);
    assert.equal(
      properties.includes('ownerId'),
      spec.name === 'get_usage',
      spec.name,
    );
    assert.equal(spec.inputSchema.additionalProperties, false, spec.name);
    assert.ok(['diag', 'data'].includes(spec.mode), spec.name);
    if (spec.mode === 'data') {
      assert.ok(spec.scope, spec.name);
      assert.ok(spec.operation, spec.name);
    }
    // The Filevora validator enforces every keyword a catalog schema uses.
    for (const node of schemaNodes(spec.inputSchema)) {
      for (const keyword of Object.keys(node)) {
        assert.ok(supported.has(keyword), `${spec.name}: ${keyword}`);
      }
    }
  }
  assert.deepEqual([...MCP_REMOVED_ARGUMENTS], ['tenantId', 'ownerId', 'env']);
});

test('validateMcpArguments names the property, never its value', () => {
  const usage = MCP_TOOL_SPECS.find((spec) => spec.name === 'get_usage')!;
  const job = MCP_TOOL_SPECS.find((spec) => spec.name === 'get_job')!;
  const config = MCP_TOOL_SPECS.find(
    (spec) => spec.name === 'validate_config',
  )!;
  assert.equal(
    validateMcpArguments(usage.inputSchema, { ownerId: 'o1' }),
    null,
  );
  assert.equal(
    validateMcpArguments(usage.inputSchema, { tenantId: 'secret-tenant' }),
    `tenantId is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`,
  );
  assert.equal(
    validateMcpArguments(config.inputSchema, { env: { A: 'b' } }),
    `env is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`,
  );
  // The removed-argument hint wins over any other problem.
  assert.equal(
    validateMcpArguments(job.inputSchema, { ownerId: 'x' }),
    `ownerId is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`,
  );
  assert.equal(validateMcpArguments(job.inputSchema, {}), 'jobId is required.');
  assert.equal(
    validateMcpArguments(job.inputSchema, { jobId: 7 }),
    'jobId must be string.',
  );
  assert.equal(
    validateMcpArguments(job.inputSchema, { jobId: 'j', extra: 'v-77' }),
    'extra is not accepted.',
  );
  const odd = validateMcpArguments(job.inputSchema, {
    jobId: 'j',
    'drop table; --': 1,
  });
  assert.equal(odd, 'an unknown property is not accepted.');
  assert.equal(
    validateMcpArguments(usage.inputSchema, { ownerId: 'x'.repeat(257) }),
    'ownerId must have at most 256 characters.',
  );
});

test(
  'validate_config and doctor never return the server secrets (stdout and stderr)',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-secrets-'));
    // Every endpoint refuses connections at once (port 1).
    const seeded = serverEnv({
      FILEVORA_ENV: 'test',
      FILEVORA_SIGNING_SECRET: SECRETS.signing,
      FILEVORA_S3_ENDPOINT: 'http://127.0.0.1:1',
      FILEVORA_S3_BUCKET: 'filevora-test',
      FILEVORA_S3_REGION: 'us-east-1',
      FILEVORA_S3_ACCESS_KEY_ID: 'seed-access',
      FILEVORA_S3_SECRET_ACCESS_KEY: SECRETS.s3,
      FILEVORA_S3_FORCE_PATH_STYLE: 'true',
      FILEVORA_GEMINI_API_KEY: SECRETS.gemini,
      FILEVORA_DATABASE_URL: `postgres://filevora:${SECRETS.db}@127.0.0.1:1/filevora`,
      REDIS_URL: `redis://:${SECRETS.redis}@127.0.0.1:1`,
    });
    // Same secrets, but a configuration that does not resolve.
    const broken = {
      ...seeded,
      FILEVORA_DATABASE_URL: `nope://filevora:${SECRETS.db}@127.0.0.1:1/x`,
    };
    try {
      for (const [label, env] of [
        ['resolved', seeded],
        ['broken', broken],
      ] as const) {
        const mcp = await spawnMcpStdio({ env });
        try {
          const validated = await mcp.client.callTool({
            name: 'validate_config',
            arguments: {},
          });
          assert.notEqual(validated.isError, true, firstText(validated));
          const body = validated.structuredContent as {
            ok: boolean;
            config?: Record<string, unknown>;
            error?: { code: string };
          };
          assert.equal(body.ok, label === 'resolved', firstText(validated));
          if (label === 'resolved') assert.ok(body.config);
          else assert.equal(body.error?.code, 'INVALID_CONFIG');
          assertNoSecret(`${label} validate_config text`, firstText(validated));
          assertNoSecret(
            `${label} validate_config structuredContent`,
            JSON.stringify(validated.structuredContent),
          );
          const doctor = await mcp.client.callTool({
            name: 'doctor',
            arguments: {},
          });
          assert.notEqual(doctor.isError, true, firstText(doctor));
          assert.ok(
            Array.isArray(
              (doctor.structuredContent as { checks?: unknown[] }).checks,
            ),
          );
          assertNoSecret(`${label} doctor text`, firstText(doctor));
          assertNoSecret(
            `${label} doctor structuredContent`,
            JSON.stringify(doctor.structuredContent),
          );
          const status = await mcp.client.callTool({
            name: 'descriptions_status',
            arguments: {},
          });
          assertNoSecret(
            `${label} descriptions_status`,
            JSON.stringify(status),
          );
          assertNoSecret(`${label} stderr`, mcp.stderr());
        } finally {
          await mcp.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'an env argument is refused on every tool and never reaches a config',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-env-'));
    const second = path.join(dir, 'model-chosen.sqlite');
    const modelEnv = {
      FILEVORA_ENV: 'test',
      FILEVORA_DATABASE_URL: `sqlite://${second}`,
      REDIS_URL: 'redis://127.0.0.1:6379',
      FILEVORA_S3_BUCKET: 'filevora-test',
    };
    const mcp = await spawnMcpStdio({
      args: ['--tenant', 't-env'],
      env: serverEnv({ FILEVORA_ENV: 'test' }),
    });
    try {
      for (const [name, args] of [
        ['validate_config', {}],
        ['doctor', {}],
        ['get_usage', {}],
        ['validate_list_query', { query: {} }],
        ['descriptions_status', {}],
      ] as const) {
        const result = await mcp.client.callTool({
          name,
          arguments: { ...args, env: modelEnv },
        });
        assert.equal(result.isError, true, name);
        const text = firstText(result);
        assert.ok(text.includes('env is not accepted.'), text);
        assert.ok(text.includes(MCP_REMOVED_ARGUMENT_HINT), text);
        assert.ok(!text.includes(second), text);
      }
      assert.equal(existsSync(second), false);
    } finally {
      await mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

const spec = (name: string) =>
  MCP_TOOL_SPECS.find((item) => item.name === name)!;

test('validator: prototype keys, nested identity names, and unsupported schemas', async () => {
  // JSON.parse makes `__proto__` an own property, as a JSON-RPC body does.
  for (const [tool, raw, expected] of [
    [
      'list_files',
      '{"__proto__":{"tenantId":"t-evil"}}',
      '__proto__ is not accepted.',
    ],
    [
      'list_files',
      '{"constructor":{"prototype":{"x":1}}}',
      'constructor is not accepted.',
    ],
    ['get_job', '{"jobId":"j","prototype":1}', 'prototype is not accepted.'],
    [
      'list_files',
      '{"tags":[{"tenantId":"t-evil"}]}',
      'tags[0] must be string.',
    ],
    [
      'list_files',
      '{"type":["image",{"__proto__":1}]}',
      'type[1] must be string.',
    ],
    [
      'list_files',
      '{"visibility":"PUBLIC"}',
      'visibility must be one of public, private.',
    ],
    ['list_files', '{"sizeMin":-1}', 'sizeMin must be at least 0.'],
    [
      'manifest_lookup',
      `{"section":"${'a'.repeat(201)}"}`,
      'section must have at most 200 characters.',
    ],
  ] as const) {
    assert.equal(
      validateMcpArguments(spec(tool).inputSchema, JSON.parse(raw)),
      expected,
      raw,
    );
  }
  // An identity name is refused at any depth, even inside an open object.
  for (const key of MCP_REMOVED_ARGUMENTS) {
    assert.equal(
      validateMcpArguments(
        spec('validate_list_query').inputSchema,
        JSON.parse(`{"query":{"${key}":"v-evil-1"}}`),
      ),
      `query.${key} is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`,
    );
  }
  assert.equal(
    validateMcpArguments(spec('validate_list_query').inputSchema, {
      query: { 'x; drop': 1, limit: 5 },
    }),
    null,
  );
  // The test shim passes JSON.parse output straight to the registry.
  const shim = await handleMcpMessage(
    {
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_usage',
        arguments: JSON.parse('{"__proto__":{"ownerId":"v-evil-92"}}'),
      },
    },
    { runtime: { scopes: ['read'] } },
  );
  assert.match(JSON.stringify(shim), /__proto__ is not accepted\./);
  // Nothing was polluted along the way.
  assert.equal(({} as Record<string, unknown>).tenantId, undefined);
  assert.equal(({} as Record<string, unknown>).x, undefined);
  // Lengths count code points (JSON Schema), not UTF-16 units.
  const query = spec('semantic_search_files').inputSchema;
  assert.equal(
    validateMcpArguments(query, { query: '\u{1F436}'.repeat(2000) }),
    null,
  );
  assert.equal(
    validateMcpArguments(query, { query: '\u{1F436}'.repeat(2001) }),
    'query must have at most 2000 characters.',
  );
  assert.equal(
    validateMcpArguments(query, { query: '' }),
    'query must have at least 1 characters.',
  );
  // Non-object arguments.
  assert.equal(
    validateMcpArguments(spec('get_usage').inputSchema, ['ownerId']),
    'arguments must be object.',
  );
  // Unsupported constraints are refused, never silently skipped.
  for (const [schema, message] of [
    [
      { type: 'object', properties: { a: { type: 'string', pattern: '^a' } } },
      /unsupported keyword pattern/,
    ],
    [{ type: 'object', oneOf: [] }, /unsupported keyword oneOf/],
    // A schema-valued additionalProperties (a map, 04a) is supported, but
    // only with supported keywords, and never a non-schema value.
    [
      { type: 'object', additionalProperties: 'string' },
      /additionalProperties must be a boolean or a schema/,
    ],
    [
      {
        type: 'object',
        additionalProperties: { type: 'string', format: 'email' },
      },
      // `format` is supported for `uri` only (04b).
      /additionalProperties uses an unsupported format/,
    ],
    [
      {
        type: 'object',
        properties: { a: { type: 'array', items: [{ type: 'string' }] } },
      },
      /unsupported keyword 0/,
    ],
    [
      { type: 'object', properties: { a: { type: 'date' } } },
      /unsupported type/,
    ],
  ] as const) {
    assert.throws(
      () => assertSupportedSchema(structuredClone(schema) as never),
      message,
    );
    assert.throws(
      () => validateMcpArguments(structuredClone(schema) as never, {}),
      message,
    );
  }
});

test('buildMcpServer refuses to register a schema the validator does not enforce', () => {
  const loaded = loadSupportedMcpSdk();
  assert.ok(!('problem' in loaded));
  const runtime = fakeRuntime({});
  assert.throws(
    () =>
      buildMcpServer(loaded.sdk, runtime, {
        extraTools: [
          {
            spec: {
              ...spec('get_job'),
              name: 'x_pattern',
              inputSchema: {
                type: 'object',
                properties: { id: { type: 'string', format: 'uuid' } },
                additionalProperties: false,
              },
            },
            handler: async () => ({ content: [] }),
          },
        ],
      }),
    /uses an unsupported format/,
  );
});

// Fake provider-shaped secrets are assembled at runtime so secret scanners do
// not flag this file; the values the tests see are unchanged.
const FAKE_AWS_KEY_ID = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const FAKE_AWS_SESSION_KEY_ID = ['ASIA', 'IOSFODNN7EXAMPLE'].join('');

const SHAPES: Array<[string, string]> = [
  ['postgres://filevora:pw-with@sign@db.internal:5432/app', 'pw-with'],
  ['postgres://filevora:pw/with/slash@db.internal/app', 'pw/with'],
  ['mysql://root:p%40ss-word9@db/app', 'p%40ss'],
  ['rediss://:tls-secret-77@cache:6380', 'tls-secret-77'],
  ['amqp://guest:mq-secret-77@mq/', 'mq-secret-77'],
  [
    ['https://gh', 'p_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git'].join(
      '',
    ),
    'ghp_abcdef',
  ],
  [
    ['git clone https://x-access-token:gh', 'o_token77abc@github.com/o/r'].join(
      '',
    ),
    'gho_token77abc',
  ],
  ['Authorization: Bearer eyJhbGciOi.payload77.sig', 'eyJhbGciOi.payload77'],
  ['authorization: bearer opaque-token-77', 'opaque-token-77'],
  ['Authorization: Bearer onlylettersopaquetoken', 'onlylettersopaque'],
  ['Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
  [
    [
      'jwt eyJhbGciOiJIUzI1NiJ9',
      '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlNzc',
    ].join(''),
    'eyJzdWIiOiIxMjM0',
  ],
  [`AWS key ${FAKE_AWS_KEY_ID} and ${FAKE_AWS_SESSION_KEY_ID}`, 'IOSFODNN7'],
  [
    ['gemini AIza', 'SyA-0123456789abcdefghijklmnopqrstu'].join(''),
    'AIzaSyA-0123',
  ],
  [['openai sk-', 'proj-0123456789abcdef'].join(''), 'sk-proj-0123'],
  [
    ['github_', 'pat_11ABCDEFG0123456789_abcdefghijkl'].join(''),
    'github_pat_11',
  ],
  ['FILEVORA_SIGNING_SECRET=signing-77-value', 'signing-77-value'],
  ['FILEVORA_S3_SECRET_ACCESS_KEY: s3-77-value', 's3-77-value'],
  ['{"password":"hunter2-77","user":"u"}', 'hunter2-77'],
  ['GET /cb?code=1&access_token=tok-77-value&x=1', 'tok-77-value'],
  ['FILEVORA_GEMINI_API_KEY="gem-77-value"', 'gem-77-value'],
];

test('redaction: every seeded secret shape is replaced, ordinary text is kept', () => {
  for (const [input, secret] of SHAPES) {
    for (const [label, out] of [
      ['redactSecrets', redactSecrets(input)],
      ['redactString', redactString(input)],
      ['redactReport', redactReport({ message: input }) as { message: string }],
    ] as const) {
      const text = typeof out === 'string' ? out : out.message;
      assert.ok(!text.includes(secret), `${label}: ${input} -> ${text}`);
      assert.ok(text.includes('[redacted]'), `${label}: ${input} -> ${text}`);
    }
  }
  for (const plain of [
    'redis://127.0.0.1:6379',
    'https://example.com:443/@scope/pkg',
    'https://registry.npmjs.org/@scope/pkg',
    'Basic configuration is enough. Bearer tokens are optional.',
    'Set FILEVORA_SIGNING_SECRET to 32+ random bytes.',
    'An API key is needed.',
    'file_ok-123 job_42 2026-12-14T00:00:00.000Z',
  ]) {
    assert.equal(redactSecrets(plain), plain);
  }
  // Redaction runs before truncation: a secret straddling the 180-character
  // cut never leaves a prefix behind, and the marker survives when it fits.
  for (let pad = 150; pad <= 190; pad += 5) {
    const message = `${'x'.repeat(pad)} postgres://u:straddling-secret-77@db/app`;
    const out = redactString(message);
    assert.ok(!out.includes('straddling'), `${pad}: ${out}`);
    assert.ok(out.length <= 181, `${pad}`);
  }
  assert.ok(
    redactString(`connect postgres://u:short-secret-77@db failed`).includes(
      '[redacted]',
    ),
  );
});

test('secretValues collects the server secrets, never ids or plain words', () => {
  const env = {
    FILEVORA_SIGNING_SECRET: 'sign-new-77-aaaaaaaa,sign-old-77-bbbbbbbb',
    FILEVORA_S3_ACCESS_KEY_ID: FAKE_AWS_KEY_ID,
    FILEVORA_S3_SECRET_ACCESS_KEY: 's3-secret-77-cccccccc',
    FILEVORA_S3_SESSION_TOKEN: 'session-77-dddddddd',
    FILEVORA_GEMINI_API_KEY: 'gem-77-eeeeeeee',
    FILEVORA_WEBHOOK_SECRET: 'whsec_77ffffffff',
    FILEVORA_DATABASE_URL: 'postgres://filevora:db%2Fpass-77@db/app',
    REDIS_URL: 'redis://:redis-pass-77@cache:6379',
    FILEVORA_POSTGRES_URL: 'postgres://filevora:filevora@db/app',
    OTEL_EXPORTER_OTLP_HEADERS:
      'authorization=Bearer otel-77-gggggggg,x-team=t1',
    FILEVORA_ENV: 'production',
    FILEVORA_MCP_TENANT: 'tenant-acme-77',
  };
  const secrets = secretValues(env);
  for (const expected of [
    'sign-new-77-aaaaaaaa',
    'sign-old-77-bbbbbbbb',
    's3-secret-77-cccccccc',
    'session-77-dddddddd',
    'gem-77-eeeeeeee',
    'whsec_77ffffffff',
    'db%2Fpass-77',
    'db/pass-77',
    'redis-pass-77',
    'otel-77-gggggggg',
  ]) {
    assert.ok(secrets.includes(expected), expected);
  }
  for (const kept of [
    FAKE_AWS_KEY_ID,
    'filevora',
    'production',
    'tenant-acme-77',
    'x-team=t1',
  ]) {
    assert.ok(!secrets.includes(kept), kept);
  }
  assert.equal(
    scrubSecretValues('a sign-old-77-bbbbbbbb b db/pass-77 c', secrets),
    'a [redacted] b [redacted] c',
  );
});

/** A runtime with an identity and a fake `Files` (no services). */
function fakeRuntime(overrides: Partial<McpRuntime>): McpRuntime {
  return {
    transport: 'stdio',
    config: null,
    options: {},
    env: {},
    identity: {
      principal: { id: 'p-77', tenantId: 't-77' },
      ownerId: 'o-77',
      source: 'stdio-config',
    },
    scopes: ['read', 'write'],
    authorize: () => true,
    stderr: () => undefined,
    ...overrides,
  };
}

const live = (): AbortSignal => new AbortController().signal;

test('callMcpTool: authorize and policy fail closed, slow hooks end on cancel', async () => {
  const served: Array<{ tool: string; principal: unknown }> = [];
  const files = {
    getJob: async (_id: string, ctx: { principal: unknown }) => {
      served.push({ tool: 'get_job', principal: ctx.principal });
      return { id: 'job_1' };
    },
  } as unknown as McpRuntime['files'];
  const call = (runtime: McpRuntime, signal = live()) =>
    callMcpTool('get_job', { jobId: 'job_1' }, { runtime, signal });

  // Deny, throw (its message is never echoed), and non-`true` values.
  for (const authorize of [
    () => false,
    () => {
      throw new Error('hook-internal-77 postgres://u:hook-pw-77@db');
    },
    async () => {
      throw new Error('async-hook-77');
    },
    () => 'true' as never,
    () => 1 as never,
    () => ({}) as never,
    () => undefined as never,
  ]) {
    const result = await call(fakeRuntime({ files, authorize }));
    assert.equal(result.isError, true);
    assert.match(firstText(result), /^FORBIDDEN: /);
    assert.ok(!JSON.stringify(result).includes('-77'), JSON.stringify(result));
  }
  assert.equal(served.length, 0);

  // The hook gets a frozen copy: it cannot change the identity of the call.
  const mutating = await call(
    fakeRuntime({
      files,
      authorize: (input) => {
        try {
          (input.principal as { tenantId: string }).tenantId = 't-other';
        } catch {
          // Frozen.
        }
        return true;
      },
    }),
  );
  assert.notEqual(mutating.isError, true, firstText(mutating));
  assert.deepEqual(served.pop()?.principal, { id: 'p-77', tenantId: 't-77' });

  // A hook that never settles: the client cancel ends the call.
  const controller = new AbortController();
  const pending = call(
    fakeRuntime({ files, authorize: () => new Promise<boolean>(() => {}) }),
    controller.signal,
  );
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  const cancelled = await pending;
  assert.ok(Date.now() - started < 2000);
  assert.match(firstText(cancelled), /^CANCELLED: /);
  assert.equal(served.length, 0);

  // policy: a plain throw is FORBIDDEN (not echoed); a FileSdkError is kept.
  const policyThrows = await call(
    fakeRuntime({
      files,
      policy: () => {
        throw new Error('policy-internal-77');
      },
    }),
  );
  assert.match(firstText(policyThrows), /^FORBIDDEN: /);
  assert.ok(!firstText(policyThrows).includes('policy-internal-77'));
  const policyQuota = await call(
    fakeRuntime({
      files,
      policy: () => {
        throw fail('QUOTA_EXCEEDED');
      },
    }),
  );
  assert.match(firstText(policyQuota), /^QUOTA_EXCEEDED: /);
  assert.equal(served.length, 0);
});

test('callMcpTool: get_usage asks usage.read.owner only for another owner', async () => {
  const asked: string[] = [];
  const owners: Array<string | undefined> = [];
  const files = {
    getUsage: async (_ctx: unknown, options: { ownerId?: string }) => {
      owners.push(options.ownerId);
      return { ok: true };
    },
  } as unknown as McpRuntime['files'];
  const authorize = (input: { operation: string }) => {
    asked.push(input.operation);
    return input.operation !== 'usage.read.owner';
  };
  const usage = (args: Record<string, unknown>, runtime: McpRuntime) =>
    callMcpTool('get_usage', args, { runtime, signal: live() });
  const withOwner = fakeRuntime({ files, authorize });
  const noOwner = fakeRuntime({
    files,
    authorize,
    identity: {
      principal: { id: 'p-77', tenantId: 't-77' },
      source: 'stdio-config',
    },
  });
  for (const [args, runtime, operations, owner, denied] of [
    [{}, withOwner, ['usage.read'], 'o-77', false],
    [{ ownerId: 'o-77' }, withOwner, ['usage.read'], 'o-77', false],
    [
      { ownerId: 'p-77' },
      withOwner,
      ['usage.read', 'usage.read.owner'],
      undefined,
      true,
    ],
    [
      { ownerId: 'x' },
      withOwner,
      ['usage.read', 'usage.read.owner'],
      undefined,
      true,
    ],
    [{}, noOwner, ['usage.read'], undefined, false],
    [{ ownerId: 'p-77' }, noOwner, ['usage.read'], 'p-77', false],
    [
      { ownerId: 'o-77' },
      noOwner,
      ['usage.read', 'usage.read.owner'],
      undefined,
      true,
    ],
  ] as const) {
    asked.length = 0;
    owners.length = 0;
    const result = await usage({ ...args }, runtime);
    assert.deepEqual(asked, operations, JSON.stringify(args));
    if (denied) {
      assert.match(firstText(result), /^FORBIDDEN: /);
      assert.deepEqual(owners, []);
    } else {
      assert.notEqual(result.isError, true, firstText(result));
      assert.deepEqual(owners, [owner]);
    }
  }
});

test('callMcpTool: results and errors never carry a server secret', async () => {
  const env = {
    FILEVORA_SIGNING_SECRET: 'signing-seed-77-XYZ',
    FILEVORA_DATABASE_URL: 'postgres://filevora:db-seed-77-XYZ@db/app',
    FILEVORA_GEMINI_API_KEY: 'gemini-seed-77-XYZ',
  };
  const files = {
    getJob: async (id: string) => {
      if (id === 'leak-ok') {
        // A (hypothetical) service result that quotes a secret.
        return { id, errorMessage: 'key gemini-seed-77-XYZ' };
      }
      if (id === 'leak-sdk') {
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'driver said postgres://filevora:db-seed-77-XYZ@db/app',
        });
      }
      throw new Error(
        'connect failed: signing-seed-77-XYZ redis://:other-pass-77@cache Bearer abc.def-77',
      );
    },
  } as unknown as McpRuntime['files'];
  const runtime = fakeRuntime({ env, files });
  for (const jobId of ['leak-ok', 'leak-sdk', 'leak-plain']) {
    const result = await callMcpTool(
      'get_job',
      { jobId },
      { runtime, signal: live() },
    );
    const raw = JSON.stringify(result);
    for (const secret of ['seed-77', 'other-pass-77', 'abc.def-77']) {
      assert.ok(!raw.includes(secret), `${jobId}: ${raw}`);
    }
    assert.ok(raw.includes('[redacted]'), raw);
  }
  // A diagnostic tool is scrubbed too, and manifest_lookup never walks into
  // prototypes (`constructor` used to return a function, i.e. no text).
  for (const section of ['constructor', '__proto__', 'features.toString']) {
    const lookup = await callMcpTool(
      'manifest_lookup',
      { section },
      { runtime, signal: live() },
    );
    assert.equal(firstText(lookup), 'null', section);
    assert.deepEqual(lookup.structuredContent, { section, value: null });
  }
});
