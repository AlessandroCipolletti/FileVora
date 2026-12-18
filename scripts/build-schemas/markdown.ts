export type JsonSchemaJson = Record<string, unknown>;

export function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

export function codeList(items: readonly string[]): string {
  return items.length === 0
    ? '—'
    : items.map((item) => `\`${item}\``).join(', ');
}

export function flag(value: boolean): string {
  return value ? 'yes' : '—';
}

function range(min: unknown, max: unknown, unit = ''): string {
  if (min === undefined && max === undefined) return '';
  if (min === undefined) return ` ≤ ${String(max)}${unit}`;
  if (max === undefined) return ` ≥ ${String(min)}${unit}`;
  return ` ${String(min)}..${String(max)}${unit}`;
}

/** Compact, table-safe type of one JSON Schema property (no `|`). */
function schemaTypeText(schema: JsonSchemaJson): string {
  const ref = schema.$ref;
  if (typeof ref === 'string') return `\`${ref.split('/').pop() ?? ref}\``;
  if ('const' in schema) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum)) {
    return schema.enum
      .map((value) => `\`${value === null ? 'null' : String(value)}\``)
      .join(', ');
  }
  if (Array.isArray(schema.anyOf)) {
    return (schema.anyOf as JsonSchemaJson[]).map(schemaTypeText).join(' or ');
  }
  const type = Array.isArray(schema.type)
    ? (schema.type as string[]).join(' or ')
    : typeof schema.type === 'string'
      ? schema.type
      : 'any';
  if (type === 'string') {
    const format =
      typeof schema.format === 'string' ? ` (${schema.format})` : '';
    return `string${range(schema.minLength, schema.maxLength, ' chars')}${format}`;
  }
  if (type === 'integer' || type === 'number') {
    return `${type}${range(schema.minimum, schema.maximum)}`;
  }
  if (type === 'array') {
    const items =
      schema.items && typeof schema.items === 'object'
        ? schemaTypeText(schema.items as JsonSchemaJson)
        : 'any';
    const max =
      typeof schema.maxItems === 'number' ? ` (≤ ${schema.maxItems})` : '';
    return `array of ${items}${max}`;
  }
  if (type === 'object' && typeof schema.additionalProperties === 'object') {
    const max =
      typeof schema.maxProperties === 'number'
        ? ` (≤ ${schema.maxProperties} keys)`
        : '';
    return `map of ${schemaTypeText(schema.additionalProperties as JsonSchemaJson)}${max}`;
  }
  return type;
}

/** One table of the top-level properties of an object schema. */
export function fieldTable(schema: JsonSchemaJson): string[] {
  const properties = (schema.properties ?? {}) as Record<
    string,
    JsonSchemaJson
  >;
  const required = new Set((schema.required ?? []) as string[]);
  const names = Object.keys(properties);
  if (names.length === 0) return ['No fields.'];
  return [
    '| Field | Type | Required | Description |',
    '| --- | --- | --- | --- |',
    ...names.map((name) => {
      const property = properties[name] ?? {};
      const description =
        typeof property.description === 'string'
          ? cell(property.description)
          : '';
      return `| \`${name}\` | ${schemaTypeText(property)} | ${flag(required.has(name))} | ${description} |`;
    }),
  ];
}
