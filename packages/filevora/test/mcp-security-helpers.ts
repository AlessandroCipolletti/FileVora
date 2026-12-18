/**
 * 1.6.0 step 02b (prompt test 5): no tool takes identity or config from the
 * model, and no tool result or stderr line carries a secret of the server's
 * own environment. Written as attacks by a model that controls every tool
 * argument. Only the cross-tenant test needs services (`REDIS_URL`); the
 * seeded endpoints of the other spawned servers refuse connections.
 */

const T = { timeout: 60_000 };

export { T };
