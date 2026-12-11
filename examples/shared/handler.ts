import type { FilesHandlerOptions } from 'filevora/http';
import type { Files } from 'filevora/server';

/** Path the example mounts Filevora under. */
export const FILEVORA_BASE_PATH = '/api/files';

/**
 * Host wiring shared by the HTTP examples. The host decides who the caller is,
 * whether they may act, and the upload policy. This example trusts the `x-user`
 * and `x-tenant` headers so it can run without a login system. A real host reads
 * its own session and checks permissions in `authorize`.
 *
 * The browser never sets `ownerId` or `tenantId`. The policy below sets the owner
 * from the authenticated principal.
 */
export function exampleHandlerOptions(files: Files): FilesHandlerOptions {
  return {
    files,
    basePath: FILEVORA_BASE_PATH,
    async authenticate(request) {
      const id = request.headers.get('x-user');
      const tenantId = request.headers.get('x-tenant');
      if (!id || !tenantId) return null;
      return { id, tenantId };
    },
    async authorize() {
      return true;
    },
    async policy({ principal }) {
      return {
        ownerId: principal.id,
        allowedMimeTypes: ['image/png', 'image/jpeg'],
      };
    },
  };
}
