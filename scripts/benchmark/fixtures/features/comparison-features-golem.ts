import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { rejects, rejectsValidate, type Adapter, type ComparisonFixture, type InvalidOperations } from './fixture-contract.js';
import { Checkout, CheckoutPlain, LineItem, SerdeMany, SerdeNone } from './features.model.js';
import './sdk/index.js';
import { createHttpPathFixtures } from './http-paths.js';
import { createRuntimePathFixtures } from './runtime-paths.js';
import { createUnionDispatchFixtures } from './union-dispatch.js';
import { assertFeatureWire, assertSerdeModel, checkoutInput, checkoutPlainInput, checkoutPlainInvalidWires, featureComparison, serdeComparison, serdeInput, serdeInvalidWires, type SerdeDensity } from './payloads.js';

const VALIDATE_OFF = { validate: false } as const;

function validationFor(adapter: Adapter): boolean {
  if (adapter === 'golem') return false;
  if (adapter === 'golem-validated') return true;
  throw new TypeError(`Unsupported golem adapter: ${adapter}`);
}

function checkConverted(model: object): void {
  assert.ok(model instanceof Checkout);
  assert.ok(model.primary instanceof LineItem);
  assert.equal(model.note, 'ok');
  assert.equal(model.code, 255);
  assert.ok(model.when instanceof Date);
  assert.equal(model.money.amount, 12);
  assert.equal(model.money.currency, 'USD');
  assert.equal(model.flags.rush, 'yes');
  assert.ok(model.channel.kind === 'hold' && model.channel.until instanceof Date);
  assert.ok(model.span[0] instanceof Date && model.span[1] instanceof Date);
  assert.equal(model.hold, null);
  assert.equal(model.bag?.lane, 'A');
  assert.equal(Object.hasOwn(model, 'memo'), false);
}

const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;

interface InvalidModelOps {
  readonly fromWireFormat: (wire: unknown, validate: boolean) => object;
  readonly parse: (text: string) => object;
  readonly validate: (value: unknown) => boolean;
}

/**
 * The factory of the invalid-input calls of a validating build on one broken wire value (the first broken variant of the verify step):
 * decode and parse must throw a validation error, and validate of the same value built without validation must say no.
 * The worker calls the factory only in `invalid` mode, so the process that times valid input never builds a broken value (R5).
 */
function invalidOperationsOf(ops: InvalidModelOps, brokenWire: () => unknown): () => InvalidOperations {
  return () => {
    const wire = brokenWire();
    const text = JSON.stringify(wire);
    const draft = ops.fromWireFormat(wire, false);
    return {
      'object-to-model': rejects(() => ops.fromWireFormat(wire, true), validationError),
      'text-to-model': rejects(() => ops.parse(text), validationError),
      validate: rejectsValidate(() => ops.validate(draft)),
    };
  };
}

/** The checkout without conversion, as a class model: dates stay strings, and the class instance holds the wire values. */
function checkoutPlainFixture(validation: boolean): ComparisonFixture {
  const input = checkoutPlainInput();
  // #region checkout-plain-calls
  const options = validation ? undefined : VALIDATE_OFF;
  const model = CheckoutPlain.fromWireFormat(input.payload, options);
  const timed = {
    'object-to-model': () => CheckoutPlain.fromWireFormat(input.payload, options),
    'model-to-object': () => CheckoutPlain.toWireFormat(model, options),
    'text-to-model': () => CheckoutPlain.parse(input.text, options),
    'model-to-text': () => CheckoutPlain.stringify(model, options),
    ...(validation ? {
      validate: () => {
        if (!CheckoutPlain.validate(model)) throw new Error('Class validate rejected a valid fixture');
        return true;
      },
    } : {}),
  };
  // #endregion checkout-plain-calls
  const fixture = featureComparison(input.name, input.payload, timed, async () => {
    const original = structuredClone(input.payload);
    const fromObject = CheckoutPlain.fromWireFormat(input.payload, options);
    const fromText = CheckoutPlain.parse(input.text, options);
    assert.ok(fromObject instanceof CheckoutPlain && fromText instanceof CheckoutPlain);
    assert.deepEqual(JSON.parse(JSON.stringify(fromObject)), original);
    assert.deepEqual(JSON.parse(JSON.stringify(fromText)), original);
    assertFeatureWire(CheckoutPlain.toWireFormat(fromObject, options), original);
    assert.equal(CheckoutPlain.stringify(fromObject, options), input.text, 'JSON output is the same compact wire representation');
    assert.deepEqual(input.payload, original);
    if (!validation) return;
    assert.equal(CheckoutPlain.validate(fromObject), true);
    const invalid = checkoutPlainInvalidWires();
    for (const wire of [...invalid.broken, invalid.unknownProperty]) {
      assert.throws(() => CheckoutPlain.fromWireFormat(wire), validationError);
      assert.throws(() => CheckoutPlain.parse(JSON.stringify(wire)), validationError);
    }
  });
  return validation ? {
    ...fixture,
    invalidOperations: invalidOperationsOf(
      {
        fromWireFormat: (wire, v) => v ? CheckoutPlain.fromWireFormat(wire) : CheckoutPlain.fromWireFormat(wire, VALIDATE_OFF),
        parse: (text) => CheckoutPlain.parse(text),
        validate: (value) => CheckoutPlain.validate(value),
      },
      () => checkoutPlainInvalidWires().broken[0],
    ),
  } : fixture;
}

/** The serde payloads of the golem cost table, as class models. A converting field must round-trip exactly; a validating mode rejects a broken field of each kind. */
function serdeFixtures(validation: boolean): readonly ComparisonFixture[] {
  const options = validation ? undefined : VALIDATE_OFF;
  const manyInput = serdeInput('serde-many');
  const manyModel = SerdeMany.fromWireFormat(manyInput.payload, options);
  const manyFixture = serdeComparison('serde-many', manyInput.payload, {
    'object-to-model': () => SerdeMany.fromWireFormat(manyInput.payload, options),
    'model-to-object': () => SerdeMany.toWireFormat(manyModel, options),
    'text-to-model': () => SerdeMany.parse(manyInput.text, options),
    'model-to-text': () => SerdeMany.stringify(manyModel, options),
    ...(validation ? {
      validate: () => {
        if (!SerdeMany.validate(manyModel)) throw new Error('Class validate rejected a valid fixture');
        return true;
      },
    } : {}),
  }, async () => {
    const original = structuredClone(manyInput.payload);
    const fromObject = SerdeMany.fromWireFormat(manyInput.payload, options);
    const fromText = SerdeMany.parse(manyInput.text, options);
    assert.ok(fromObject instanceof SerdeMany && fromText instanceof SerdeMany);
    assertSerdeModel('serde-many', fromObject);
    assertSerdeModel('serde-many', fromText);
    assertFeatureWire(SerdeMany.toWireFormat(fromObject, options), original);
    assert.equal(SerdeMany.stringify(fromObject, options), manyInput.text, 'JSON output is the same compact wire representation');
    assert.deepEqual(manyInput.payload, original);
    if (!validation) return;
    assert.equal(SerdeMany.validate(fromObject), true);
    for (const invalid of serdeInvalidWires('serde-many')) {
      assert.throws(() => SerdeMany.fromWireFormat(invalid), validationError);
      assert.throws(() => SerdeMany.parse(JSON.stringify(invalid)), validationError);
    }
  });

  const noneInput = serdeInput('serde-none');
  const noneModel = SerdeNone.fromWireFormat(noneInput.payload, options);
  const noneFixture = serdeComparison('serde-none', noneInput.payload, {
    'object-to-model': () => SerdeNone.fromWireFormat(noneInput.payload, options),
    'model-to-object': () => SerdeNone.toWireFormat(noneModel, options),
    'text-to-model': () => SerdeNone.parse(noneInput.text, options),
    'model-to-text': () => SerdeNone.stringify(noneModel, options),
    ...(validation ? {
      validate: () => {
        if (!SerdeNone.validate(noneModel)) throw new Error('Class validate rejected a valid fixture');
        return true;
      },
    } : {}),
  }, async () => {
    const original = structuredClone(noneInput.payload);
    const fromObject = SerdeNone.fromWireFormat(noneInput.payload, options);
    const fromText = SerdeNone.parse(noneInput.text, options);
    assert.ok(fromObject instanceof SerdeNone && fromText instanceof SerdeNone);
    assertSerdeModel('serde-none', fromObject);
    assertSerdeModel('serde-none', fromText);
    assertFeatureWire(SerdeNone.toWireFormat(fromObject, options), original);
    assert.equal(SerdeNone.stringify(fromObject, options), noneInput.text, 'JSON output is the same compact wire representation');
    assert.deepEqual(noneInput.payload, original);
    if (!validation) return;
    assert.equal(SerdeNone.validate(fromObject), true);
    for (const invalid of serdeInvalidWires('serde-none')) {
      assert.throws(() => SerdeNone.fromWireFormat(invalid), validationError);
      assert.throws(() => SerdeNone.parse(JSON.stringify(invalid)), validationError);
    }
  });

  const attachInvalid = (name: SerdeDensity, fixture: ComparisonFixture, ops: InvalidModelOps): ComparisonFixture =>
    validation ? { ...fixture, invalidOperations: invalidOperationsOf(ops, () => serdeInvalidWires(name)[0]) } : fixture;

  return [
    attachInvalid('serde-none', noneFixture, {
      fromWireFormat: (wire, v) => v ? SerdeNone.fromWireFormat(wire) : SerdeNone.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text) => SerdeNone.parse(text),
      validate: (value) => SerdeNone.validate(value),
    }),
    attachInvalid('serde-many', manyFixture, {
      fromWireFormat: (wire, v) => v ? SerdeMany.fromWireFormat(wire) : SerdeMany.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text) => SerdeMany.parse(text),
      validate: (value) => SerdeMany.validate(value),
    }),
  ];
}

export async function createGolemFeatureFixtures(adapter: Adapter): Promise<readonly ComparisonFixture[]> {
  const validation = validationFor(adapter);
  const input = checkoutInput();
  // #region calls
  const options = validation ? undefined : VALIDATE_OFF;
  const decode = (): Checkout => Checkout.fromWireFormat(input.payload, options);
  const model = decode();
  const fixture = featureComparison(input.name, input.payload, {
    'object-to-model': decode,
    'model-to-object': () => Checkout.toWireFormat(model, options),
    'text-to-model': () => Checkout.parse(input.text, options),
    'model-to-text': () => Checkout.stringify(model, options),
    ...(validation ? {
      validate: () => {
        if (!Checkout.validate(model)) throw new Error('Class validate rejected a valid fixture');
        return true;
      },
    } : {}),
  // #endregion calls
  }, async () => {
    const original = structuredClone(input.payload);
    const fromObject = decode();
    checkConverted(fromObject);
    checkConverted(Checkout.parse(input.text, options));
    checkConverted(model);
    assertFeatureWire(Checkout.toWireFormat(fromObject, options), original);
    assert.deepEqual(input.payload, original);
    const invalid = { ...structuredClone(original), money: { amount: 12, currency: 'XXX' } };
    if (!validation) {
      Checkout.parse(JSON.stringify(invalid), VALIDATE_OFF);
      return;
    }
    assert.equal(Checkout.validate(fromObject), true);
    assert.equal(Checkout.validate(Checkout.fromWireFormat(invalid, VALIDATE_OFF)), false);
    assert.throws(() => Checkout.fromWireFormat(invalid), validationError);
    assert.throws(() => Checkout.parse(JSON.stringify(invalid)), validationError);
    assert.throws(() => Checkout.parse(JSON.stringify({ ...original, code: 'zz' })), validationError);
  });
  // The broken variant of the verify step: the reserved currency.
  const invalidWire = () => ({ ...structuredClone(input.payload), money: { amount: 12, currency: 'XXX' } });
  const checkoutFixture = validation ? {
    ...fixture,
    invalidOperations: invalidOperationsOf(
      {
        fromWireFormat: (wire, v) => v ? Checkout.fromWireFormat(wire) : Checkout.fromWireFormat(wire, VALIDATE_OFF),
        parse: (text) => Checkout.parse(text),
        validate: (value) => Checkout.validate(value),
      },
      invalidWire,
    ),
  } : fixture;
  return [...serdeFixtures(validation), ...createUnionDispatchFixtures(validation), ...createRuntimePathFixtures(validation), ...createHttpPathFixtures(validation), checkoutPlainFixture(validation), checkoutFixture];
}
