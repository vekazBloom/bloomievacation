/**
 * Validates tool arguments against the small JSON Schema subset our tool definitions use:
 * an object with typed properties (string / number / boolean / array of strings), optional
 * `enum` and `pattern`, `required`, and `additionalProperties: false`.
 *
 * The bot executor coerces with String()/Number(), so a missing argument would silently become
 * "undefined" or NaN. Checking here gives the model a clear error to correct instead.
 */

type PropertySchema = {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  enum?: readonly unknown[];
  pattern?: string;
  items?: { type?: string };
  description?: string;
};

export type ObjectSchema = {
  type?: 'object';
  properties?: Record<string, PropertySchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
};

export type ValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; errors: string[] };

function typeOf(value: unknown) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function checkProperty(name: string, value: unknown, schema: PropertySchema, errors: string[]) {
  const actual = typeOf(value);
  switch (schema.type) {
    case 'string':
      if (actual !== 'string') errors.push(`"${name}" must be a string.`);
      else if (schema.pattern && !new RegExp(schema.pattern).test(value as string)) {
        errors.push(`"${name}" has the wrong format (expected ${schema.pattern}).`);
      }
      break;
    case 'number':
      if (actual !== 'number' || !Number.isFinite(value as number)) errors.push(`"${name}" must be a number.`);
      break;
    case 'integer':
      if (actual !== 'number' || !Number.isInteger(value)) errors.push(`"${name}" must be an integer.`);
      break;
    case 'boolean':
      if (actual !== 'boolean') errors.push(`"${name}" must be true or false.`);
      break;
    case 'array':
      if (actual !== 'array') errors.push(`"${name}" must be an array.`);
      else if (schema.items?.type) {
        const bad = (value as unknown[]).some((item) => typeOf(item) !== schema.items!.type);
        if (bad) errors.push(`Every item in "${name}" must be a ${schema.items.type}.`);
      }
      break;
    default:
      break;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`"${name}" must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}.`);
  }
}

export function validateToolArgs(schema: ObjectSchema, raw: unknown): ValidationResult {
  if (raw === undefined || raw === null) raw = {};
  if (typeOf(raw) !== 'object') {
    return { ok: false, errors: ['Arguments must be a JSON object.'] };
  }

  const args = raw as Record<string, unknown>;
  const properties = schema.properties ?? {};
  const errors: string[] = [];

  for (const name of schema.required ?? []) {
    if (args[name] === undefined || args[name] === null || args[name] === '') {
      errors.push(`"${name}" is required.`);
    }
  }

  for (const [name, value] of Object.entries(args)) {
    const propSchema = properties[name];
    if (!propSchema) {
      if (schema.additionalProperties === false) errors.push(`Unknown argument "${name}".`);
      continue;
    }
    if (value === undefined || value === null) continue;
    checkProperty(name, value, propSchema, errors);
  }

  return errors.length ? { ok: false, errors } : { ok: true, args };
}
