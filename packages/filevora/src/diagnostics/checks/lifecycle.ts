import type { ResolvedConfig } from '../../config/load.js';
import { isFileSdkError } from '../../errors/error.js';
import { openBackend } from '../../metadata/backend.js';
import { assertWebhookUrl } from '../../webhooks/target.js';
import { described, type DoctorCheck } from '../check.js';

/** Backlog size that implies the cleanup loop is not draining expired trash. */
const TRASH_EXPIRED_BACKLOG_WARN = 25;
/** Age past purge_after (ms) that implies the cleanup loop is stalled. */
const TRASH_EXPIRED_STALE_MS = 2 * 86_400_000;

export async function trashChecks(
  config: ResolvedConfig,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  checks.push(
    described({
      id: 'trash',
      status: 'pass',
      required: false,
      message: config.trash.enabled
        ? `Trash is enabled. Retention is ${config.trash.retentionDays} day(s). DELETE soft-trashes.`
        : `Trash APIs are available. FILEVORA_TRASH_ENABLED is false (DELETE stays permanent). Retention days: ${config.trash.retentionDays}.`,
      code: 'OK',
      explanation:
        'trash.enabled only changes whether DELETE soft-trashes when the request omits policy.trashEnabled. Explicit trash, restore, purge, and empty-trash work in that case. policy.trashEnabled false refuses those explicit calls for that request.',
      fix: 'Set FILEVORA_TRASH_ENABLED=true to soft-trash on DELETE, or return trashEnabled from policy() per tenant. Set FILEVORA_TRASH_RETENTION_DAYS for the purge window.',
    }),
  );

  const needsDedicatedWorker =
    config.processing.mode === 'distributed' ||
    config.processing.spawn === 'never';
  if (config.trash.enabled && needsDedicatedWorker) {
    checks.push(
      described({
        id: 'trash-cleanup',
        status: 'warn',
        required: false,
        message:
          'Trash is enabled but this process does not auto-run the cleanup loop that purges expired trash.',
        code: 'DOCTOR_TRASH_CLEANUP',
        explanation:
          'Expired trash is purged by the BullMQ retention scheduler inside `filevora worker`, or by `filevora trash purge-expired` / `filevora cleanup`.',
        fix: 'Run `filevora worker` beside the host, or schedule `filevora trash purge-expired` / `filevora cleanup`.',
      }),
    );
  } else {
    checks.push(
      described({
        id: 'trash-cleanup',
        status: 'pass',
        required: false,
        message: config.trash.enabled
          ? 'Expired trash is purged by the worker cleanup loop (or CLI).'
          : 'Trash cleanup loop is optional while FILEVORA_TRASH_ENABLED is false.',
        code: 'OK',
        explanation:
          'The worker upserts a retention scheduler that purges expired trash even when retention.enabled is false.',
        fix: 'No change is required.',
      }),
    );
  }

  try {
    const sql = await openBackend(config);
    try {
      const now = new Date().toISOString();
      const rows = await sql.all<{
        n: number | string;
        oldest: string | null;
      }>(
        `SELECT COUNT(*) AS n, MIN(purge_after) AS oldest FROM files
         WHERE deleted_at IS NULL AND trashed_at IS NOT NULL
           AND purge_after IS NOT NULL AND purge_after <= ?`,
        [now],
      );
      const row = rows[0];
      const count = Number(row?.n ?? 0);
      const oldest = row?.oldest ?? null;
      const stale =
        oldest !== null &&
        Date.now() - Date.parse(oldest) >= TRASH_EXPIRED_STALE_MS;
      const large = count >= TRASH_EXPIRED_BACKLOG_WARN;
      if (count > 0 && (large || stale)) {
        checks.push(
          described({
            id: 'trash-expired-backlog',
            status: 'warn',
            required: false,
            message: stale
              ? `${count} expired trash file(s) waiting for purge; oldest purge_after is ${oldest}.`
              : `${count} expired trash file(s) waiting for purge.`,
            code: 'DOCTOR_TRASH_EXPIRED_BACKLOG',
            explanation:
              'A large or old expired-trash backlog usually means the worker cleanup loop is not running.',
            fix: 'Start `filevora worker`, or run `filevora trash purge-expired`.',
          }),
        );
      } else {
        checks.push(
          described({
            id: 'trash-expired-backlog',
            status: 'pass',
            required: false,
            message:
              count === 0
                ? 'No expired trash files are waiting for purge.'
                : `${count} expired trash file(s) are waiting for purge (within normal backlog).`,
            code: 'OK',
            explanation:
              'Expired trash is purged by the worker retention scheduler or by CLI.',
            fix: 'No change is required.',
          }),
        );
      }
    } finally {
      await sql.close();
    }
  } catch {
    checks.push(
      described({
        id: 'trash-expired-backlog',
        status: 'warn',
        required: false,
        message: 'Could not count expired trash files.',
        code: 'DOCTOR_TRASH_EXPIRED_BACKLOG',
        explanation:
          'The database was unreachable or the trash columns are missing.',
        fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
      }),
    );
  }

  return checks;
}

/**
 * Config-only. Does not open the database. Passes when the feature is off
 * and when it is on, so the default config stays green.
 */
export function foldersCheck(config: ResolvedConfig): DoctorCheck {
  if (!config.defaults.folders) {
    return described({
      id: 'folders',
      status: 'pass',
      required: false,
      message: 'Folders are off. Folder routes return FOLDERS_DISABLED.',
      code: 'OK',
      explanation:
        'FILEVORA_FOLDERS defaults to false. A parent on create, or a folder route, returns FOLDERS_DISABLED and writes nothing. File ids and GET /files keep working.',
      fix: 'Set FILEVORA_FOLDERS=true when the host wants a folder tree. Run filevora migrate first.',
    });
  }
  return described({
    id: 'folders',
    status: 'pass',
    required: false,
    message:
      'Folders are on. filevora migrate has to have created filevora_folders. Existing files stay at the root until moved.',
    code: 'OK',
    explanation:
      'parent_id null is the root. Turning the flag on does not move existing files.',
    fix: 'Run filevora migrate if filevora_folders is missing. Move a file with PATCH /files/:fileId/parent.',
  });
}

export async function webhookCheck(
  config: ResolvedConfig,
): Promise<DoctorCheck> {
  if (!config.webhooks.url) {
    return described({
      id: 'webhook',
      status: 'pass',
      required: false,
      message: 'No completion webhook is configured.',
      code: 'OK',
      explanation: 'FILEVORA_WEBHOOK_URL is unset. Progress stays on SSE.',
      fix: 'Set FILEVORA_WEBHOOK_URL and FILEVORA_WEBHOOK_SECRET to enable webhooks.',
    });
  }
  if (!config.webhooks.secret) {
    return described({
      id: 'webhook',
      status: 'fail',
      required: false,
      message: 'The webhook URL has no secret.',
      code: 'DOCTOR_WEBHOOK_SECRET',
      explanation: 'Signed delivery needs a secret.',
      fix: 'Set FILEVORA_WEBHOOK_SECRET to a long random string.',
    });
  }
  try {
    await assertWebhookUrl(config.webhooks.url, config);
    return described({
      id: 'webhook',
      status: 'pass',
      required: false,
      message: 'The webhook URL passed the SSRF checks.',
      code: 'OK',
      explanation: 'The target uses the same address rules as URL import.',
      fix: 'No change is required.',
    });
  } catch (error) {
    const message = isFileSdkError(error)
      ? error.message
      : 'The webhook URL was rejected.';
    return described({
      id: 'webhook',
      status: 'fail',
      required: false,
      message,
      code: 'DOCTOR_WEBHOOK_INVALID',
      explanation: message,
      fix: 'Use an https URL. Localhost needs FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=true.',
    });
  }
}
