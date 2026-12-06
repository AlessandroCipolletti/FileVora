import type { ResolvedConfig } from '../config/load.js';
import { openBackend } from './backend.js';

/** Apply the Filevora tables on the host database. */
export async function migrateHost(config: ResolvedConfig): Promise<void> {
  const sql = await openBackend(config);
  await sql.close();
}
