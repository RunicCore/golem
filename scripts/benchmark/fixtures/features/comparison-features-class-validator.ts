import assert from 'node:assert/strict';
import { instanceToPlain, plainToInstance } from 'class-transformer';
import { validateSync, ValidationError } from 'class-validator';
import type { Adapter, ComparisonFixture } from './fixture-contract.js';
import { Checkout, CheckoutPlain, LineItem, PlainLineItem, PlainMoney } from './features-class-validator.models.js';
import { assertFeatureWire, checkoutInput, checkoutPlainInput, checkoutPlainInvalidWires, featureComparison } from './payloads.js';

function isValidationFailure(error: unknown): boolean {
  const hasConstraint = (item: ValidationError): boolean => Object.keys(item.constraints ?? {}).length > 0 || (item.children ?? []).some(hasConstraint);
  return Array.isArray(error) && error.length > 0 && error.every(item => item instanceof ValidationError) && error.some(hasConstraint);
}

const VALIDATE_OPTIONS = { stopAtFirstError: true } as const;

function assertValid(model: object): void {
  const errors = validateSync(model, VALIDATE_OPTIONS);
  if (errors.length > 0) throw errors;
}

function toModel(value: unknown): Checkout {
  const model = plainToInstance(Checkout, value);
  assertValid(model);
  return model;
}

function toPlain(model: Checkout): unknown {
  assertValid(model);
  return instanceToPlain(model);
}

export async function createClassValidatorFeatureFixtures(adapter: Adapter): Promise<readonly ComparisonFixture[]> {
  if (adapter !== 'class-validator') throw new TypeError(`Unsupported class-validator adapter: ${adapter}`);
  const input = checkoutInput();
  const model = toModel(input.payload);
  return [checkoutPlainFixture(), featureComparison(input.name, input.payload, {
    'object-to-model': () => toModel(input.payload),
    'model-to-object': () => toPlain(model),
    'text-to-model': () => toModel(JSON.parse(input.text)),
    'model-to-text': () => JSON.stringify(toPlain(model)),
    validate: () => {
      assertValid(model);
      return true;
    },
  }, async () => {
    const original = structuredClone(input.payload);
    const checkout = toModel(input.payload);
    assert.ok(checkout instanceof Checkout);
    assert.ok(toModel(JSON.parse(input.text)) instanceof Checkout);
    assert.ok(checkout.primary instanceof LineItem);
    assert.equal(checkout.code, 255);
    assert.equal(checkout.note, 'ok');
    assert.ok(checkout.when instanceof Date);
    assert.ok('until' in checkout.channel && checkout.channel.until instanceof Date);
    assert.ok(checkout.span[0] instanceof Date);
    assert.equal(checkout.hold, null);
    assert.equal(checkout.bag?.lane, 'A');
    assertFeatureWire(toPlain(checkout), original);
    assert.deepEqual(input.payload, original);
    const invalid = { ...structuredClone(original), money: { amount: 12, currency: 'XXX' } };
    assert.throws(() => toModel(invalid), isValidationFailure);
  })];
}

/**
 * The checkout without conversion: class-transformer builds the nested instances and class-validator checks the rules.
 * It does not reject an unknown property, so the proof below leaves that variant out (R1).
 */
function checkoutPlainFixture(): ComparisonFixture {
  const input = checkoutPlainInput();
  const toPlainModel = (value: unknown): CheckoutPlain => {
    const checkout = plainToInstance(CheckoutPlain, value);
    assertValid(checkout);
    return checkout;
  };
  const fromPlainModel = (checkout: CheckoutPlain): unknown => {
    assertValid(checkout);
    return instanceToPlain(checkout);
  };
  const model = toPlainModel(input.payload);
  return featureComparison(input.name, input.payload, {
    'object-to-model': () => toPlainModel(input.payload),
    'model-to-object': () => fromPlainModel(model),
    'text-to-model': () => toPlainModel(JSON.parse(input.text)),
    'model-to-text': () => JSON.stringify(fromPlainModel(model)),
    validate: () => {
      assertValid(model);
      return true;
    },
  }, async () => {
    const original = structuredClone(input.payload);
    for (const checked of [toPlainModel(input.payload), toPlainModel(JSON.parse(input.text))]) {
      assert.ok(checked instanceof CheckoutPlain);
      assert.ok(checked.money instanceof PlainMoney);
      assert.ok(checked.primary instanceof PlainLineItem);
      assertFeatureWire(fromPlainModel(checked), original);
    }
    assert.equal(JSON.stringify(fromPlainModel(toPlainModel(input.payload))), input.text);
    assert.deepEqual(input.payload, original);
    for (const wire of checkoutPlainInvalidWires().broken) assert.throws(() => toPlainModel(wire), isValidationFailure);
  });
}
