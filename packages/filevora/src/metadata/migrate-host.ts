import type { ResolvedConfig } from '../config/load.js';
import { openBackend } from './backend.js';

/**
 * Apply the Filevora tables on the host database. Always migrates: an explicit
 * `filevora migrate` / `files.migrate()` ignores `FILEVORA_AUTO_MIGRATE=false`,
 * which only turns off the implicit migration at startup. The config object is
 * passed through unchanged, so its telemetry handle is reused.
 */
export async function migrateHost(config: ResolvedConfig): Promise<void> {
  const sql = await openBackend(config, { forceMigrate: true });
  await sql.close();
}
