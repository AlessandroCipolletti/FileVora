import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResolvedConfig } from '../../config/load.js';
import type { TelemetryDescription } from '../../telemetry/index.js';
import { described, type DoctorCheck } from '../check.js';

/** `NODE_OPTIONS` preloads a module (`--import`, `--require`/`-r`, `--loader`). */
const NODE_OPTIONS_PRELOAD =
  /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader)(?:[=\s]|$)/;

const OTEL_EXPERIMENTAL =
  'Telemetry is experimental (ADR 0037). The doctor checks the process it runs in.';

export async function telemetryChecks(
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck[]> {
  const { describeTelemetry } = await import('../../telemetry/index.js');
  const settings = config?.telemetry;
  const state = describeTelemetry(settings);
  const checks: DoctorCheck[] = [otelApiCheck(settings, state)];
  if (!config || !settings) return checks;
  checks.push(otelProvidersCheck(settings, state));
  checks.push(otelPrivacyCheck(settings));
  checks.push(await otelWorkerSetupCheck(config, state, env));
  return checks;
}

function otelApiCheck(
  settings: ResolvedConfig['telemetry'] | undefined,
  state: TelemetryDescription,
): DoctorCheck {
  if (state.apiInstalled) {
    return described({
      id: 'otel-api',
      status: 'pass',
      required: false,
      message: `@opentelemetry/api ${state.apiVersion ?? '(unknown version)'} installed`,
      code: 'OK',
      explanation:
        settings?.enabled === false
          ? `${OTEL_EXPERIMENTAL} telemetry.enabled is false (FILEVORA_OTEL_ENABLED), so Filevora never loads the API.`
          : `${OTEL_EXPERIMENTAL} Filevora resolves the optional peer @opentelemetry/api and records spans and metrics through the providers the host registers.`,
      fix: 'No change is required.',
    });
  }
  const wanted =
    settings?.enabled !== false &&
    Boolean(
      settings?.tracerProvider ||
      settings?.meterProvider ||
      settings?.setupModule,
    );
  return described({
    id: 'otel-api',
    status: wanted ? 'warn' : 'pass',
    required: false,
    message: wanted
      ? '@opentelemetry/api not installed'
      : '@opentelemetry/api not installed; telemetry is a no-op',
    code: wanted ? 'DOCTOR_OTEL_API' : 'OK',
    explanation: wanted
      ? `${OTEL_EXPERIMENTAL} The telemetry options set providers or a worker setup module, but @opentelemetry/api does not resolve from Filevora, so every span and metric is a no-op.`
      : `${OTEL_EXPERIMENTAL} Without the optional peer @opentelemetry/api every instrumentation call is a no-op.`,
    fix: wanted
      ? 'Install @opentelemetry/api (^1.9.0) next to filevora, for example npm install @opentelemetry/api.'
      : 'No change is required. Install @opentelemetry/api and an OpenTelemetry SDK to export traces and metrics.',
  });
}

function otelProvidersCheck(
  settings: ResolvedConfig['telemetry'],
  state: TelemetryDescription,
): DoctorCheck {
  const both = state.tracerRegistered && state.meterRegistered;
  const message = `tracer: ${state.tracerRegistered ? 'registered' : 'none'}; meter: ${state.meterRegistered ? 'registered' : 'none'}`;
  if (!settings.enabled || !state.apiInstalled) {
    return described({
      id: 'otel-providers',
      status: 'pass',
      required: false,
      message: settings.enabled
        ? `${message} (@opentelemetry/api not installed)`
        : `${message} (telemetry.enabled is false)`,
      code: 'OK',
      explanation: `${OTEL_EXPERIMENTAL} Telemetry is off in this process, so no provider is used.`,
      fix: 'No change is required.',
    });
  }
  return described({
    id: 'otel-providers',
    status: both ? 'pass' : 'warn',
    required: false,
    message,
    code: both ? 'OK' : 'DOCTOR_OTEL_PROVIDERS',
    explanation: `${OTEL_EXPERIMENTAL} Filevora never registers providers: the host registers an OpenTelemetry SDK or passes telemetry.tracerProvider and telemetry.meterProvider. npx filevora doctor runs in a fresh process, which usually has none unless it is started with node --import ./otel-setup.mjs; files.doctor() and GET /health report the host process. A provider whose class name starts with Noop appears to be the API no-op.`,
    fix: both
      ? 'No change is required.'
      : 'Register an OpenTelemetry SDK before createFiles (for example node --import ./otel-setup.mjs), or pass telemetry.tracerProvider and telemetry.meterProvider. Set FILEVORA_OTEL_ENABLED=false to turn telemetry off.',
  });
}

function otelPrivacyCheck(settings: ResolvedConfig['telemetry']): DoctorCheck {
  return described({
    id: 'otel-privacy',
    status: 'pass',
    required: false,
    message: `recordIds=${settings.recordIds}, recordTenant=${settings.recordTenant}, metricTenantAttribute=${settings.metricTenantAttribute}, segmentSpans=${settings.segmentSpans}, propagateWebhooks=${settings.propagateWebhooks}`,
    code: 'OK',
    explanation: `${OTEL_EXPERIMENTAL} recordIds puts file and job ids on spans; recordTenant puts tenant ids on spans; metricTenantAttribute adds the tenant id to metric points (one series per tenant); segmentSpans traces every HLS segment; propagateWebhooks sends traceparent to webhook receivers. Tokens, URLs, object keys, filenames, and secrets are never recorded.`,
    fix: 'No change is required. Set the FILEVORA_OTEL_* variables or the telemetry options to change a flag.',
  });
}

async function otelWorkerSetupCheck(
  config: ResolvedConfig,
  state: TelemetryDescription,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const settings = config.telemetry;
  const mode = config.processing.mode;
  const preload = NODE_OPTIONS_PRELOAD.test(env.NODE_OPTIONS ?? '');
  const active =
    settings.enabled &&
    state.apiInstalled &&
    (state.tracerRegistered || state.meterRegistered);
  const pass = (message: string, explanation: string) =>
    described({
      id: 'otel-worker-setup',
      status: 'pass',
      required: false,
      message,
      code: 'OK',
      explanation: `${OTEL_EXPERIMENTAL} ${explanation}`,
      fix: 'No change is required.',
    });
  if (mode === 'sync') {
    return pass(
      'worker runs in-process',
      'processing.mode is sync: jobs run in this process with its providers.',
    );
  }
  if (!settings.enabled) {
    return pass(
      'telemetry is disabled',
      'telemetry.enabled is false, so the worker needs no telemetry setup.',
    );
  }
  let setupName: string | undefined;
  if (settings.setupModule) {
    const { resolveSetupModule } =
      await import('../../telemetry/setup-loader.js');
    try {
      setupName = basename(
        fileURLToPath(resolveSetupModule(settings.setupModule)),
      );
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : 'the setup module does not resolve';
      return described({
        id: 'otel-worker-setup',
        status: 'warn',
        required: false,
        message: `telemetry.setupModule does not resolve: ${detail}`,
        code: 'DOCTOR_OTEL_SETUP_MODULE',
        explanation: `${OTEL_EXPERIMENTAL} The worker imports telemetry.setupModule (FILEVORA_TELEMETRY_SETUP) before it starts. A path relative to the working directory, an absolute path, or a file: URL is accepted; package names are not. An embedded worker then starts without it and records nothing.`,
        fix: 'Point FILEVORA_TELEMETRY_SETUP (or --telemetry-setup) at an existing setup module, for example ./otel-setup.mjs.',
      });
    }
  }
  if (setupName && preload) {
    return described({
      id: 'otel-worker-setup',
      status: 'warn',
      required: false,
      message: `worker setup module ${setupName} and a NODE_OPTIONS preload are both set`,
      code: 'DOCTOR_OTEL_DOUBLE_SETUP',
      explanation: `${OTEL_EXPERIMENTAL} The worker inherits NODE_OPTIONS and also imports the setup module, so an OpenTelemetry SDK may start twice (duplicate exporters, or a second global registration that the API refuses).`,
      fix: 'Use one mechanism: either FILEVORA_TELEMETRY_SETUP / --telemetry-setup or NODE_OPTIONS=--import, not both.',
    });
  }
  if (setupName) {
    return pass(
      `worker setup module: ${setupName}`,
      'The worker imports the setup module before it starts, so job spans continue the request traces.',
    );
  }
  if (preload) {
    return pass(
      'NODE_OPTIONS preload detected',
      'The worker inherits NODE_OPTIONS; the preload is assumed to register the OpenTelemetry SDK.',
    );
  }
  if (!active) {
    return pass(
      'no worker setup module; telemetry is not active in this process',
      'No provider is registered here, so this process has no traces to continue in the worker. Run the doctor in the process that registers the SDK (files.doctor(), GET /health) to check the worker setup.',
    );
  }
  // `worker` mode with autospawn off runs jobs in separate `filevora worker`
  // processes, like `distributed`.
  const embedded = mode === 'worker' && config.processing.spawn !== 'never';
  return described({
    id: 'otel-worker-setup',
    status: 'warn',
    required: false,
    message: embedded
      ? 'telemetry is active here but the embedded worker has no setup module'
      : 'telemetry is active here but no worker setup module is configured',
    code: 'DOCTOR_OTEL_WORKER_SETUP',
    explanation: embedded
      ? `${OTEL_EXPERIMENTAL} Jobs run in a child process that does not inherit the providers of this process, so job, processing, and storage spans and metrics are lost and traces break at the queue.`
      : `${OTEL_EXPERIMENTAL} Jobs run in filevora worker processes, which need their own OpenTelemetry setup or traces break at the queue. The doctor cannot see the flags of other processes: ignore this warning when every worker already starts with --telemetry-setup or NODE_OPTIONS=--import.`,
    fix: 'Set FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs (or telemetry.setupModule; filevora worker --telemetry-setup ./otel-setup.mjs for standalone workers), or start the workers with NODE_OPTIONS=--import=./otel-setup.mjs.',
  });
}
