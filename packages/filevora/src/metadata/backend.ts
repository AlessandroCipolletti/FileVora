import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { hostSql } from './host-sql.js';
import { migrate } from './migrate.js';
import { openMysql } from './mysql-sql.js';
import { openPostgres } from './postgres-sql.js';
import { openSqlite, type Sql } from './sqlite.js';
import { markVersionMetadataColumn } from './version-columns.js';

/** Open the host database and migrate the Filevora tables. */
export async function openBackend(config: ResolvedConfig): Promise<Sql> {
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
  if (config.database.autoMigrate !== false) {
    try {
      await migrate(sql, config.database.driver);
    } catch (error) {
      await sql.close();
      throw error;
    }
  }
  const host = hostSql(sql);
  // Without auto-migrate the schema may predate 1.4.0; readers detect it lazily.
  if (config.database.autoMigrate !== false) markVersionMetadataColumn(host);
  return host;
}
