import {
  MCP_REMOVED_ARGUMENT_HINT,
  MCP_REMOVED_ARGUMENTS,
  type McpToolSpec,
} from './catalog.js';

/**
 * Filevora's MCP input validator (ADR 0038, D6). SDK-free and dependency-free:
 * the registry runs it on every call, and the SDK path receives it through
 * `fromJsonSchema(schema, validator)` so both report the same text. It covers
 * the JSON Schema subset the catalog uses (`MCP_SUPPORTED_SCHEMA_KEYWORDS`;
 * `test/mcp-security.test.ts` fails when a catalog schema uses another
 * keyword). Messages name the offending property, never its value.
 */

/** Keywords this validator enforces or ignores safely (`description`). */
export const MCP_SUPPORTED_SCHEMA_KEYWORDS = [
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'maxItems',
  'anyOf',
  'maxProperties',
  'propertyNames',
  'format',
  'description',
] as const;

/**
 * `format` values this validator enforces. `uri`: an absolute URI (a scheme
 * followed by `:` that the WHATWG URL parser accepts). Which schemes are
 * allowed is the tool's business (import_from_url: the service's SSRF rules).
 */
const FORMATS = new Set(['uri']);
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

type Schema = Record<string, unknown>;

const SUPPORTED = new Set<string>(MCP_SUPPORTED_SCHEMA_KEYWORDS);
const TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
]);
/** Schemas already checked by `assertSupportedSchema`. */
const checkedSchemas = new WeakSet<object>();

/**
 * Throws when `schema` uses a keyword (or a `type`, or a non-boolean
 * `additionalProperties`) this validator does not enforce. Called when a tool
 * is registered and before the first validation, so an unsupported constraint
 * can never be advertised to clients but silently skipped.
 */
export function assertSupportedSchema(
  schema: Schema,
  at = 'inputSchema',
): void {
  if (checkedSchemas.has(schema)) return;
  for (const [keyword, value] of Object.entries(schema)) {
    if (!SUPPORTED.has(keyword)) {
      throw new Error(`${at} uses the unsupported keyword ${keyword}.`);
    }
    if (
      keyword === 'type' &&
      !(Array.isArray(value) ? value : [value]).every(
        (item) => typeof item === 'string' && TYPES.has(item),
      )
    ) {
      throw new Error(`${at} has an unsupported type.`);
    }
    if (
      keyword === 'additionalProperties' &&
      typeof value !== 'boolean' &&
      !isSchema(value)
    ) {
      throw new Error(
        `${at}.additionalProperties must be a boolean or a schema.`,
      );
    }
    if (
      keyword === 'format' &&
      !(typeof value === 'string' && FORMATS.has(value))
    ) {
      throw new Error(`${at} uses an unsupported format.`);
    }
    if (keyword === 'propertyNames' && !isSchema(value)) {
      throw new Error(`${at}.propertyNames must be a schema.`);
    }
    if (
      (keyword === 'maxItems' || keyword === 'maxProperties') &&
      !(typeof value === 'number' && Number.isInteger(value) && value >= 0)
    ) {
      throw new Error(`${at}.${keyword} must be a non-negative integer.`);
    }
    if (
      keyword === 'anyOf' &&
      !(
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => typeof item === 'object' && item !== null)
      )
    ) {
      throw new Error(`${at}.anyOf must be a non-empty array of schemas.`);
    }
  }
  const properties = schema.properties as Record<string, Schema> | undefined;
  for (const [name, sub] of Object.entries(properties ?? {})) {
    assertSupportedSchema(sub, `${at}.properties.${name}`);
  }
  if (schema.items && typeof schema.items === 'object') {
    // A tuple (array) fails as keywords `0`, `1`, ... (unsupported).
    assertSupportedSchema(schema.items as Schema, `${at}.items`);
  }
  for (const [index, sub] of ((schema.anyOf ?? []) as Schema[]).entries()) {
    assertSupportedSchema(sub, `${at}.anyOf[${index}]`);
  }
  if (isSchema(schema.additionalProperties)) {
    assertSupportedSchema(
      schema.additionalProperties,
      `${at}.additionalProperties`,
    );
  }
  if (isSchema(schema.propertyNames)) {
    assertSupportedSchema(schema.propertyNames, `${at}.propertyNames`);
  }
  checkedSchemas.add(schema);
}

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * String length in code points, as JSON Schema counts it (not UTF-16 units).
 * Stops counting past `limit`, so a huge string costs at most `limit` steps.
 */
function codePoints(value: string, limit: number): number {
  let count = 0;
  for (let index = 0; index < value.length && count <= limit; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

/** A property name safe to repeat in an error message. */
const ECHOABLE_PROPERTY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const REMOVED = new Set<string>(MCP_REMOVED_ARGUMENTS);

function label(path: string): string {
  return path.length > 0 ? path : 'arguments';
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function check(schema: Schema, value: unknown, path: string): string | null {
  if (Array.isArray(schema.anyOf)) {
    const matches = (schema.anyOf as Schema[]).some(
      (sub) => check(sub, value, path) === null,
    );
    if (!matches) return `${label(path)} does not match any accepted form.`;
  }
  const type = schema.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? (type as string[]) : [type as string];
    if (!types.some((item) => typeMatches(item, value))) {
      return `${label(path)} must be ${types.join(' or ')}.`;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${label(path)} must be one of ${schema.enum.join(', ')}.`;
  }
  if (typeof value === 'string') {
    if (
      typeof schema.minLength === 'number' &&
      codePoints(value, schema.minLength) < schema.minLength
    )
      return `${label(path)} must have at least ${schema.minLength} characters.`;
    if (
      typeof schema.maxLength === 'number' &&
      codePoints(value, schema.maxLength) > schema.maxLength
    )
      return `${label(path)} must have at most ${schema.maxLength} characters.`;
    // The value (a URL may carry credentials) is never echoed.
    if (
      schema.format === 'uri' &&
      !(URI_SCHEME.test(value) && URL.canParse(value))
    )
      return `${label(path)} must be an absolute URI.`;
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum)
      return `${label(path)} must be at least ${schema.minimum}.`;
    if (typeof schema.maximum === 'number' && value > schema.maximum)
      return `${label(path)} must be at most ${schema.maximum}.`;
  }
  if (
    Array.isArray(value) &&
    typeof schema.maxItems === 'number' &&
    value.length > schema.maxItems
  ) {
    return `${label(path)} must have at most ${schema.maxItems} items.`;
  }
  if (
    Array.isArray(value) &&
    schema.items &&
    typeof schema.items === 'object'
  ) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = check(
        schema.items as Schema,
        value[index],
        `${label(path)}[${index}]`,
      );
      if (problem) return problem;
    }
  }
  if (typeMatches('object', value)) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    const keys = Object.keys(record);
    // A map (`additionalProperties` is a schema, e.g. attrs) holds user keys
    // whose names carry no meaning to the server; any other object refuses
    // identity/config names at any depth unless declared, even an open one
    // (e.g. validate_list_query's query).
    const map = isSchema(schema.additionalProperties);
    for (const key of map ? [] : keys) {
      if (REMOVED.has(key) && !Object.hasOwn(properties, key)) {
        const at = path.length > 0 ? `${path}.${key}` : key;
        return `${at} is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`;
      }
    }
    if (
      typeof schema.maxProperties === 'number' &&
      keys.length > schema.maxProperties
    ) {
      return `${label(path)} must have at most ${schema.maxProperties} properties.`;
    }
    if (isSchema(schema.propertyNames)) {
      const names = schema.propertyNames;
      // Property names are model-chosen: never echoed here.
      if (keys.some((key) => check(names, key, '') !== null))
        return `${label(path)} has a property name that is not accepted.`;
    }
    if (map) {
      const values = schema.additionalProperties as Schema;
      for (const key of keys) {
        if (Object.hasOwn(properties, key)) continue;
        const at = ECHOABLE_PROPERTY.test(key)
          ? `${label(path)}.${key}`
          : `${label(path)}.*`;
        const problem = check(values, record[key], at);
        if (problem) return problem;
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (Object.hasOwn(properties, key)) continue;
        if (!ECHOABLE_PROPERTY.test(key))
          return path.length > 0
            ? `${path} has an unknown property that is not accepted.`
            : 'an unknown property is not accepted.';
        return `${path.length > 0 ? `${path}.${key}` : key} is not accepted.`;
      }
    }
    for (const key of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) {
        return `${path.length > 0 ? `${path}.` : ''}${key} is required.`;
      }
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
      const problem = check(
        sub,
        record[key],
        path.length > 0 ? `${path}.${key}` : key,
      );
      if (problem) return problem;
    }
  }
  return null;
}

/**
 * Validates tool arguments against a catalog input schema. Returns `null`
 * when valid, else one message (`tenantId is not accepted. <hint>`, `jobId is
 * required.`, ...). A removed identity/config argument is reported first, so
 * the hint wins over any other problem of the same call.
 */
export function validateMcpArguments(
  schema: McpToolSpec['inputSchema'],
  args: unknown,
): string | null {
  assertSupportedSchema(schema);
  if (typeMatches('object', args)) {
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(args as Record<string, unknown>)) {
      if (REMOVED.has(key) && !Object.hasOwn(properties, key)) {
        return `${key} is not accepted. ${MCP_REMOVED_ARGUMENT_HINT}`;
      }
    }
  }
  return check(schema, args, '');
}

/**
 * The text of a failed validation. Same wording as the SDK's own input
 * validation error, so a call reads the same whichever layer rejects it.
 */
export function invalidArgumentsMessage(tool: string, problem: string): string {
  return `Input validation error: Invalid arguments for tool ${tool}: ${problem}`;
}
