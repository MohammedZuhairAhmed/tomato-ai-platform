/**
 * Claude's structured outputs accept a subset of JSON Schema and answer 400 to the rest. The parts it
 * refuses are removed here; the caller's full schema is still enforced afterwards by our own
 * validation step, so nothing is silently relaxed.
 */
type Schema = Record<string, unknown>;

const KEPT = new Set(['type', 'enum', 'const', 'anyOf', 'allOf', '$ref', '$defs', 'definitions', 'properties', 'required', 'items', 'title', 'description', 'format', 'default']);
const FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);

/** Null when the schema cannot be expressed at all (recursive, or `not`). */
export function toClaudeSchema(schema: Schema): Schema | null {
  if (schema.type !== 'object') return null;
  try {
    return convert(schema);
  } catch {
    return null;
  }
}

function convert(s: Schema, depth = 0): Schema {
  if (depth > 20) throw new Error('too deep');
  if ('$ref' in s || 'not' in s || 'patternProperties' in s) throw new Error('not expressible');
  const out: Schema = {};
  const map = (v: unknown): Schema => convert(v as Schema, depth + 1);
  for (const [key, value] of Object.entries(s)) {
    if (key === 'properties') out.properties = Object.fromEntries(Object.entries(value as Record<string, Schema>).map(([k, v]) => [k, map(v)]));
    else if (key === 'items' && !Array.isArray(value)) out.items = map(value);
    else if (key === 'anyOf' || key === 'oneOf') out.anyOf = (value as Schema[]).map(map);
    else if (key === 'format') {
      if (FORMATS.has(value as string)) out.format = value;
    } else if (KEPT.has(key) && key !== 'allOf' && key !== '$defs' && key !== 'definitions') out[key] = value;
    else if (key === 'allOf') throw new Error('not expressible');
  }
  // `type: ["string", "null"]` is written as a choice of two types.
  if (Array.isArray(out.type)) {
    const { type, ...rest } = out;
    return { anyOf: (type as string[]).map((t) => (t === 'null' ? { type: 'null' } : { ...rest, type: t })) };
  }
  if (out.anyOf) {
    const { anyOf, title, description } = out;
    return { anyOf, ...(title ? { title } : {}), ...(description ? { description } : {}) };
  }
  if (out.type === 'object') {
    out.properties ??= {};
    out.additionalProperties = false;
  }
  return out;
}
