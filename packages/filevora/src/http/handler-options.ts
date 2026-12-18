import type { Files } from '../server/index.js';
import type {
  AuthorizeMany,
  FileOperation,
  FileRecord,
  Principal,
  UploadPolicy,
} from '../types/index.js';

export interface FilesHandlerOptions {
  files: Files;
  /** Required. Return null when the request has no application session. */
  authenticate: (request: Request) => Promise<Principal | null>;
  /** Required. Called for every operation except a signed content token fetch. */
  authorize: (input: {
    principal: Principal;
    operation: FileOperation;
    file?: FileRecord | null;
    request: Request;
  }) => Promise<boolean>;
  /**
   * Optional batch authorization for bulk and archive selection (1.8.0). When
   * set, the bulk engine calls this for per-file decisions instead of many
   * per-item `authorize` calls.
   */
  authorizeMany?: AuthorizeMany;
  /** Required. Server-owned limits. Browser fields named ownerId or tenantId are ignored. */
  policy: (input: {
    principal: Principal;
    request: Request;
  }) => Promise<UploadPolicy>;
  /** Path prefix stripped before routing, for example `/api/files`. */
  basePath?: string;
  /**
   * When set, GET of this path returns doctor JSON without authentication.
   * `true` uses `/health`.
   */
  health?: boolean | { path?: string };
  /**
   * Opt-in gate for `POST /retention/cleanup`. Defaults to `false`, which returns
   * 403 FORBIDDEN even when `authorize` would allow `retention.run`.
   *
   * `POST /trash/empty` has no equivalent handler flag — gate it in `authorize`
   * with `operation === 'trash.empty'` (typically admins only). Optional body
   * `ownerId` narrows the purge; `dryRun` counts without deleting.
   */
  allowRetentionCleanup?: boolean;
}
