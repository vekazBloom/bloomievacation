import assert from 'node:assert/strict';
import test from 'node:test';
import { validateToolArgs, type ObjectSchema } from '../src/lib/mcp/validate-args';

const schema: ObjectSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    type: { type: 'string', enum: ['annual', 'sick', 'religious'] },
    startDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    limit: { type: 'number' },
    includePending: { type: 'boolean' },
    holidayIds: { type: 'array', items: { type: 'string' } },
  },
  required: ['projectId', 'type'],
  additionalProperties: false,
};

test('accepts valid arguments', () => {
  const result = validateToolArgs(schema, {
    projectId: 'p1',
    type: 'annual',
    startDate: '2027-01-04',
    limit: 5,
    includePending: true,
    holidayIds: ['a', 'b'],
  });
  assert.equal(result.ok, true);
});

test('reports missing required arguments instead of coercing them to "undefined"', () => {
  const result = validateToolArgs(schema, { type: 'annual' });
  assert.deepEqual(result, { ok: false, errors: ['"projectId" is required.'] });
});

test('treats missing arguments object as empty', () => {
  const result = validateToolArgs({ type: 'object', properties: {} }, undefined);
  assert.equal(result.ok, true);
});

test('rejects wrong types, enum values, formats and unknown keys', () => {
  const result = validateToolArgs(schema, {
    projectId: 42,
    type: 'vacation',
    startDate: '04.01.2027',
    limit: 'five',
    includePending: 'yes',
    holidayIds: ['a', 1],
    extra: true,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors.length, 7);
  assert.ok(result.errors.some((e) => e.includes('"type" must be one of')));
  assert.ok(result.errors.some((e) => e.includes('"startDate" has the wrong format')));
  assert.ok(result.errors.some((e) => e.includes('Unknown argument "extra"')));
});

test('rejects non-object arguments', () => {
  assert.equal(validateToolArgs(schema, ['p1']).ok, false);
  assert.equal(validateToolArgs(schema, 'p1').ok, false);
});
