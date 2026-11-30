import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { rejects, rejectsValidate, type Adapter, type ComparisonFixture, type InvalidOperations } from './fixture-contract.js';
import {
  Collection,
  Company,
  Department,
  Employee,
  ObjectSimple,
  Point3D,
  Timestamp,
} from './golem.model.js';
import {
  ConstrainedAccount,
  ConstrainedChannel,
  ConstrainedEnterprise,
  ConstrainedMember,
  ConstrainedObjectHierarchical,
  ConstrainedTimestamp,
} from './golem.constrained.model.js';
import { createGolemFeatureFixtures } from './comparison-features-golem.js';
import {
  assertDetached,
  assertNoMutation,
  assertValidText,
  assertValidWire,
  consumeValue,
  createFixtureInputs,
  invalidIpLength,
  missingNullable,
  nullableVariant,
  invalidVariants,
  mutateInPlaceAt,
  type FixtureInput,
} from './shared.js';

type GolemModel = ObjectSimple | ConstrainedObjectHierarchical | Collection;

interface ModelCodecOps {
  readonly fromWireFormat: (wire: unknown, validate: boolean) => GolemModel;
  readonly parse: (text: string, validate: boolean) => GolemModel;
  readonly toWireFormat: (model: GolemModel, validate: boolean) => unknown;
  readonly stringify: (model: GolemModel, validate: boolean) => string;
  readonly validate: (value: unknown) => boolean;
}

const VALIDATE_OFF = { validate: false } as const;

function opsFor(input: FixtureInput): ModelCodecOps {
  switch (input.name) {
    case 'ObjectSimple':
      return {
        fromWireFormat: (wire, v) => v ? ObjectSimple.fromWireFormat(wire) : ObjectSimple.fromWireFormat(wire, VALIDATE_OFF),
        parse: (text, v) => v ? ObjectSimple.parse(text) : ObjectSimple.parse(text, VALIDATE_OFF),
        toWireFormat: (model, v) => v ? ObjectSimple.toWireFormat(model as ObjectSimple) : ObjectSimple.toWireFormat(model as ObjectSimple, VALIDATE_OFF),
        stringify: (model, v) => v ? ObjectSimple.stringify(model as ObjectSimple) : ObjectSimple.stringify(model as ObjectSimple, VALIDATE_OFF),
        validate: (value) => ObjectSimple.validate(value),
      };
    case 'ObjectHierarchical-Constrained':
      return {
        fromWireFormat: (wire, v) => v ? ConstrainedObjectHierarchical.fromWireFormat(wire) : ConstrainedObjectHierarchical.fromWireFormat(wire, VALIDATE_OFF),
        parse: (text, v) => v ? ConstrainedObjectHierarchical.parse(text) : ConstrainedObjectHierarchical.parse(text, VALIDATE_OFF),
        toWireFormat: (model, v) => v ? ConstrainedObjectHierarchical.toWireFormat(model as ConstrainedObjectHierarchical) : ConstrainedObjectHierarchical.toWireFormat(model as ConstrainedObjectHierarchical, VALIDATE_OFF),
        stringify: (model, v) => v ? ConstrainedObjectHierarchical.stringify(model as ConstrainedObjectHierarchical) : ConstrainedObjectHierarchical.stringify(model as ConstrainedObjectHierarchical, VALIDATE_OFF),
        validate: (value) => ConstrainedObjectHierarchical.validate(value),
      };
    case 'ArrayHierarchical-1000':
      return {
        fromWireFormat: (wire, v) => v ? Collection.fromWireFormat(wire) : Collection.fromWireFormat(wire, VALIDATE_OFF),
        parse: (text, v) => v ? Collection.parse(text) : Collection.parse(text, VALIDATE_OFF),
        toWireFormat: (model, v) => v ? Collection.toWireFormat(model as Collection) : Collection.toWireFormat(model as Collection, VALIDATE_OFF),
        stringify: (model, v) => v ? Collection.stringify(model as Collection) : Collection.stringify(model as Collection, VALIDATE_OFF),
        validate: (value) => Collection.validate(value),
      };
  }
}

/**
 * Prove that model class parse / stringify / assert compose the generated validators by default.
 */
async function verifyPublicTagInvocation(input: FixtureInput): Promise<void> {
  const model = ConstrainedObjectHierarchical.fromWireFormat(input.payload);
  assert.ok(model instanceof ConstrainedObjectHierarchical);
  ConstrainedObjectHierarchical.toWireFormat(model);
  ConstrainedObjectHierarchical.parse(input.text);
  ConstrainedObjectHierarchical.stringify(model);
  const tagOnlyInvalid = invalidVariants(input)[1];
  assert.throws(
    () => ConstrainedObjectHierarchical.assert(tagOnlyInvalid),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation,
    'invalid tagged input must be rejected through assert',
  );
}

function validationFor(adapter: Adapter): boolean {
  if (adapter !== 'golem' && adapter !== 'golem-validated') {
    throw new TypeError(`Unsupported golem adapter: ${adapter}`);
  }
  return adapter !== 'golem';
}

function assertNestedInstances(input: FixtureInput, value: GolemModel): void {
  switch (input.name) {
    case 'ObjectSimple': {
      assert.ok(value instanceof ObjectSimple);
      assert.ok(value.scale instanceof Point3D);
      assert.ok(value.position instanceof Point3D);
      assert.ok(value.rotate instanceof Point3D);
      assert.ok(value.pivot instanceof Point3D);
      return;
    }
    case 'ObjectHierarchical-Constrained': {
      assert.ok(value instanceof ConstrainedObjectHierarchical);
      assert.ok(value.channel instanceof ConstrainedChannel);
      const member = value.member;
      assert.ok(member instanceof ConstrainedMember);
      assert.ok(member.account instanceof ConstrainedAccount);
      assert.ok(member.account.created_at instanceof ConstrainedTimestamp);
      if (member.enterprise !== null) {
        assert.ok(member.enterprise instanceof ConstrainedEnterprise);
        assert.ok(member.enterprise.account instanceof ConstrainedAccount);
        assert.ok(member.enterprise.created_at instanceof ConstrainedTimestamp);
      }
      if (value.account !== null) {
        assert.ok(value.account instanceof ConstrainedAccount);
        assert.ok(value.account.created_at instanceof ConstrainedTimestamp);
      }
      assert.ok(member.created_at instanceof ConstrainedTimestamp);
      assert.ok(value.channel.created_at instanceof ConstrainedTimestamp);
      assert.ok(value.created_at instanceof ConstrainedTimestamp);
      return;
    }
    case 'ArrayHierarchical-1000': {
      assert.ok(value instanceof Collection);
      assert.equal(value.data.length, 1);
      assert.ok(value.data[0] instanceof Company);
      for (const department of value.data[0].departments) {
        assert.ok(department instanceof Department);
        assert.ok(department.created_at instanceof Timestamp);
        for (const employee of department.employees) {
          assert.ok(employee instanceof Employee);
          assert.ok(employee.employed_at instanceof Timestamp);
        }
      }
      return;
    }
  }
}

async function verify(input: FixtureInput, validation: boolean, model: GolemModel): Promise<void> {
  const ops = opsFor(input);
  const original = structuredClone(input.payload);
  const fromObject = ops.fromWireFormat(input.payload, validation);
  const fromText = ops.parse(input.text, validation);
  assertNestedInstances(input, fromObject);
  assertNestedInstances(input, fromText);
  assertDetached(input.payload, fromObject);
  assertDetached(fromObject, fromText);

  const output = ops.toWireFormat(fromObject, validation);
  assertValidWire(output, original);
  assertDetached(fromObject, output);
  assertDetached(input.payload, output);
  assertValidText(ops.stringify(fromObject, validation), input.text);
  assertNoMutation(input.payload, original);
  assertNestedInstances(input, model);

  if (!validation) return;
  // Broken input is built in a verify step only, never when the fixtures are created (R5).
  if (input.name === 'ObjectHierarchical-Constrained') await verifyPublicTagInvocation(input);
  assert.equal(ops.validate(fromObject), true);
  assert.equal(ops.validate(fromText), true);
  const [invalidScalar, missingRequired, nestedInvalid] = invalidVariants(input);
  const invalidDraft = ops.fromWireFormat(invalidScalar, false);
  assert.equal(ops.validate(invalidDraft), false);
  assert.throws(() => ops.fromWireFormat(invalidScalar, true), validationError);
  assert.throws(() => ops.fromWireFormat(missingRequired, true), validationError);
  assert.throws(() => ops.fromWireFormat(nestedInvalid, true), validationError);
  assert.throws(() => ops.parse(JSON.stringify(invalidScalar), true), validationError);
  assert.throws(() => ops.parse(JSON.stringify(missingRequired), true), validationError);
  assert.throws(() => ops.parse(JSON.stringify(nestedInvalid), true), validationError);
  assert.throws(() => ops.parse('{"broken":', true), (error: unknown) => error instanceof LibError);
  const wrongIpLength = invalidIpLength(input);
  if (wrongIpLength !== undefined) {
    assert.throws(() => ops.fromWireFormat(wrongIpLength, true), validationError);
    assert.throws(() => ops.parse(JSON.stringify(wrongIpLength), true), validationError);
  }
  const missingNullableField = missingNullable(input);
  if (missingNullableField !== undefined) {
    assert.throws(() => ops.fromWireFormat(missingNullableField, true), validationError);
    assert.throws(() => ops.parse(JSON.stringify(missingNullableField), true), validationError);
  }
  const nullable = nullableVariant(input);
  if (nullable !== undefined) {
    const nullableModel = ops.fromWireFormat(nullable, true);
    assert.ok(nullableModel instanceof ConstrainedObjectHierarchical);
    assert.equal(nullableModel.account, null);
    assert.ok(nullableModel.member !== null);
    assert.equal(nullableModel.member.enterprise, null);
    const nullableTextModel = ops.parse(JSON.stringify(nullable), true);
    assert.ok(nullableTextModel instanceof ConstrainedObjectHierarchical);
    assert.equal(nullableTextModel.account, null);
    assert.ok(nullableTextModel.member !== null);
    assert.equal(nullableTextModel.member.enterprise, null);
  }

  const invalidModel = ops.fromWireFormat(input.payload, true);
  mutateInPlaceAt(invalidModel, input, 'invalid-number');
  assert.throws(() => ops.toWireFormat(invalidModel, true));
}

const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;

/** The factory of the invalid-input calls on the first broken variant of the verify step. The worker calls it only in `invalid` mode (R5). */
function invalidOperationsOf(input: FixtureInput): () => InvalidOperations {
  return () => {
    const ops = opsFor(input);
    const wire = invalidVariants(input)[0];
    const text = JSON.stringify(wire);
    const draft = ops.fromWireFormat(wire, false);
    return {
      'object-to-model': rejects(() => ops.fromWireFormat(wire, true), validationError),
      'text-to-model': rejects(() => ops.parse(text, true), validationError),
      validate: rejectsValidate(() => ops.validate(draft)),
    };
  };
}

export async function createGolemFixtures(adapter: Adapter): Promise<readonly ComparisonFixture[]> {
  const features = await createGolemFeatureFixtures(adapter);
  const validation = validationFor(adapter);
  const fixtures: ComparisonFixture[] = [];
  const inputs = createFixtureInputs();
  for (const input of inputs) {
    const ops = opsFor(input);
    const model = ops.fromWireFormat(input.payload, validation);
    // #region calls
    // Public v1.2 model class methods (ModelClass.parse, stringify, validate, fromWireFormat, toWireFormat).
    fixtures.push({
      name: input.name,
      payload: input.payload,
      operations: {
        'object-to-model': () => ops.fromWireFormat(input.payload, validation),
        'model-to-object': () => ops.toWireFormat(model, validation),
        'text-to-model': () => ops.parse(input.text, validation),
        'model-to-text': () => ops.stringify(model, validation),
        ...(validation ? {
          validate: () => {
            const ok = ops.validate(model);
            if (!ok) throw new Error('Class validate rejected a valid fixture');
            return true;
          },
        } : {}),
      },
    // #endregion calls
      // The first broken variant of the verify step, timed in a process of its own (R5): decode and parse must throw, validate must say no.
      ...(validation ? { invalidOperations: invalidOperationsOf(input) } : {}),
      consume: consumeValue,
      verify: () => verify(input, validation, model),
    });
  }
  return [...features, ...fixtures];
}
