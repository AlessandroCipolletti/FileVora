import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Where a write came from, for the event log (ADR 0038, D13). The MCP
 * dispatcher runs every data tool inside `runWithEventOrigin('mcp', ...)`;
 * `insertEventRow` adds `payload.via = 'mcp'` to rows written in that scope.
 * Webhook bodies are built before the row and never carry it. In-process
 * work the call starts keeps the origin, also after the call returned (a URL
 * import without `wait`); work handed to the queue (the worker process) runs
 * in another scope and carries no `via`. The stdio `Files` is opened before
 * the scope and the embedded worker is a child process, so no long-lived
 * loop inherits it. Server-only (never imported by `src/client`).
 */

export type EventOrigin = 'mcp';

const storage = new AsyncLocalStorage<EventOrigin>();

/** Runs `fn` with `origin` as the event origin; errors propagate unchanged. */
export function runWithEventOrigin<T>(
  origin: EventOrigin,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run(origin, fn);
}

/** The event origin of the current async scope, if any. */
export function currentEventOrigin(): EventOrigin | undefined {
  return storage.getStore();
}
