import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compileValidatorModule } from './support/compiled-validators.js';

// The structure check and the predicates-only pass of the validator compiler (`fastPath`): a root whose every path to
// a validation function is conjunctive gets both; a valid structure then costs the structure check and one call of each
// predicate, and the full validator runs only when the structure check fails.

const RULES = `
const calls = (globalThis.passCalls ??= []);
export const isEven = value => { calls.push('isEven'); return value % 2 === 0; };
export const isShort = value => { calls.push('isShort'); return value.length < 4 ? true : 'too long: ' + value; };
`;
const VALIDATIONS = {
  'rules.isEven': { importPath: './rules.mjs', exportName: 'isEven' },
  'rules.isShort': { importPath: './rules.mjs', exportName: 'isShort' },
};

const even = { exprtValidation: { schema: { type: 'integer' }, bindings: ['rules.isEven'] } };
const short = { exprtValidation: { schema: { type: 'string', minLength: 1 }, bindings: ['rules.isShort'] } };
// Predicates in a property, in array items, behind a `$ref` and in an `allOf` branch.
const ORDER = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'integer' },
    code: short,
    sizes: { type: 'array', items: even },
    nested: { $ref: '#/$defs/Nested' },
  },
  allOf: [{ properties: { extra: even } }],
  $defs: { Nested: { type: 'object', properties: { tag: short } } },
};
// A disjoint-type union gets two-pass fast checks; an overlapping union and `contains` keep today's path.
const UNION = { type: 'object', properties: { value: { anyOf: [even, { type: 'string' }] } } };
const OVERLAPPING_UNION = { type: 'object', properties: { value: { anyOf: [short, { type: 'string', minLength: 5 }] } } };
const CONTAINS = { type: 'array', contains: even };

function passCalls(): string[] {
  const calls: unknown = Reflect.get(globalThis, 'passCalls');
  return Array.isArray(calls) ? calls.map(String) : [];
}

/** Empties the list the rules module of the last compile pushes to; a new list would be one that module does not hold. */
function resetCalls(): void {
  const calls: unknown = Reflect.get(globalThis, 'passCalls');
  if (Array.isArray(calls)) calls.length = 0;
}

async function compileOrder() {
  const module = await compileValidatorModule({ roots: { order: ORDER, union: UNION, overlapping: OVERLAPPING_UNION, contains: CONTAINS }, validations: VALIDATIONS, modules: { 'rules.mjs': RULES }, fastPath: true });
  return module;
}

test('the structure check accepts a valid structure and rejects a bad one without calling a predicate', async () => {
  // protects: T-468 structure check calls no predicate
  const module = await compileOrder();
  Reflect.set(globalThis, 'passCalls', []);
  const { structure } = module.passByRoot.order;
  assert.equal(structure({ id: 1, code: 'abcdef', sizes: [1, 3], nested: { tag: 'abcdef' }, extra: 5 }), true);
  assert.equal(structure({ id: 'x' }), false);
  assert.equal(structure({ id: 1, sizes: [2, 'x'] }), false);
  assert.equal(structure({ id: 1, nested: { tag: 7 } }), false);
  assert.deepEqual(passCalls(), []);
});

const VALID_STRUCTURE = [
  { id: 1, code: 'abcdef', sizes: [1, 2, 3, 4], nested: { tag: 'abcdef' }, extra: 5 },
  { id: 1, code: 'ab', sizes: [2, 3, 4, 5], nested: { tag: 'ab' }, extra: 6 },
  { id: 1, sizes: [3, 5, 7] },
  { id: 1, nested: { tag: 'toolong' }, extra: 3 },
  { id: 1 },
];

for (const all of [true, false]) {
  test(`the predicates-only pass reports the issues of the full validator for a valid structure, all-errors ${all}`, async () => {
    // protects: T-468 predicates-only pass same issues as the full validator
    const module = await compileOrder();
    const { predicates } = module.passByRoot.order;
    const results = VALID_STRUCTURE.map(value => {
      Reflect.set(globalThis, 'passCalls', []);
      const issues = predicates(value, all);
      const calls = passCalls();
      Reflect.set(globalThis, 'passCalls', []);
      assert.deepEqual(issues, module.byRoot.order(value, all));
      assert.deepEqual(calls, passCalls());
      return issues.length;
    });
    assert.deepEqual(results, all ? [5, 2, 3, 2, 0] : [1, 1, 1, 1, 0]);
  });
}

test('the predicates-only pass and the full validator skip the predicates with the sanity flag, and the structure check stays exact', async () => {
  // protects: R-71 the wrappers that take the sanity flag skip every validation function and keep the structure
  const module = await compileOrder();
  const { predicates, structure } = module.passByRoot.order;
  const value = { id: 1, code: 'abcdef', sizes: [1, 3] };
  resetCalls();
  assert.deepEqual(predicates(value, true, true), []);
  assert.deepEqual(module.byRoot.order(value, true, true), []);
  assert.deepEqual(passCalls(), []);
  assert.equal(predicates(value, true).length, 3);
  assert.deepEqual(passCalls().sort(), ['isEven', 'isEven', 'isShort']);
  assert.equal(module.byRoot.order({ id: 'x' }, true, true).length, 1);
  // The structure check takes no flag: a string shorter than `minLength` is no valid structure.
  assert.equal(structure({ id: 1, code: '' }), false);
});

// A TypeScript tuple [Validated, string, ...Validated[]]: the rest items start after the plain prefix item.
const TUPLE = { type: 'array', prefixItems: [short, { type: 'string' }], items: short };

for (const all of [true, false]) {
  test(`the predicates-only pass of a tuple with a plain prefix item and validated rest items matches the full validator, all-errors ${all}`, async () => {
    // protects: T-468 rest-item predicates stay after the prefix
    const module = await compileValidatorModule({ roots: { tuple: TUPLE }, validations: VALIDATIONS, modules: { 'rules.mjs': RULES }, fastPath: true });
    const { predicates } = module.passByRoot.tuple;
    const values = [['ab', 'abcdef'], ['ab', 'abcdef', 'xy', 'toolong'], ['abcdef', 'x', 'ab'], ['ab']];
    assert.deepEqual(values.map(value => predicates(value, all)), values.map(value => module.byRoot.tuple(value, all)));
    assert.deepEqual(values.map(value => predicates(value, all).length), [0, 1, 1, 0]);
  });
}

// One predicate under each keyword whose path is not conjunctive: today's path.
const EVEN_UNDER: Readonly<Record<string, unknown>> = {
  not: { not: even },
  conditional: { if: { type: 'integer' }, then: even },
  dependentSchemas: { dependentSchemas: { a: { properties: { b: even } } } },
  propertyNames: { propertyNames: short },
  patternProperties: { patternProperties: { '^x': even } },
  additionalProperties: { additionalProperties: even },
  unevaluatedProperties: { properties: { a: { type: 'string' } }, unevaluatedProperties: even },
};

test('a root with a predicate under not, if, dependentSchemas, propertyNames, a pattern, additionalProperties or unevaluatedProperties gets no passes', async () => {
  // protects: T-468 non-conjunctive roots keep today's path
  const module = await compileValidatorModule({ roots: EVEN_UNDER, validations: VALIDATIONS, modules: { 'rules.mjs': RULES }, fastPath: true });
  assert.deepEqual({ passes: Object.keys(module.passByRoot), validators: module.exportNames.filter(name => name.startsWith('validate_')).length }, { passes: [], validators: 7 });
});

test('a disjoint-type union gets two-pass checks while an overlapping union or contains gets none', async () => {
  // protects: T-468 non-conjunctive roots keep today's path; T-1125 disjoint-type unions get two-pass checks
  const module = await compileOrder();
  assert.deepEqual(Object.keys(module.passByRoot).sort(), ['order', 'union']);
  assert.deepEqual(module.exportNames.filter(name => name.includes('overlapping') || name.includes('contains')), ['validate_contains', 'validate_overlapping']);
  assert.deepEqual(module.fastByRoot, {});
  const { structure, predicates } = module.passByRoot.union;
  resetCalls();
  assert.equal(structure({ value: 'hello' }), true);
  assert.equal(structure({ value: 2 }), true);
  assert.equal(structure({ value: true }), false);
  assert.deepEqual(passCalls(), []);
  assert.deepEqual(predicates({ value: 'hello' }, false), []);
  assert.deepEqual(passCalls(), []);
  assert.deepEqual(predicates({ value: 2 }, false), []);
  assert.deepEqual(passCalls(), ['isEven']);
  assert.deepEqual(predicates({ value: 3 }, false), module.byRoot.union({ value: 3 }, false));
});
