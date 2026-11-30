import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { copyFixtureFile, readFixture } from './fixture-project.js';
import { buildModelProject, createModelProject, writeModelGolemYaml } from './model-project.js';
import { loadCounter, loadFunctions, loadModelClasses, requireRecord } from './openapi/helpers.js';

import {
  assertValue as publicAssertValue,
  fromWireFormat as publicFromWireFormat,
  parse as publicParse,
  stringify as publicStringify,
  toWireFormat as publicToWireFormat,
  type ObjectCodec,
} from '@exprtlabs/golem/serde';
// The registry test runs against its own copy of the source, so it needs no name that a package path exports.
import * as registry from '../packages/golem/src/object-codec.js';
import { registerIModelClass, requireObjectCodec } from '@exprtlabs/golem/internal/model-runtime';
import { validate as publicValidate } from '@exprtlabs/golem/validation';
import { IssueRepresentation, IssueSource, LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { generatedCodecId, generatedCodecIdFromRoot } from './support/consumer.js';
import { validationFailure } from './support/validation-failure.js';
import type { GolemProfile } from '@exprtlabs/golem/generator-api';

function fixture(
  t: TestContext,
  profile: GolemProfile = { validation: true },
) {
  const { root } = createModelProject(t, {
    prefix: 'golem-serde-',
    name: 'serde-fixture',
    linkTypescript: true,
  });
  copyFixtureFile(root, 'models/serde/base-payment-model/money.model.ts', 'src/money.model.ts');
  writeModelGolemYaml(root, profile);
  return { root };
}

async function compile(root: string): Promise<void> {
  await buildModelProject(root);
}


/** The `scale` of a decoded model. */
const scaleOf = (value: unknown): unknown => requireRecord(value, 'model').scale;

test('IObject stringify/parse compose nested Money by call; invalid JSON fails before validation; validate<T> narrows', async (t) => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'src/narrow.ts'), readFixture("models/serde/validate-t-type-predicate-narrows-to-iobject-fields-for-imodel-and-iobject/narrow.ts"));
  await compile(root);
  const { Payment } = await loadModelClasses(path.join(root, 'build/money.model.js'), ['Payment']);
  const codecs = await loadFunctions(path.join(root, 'build/__golem__/models/src/money.model.generated.js'), ['stringifyTPayment', 'parseTPayment', 'parseTMoney', 'validateTPayment', 'fromWireFormatTPayment', 'toWireFormatTPayment']);
  const wire = { id: '1', amount: { currency: 'USD', value: '12.50' }, note: 'ok' };
  const text = codecs.stringifyTPayment(wire, { validate: false });
  assert.equal(text, '{"id":"1","amount":{"currency":"USD","value":"12.50"},"note":"ok"}');
  assert.equal(
    codecs.stringifyTPayment({ ...wire, extra: true }, { validate: false }),
    text,
  );
  const money = requireRecord(codecs.parseTMoney('{"currency":"USD","value":"12.50"}', { validate: false }), 'money');
  assert.equal(Object.getPrototypeOf(money), Object.prototype);
  assert.equal(money.currency, 'USD');
  const parsed = requireRecord(codecs.parseTPayment(text, { validate: false }), 'parsed');
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  assert.equal(parsed.id, '1');
  assert.deepEqual(parsed.amount, wire.amount);
  const constructed = codecs.parseTPayment(text, { validate: false, construct: Payment });
  assert.ok(constructed instanceof Payment);
  assert.equal(Reflect.get(constructed, 'id'), '1');
  assert.equal(codecs.validateTPayment(wire), true);
  const defaultText = codecs.stringifyTPayment(wire);
  assert.equal(defaultText, text);
  const defaultParsed = requireRecord(codecs.parseTPayment(text), 'defaultParsed');
  assert.equal(defaultParsed.id, '1');
  const model = requireRecord(codecs.fromWireFormatTPayment(wire), 'model');
  assert.equal(Object.getPrototypeOf(model), Object.prototype);
  assert.equal(model.id, '1');
  assert.deepEqual(codecs.toWireFormatTPayment(model), wire);
  assert.throws(
    () => codecs.parseTPayment('{"id":'),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.InvalidJson
      && error.issues[0]?.code === 'invalid_json'
      && error.issues[0]?.source === IssueSource.JSON
      && error.issues[0]?.representation === IssueRepresentation.Wire,
  );
  const failFast = validationFailure(() => codecs.parseTPayment(JSON.stringify({
    id: 1,
    amount: { currency: 1, value: 2 },
    note: false,
  })), 'fail-fast validation');
  assert.equal(failFast.issues.length, 1);
  const exhaustive = validationFailure(() => codecs.parseTPayment(JSON.stringify({
    id: 1,
    amount: { currency: 1, value: 2 },
    note: false,
  }), { failFast: false }), 'exhaustive validation');
  assert.ok(exhaustive.issues.length > 1);
});

test('untransformed public serde APIs and validate<T> throw with the message that names the rewrite', () => {
  const calls = [
    ['stringify', () => publicStringify({ id: '1' })],
    ['parse', () => publicParse('{"id":"1"}')],
    ['validate', () => publicValidate({ id: '1' })],
    ['assertValue', () => publicAssertValue({ id: '1' })],
    ['toWireFormat', () => publicToWireFormat({ id: '1' })],
    ['fromWireFormat', () => publicFromWireFormat({ id: '1' })],
  ] as const;
  for (const [name, call] of calls) {
    assert.throws(call, (error: unknown) => {
      assert.ok(error instanceof LibError);
      assert.equal(error.kind, LibErrorKind.ValidationUnavailable);
      assert.equal(
        error.message,
        `${name}<T> was not rewritten to a generated function. Build with \`golem build\`, the golem Vite or esbuild plugin, or Node with \`--import @exprtlabs/golem/register\`; a package installed in \`node_modules\` is not rewritten.`,
      );
      return true;
    }, name);
  }
});

test('IObject TSerde stringify/parse convert declared fields in one pass', async (t) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-serde-tserde-',
    name: 'serde-tserde',
    linkTypescript: true,
  });
  fs.writeFileSync(path.join(sourceRoot, 'codecs.ts'), readFixture("models/serde/iobject-tserde-stringify-parse-convert-declared-fields-in-one-pass/codecs.ts"));
  fs.writeFileSync(path.join(sourceRoot, 'permission.model.ts'), readFixture("models/serde/iobject-tserde-stringify-parse-convert-declared-fields-in-one-pass/permission.model.ts"));
  writeModelGolemYaml(root, { validation: true });
  await compile(root);
  const deserializeCalls = await loadCounter(path.join(root, 'build/codecs.js'), 'deserializeCalls');
  const codecs = await loadFunctions(path.join(root, 'build/__golem__/models/src/permission.model.generated.js'), ['stringifyTPermissionInput', 'parseTPermissionInput', 'stringifyTPermissionModel', 'parseTPermissionModel', 'toWireFormatTPermissionInput', 'fromWireFormatTPermissionInput', 'validateTPermissionInput']);
  const { Permission } = await loadModelClasses(path.join(root, 'build/permission.model.js'), ['Permission']);
  assert.equal(codecs.stringifyTPermissionInput({ permissions: 5 }), '{"permissions":"0x5"}');
  const parsed = requireRecord(codecs.parseTPermissionInput('{"permissions":"0x5"}'), 'parsed');
  assert.equal(parsed.permissions, 5);
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  const dropped = requireRecord(codecs.parseTPermissionInput('{"permissions":"0x5","extra":true}', { validate: false }), 'dropped');
  assert.equal(dropped.permissions, 5);
  assert.equal(Reflect.get(dropped, 'extra'), undefined);
  assert.throws(
    () => codecs.parseTPermissionInput('{"permissions":"0x5","extra":true}'),
    (error: unknown) => error instanceof LibError
      && error.kind === LibErrorKind.Validation
      && error.issues[0]?.path?.[0] === 'extra',
  );
  const model = requireRecord(codecs.parseTPermissionModel('{"permissions":"0x5"}'), 'model');
  assert.equal(Object.getPrototypeOf(model), Object.prototype);
  assert.equal(model.permissions, 5);
  const constructed = codecs.parseTPermissionModel('{"permissions":"0x5"}', { construct: Permission });
  assert.ok(constructed instanceof Permission);
  assert.equal(Reflect.get(constructed, 'permissions'), 5);
  assert.equal(codecs.stringifyTPermissionModel(constructed), '{"permissions":"0x5"}');
  assert.deepEqual(codecs.toWireFormatTPermissionInput({ permissions: 5 }), { permissions: '0x5' });
  assert.equal(requireRecord(codecs.fromWireFormatTPermissionInput({ permissions: '0x5' }), 'decoded').permissions, 5);
  assert.equal(codecs.validateTPermissionInput({ permissions: 5 }), true);
  assert.equal(codecs.validateTPermissionInput({ permissions: '0x5' }), false);
  const beforeInvalid = deserializeCalls();
  assert.throws(
    () => codecs.parseTPermissionInput('{"permissions":"nope"}'),
    (error: unknown) => error instanceof LibError
      && error.kind === LibErrorKind.Validation
      && error.issues[0]?.representation === IssueRepresentation.Wire,
  );
  assert.equal(deserializeCalls(), beforeInvalid);
  assert.throws(
    () => codecs.parseTPermissionModel('{"permissions":"0x100"}', { construct: Permission }),
    (error: unknown) => error instanceof LibError
      && error.kind === LibErrorKind.Validation
      && error.issues[0]?.representation === IssueRepresentation.Model,
  );
  assert.ok(deserializeCalls() > beforeInvalid);
  const trusted = requireRecord(codecs.parseTPermissionInput('{"permissions":"nope"}', { validate: false }), 'trusted');
  assert.ok(trusted.permissions === Number.parseInt('nope', 16) || Number.isNaN(trusted.permissions));
});

test('same-type TSerde emits one validator and global validation false rejects { validate: true }', async (t) => {
  const { root: identityRoot, sourceRoot } = createModelProject(t, {
    prefix: 'golem-serde-identity-',
    name: 'serde-identity',
    linkTypescript: true,
  });
  fs.writeFileSync(path.join(sourceRoot, 'codecs.ts'), readFixture("models/serde/same-type-tserde-emits-one-validator-and-global-validation-false-rejects-va/codecs.ts"));
  fs.writeFileSync(path.join(sourceRoot, 'label.model.ts'), readFixture("models/serde/same-type-tserde-emits-one-validator-and-global-validation-false-rejects-va/label.model.ts"));
  writeModelGolemYaml(identityRoot, { validation: true });
  await compile(identityRoot);
  const codecs = await loadFunctions(path.join(identityRoot, 'build/__golem__/models/src/label.model.generated.js'), ['stringifyTLabel', 'parseTLabel']);
  assert.equal(codecs.stringifyTLabel({ name: 'ok' }), '{"name":"ok"}');
  assert.equal(requireRecord(codecs.parseTLabel('{"name":"ok"}'), 'label').name, 'ok');
  assert.throws(
    () => codecs.parseTLabel('{"name":1}'),
    (error: unknown) => error instanceof LibError
      && error.kind === LibErrorKind.Validation
      && error.issues[0]?.representation === IssueRepresentation.Model,
  );

  const { root } = fixture(t, { validation: false });
  await compile(root);
  const off = await loadFunctions(path.join(root, 'build/__golem__/models/src/money.model.generated.js'), ['stringifyTPayment', 'parseTPayment']);
  const trusted = off.stringifyTPayment(
    { id: '1', amount: { currency: 'USD', value: '1' }, note: 'x' },
    { validate: false },
  );
  assert.equal(trusted, '{"id":"1","amount":{"currency":"USD","value":"1"},"note":"x"}');
  assert.throws(
    () => off.parseTPayment('{"id":"1","amount":{"currency":"USD","value":"1"},"note":"x"}', { validate: true }),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.ValidationUnavailable,
  );
  assert.throws(
    () => off.stringifyTPayment({ id: '1', amount: { currency: 'USD', value: '1' }, note: 'x' }, { validate: true }),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.ValidationUnavailable,
  );
});

test('same-file nested IModel companions compile without naming the handwritten nested class unbound', async (t) => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'src/money.model.ts'), readFixture("models/serde/same-file-nested-imodel-companions-compile-without-naming-the-handwritten-ne/money.model.ts"));
  // Compiling the companion beside its handwritten classes is the claim: a name used before it is bound fails the build.
  await compile(root);
});

test('nested class-typed IModel fields construct; type-only parse fills like IObject', async (t) => {
  const { root } = fixture(t, { validation: false });
  fs.writeFileSync(path.join(root, 'src/money.model.ts'), readFixture("models/serde/nested-class-typed-imodel-fields-construct-type-only-parse-fills-like-iobjec/money.model.ts"));
  await compile(root);
  const generated = fs.readFileSync(path.join(root, '.golem/models/src/money.model.generated.ts'), 'utf8');
  const pointId = generatedCodecId(generated, 'TPoint3D');
  const { registerIModelClass } = await import('@exprtlabs/golem/internal/model-runtime');
  const { Point3D } = await loadModelClasses(path.join(root, 'build/money.model.js'), ['Point3D']);
  registerIModelClass(pointId, Point3D);
  const codecs = await loadFunctions(path.join(root, 'build/__golem__/models/src/money.model.generated.js'), ['parseTObjectTypeField', 'fromWireFormatTObjectClassField']);
  const wire = '{"id":"1","scale":{"x":1,"y":2,"z":3}}';
  const typedScale = requireRecord(scaleOf(codecs.parseTObjectTypeField(wire, { validate: false })), 'scale');
  assert.equal(Object.getPrototypeOf(typedScale), Object.prototype);
  assert.equal(typedScale.x, 1);
  const classified = codecs.fromWireFormatTObjectClassField(JSON.parse(wire) as object, { validate: false });
  assert.ok(scaleOf(classified) instanceof Point3D);
});

test('type-only IModel parse fills nested models from the generated base', async (t) => {
  const { root } = fixture(t, { validation: false });
  fs.writeFileSync(path.join(root, 'src/money.model.ts'), readFixture("models/serde/type-only-imodel-parse-fills-nested-models-from-the-generated-base/money.model.ts"));
  await compile(root);
  const generated = path.join(root, 'build/__golem__/models/src/money.model.generated.js');
  const codecs = await loadFunctions(generated, ['parseTObjectClassField', 'fromWireFormatTObjectClassField']);
  const { modelBase } = await import('@exprtlabs/golem/internal/model-runtime');
  const TIsolatedPointBaseModel = modelBase(generatedCodecIdFromRoot(root, 'TIsolatedPoint'));
  const parsedScale = scaleOf(codecs.parseTObjectClassField('{"id":"1","scale":{"x":1,"y":2,"z":3}}', { validate: false }));
  assert.ok(parsedScale instanceof TIsolatedPointBaseModel);
  assert.equal(Reflect.get(parsedScale, 'x'), 1);
  const constructed = codecs.fromWireFormatTObjectClassField(
    { id: '1', scale: { x: 1, y: 2, z: 3 } },
    { validate: false },
  );
  assert.ok(scaleOf(constructed) instanceof TIsolatedPointBaseModel);
});

test('toWireFormat encodes nullable nested IModel fields to plain objects, not class instances', async (t) => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'src/money.model.ts'), readFixture("models/serde/towireformat-encodes-nullable-nested-imodel-fields-to-plain-objects-not-clas/money.model.ts"));
  await compile(root);
  const codecs = await loadFunctions(path.join(root, 'build/__golem__/models/src/money.model.generated.js'), ['fromWireFormatTCustomer', 'toWireFormatTCustomer']);
  const present = { id: 101, account: { id: 601, code: 'customer-account-601' } };
  const missing = { id: 101, account: null };
  const presentModel = codecs.fromWireFormatTCustomer(present, { validate: false });
  const missingModel = codecs.fromWireFormatTCustomer(missing, { validate: false });
  const presentWire = requireRecord(codecs.toWireFormatTCustomer(presentModel, { validate: false }), 'presentWire');
  const missingWire = requireRecord(codecs.toWireFormatTCustomer(missingModel, { validate: false }), 'missingWire');
  assert.deepEqual(presentWire, present);
  assert.deepEqual(missingWire, missing);
  assert.equal(Object.getPrototypeOf(presentWire.account), Object.prototype);
});

test('fromWireFormat copies identity arrays and tuples instead of aliasing the input containers', async (t) => {
  const { root } = fixture(t, { validation: false });
  fs.writeFileSync(path.join(root, 'src/money.model.ts'), readFixture("models/serde/fromwireformat-copies-identity-arrays-and-tuples-without-aliasing-input/money.model.ts"));
  await compile(root);
  const codecs = await loadFunctions(path.join(root, 'build/__golem__/models/src/money.model.generated.js'), ['fromWireFormatTMember', 'toWireFormatTMember']);
  const wire = { id: 1, emails: ['a@example.com', 'b@example.com'], ip: [127, 0, 0, 1] as [number, number, number, number] };
  const model = requireRecord(codecs.fromWireFormatTMember(wire, { validate: false }), 'model');
  assert.notEqual(model.emails, wire.emails);
  assert.deepEqual(model.emails, wire.emails);
  assert.notEqual(model.ip, wire.ip);
  assert.deepEqual(model.ip, wire.ip);
  const encoded = requireRecord(codecs.toWireFormatTMember(model, { validate: false }), 'encoded');
  assert.notEqual(encoded.emails, model.emails);
  assert.deepEqual(encoded.emails, wire.emails);
  assert.notEqual(encoded.ip, model.ip);
  assert.deepEqual(encoded.ip, wire.ip);
});

test('a codec that is not registered is a golem fault that names its id', () => {
  // protects: R-18 the rewrite loads each codec module, so a missing codec is golem's fault, not advice to the user
  assert.throws(() => requireObjectCodec('TOrder_0badc0de_ffffffff'), (error: unknown) => {
    assert.ok(error instanceof LibError);
    assert.equal(error.kind, LibErrorKind.ValidationUnavailable);
    assert.match(error.message, /^golem fault: the IObject codec "TOrder_0badc0de_ffffffff" is not registered\./);
    return true;
  });
});

test('the registry matches codec ids exactly, so a model named like Order_0badc0de keeps its own entries', () => {
  // protects: T-444 a lookup never links a model to a codec key by the text shape of its name
  class Suffixed {}
  class Plain {}
  class Short {}
  registry.registerIModelClass('TNamedOrder_0badc0de_09e04ca7', Suffixed);
  registry.registerIModelClass('TNamedOrder_68b0adb3', Plain);
  registry.registerIModelClass('TNamedOrder_0badc0de', Short);
  registry.registerIModelClass('TNamedOrder', Short);
  assert.equal(registry.getIModelClass('TNamedOrder_0badc0de_09e04ca7'), Suffixed);
  assert.equal(registry.getIModelClass('TNamedOrder_68b0adb3'), Plain, 'a short name links no other key');
  assert.equal(registry.getIModelClass('TNamedOrder_0badc0de'), Short);
  assert.equal(registry.findCodecIdForConstructor(Suffixed), 'TNamedOrder_0badc0de_09e04ca7');
  const codec = { id: 'TNamedOrder_0badc0de_09e04ca7' } as Parameters<typeof registry.registerObjectCodec>[0];
  registry.registerObjectCodec(codec);
  assert.equal(registry.getObjectCodec('TNamedOrder_0badc0de_09e04ca7'), codec);
  assert.equal(registry.getObjectCodec('TNamedOrder'), undefined, 'a short name finds no codec');
  assert.equal(registry.getObjectCodec('TNamedOrder_0badc0de'), undefined);
});
