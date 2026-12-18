import { type FlowStack, SECRETS } from './setup.ts';
import type { FlowResult } from './run.ts';

/**
 * Every value that must never appear in exported telemetry: the seeded
 * secrets, every token and URL the flows saw, object keys and their tenant
 * prefix, presigned-URL markers, the bucket, the database and Redis URLs,
 * the temp paths, the peer URLs, and the client IP. Ids are allowed
 * (`recordIds`); the tenant id only with `recordTenant`.
 */
export function forbiddenValues(
  stack: FlowStack,
  result: FlowResult,
): string[] {
  const secrets = Object.entries(SECRETS)
    .filter(([key]) => key !== 'tenantId')
    .map(([, value]) => value);
  const values = [
    ...secrets,
    ...result.tokens,
    // A token's payload or signature alone (`{payload}.{mac}`).
    ...result.tokens.flatMap((token) =>
      token.split('.').filter((part) => part.length >= 16),
    ),
    ...result.urls,
    ...result.objectKeys,
    // The object name without its tenant prefix, with and without the extension.
    ...result.objectKeys.flatMap((key) => {
      const tail = key.split('/').slice(1).join('/');
      return tail ? [tail, tail.replace(/\.[^./]*$/, '')] : [];
    }),
    ...result.keyPrefixes,
    'X-Amz-',
    '/content/',
    'redis://',
    'sqlite://',
    stack.dir,
    stack.emulatorUrl,
    stack.peers.url,
    String(process.env.REDIS_URL ?? 'redis://127.0.0.1'),
  ].filter((value) => value.length > 0);
  return [...new Set(values.flatMap(leakForms))];
}

/**
 * Spellings a leaked value could take: as is, URL-encoded (`%20` and `+`),
 * base64, base64url, and hex. Callers compare case-insensitively, which also
 * covers upper- and lowercased copies.
 */
export function leakForms(value: string): string[] {
  const forms = new Set([value]);
  const encoded = encodeURIComponent(value);
  forms.add(encoded);
  forms.add(encoded.replace(/%20/g, '+'));
  if (value.length >= 6) {
    const bytes = Buffer.from(value);
    forms.add(bytes.toString('base64').replace(/=+$/, ''));
    forms.add(bytes.toString('base64url'));
    forms.add(bytes.toString('hex'));
  }
  return [...forms];
}
