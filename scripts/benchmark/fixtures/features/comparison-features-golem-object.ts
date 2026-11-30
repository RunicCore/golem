import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { fromWireFormat, parse, stringify, toWireFormat } from '@exprtlabs/golem/serde';
import { validate } from '@exprtlabs/golem/validation';
import type { Adapter, ComparisonFixture } from './fixture-contract.js';
import type { TJsonCheckout, TJsonCheckoutPlain, TJsonSerdeMany, TJsonSerdeNone } from './features.iobject.model.js';
import './sdk/index.js';
import { assertFeatureWire, assertSerdeModel, checkoutInput, checkoutPlainInput, checkoutPlainInvalidWires, featureComparison, serdeComparison, serdeInput, serdeInvalidWires } from './payloads.js';

const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;

/** The serde payloads of the golem cost table, as plain objects. A converting field must round-trip exactly; a validating mode rejects a broken field of each kind. */
function serdeFixtures(validation: boolean): readonly ComparisonFixture[] {
  const noneInput = serdeInput('serde-none');
  const noneModel = parse<TJsonSerdeNone>(noneInput.text);
  const noneFixture = serdeComparison('serde-none', noneInput.payload, {
    'object-to-model': () => fromWireFormat<TJsonSerdeNone>(noneInput.payload),
    'model-to-object': () => toWireFormat<TJsonSerdeNone>(noneModel),
    'text-to-model': () => parse<TJsonSerdeNone>(noneInput.text),
    'model-to-text': () => stringify<TJsonSerdeNone>(noneModel),
    ...(validation ? {
      validate: () => {
        if (!validate<TJsonSerdeNone>(noneModel)) throw new Error('IObject validate rejected a valid fixture');
        return true;
      },
    } : {}),
  }, async () => {
    const original = structuredClone(noneInput.payload);
    const fromObject = fromWireFormat<TJsonSerdeNone>(noneInput.payload);
    const fromText = parse<TJsonSerdeNone>(noneInput.text);
    assert.equal(Object.getPrototypeOf(fromObject), Object.prototype);
    assertSerdeModel('serde-none', fromObject);
    assertSerdeModel('serde-none', fromText);
    assertFeatureWire(toWireFormat<TJsonSerdeNone>(fromObject), original);
    assert.equal(stringify<TJsonSerdeNone>(fromObject), noneInput.text, 'JSON output is the same compact wire representation');
    assert.deepEqual(noneInput.payload, original);
    if (!validation) return;
    assert.equal(validate<TJsonSerdeNone>(fromObject), true);
    for (const invalid of serdeInvalidWires('serde-none')) {
      assert.throws(() => fromWireFormat<TJsonSerdeNone>(invalid), validationError);
      assert.throws(() => parse<TJsonSerdeNone>(JSON.stringify(invalid)), validationError);
    }
  });

  const manyInput = serdeInput('serde-many');
  const manyModel = parse<TJsonSerdeMany>(manyInput.text);
  const manyFixture = serdeComparison('serde-many', manyInput.payload, {
    'object-to-model': () => fromWireFormat<TJsonSerdeMany>(manyInput.payload),
    'model-to-object': () => toWireFormat<TJsonSerdeMany>(manyModel),
    'text-to-model': () => parse<TJsonSerdeMany>(manyInput.text),
    'model-to-text': () => stringify<TJsonSerdeMany>(manyModel),
    ...(validation ? {
      validate: () => {
        if (!validate<TJsonSerdeMany>(manyModel)) throw new Error('IObject validate rejected a valid fixture');
        return true;
      },
    } : {}),
  }, async () => {
    const original = structuredClone(manyInput.payload);
    const fromObject = fromWireFormat<TJsonSerdeMany>(manyInput.payload);
    const fromText = parse<TJsonSerdeMany>(manyInput.text);
    assert.equal(Object.getPrototypeOf(fromObject), Object.prototype);
    assertSerdeModel('serde-many', fromObject);
    assertSerdeModel('serde-many', fromText);
    assertFeatureWire(toWireFormat<TJsonSerdeMany>(fromObject), original);
    assert.equal(stringify<TJsonSerdeMany>(fromObject), manyInput.text, 'JSON output is the same compact wire representation');
    assert.deepEqual(manyInput.payload, original);
    if (!validation) return;
    assert.equal(validate<TJsonSerdeMany>(fromObject), true);
    for (const invalid of serdeInvalidWires('serde-many')) {
      assert.throws(() => fromWireFormat<TJsonSerdeMany>(invalid), validationError);
      assert.throws(() => parse<TJsonSerdeMany>(JSON.stringify(invalid)), validationError);
    }
  });

  return [noneFixture, manyFixture];
}

/** The checkout without conversion, as plain objects: the wire value is the model. */
function checkoutPlainFixture(validation: boolean): ComparisonFixture {
  const input = checkoutPlainInput();
  // #region checkout-plain-calls
  const model = parse<TJsonCheckoutPlain>(input.text);
  const timed = {
    'text-to-model': () => parse<TJsonCheckoutPlain>(input.text),
    'model-to-text': () => stringify<TJsonCheckoutPlain>(model),
    validate: () => {
      if (!validate<TJsonCheckoutPlain>(model)) throw new Error('IObject validate rejected a valid fixture');
      return true;
    },
  };
  // #endregion checkout-plain-calls
  const conversions = {
    'object-to-model': () => fromWireFormat<TJsonCheckoutPlain>(input.payload),
    'model-to-object': () => toWireFormat<TJsonCheckoutPlain>(model),
  };
  const operations = validation ? { ...timed, ...conversions } : { 'text-to-model': timed['text-to-model'], 'model-to-text': timed['model-to-text'], ...conversions };
  return featureComparison(input.name, input.payload, operations, async () => {
    const original = structuredClone(input.payload);
    const fromText = parse<TJsonCheckoutPlain>(input.text);
    assert.equal(Object.getPrototypeOf(fromText), Object.prototype);
    assert.deepEqual(fromText, original);
    assert.equal(stringify<TJsonCheckoutPlain>(fromText), input.text, 'adapter output must retain the compact JSON representation');
    assert.deepEqual(fromWireFormat<TJsonCheckoutPlain>(input.payload), original);
    assert.deepEqual(toWireFormat<TJsonCheckoutPlain>(fromText), original);
    assert.deepEqual(input.payload, original);
    if (!validation) return;
    assert.equal(validate<TJsonCheckoutPlain>(fromText), true);
    const invalid = checkoutPlainInvalidWires();
    for (const wire of [...invalid.broken, invalid.unknownProperty]) {
      assert.throws(() => parse<TJsonCheckoutPlain>(JSON.stringify(wire)), validationError);
      assert.equal(validate<TJsonCheckoutPlain>(wire), false);
      assert.throws(() => stringify<TJsonCheckoutPlain>(wire as TJsonCheckoutPlain), validationError);
    }
  });
}

export async function createGolemObjectFeatureFixtures(adapter: Adapter): Promise<readonly ComparisonFixture[]> {
  if (adapter !== 'golem-object' && adapter !== 'golem-object-off') throw new TypeError(`Unsupported Golem IObject adapter: ${adapter}`);
  const validation = adapter === 'golem-object';
  const input = checkoutInput();
  // #region calls
  const model = parse<TJsonCheckout>(input.text);
  const timed = {
    'text-to-model': () => parse<TJsonCheckout>(input.text),
    'model-to-text': () => stringify<TJsonCheckout>(model),
    validate: () => {
      if (!validate<TJsonCheckout>(model)) throw new Error('IObject validate rejected a valid fixture');
      return true;
    },
  };
  // #endregion calls
  const conversions = {
    'object-to-model': () => fromWireFormat<TJsonCheckout>(input.payload),
    'model-to-object': () => toWireFormat<TJsonCheckout>(model),
  };
  // A build with validation off has no validators to call, so it has no validate.
  const operations = validation ? { ...timed, ...conversions } : { 'text-to-model': timed['text-to-model'], 'model-to-text': timed['model-to-text'], ...conversions };
  return [...serdeFixtures(validation), checkoutPlainFixture(validation), featureComparison(input.name, input.payload, operations, async () => {
    const original = structuredClone(input.payload);
    const fromText = parse<TJsonCheckout>(input.text);
    assert.equal(Object.getPrototypeOf(fromText), Object.prototype);
    assert.ok(fromText.when instanceof Date);
    assert.equal(fromText.code, 255);
    assert.ok(fromText.channel.kind === 'hold' && fromText.channel.until instanceof Date);
    assert.equal(stringify<TJsonCheckout>(fromText), input.text, 'adapter output must retain the compact JSON representation');
    assertFeatureWire(toWireFormat<TJsonCheckout>(fromText), original);
    const decoded = fromWireFormat<TJsonCheckout>(input.payload);
    assert.ok(decoded.when instanceof Date);
    assert.equal(decoded.code, 255);
    assertFeatureWire(toWireFormat<TJsonCheckout>(decoded), original);
    // A build with validation off has no validators: only the valid paths are checked.
    if (!validation) {
      assert.deepEqual(input.payload, original);
      return;
    }
    const invalid = { ...structuredClone(original), money: { amount: 12, currency: 'XXX' } };
    assert.throws(() => parse<TJsonCheckout>(JSON.stringify(invalid)), validationError);
    assert.throws(() => parse<TJsonCheckout>(JSON.stringify({ ...structuredClone(original), extra: 1 })), validationError, 'unknown property rejected');
    // The timed validate and stringify check the model; an invalid model fails both.
    const invalidModel = { ...fromText, note: '  ' };
    assert.equal(validate<TJsonCheckout>(invalidModel), false);
    assert.throws(() => stringify<TJsonCheckout>(invalidModel), validationError);
    assert.deepEqual(input.payload, original);
  })];
}
