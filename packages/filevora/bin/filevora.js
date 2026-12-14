#!/usr/bin/env node
import process from 'node:process';
import { setTimeout } from 'node:timers';
import './sqlite-quiet.js';

const args = process.argv.slice(2);
const worker = args[0] === 'worker';

// `filevora worker --telemetry-setup <module>` / FILEVORA_TELEMETRY_SETUP: the
// host's OpenTelemetry setup must run before the CLI imports anything else.
// Other commands never load the setup loader.
if (worker) {
  try {
    const { preloadTelemetrySetup } =
      await import('../dist/telemetry/setup-loader.js');
    await preloadTelemetrySetup(args, process.env);
  } catch (error) {
    process.stderr.write(
      `filevora: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

const { runCli } = await import('../dist/cli/main.js');
process.exitCode = await runCli(args);
// The worker command has stopped, closed its queue connections and flushed
// telemetry by now, so the process normally exits on its own. Backstop for a
// handle a dependency leaves open: never keep a finished worker alive. The
// same holds for `mcp` once its client has gone (stdin closed, SIGINT or
// SIGTERM): a tool call still running then has no one to answer.
if (worker || args[0] === 'mcp') setTimeout(() => process.exit(), 5000).unref();
