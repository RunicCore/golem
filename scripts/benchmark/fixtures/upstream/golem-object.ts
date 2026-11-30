import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { fromWireFormat, parse, stringify, toWireFormat } from '@exprtlabs/golem/serde';
import { validate } from '@exprtlabs/golem/validation';
import type { Adapter, ComparisonFixture } from './fixture-contract.js';
import type { TPlainCollection, TPlainConstrainedObjectHierarchical, TPlainObjectSimple } from './golem.object.model.js';
import { createGolemObjectFeatureFixtures } from './comparison-features-golem-object.js';
import { assertValidText, consumeValue, createFixtureInputs, invalidIpLength, invalidVariants, missingNullable, nullableVariant, unknownPropertyVariants, type FixtureInput } from './shared.js';

interface ObjectOps<T> {
  readonly parse: (text: string) => T;
  readonly stringify: (value: T) => string;
  readonly fromWireFormat: (wire: unknown) => T;
  readonly toWireFormat: (value: T) => unknown;
  readonly validate: (value: unknown) => boolean;
}

function opsFor(input: FixtureInput): ObjectOps<unknown> {
  switch (input.name) {
    case 'ObjectSimple':
      return {
        parse: (text) => parse<TPlainObjectSimple>(text),
        stringify: (value) => stringify<TPlainObjectSimple>(value as TPlainObjectSimple),
        fromWireFormat: (wire) => fromWireFormat<TPlainObjectSimple>(wire),
        toWireFormat: (value) => toWireFormat<TPlainObjectSimple>(value as TPlainObjectSimple),
        validate: (value) => validate<TPlainObjectSimple>(value),
      };
    case 'ObjectHierarchical-Constrained':
      return {
        parse: (text) => parse<TPlainConstrainedObjectHierarchical>(text),
        stringify: (value) => stringify<TPlainConstrainedObjectHierarchical>(value as TPlainConstrainedObjectHierarchical),
        fromWireFormat: (wire) => fromWireFormat<TPlainConstrainedObjectHierarchical>(wire),
        toWireFormat: (value) => toWireFormat<TPlainConstrainedObjectHierarchical>(value as TPlainConstrainedObjectHierarchical),
        validate: (value) => validate<TPlainConstrainedObjectHierarchical>(value),
      };
    case 'ArrayHierarchical-1000':
      return {
        parse: (text) => parse<TPlainCollection>(text),
        stringify: (value) => stringify<TPlainCollection>(value as TPlainCollection),
        fromWireFormat: (wire) => fromWireFormat<TPlainCollection>(wire),
        toWireFormat: (value) => toWireFormat<TPlainCollection>(value as TPlainCollection),
        validate: (value) => validate<TPlainCollection>(value),
      };
  }
}

const isPlainObject = (value: unknown): boolean => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;

function verify(input: FixtureInput, ops: ObjectOps<unknown>, validation: boolean): void {
  const fromText = ops.parse(input.text);
  assert.ok(isPlainObject(fromText), 'IObject parse returns a plain object');
  assert.deepEqual(fromText, input.payload);
  assertValidText(ops.stringify(fromText), input.text);
  const decoded = ops.fromWireFormat(input.payload);
  assert.deepEqual(decoded, input.payload);
  assert.notEqual(decoded, input.payload, 'decode returns a new object');
  assert.deepEqual(ops.toWireFormat(decoded), input.payload);
  // A build with validation off has no validators: only the valid paths are checked.
  if (!validation) return;
  assert.equal(ops.validate(fromText), true);
  const invalid = [...invalidVariants(input), ...[invalidIpLength(input), missingNullable(input)].filter(value => value !== undefined)];
  for (const value of invalid) {
    assert.throws(() => ops.parse(JSON.stringify(value)), validationError);
    assert.equal(ops.validate(value), false);
  }
  assert.throws(() => ops.parse('{"broken":'), (error: unknown) => error instanceof LibError);
  // Exact, like Typia equals and Zod strict objects: unknown properties are rejected at every depth.
  for (const extra of unknownPropertyVariants(input)) {
    assert.throws(() => ops.parse(JSON.stringify(extra)), validationError, 'IObject parse rejects an unknown property');
    assert.equal(ops.validate(extra), false);
  }
  // The timed stringify validates the model first; an invalid model must not be written.
  assert.throws(() => ops.stringify(invalidVariants(input)[0]), validationError);
  const nullable = nullableVariant(input);
  if (nullable !== undefined) {
    const value = ops.parse(JSON.stringify(nullable)) as { account: unknown; member: { enterprise: unknown } };
    assert.equal(value.account, null);
    assert.equal(value.member.enterprise, null);
  }
}

export async function createGolemObjectFixtures(adapter: Adapter): Promise<readonly ComparisonFixture[]> {
  if (adapter !== 'golem-object' && adapter !== 'golem-object-off') throw new TypeError(`Unsupported Golem IObject adapter: ${adapter}`);
  const validation = adapter === 'golem-object';
  const fixtures: ComparisonFixture[] = [...await createGolemObjectFeatureFixtures(adapter)];
  for (const input of createFixtureInputs()) {
    const ops = opsFor(input);
    // #region calls
    const model = ops.parse(input.text);
    const timed = {
      'text-to-model': () => ops.parse(input.text),
      'model-to-text': () => ops.stringify(model),
      validate: () => {
        if (!ops.validate(model)) throw new Error('IObject validate rejected a valid fixture');
        return true;
      },
    };
    // #endregion calls
    const conversions = {
      'object-to-model': () => ops.fromWireFormat(input.payload),
      'model-to-object': () => ops.toWireFormat(model),
    };
    fixtures.push({
      name: input.name,
      payload: input.payload,
      // A build with validation off has no validators to call, so it has no validate.
      operations: validation ? { ...timed, ...conversions } : { 'text-to-model': timed['text-to-model'], 'model-to-text': timed['model-to-text'], ...conversions },
      consume: consumeValue,
      verify: async () => verify(input, ops, validation),
    });
  }
  return fixtures;
}
