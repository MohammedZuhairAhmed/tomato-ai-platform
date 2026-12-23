import { type Json, isObject } from './json.ts';

/**
 * Schema rules of Claude's structured outputs (`output_config.format`) and strict tools.
 * Source: platform.claude.com/docs, "Structured outputs schema rules" and "... on Claude 5.5 and earlier".
 */
const SUPPORTED = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'enum', 'const', 'anyOf', 'allOf', '$ref', '$defs', 'definitions',
  'format', 'pattern', 'minLength', 'maxLength', 'default', 'title', 'description', 'examples', '$schema', '$id', '$comment', 'deprecated', 'readOnly', 'writeOnly',
]);
/** Part of JSON Schema, but refused by every Claude model. */
const REFUSED = [
  'oneOf', 'not', 'if', 'then', 'else', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'maxItems', 'uniqueItems', 'contains', 'minContains',
  'maxContains', 'prefixItems', 'additionalItems', 'unevaluatedItems', 'unevaluatedProperties', 'patternProperties', 'propertyNames', 'minProperties', 'maxProperties',
  'dependencies', 'dependentRequired', 'dependentSchemas',
];
const FORMATS = ['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid'];

export interface SchemaCost {
  optional: number;
  unions: number;
}

/**
 * Returns what is wrong, or null. `cost` adds up over all strict schemas of a request.
 * `refuseUnknown`: Sonnet 5.6 refuses words outside JSON Schema (`nullable`, `x-order`), Haiku 5.5 ignores them.
 */
export function claudeSchemaProblem(root: Json, refuseUnknown: boolean, cost: SchemaCost): string | null {
  const visit = (schema: unknown, refs: string[]): string | null => {
    if (!isObject(schema)) return null;
    const type = schema.type;
    const shown = Array.isArray(type) ? type.join('|') : String(type ?? 'unknown');

    for (const key of Object.keys(schema)) {
      if (REFUSED.includes(key)) return `For '${shown}' type, property '${key}' is not supported`;
      if (refuseUnknown && !SUPPORTED.has(key)) return `Schema keyword '${key}' is not supported`;
    }
    const isObjectType = type === 'object' || (Array.isArray(type) && type.includes('object')) || (type === undefined && 'properties' in schema);
    if (isObjectType && schema.additionalProperties !== false) return "For 'object' type, 'additionalProperties' must be explicitly set to false";
    if (typeof schema.minItems === 'number' && schema.minItems > 1) return "For 'array' type, 'minItems' values other than 0 or 1 are not supported";
    if (typeof schema.format === 'string' && !FORMATS.includes(schema.format)) return `String format '${schema.format}' is not supported`;
    if (Array.isArray(schema.enum) && schema.enum.some((v) => typeof v === 'object' && v !== null)) return 'Enum values must be strings, numbers, booleans or null';
    if ('anyOf' in schema && ('type' in schema || 'properties' in schema)) return "'anyOf' cannot be combined with 'type' or 'properties' in the same schema";
    if (typeof schema.pattern === 'string') {
      if (/\(\?[=!<]/.test(schema.pattern)) return `Invalid regex in pattern field: ${schema.pattern}`;
      if (/\\[bB1-9]/.test(schema.pattern)) return `Unsupported regex feature in pattern field: ${schema.pattern}`;
    }

    if (Array.isArray(type) || Array.isArray(schema.anyOf)) cost.unions++;
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    cost.optional += Object.keys(properties).filter((k) => !required.includes(k)).length;

    if (typeof schema.$ref === 'string') {
      if (!schema.$ref.startsWith('#')) return `External $ref '${schema.$ref}' is not supported`;
      if (refs.includes(schema.$ref)) return 'Recursive schemas are not supported';
      let target: unknown = root;
      for (const key of schema.$ref.split('/').slice(1)) target = isObject(target) ? target[key] : undefined;
      if (target === undefined) return `$ref '${schema.$ref}' could not be resolved`;
      if (target !== root) return visit(target, [...refs, schema.$ref]);
    }
    const lists = [schema.anyOf, schema.allOf].flatMap((l) => (Array.isArray(l) ? l : []));
    for (const child of [...Object.values(properties), schema.items, ...lists]) {
      const problem = visit(child, refs);
      if (problem) return problem;
    }
    return null;
  };
  return visit(root, []);
}
