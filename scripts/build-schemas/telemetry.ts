import { cell, codeList } from './markdown.ts';

interface TelemetryCatalogJson {
  spans: Array<{ name: string; kind: string; description: string }>;
  spanEvents: Array<{
    name: string;
    description: string;
    attributes: string[];
  }>;
  metrics: Array<{
    name: string;
    instrument: string;
    unit: string;
    description: string;
    attributes: string[];
  }>;
  attributes: Array<{
    key: string;
    type: string;
    spans: boolean;
    metrics: boolean;
    gate?: string;
    metricGate?: string;
    values?: string[];
    pattern?: string;
    description: string;
  }>;
}

export function renderTelemetryTables(catalog: TelemetryCatalogJson): string {
  const spans = catalog.spans.map(
    (span) =>
      `| \`${span.name}\` | \`${span.kind}\` | ${cell(span.description)} |`,
  );
  const events = catalog.spanEvents.map(
    (event) =>
      `| \`${event.name}\` | ${codeList(event.attributes)} | ${cell(event.description)} |`,
  );
  const metrics = catalog.metrics.map(
    (metric) =>
      `| \`${metric.name}\` | ${metric.instrument} | \`${metric.unit}\` | ${codeList(metric.attributes)} | ${cell(metric.description)} |`,
  );
  const attributes = catalog.attributes.map((attribute) => {
    const on = [
      ...(attribute.spans ? ['spans'] : []),
      ...(attribute.metrics ? ['metrics'] : []),
    ].join(', ');
    const gates = [attribute.gate, attribute.metricGate]
      .filter((gate): gate is string => Boolean(gate))
      .map((gate) => `\`${gate}\``)
      .join(', ');
    const rule = attribute.values
      ? codeList(attribute.values)
      : attribute.pattern
        ? `\`${cell(attribute.pattern)}\``
        : '—';
    return `| \`${attribute.key}\` | ${attribute.type} | ${on} | ${gates || '—'} | ${rule} | ${cell(attribute.description)} |`;
  });
  return [
    '### Spans',
    '',
    '| Span | Kind | Description |',
    '| --- | --- | --- |',
    ...spans,
    '',
    '### Span events',
    '',
    '| Event | Attributes | Description |',
    '| --- | --- | --- |',
    ...events,
    '',
    '### Metrics',
    '',
    '| Metric | Instrument | Unit | Attributes | Description |',
    '| --- | --- | --- | --- | --- |',
    ...metrics,
    '',
    '### Attributes',
    '',
    '| Attribute | Type | On | Gate | Values or pattern | Description |',
    '| --- | --- | --- | --- | --- | --- |',
    ...attributes,
  ].join('\n');
}
