import { type Json, isObject } from './json.ts';

/**
 * Builds the smallest sensible value that satisfies a JSON schema.
 * `pick` lets the brain choose a value by property name (e.g. decision: "escalate"); its answer is only
 * used when it fits the schema at that place.
 */
export type Pick = (name: string, schema: Json) => unknown;

const FORMATS: Record<string, string> = {
  email: 'user@example.com',
  'date-time': '2026-01-01T00:00:00Z',
  date: '2026-01-01',
  time: '00:00:00Z',
  duration: 'P1D',
  hostname: 'example.com',
  uri: 'https://example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
  uuid: '123e4567-e89b-42d3-a456-426614174000',
};

export function generate(schema: unknown, pick: Pick = () => undefined): unknown {
  const root = isObject(schema) ? schema : {};
  return build(root, 'value', root, pick, 0);
}

function build(input: Json, name: string, root: Json, pick: Pick, depth: number): unknown {
  const schema = resolve(input, root);
  if ('const' in schema) return schema.const;

  if (Array.isArray(schema.enum)) {
    const wanted = pick(name, schema);
    return schema.enum.includes(wanted) ? wanted : schema.enum[0];
  }

  const branches = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(branches)) {
    const options = branches.filter(isObject).map((b) => resolve(b, root));
    // Past a few levels take null when it is allowed: that is how recursive schemas end.
    const nullable = options.find((o) => o.type === 'null');
    if (nullable && depth > 4) return null;
    return build(options.find((o) => o.type !== 'null') ?? {}, name, root, pick, depth + 1);
  }

  const type = typeOf(schema);
  switch (type) {
    case 'object':
      return buildObject(schema, root, pick, depth);
    case 'array':
      return buildArray(schema, name, root, pick, depth);
    case 'integer':
    case 'number':
      return buildNumber(schema, type, pick(name, schema));
    case 'boolean': {
      const wanted = pick(name, schema);
      return typeof wanted === 'boolean' ? wanted : true;
    }
    case 'null':
      return null;
    default:
      return buildString(schema, name, pick(name, schema));
  }
}

function buildObject(schema: Json, root: Json, pick: Pick, depth: number): Json {
  const properties = isObject(schema.properties) ? schema.properties : {};
  // No `required` list: fill everything, an empty object would be valid but useless.
  const required = Array.isArray(schema.required) ? new Set(schema.required) : new Set(Object.keys(properties));
  const out: Json = {};
  for (const [key, value] of Object.entries(properties)) {
    if (required.has(key)) out[key] = build(isObject(value) ? value : {}, key, root, pick, depth + 1);
  }
  return out;
}

function buildArray(schema: Json, name: string, root: Json, pick: Pick, depth: number): unknown[] {
  const min = typeof schema.minItems === 'number' ? schema.minItems : 0;
  const max = typeof schema.maxItems === 'number' ? schema.maxItems : Number.POSITIVE_INFINITY;
  const count = Math.min(max, Math.max(min, depth > 4 ? 0 : 1));
  const item = isObject(schema.items) ? schema.items : { type: 'string' };
  return Array.from({ length: count }, () => build(item, name, root, pick, depth + 1));
}

function buildNumber(schema: Json, type: string, wanted: unknown): number {
  const num = (key: string): number | undefined => (typeof schema[key] === 'number' ? (schema[key] as number) : undefined);
  const step = num('multipleOf') ?? 1;
  const exclusiveMin = num('exclusiveMinimum');
  const exclusiveMax = num('exclusiveMaximum');
  const min = num('minimum') ?? (exclusiveMin === undefined ? undefined : exclusiveMin + step);
  const max = num('maximum') ?? (exclusiveMax === undefined ? undefined : exclusiveMax - step);
  let value = typeof wanted === 'number' && (type === 'number' || Number.isInteger(wanted)) ? wanted : step;
  if (min !== undefined && value < min) value = min;
  if (max !== undefined && value > max) value = max;
  if (num('multipleOf') !== undefined) value = Math.ceil(value / step) * step;
  return type === 'integer' ? Math.ceil(value) : value;
}

function buildString(schema: Json, name: string, wanted: unknown): string {
  if (typeof schema.format === 'string') return FORMATS[schema.format] ?? 'example';
  let text = typeof wanted === 'string' ? wanted : `example ${name.replace(/[_-]+/g, ' ')}`;
  if (typeof schema.pattern === 'string') text = fromPattern(schema.pattern, text);
  if (typeof schema.minLength === 'number') text = text.padEnd(schema.minLength, 'x');
  if (typeof schema.maxLength === 'number') text = text.slice(0, schema.maxLength);
  return text;
}

/** Handles simple patterns only: literals, \d \w \s . [..] and the quantifiers ? * + {n} {n,m}. */
function fromPattern(pattern: string, wanted: string): string {
  const regex = new RegExp(pattern, 'u');
  if (regex.test(wanted)) return wanted;
  let out = '';
  const parts = pattern.replace(/^\^/, '').replace(/\$$/, '').matchAll(/(\[[^\]]+\]|\\.|[^\\[\]{}*+?])(\{(\d+)(,\d*)?\}|[*+?])?/gu);
  for (const [, atom = '', quantifier, count] of parts) {
    const times = count ? Number(count) : quantifier === '*' || quantifier === '?' ? 0 : 1;
    out += sampleOf(atom).repeat(times);
  }
  return out;
}

function sampleOf(atom: string): string {
  if (atom === '\\d') return '1';
  if (atom === '\\w' || atom === '.') return 'a';
  if (atom === '\\s') return ' ';
  if (atom.startsWith('\\')) return atom.slice(1);
  if (atom.startsWith('[')) return atom[1] === '\\' ? sampleOf(atom.slice(1, 3)) : (atom[1] ?? 'a');
  return atom;
}

function typeOf(schema: Json): string {
  if (Array.isArray(schema.type)) return String(schema.type.find((t) => t !== 'null') ?? 'null');
  if (typeof schema.type === 'string') return schema.type;
  if (schema.properties) return 'object';
  return schema.items ? 'array' : 'string';
}

/** Follows local $ref links and merges allOf parts. */
function resolve(schema: Json, root: Json): Json {
  let current = schema;
  for (let hops = 0; typeof current.$ref === 'string' && hops < 10; hops++) {
    const { $ref, ...rest } = current;
    let target: unknown = root;
    for (const key of String($ref).split('/').slice(1)) target = isObject(target) ? target[key] : undefined;
    current = { ...(isObject(target) ? target : {}), ...rest };
  }
  if (!Array.isArray(current.allOf)) return current;
  const { allOf, ...rest } = current;
  let merged: Json = rest;
  for (const part of (allOf as unknown[]).filter(isObject).map((p) => resolve(p, root))) {
    merged = {
      ...merged,
      ...part,
      properties: { ...(isObject(merged.properties) ? merged.properties : {}), ...(isObject(part.properties) ? part.properties : {}) },
      required: [...(Array.isArray(merged.required) ? merged.required : []), ...(Array.isArray(part.required) ? part.required : [])],
    };
  }
  return merged;
}
