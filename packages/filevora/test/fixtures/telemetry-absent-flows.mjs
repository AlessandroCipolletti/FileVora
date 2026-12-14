// Child process of `telemetry-absent.test.ts` (prompt test 1). Started with
// `--import block-otel.mjs`, so `@opentelemetry/*` cannot be resolved. Runs
// every flow of the 05b driver with default telemetry settings (enabled) and
// prints `OK <json>` with the step statuses.
import { createRequire } from 'node:module';
import process from 'node:process';
import { loadOtelApi } from '../../dist/telemetry/api.js';
import { runAllFlows, startFlowStack } from '../telemetry-flows.ts';

if (loadOtelApi() !== null) {
  throw new Error('@opentelemetry/api resolved although it is blocked');
}
// The ESM path is blocked as well (the package is installed in this repo).
const esm = await import('@opentelemetry/api').then(
  () => 'loaded',
  (error) => error?.code,
);
if (esm === 'loaded') {
  throw new Error(
    'import("@opentelemetry/api") resolved although it is blocked',
  );
}

const stack = await startFlowStack();
let result;
try {
  result = await runAllFlows(stack, {
    hls: process.env.FILEVORA_TEST_FLOWS_HLS === '1',
  });
} finally {
  await stack.close();
}

const loaded = Object.keys(createRequire(import.meta.url).cache).filter((key) =>
  key.includes('@opentelemetry'),
);
if (loaded.length > 0) {
  throw new Error(`OpenTelemetry modules were loaded: ${loaded.join(', ')}`);
}
if (loadOtelApi() !== null) {
  throw new Error('@opentelemetry/api resolved after the flows');
}
process.stdout.write(`OK ${JSON.stringify({ steps: result.steps })}\n`);
// The cached BullMQ queue connection of the in-process worker stays open.
process.exit(0);
