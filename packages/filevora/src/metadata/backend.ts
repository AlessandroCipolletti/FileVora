import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { telemetryFor } from '../telemetry/index.js';
import { hostSql } from './host-sql.js';
import { migrate } from './migrate.js';
import { openMysql } from './mysql-sql.js';
import { openPostgres } from './postgres-sql.js';
import { openSqlite, type Sql } from './sqlite.js';
import { markFocusJsonColumn } from './focus-column.js';
import { markVersionMetadataColumn } from './version-columns.js';

/**
 * Open the host database and migrate the Filevora tables (unless
 * `autoMigrate` is off). `forceMigrate` is the explicit `filevora migrate` /
 * `files.migrate()`, which ignores `autoMigrate: false`.
 */
export async function openBackend(
  config: ResolvedConfig,
  opts: { forceMigrate?: boolean } = {},
): Promise<Sql> {
  const migrates =
    opts.forceMigrate === true || config.database.autoMigrate !== false;
  if (!config.database.url && !config.database.filename) {
    throw fail('INVALID_CONFIG', {
      message:
        'FILEVORA_DATABASE_URL is required for a PostgreSQL, MySQL/MariaDB, or SQLite database the host already runs.',
    });
  }
  const sql =
    config.database.driver === 'postgres'
      ? await openPostgres(config.database.url, config.database.schema)
      : config.database.driver === 'mysql'
        ? await openMysql(config.database.url)
        : openSqlite(config.database.filename);
  if (migrates) {
    try {
      // `filevora migrate`, `files.migrate()`, and the startup auto-migration
      // (once per opened backend: `FileService` and the worker keep theirs).
      // The caller's config object keeps one telemetry handle per config (D4).
      await telemetryFor(config).span('filevora.db.migrate', {}, () =>
        migrate(sql, config.database.driver),
      );
    } catch (error) {
      await sql.close();
      throw error;
    }
  }
  const host = hostSql(sql);
  // Without auto-migrate the schema may predate 1.4.0; readers detect it lazily.
  if (migrates) {
    markVersionMetadataColumn(host);
    markFocusJsonColumn(host);
  }
  return host;
}
