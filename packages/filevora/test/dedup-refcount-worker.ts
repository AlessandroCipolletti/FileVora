/**
 * One content attach or detach on its own SQLite connection.
 * The detach worker holds `BEGIN IMMEDIATE` after the content row is read
 * and waits for `release`. The attach worker blocks on that write lock.
 * A single thread cannot do this: the waiter blocks the event loop while
 * the holder has yielded inside its transaction.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import { attachContent, detachContent } from '../dist/server/content-ref.js';

const data = workerData as {
  database: string;
  op: 'attach' | 'detach';
  contentId: string;
  /** Pause inside the detach transaction until the parent posts `release`. */
  hold?: boolean;
};

function holdContentLock(sql: Sql): void {
  const read = sql.get.bind(sql);
  let held = false;
  sql.get = async <T>(statement: string, params?: unknown[]) => {
    const row = await read<T>(statement, params);
    if (
      !held &&
      statement.includes('filevora_contents') &&
      statement.includes('WHERE id')
    ) {
      held = true;
      parentPort?.postMessage({ phase: 'locked' });
      await new Promise<void>((resolve) => {
        const onMessage = (message: unknown) => {
          if (message !== 'release') return;
          parentPort?.off('message', onMessage);
          resolve();
        };
        parentPort?.on('message', onMessage);
      });
    }
    return row;
  };
}

const sql = openSqlite(data.database);
try {
  if (data.hold) holdContentLock(sql);
  if (data.op === 'attach') {
    parentPort?.postMessage({ phase: 'starting' });
    await attachContent(sql, data.contentId);
  } else {
    await detachContent(sql, data.contentId);
  }
  parentPort?.postMessage({ ok: true });
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    message: error instanceof Error ? error.message : String(error),
  });
} finally {
  await sql.close();
}
