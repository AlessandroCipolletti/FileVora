import { fail } from '../errors/error.js';
import { sqlTransactionStore, type Sql } from './sqlite.js';

type Row = Record<string, unknown>;

/** One Postgres connection. Queries are serialized so a transaction stays on it. */
export async function openPostgres(
  url: string,
  schema = 'filevora',
): Promise<Sql> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw fail('INVALID_CONFIG', {
      message:
        'FILEVORA_DATABASE_SCHEMA must be a letter or underscore followed by letters, numbers, or underscores.',
    });
  }
  const pg = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const ident = `"${schema}"`;
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident}`);
  await client.query(`SET search_path TO ${ident}`);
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
  const query = async (statement: string, params: unknown[] = []) => {
    const result = await client.query(toPostgres(statement), params);
    return result.rows.map((entry) => normalize(entry as Row));
  };
  return {
    dialect: 'postgres',
    async exec(statement) {
      const parts = splitStatements(statement);
      await enqueue(async () => {
        for (const part of parts) await client.query(part);
      });
    },
    async get<T>(statement: string, params: unknown[] = []) {
      const rows = await enqueue(() => query(statement, params));
      return rows[0] as T | undefined;
    },
    async all<T>(statement: string, params: unknown[] = []) {
      return (await enqueue(() => query(statement, params))) as T[];
    },
    async run(statement: string, params: unknown[] = []) {
      await enqueue(() => query(statement, params));
    },
    async transaction<T>(fn: () => Promise<T>) {
      // Nested call from inside this transaction's async context joins it.
      if (sqlTransactionStore.getStore()) return fn();
      const begin = () =>
        sqlTransactionStore.run(true, async () => {
          try {
            await client.query('BEGIN');
            const result = await fn();
            await client.query('COMMIT');
            return result;
          } catch (error) {
            try {
              await client.query('ROLLBACK');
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
      await client.end();
    },
  };
}

function normalize(row: Row): Row {
  const output: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'bigint') output[key] = Number(value);
    else output[key] = value;
  }
  return output;
}

/** Replace `?` placeholders outside string literals. */
export function toPostgres(sql: string): string {
  let index = 0;
  let quote = false;
  let out = '';
  for (let cursor = 0; cursor < sql.length; cursor += 1) {
    const char = sql[cursor];
    if (char === "'") {
      if (quote && sql[cursor + 1] === "'") {
        out += "''";
        cursor += 1;
        continue;
      }
      quote = !quote;
      out += char;
      continue;
    }
    if (char === '?' && !quote) {
      index += 1;
      out += `$${index}`;
      continue;
    }
    out += char;
  }
  return out;
}

function splitStatements(sql: string): string[] {
  const parts: string[] = [];
  let quote = false;
  let start = 0;
  for (let cursor = 0; cursor < sql.length; cursor += 1) {
    const char = sql[cursor];
    if (char === "'") {
      if (quote && sql[cursor + 1] === "'") {
        cursor += 1;
        continue;
      }
      quote = !quote;
    }
    if (char === ';' && !quote) {
      const statement = sql.slice(start, cursor).trim();
      if (statement) parts.push(statement);
      start = cursor + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}
