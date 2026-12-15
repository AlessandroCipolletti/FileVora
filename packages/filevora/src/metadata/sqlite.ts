import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { silenceSqliteWarning } from './sqlite-warning.js';

const require = createRequire(import.meta.url);

export type SqlDialect = 'sqlite' | 'postgres' | 'mysql';

/** Async metadata session. SQLite, Postgres, and MySQL share this shape. */
export interface Sql {
  dialect: SqlDialect;
  exec(sql: string): Promise<void>;
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function normalize(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function row<T extends Record<string, unknown>>(value: unknown): T | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    output[key] = normalize(entry);
  return output as T;
}

/**
 * True only for the async continuation inside an open transaction callback.
 * Concurrent callers on the same connection do not inherit this store, so they
 * wait on the serial chain instead of nesting BEGIN / joining another tx.
 */
export const sqlTransactionStore = new AsyncLocalStorage<true>();

/** Open a SQLite file with WAL and a busy timeout. Creates the parent directory. */
export function openSqlite(filename: string): Sql {
  silenceSqliteWarning();
  const { DatabaseSync } =
    require('node:sqlite') as typeof import('node:sqlite');
  const resolved = path.resolve(filename);
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 30000');
  db.exec('PRAGMA foreign_keys = ON');
  // One DatabaseSync handle: serialize work so overlapping async transactions
  // cannot BEGIN twice (node:sqlite throws "cannot start a transaction within
  // a transaction"). Matches postgres-sql / mysql-sql.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    if (sqlTransactionStore.getStore()) return fn();
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    dialect: 'sqlite',
    async exec(sql) {
      await enqueue(async () => {
        db.exec(sql);
      });
    },
    async get<T>(sql: string, params: unknown[] = []) {
      return enqueue(
        async () =>
          row(db.prepare(sql).get(...(params as never[]))) as T | undefined,
      );
    },
    async all<T>(sql: string, params: unknown[] = []) {
      return enqueue(async () =>
        db
          .prepare(sql)
          .all(...(params as never[]))
          .map((entry) => row(entry))
          .filter(
            (entry): entry is NonNullable<typeof entry> => entry !== undefined,
          ),
      ) as Promise<T[]>;
    },
    async run(sql, params = []) {
      await enqueue(async () => {
        db.prepare(sql).run(...(params as never[]));
      });
    },
    async transaction(fn) {
      // Nested call from inside this transaction's async context joins it.
      if (sqlTransactionStore.getStore()) return fn();
      const begin = () =>
        sqlTransactionStore.run(true, async () => {
          try {
            db.exec('BEGIN IMMEDIATE');
            const result = await fn();
            db.exec('COMMIT');
            return result;
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // The original error is the one the caller needs.
            }
            throw error;
          }
        });
      const run = chain.then(begin, begin);
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async close() {
      await enqueue(async () => {
        db.close();
      });
    },
  };
}
