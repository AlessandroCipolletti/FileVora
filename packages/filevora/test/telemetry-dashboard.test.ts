import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
} from '../dist/telemetry/catalog.js';

/**
 * Step 07b: the Grafana dashboard and the Prometheus alert rules under
 * `docs/observability/` use only catalog metrics and attributes, translated
 * the way the default OTLP -> Prometheus translation does it
 * (`UnderscoreEscapingWithSuffixes`): dots -> underscores, unit `s` ->
 * `_seconds`, `By` -> `_bytes` (unless the name already ends with it),
 * annotation units (`{job}`) add nothing, counters add `_total`, histograms
 * expose `_bucket`, `_sum`, `_count`.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');

const UNIT_SUFFIX: Record<string, string> = { s: 'seconds', By: 'bytes' };

/** Base Prometheus name of a catalog metric (no type suffix). */
function promBase(name: string, unit: string): string {
  const base = name.replace(/\./g, '_');
  const suffix = UNIT_SUFFIX[unit];
  if (!suffix) {
    assert.match(unit, /^\{[a-z]+\}$/, `${name}: unit ${unit} has no mapping`);
    return base;
  }
  return base.endsWith(`_${suffix}`) ? base : `${base}_${suffix}`;
}

interface SeriesSpec {
  metric: (typeof TELEMETRY_METRICS)[number];
  base: string;
}

const SERIES = new Map<string, SeriesSpec>();
const BASES = new Map<string, (typeof TELEMETRY_METRICS)[number]>();
for (const metric of TELEMETRY_METRICS) {
  const base = promBase(metric.name, metric.unit);
  BASES.set(metric.name, metric);
  const names =
    metric.instrument === 'counter'
      ? [`${base}_total`]
      : metric.instrument === 'histogram'
        ? [`${base}_bucket`, `${base}_sum`, `${base}_count`]
        : [base];
  for (const name of names) SERIES.set(name, { metric, base });
}

const label = (key: string) => key.replace(/\./g, '_');
const METRIC_LABELS = new Set(
  TELEMETRY_ATTRIBUTES.filter((spec) => spec.metrics).map((spec) =>
    label(spec.key),
  ),
);
/** Allowed values of enumerated metric attributes, by Prometheus label. */
const LABEL_VALUES = new Map<string, Set<string>>(
  TELEMETRY_ATTRIBUTES.filter(
    (spec) => spec.metrics && 'values' in spec && spec.values,
  ).map((spec) => [
    label(spec.key),
    new Set((spec as { values: readonly string[] }).values),
  ]),
);
const TENANT_LABEL = 'filevora_tenant_id';
/** Labels added by Prometheus itself, not by Filevora. */
const SYSTEM_LABELS = new Set(['le', 'job', 'instance', '__name__']);

/** Metric series referenced by an expression, checked against the catalog. */
function checkExpr(expr: string, where: string): SeriesSpec[] {
  for (const forbidden of ['file_id', 'job_id', 'owner', 'user_id']) {
    assert.ok(!expr.includes(forbidden), `${where}: uses ${forbidden}`);
  }
  const referenced: SeriesSpec[] = [];
  for (const token of expr.match(/\bfilevora_[a-z0-9_]+/g) ?? []) {
    const series = SERIES.get(token);
    if (series) {
      referenced.push(series);
      continue;
    }
    assert.ok(
      METRIC_LABELS.has(token),
      `${where}: ${token} is neither a catalog metric series nor a metric attribute`,
    );
  }
  assert.ok(referenced.length > 0, `${where}: no Filevora metric`);
  const allowed = new Set<string>([...SYSTEM_LABELS, TENANT_LABEL]);
  for (const { metric } of referenced) {
    for (const key of metric.attributes) allowed.add(label(key));
  }
  const used = [
    ...[...expr.matchAll(/\b(?:by|without)\s*\(([^)]*)\)/g)].flatMap((m) =>
      (m[1] ?? '').split(','),
    ),
    ...[...expr.matchAll(/\{([^}]*)\}/g)].flatMap((m) =>
      [...(m[1] ?? '').matchAll(/([a-z_][a-z0-9_]*)\s*(?:=~|!~|!=|=)/g)].map(
        (l) => l[1] ?? '',
      ),
    ),
  ]
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of used) {
    assert.ok(
      allowed.has(name),
      `${where}: label ${name} is not an attribute of ${referenced.map((s) => s.metric.name).join(', ')}`,
    );
  }
  // Matcher values of enumerated attributes (`filevora_outcome="failed"`,
  // `=~"failed|lost"`) must be values the catalog allows.
  for (const m of expr.matchAll(
    /\b([a-z_][a-z0-9_]*)\s*(=~|!~|!=|=)\s*"([^"]*)"/g,
  )) {
    const values = LABEL_VALUES.get(m[1] ?? '');
    if (!values) continue;
    for (const value of (m[3] ?? '').split('|')) {
      assert.ok(
        values.has(value),
        `${where}: ${m[1]}${m[2]}"${value}" is not a catalog value (${[...values].join(', ')})`,
      );
    }
  }
  if (referenced.some((s) => s.metric.name === 'filevora.queue.depth')) {
    assert.match(expr, /\bmax\b/, `${where}: queue depth must use max`);
    assert.doesNotMatch(expr, /\bsum\b/, `${where}: queue depth summed`);
  }
  return referenced;
}

interface DataSourceRef {
  type?: string;
  uid?: string;
}

interface Panel {
  id?: number;
  type: string;
  title: string;
  datasource?: DataSourceRef;
  collapsed?: boolean;
  panels?: Panel[];
  targets?: { expr: string; refId?: string; datasource?: DataSourceRef }[];
}

const dashboard = JSON.parse(
  read('docs/observability/grafana-dashboard.json'),
) as {
  uid: string;
  id?: unknown;
  schemaVersion: number;
  templating: {
    list: {
      name: string;
      type: string;
      query?: unknown;
      datasource?: DataSourceRef;
    }[];
  };
  panels: Panel[];
};

/** Every query goes through the `datasource` variable, never a fixed uid. */
const VIA_VARIABLE = { type: 'prometheus', uid: '${datasource}' };

test('grafana dashboard: valid model, catalog names only, every metric shown', () => {
  assert.ok(dashboard.schemaVersion >= 39);
  assert.match(dashboard.uid, /^[a-z0-9-]{1,40}$/, 'stable importable uid');
  assert.ok(dashboard.id === undefined || dashboard.id === null, 'no id');
  const variables = new Map(
    dashboard.templating.list.map((v) => [v.name, v] as const),
  );
  assert.equal(variables.get('datasource')?.type, 'datasource');
  assert.equal(variables.get('datasource')?.query, 'prometheus');
  assert.ok(variables.has('job') && variables.has('instance'));
  for (const variable of dashboard.templating.list) {
    if (variable.type === 'query') {
      assert.deepEqual(variable.datasource, VIA_VARIABLE, variable.name);
    }
  }
  const ids = new Set<number>();

  const shown = new Set<string>();
  let processingExprs = 0;
  let tenantExprs = 0;
  const visit = (panel: Panel, tenantRow: boolean) => {
    assert.ok(
      typeof panel.id === 'number' && !ids.has(panel.id),
      `${panel.title}: unique id`,
    );
    ids.add(panel.id);
    if (panel.type === 'row') {
      const isTenant =
        panel.title === 'Tenant (requires metricTenantAttribute)';
      if (isTenant) assert.equal(panel.collapsed, true, 'tenant row collapsed');
      for (const child of panel.panels ?? []) visit(child, isTenant);
      return;
    }
    assert.ok(panel.targets?.length, `${panel.title}: no targets`);
    assert.deepEqual(
      panel.datasource,
      VIA_VARIABLE,
      `${panel.title}: datasource`,
    );
    const refIds = new Set<string>();
    for (const target of panel.targets ?? []) {
      const where = `panel "${panel.title}"`;
      assert.deepEqual(target.datasource, VIA_VARIABLE, `${where}: datasource`);
      assert.ok(target.refId && !refIds.has(target.refId), `${where}: refId`);
      refIds.add(target.refId);
      for (const series of checkExpr(target.expr, where)) {
        shown.add(series.metric.name);
        if (series.metric.name === 'filevora.processing.step.duration') {
          processingExprs += 1;
          assert.match(
            target.expr,
            /filevora_processing_step!="s3"/,
            `${where}: processing panels exclude step s3`,
          );
        }
      }
      // Template variables on every query.
      assert.match(target.expr, /job=~"\$job"/, `${where}: no $job filter`);
      if (target.expr.includes(TENANT_LABEL)) {
        tenantExprs += 1;
        assert.ok(
          tenantRow,
          `${where}: tenant panels belong in the tenant row`,
        );
      }
    }
  };
  for (const panel of dashboard.panels) visit(panel, false);
  assert.ok(processingExprs > 0);
  assert.ok(tenantExprs > 0);
  assert.deepEqual(
    TELEMETRY_METRICS.map((m) => m.name).filter((name) => !shown.has(name)),
    [],
    'every catalog metric has a panel',
  );
});

test('alert rules: catalog names only, summary and runbook for each, runbook anchors exist', () => {
  const yaml = read('docs/observability/alerts.yaml');
  assert.doesNotMatch(yaml, /\t/, 'no tabs in YAML');
  assert.doesNotMatch(yaml, /expr:\s*[|>]/, 'expressions are single-line');
  const alerts = [...yaml.matchAll(/^\s*- alert: (\w+)$/gm)].map((m) => m[1]);
  const exprs = [...yaml.matchAll(/^\s*expr: (.+)$/gm)].map((m) => m[1] ?? '');
  const summaries = yaml.match(/^\s*summary: \S/gm) ?? [];
  const runbooks = [...yaml.matchAll(/^\s*runbook_url: (\S+)$/gm)].map(
    (m) => m[1] ?? '',
  );
  assert.equal(alerts.length, 7);
  assert.equal(exprs.length, alerts.length);
  assert.equal(summaries.length, alerts.length);
  assert.equal(runbooks.length, alerts.length);

  const guide = read('docs/observability.md');
  const anchors = new Set(
    [...guide.matchAll(/^#{2,4} (.+)$/gm)].map((m) =>
      (m[1] ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9 _-]/g, '')
        .replace(/ /g, '-'),
    ),
  );
  const covered = new Set<string>();
  alerts.forEach((name, index) => {
    const where = `alert ${name}`;
    const expr = exprs[index] ?? '';
    if (/\)\s*\/\s*(sum|scalar)\b/.test(expr)) {
      assert.match(
        expr,
        / and sum\b.*\bincrease\(.*>= \d+$/,
        `${where}: ratio alerts need a minimum-volume guard`,
      );
    }
    for (const series of checkExpr(exprs[index] ?? '', where)) {
      covered.add(series.metric.name);
    }
    const runbook = runbooks[index] ?? '';
    const [file, anchor] = runbook.split('#');
    assert.ok(
      file?.endsWith('/docs/observability.md') ||
        file?.endsWith('/docs/agents/troubleshooting.md'),
      `${where}: runbook points into the docs`,
    );
    assert.equal(anchor, name?.toLowerCase(), `${where}: runbook anchor`);
    assert.ok(anchors.has(anchor ?? ''), `${where}: no heading #${anchor}`);
  });
  for (const name of [
    'filevora.job.count',
    'filevora.queue.depth',
    'filevora.job.wait',
    'filevora.storage.operation.duration',
    'filevora.webhook.delivery.count',
    'filevora.quota.rejections',
    'filevora.delivery.count',
  ]) {
    assert.ok(covered.has(name), `an alert uses ${name}`);
  }
});

test('name translation helper matches the documented examples', () => {
  const expected: Record<string, string> = {
    'filevora.upload.count': 'filevora_upload_count_total',
    'filevora.upload.size': 'filevora_upload_size_bytes_bucket',
    'filevora.job.duration': 'filevora_job_duration_seconds_bucket',
    'filevora.queue.depth': 'filevora_queue_depth',
    'filevora.delivery.bytes': 'filevora_delivery_bytes_total',
    'filevora.job.attempts': 'filevora_job_attempts_bucket',
  };
  for (const [name, series] of Object.entries(expected)) {
    assert.equal(SERIES.get(series)?.metric.name, name);
  }
  const guide = read('docs/observability.md');
  for (const series of Object.values(expected)) {
    assert.ok(guide.includes(`\`${series}\``), `guide shows ${series}`);
  }
  assert.equal(BASES.size, TELEMETRY_METRICS.length);
});
