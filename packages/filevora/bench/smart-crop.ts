/**
 * Smart-crop benchmark.
 *
 *   node --experimental-strip-types packages/filevora/bench/smart-crop.ts
 *
 * Prints a text table, then the absolute directory that holds metrics.json
 * and index.html (`os.tmpdir()/filevora-smart-crop-<pid>/`).
 *
 * The resolver is installed before the benchmark module loads. Strip-types
 * can import this `.ts` file, but a static import of the smart-crop sources
 * would resolve their `.js` specifiers before the hook runs. See
 * `source-resolver.js`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installSourceResolver } from './source-resolver.js';

installSourceResolver();

const api = await import('./smart-crop-lib.ts');

export const {
  BENCH_DETECTORS,
  defaultFixtureDir,
  formatBenchmarkTable,
  loadLabeledSet,
  parseBenchArgs,
  runSmartCropBenchmark,
  sourceOrientation,
  subjectPixelBox,
} = api;

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (invokedDirectly()) {
  try {
    await api.main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}
