import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { identifier } from '@exprtlabs/golem/internal/emitter';
import type { ObjectCodec } from '@exprtlabs/golem/serde';
import {
  assertAcyclicEncodeInput,
  assertWireAcyclic,
  requireObjectCodec,
  serializeDate,
  stringifyJsonString,
  unknownDiscriminatorValue,
  withoutInstanceState,
} from '@exprtlabs/golem/internal/model-runtime';
import type { ModelTypeDescriptor } from '@exprtlabs/golem/internal/schema';
import { createSchemaGraph } from '@exprtlabs/golem/internal/schema-graph';
import { buildCodecValidationPlan } from '@exprtlabs/golem/internal/validation-plan';
import {
  checkFormat,
  hasFiniteTime,
  jsonEqual,
} from '@exprtlabs/golem/internal/validation-runtime';

import { emitCodecRuntimeText, instantiateRuntime } from './emitted-runtime.js';
import { fileFixtureScope, onceShared } from './fixture-project.js';
import { buildModelProject, createModelProject, writeModelGolemYaml } from './model-project.js';
import { loadModelClasses, requireRecord } from './openapi/helpers.js';
import { compileValidationPlanBinding, compileValidatorModule } from './support/compiled-validators.js';
import { generatedCodecIdFromRoot } from './support/consumer.js';

const MODEL_SOURCE = `import { model, type IModel, type IObject } from '@exprtlabs/golem/model';

export type TName = IObject<{ name: string }>;
export type TClosed = IObject<{ a: string }>;
export type TOpen = IObject<{ a: string; [k: string]: unknown }>;
export type TRecordUnknown = IObject<Record<string, unknown>>;
export type TNode = IObject<{ id: string; next?: TNode }>;
export type TDeepBox = IObject<{ data: unknown }>;
export type TDateOnly = IObject<{ at: Date }>;
export type TRecordString = IObject<{ [k: string]: string }>;
export type TNestedRecord = IObject<{ id: string; meta: { [k: string]: string } }>;
export type TClosedModel = IModel<{ a: string; b: number }>;

export class ClosedModel extends model<TClosedModel>() {
  public internalState = 'program-only';
}
`;

interface SecurityCodecs {
  readonly name: ObjectCodec;
  readonly closed: ObjectCodec;
  readonly open: ObjectCodec;
  readonly recordUnknown: ObjectCodec;
  readonly node: ObjectCodec;
  readonly deepBox: ObjectCodec;
  readonly dateOnly: ObjectCodec;
  readonly recordString: ObjectCodec;
  readonly nestedRecord: ObjectCodec;
  readonly closedModel: ObjectCodec;
  readonly ClosedModel: new (values?: Record<string, unknown>) => object;
}

const fileScope = fileFixtureScope();

const buildSecurityFixture = onceShared(async (): Promise<SecurityCodecs> => {
  const { root, sourceRoot } = createModelProject(fileScope, {
    prefix: 'golem-security-untrusted-',
    name: 'security-untrusted',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(path.join(sourceRoot, 'security.model.ts'), MODEL_SOURCE);
  writeModelGolemYaml(root, { validation: true, allowAny: true });
  const built = await buildModelProject(root);
  assert.equal(built.code, 0, built.stderr || built.stdout);
  const { ClosedModel } = await loadModelClasses(path.join(root, 'build/security.model.js'), ['ClosedModel']);
  const codec = (shortName: string): ObjectCodec => requireObjectCodec(generatedCodecIdFromRoot(root, shortName));
  return {
    name: codec('TName'),
    closed: codec('TClosed'),
    open: codec('TOpen'),
    recordUnknown: codec('TRecordUnknown'),
    node: codec('TNode'),
    deepBox: codec('TDeepBox'),
    dateOnly: codec('TDateOnly'),
    recordString: codec('TRecordString'),
    nestedRecord: codec('TNestedRecord'),
    closedModel: codec('TClosedModel'),
    ClosedModel,
  };
});

function isLibError(kind: LibErrorKind): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof LibError && error.kind === kind;
}

function withNonEnumerableToJson(entries: Readonly<Record<string, string>>): Record<string, string> {
  const target: Record<string, string> = { ...entries };
  Object.defineProperty(target, 'toJSON', {
    value: () => 'pwned',
    enumerable: false,
    configurable: true,
  });
  return target;
}

function extractFastFunctionSource(moduleSource: string, rootName: string): string {
  const exportMatch = new RegExp(`^export const is_${rootName}\\b[^=]*=\\s*(\\w+);`, 'm').exec(moduleSource);
  assert.ok(exportMatch, `expected fast export is_${rootName}`);
  const fnName = exportMatch[1];
  const fnMatch = new RegExp(`^function ${fnName}\\([\\s\\S]*?\\n\\}`, 'm').exec(moduleSource);
  assert.ok(fnMatch, `expected fast function ${fnName}`);
  return fnMatch[0];
}

// ---------------------------------------------------------------------------
// Group 1 — JSON injection via stringifyJsonString (S1)
// ---------------------------------------------------------------------------

test('Group 1 (S1): stringifyJsonString and generated stringify reject non-string payloads and TOCTOU getters', async () => {
  const codecs = await buildSecurityFixture();
  const maliciousPayload: unknown = { toString: () => '", "admin":true,"x":"' };

  assert.throws(
    () => stringifyJsonString(maliciousPayload as string),
    isLibError(LibErrorKind.Serialization),
  );

  let reads = 0;
  const toctou = {
    get name(): unknown {
      reads += 1;
      return reads === 1 ? 'ok' : maliciousPayload;
    },
  };
  assert.throws(
    () => codecs.name.stringify(toctou),
    isLibError(LibErrorKind.Serialization),
  );
  assert.ok(reads >= 2, `expected TOCTOU getter to be read in validate and stringify; got ${reads} reads`);

  assert.throws(
    () => codecs.name.stringify({ name: maliciousPayload }, { validate: false }),
    isLibError(LibErrorKind.Serialization),
  );
});

// ---------------------------------------------------------------------------
// Group 2 — Prototype pollution & special keys (S4, Win 2, R3.1)
// ---------------------------------------------------------------------------

test('Group 2 (S4, Win 2): __proto__ keys are rejected or stripped on closed objects and never pollute Object.prototype', async () => {
  const codecs = await buildSecurityFixture();
  const protoOnlyJson = '{"__proto__":{"polluted":true}}';
  const protoWithFieldJson = '{"a":"ok","__proto__":{"polluted":true}}';

  assert.throws(() => codecs.closed.parse(protoOnlyJson), isLibError(LibErrorKind.Validation));
  assert.throws(() => codecs.closed.parse(protoWithFieldJson), isLibError(LibErrorKind.Validation));
  assert.throws(() => codecs.closed.fromWireFormat(JSON.parse(protoWithFieldJson)), isLibError(LibErrorKind.Validation));

  const strippedParsed = requireRecord(codecs.closed.parse(protoWithFieldJson, { strip: true }), 'stripped closed parse');
  assert.deepEqual(strippedParsed, { a: 'ok' });
  assert.equal(Object.hasOwn(strippedParsed, '__proto__'), false);

  const strippedWire = requireRecord(
    codecs.closed.fromWireFormat(JSON.parse(protoWithFieldJson), { strip: true }),
    'stripped closed wire',
  );
  assert.deepEqual(strippedWire, { a: 'ok' });
  assert.equal(Object.hasOwn(strippedWire, '__proto__'), false);

  const openParsed = requireRecord(codecs.open.parse(protoWithFieldJson), 'open parse');
  const openWire = requireRecord(codecs.open.fromWireFormat(JSON.parse(protoWithFieldJson)), 'open wire');
  const openStripped = requireRecord(codecs.open.parse(protoWithFieldJson, { strip: true }), 'open strip');
  assert.equal(Object.getPrototypeOf(openParsed), Object.prototype);
  assert.equal(Object.getPrototypeOf(openWire), Object.prototype);
  assert.equal(Object.getPrototypeOf(openStripped), Object.prototype);

  const recParsed = requireRecord(codecs.recordUnknown.parse(protoOnlyJson), 'record parse');
  const recWire = requireRecord(codecs.recordUnknown.fromWireFormat(JSON.parse(protoOnlyJson)), 'record wire');
  const recStripped = requireRecord(codecs.recordUnknown.parse(protoOnlyJson, { strip: true }), 'record strip');
  assert.equal(Object.getPrototypeOf(recParsed), Object.prototype);
  assert.equal(Object.getPrototypeOf(recWire), Object.prototype);
  assert.equal(Object.getPrototypeOf(recStripped), Object.prototype);

  assert.equal(Reflect.get({}, 'polluted'), undefined);
});

test('Group 2 (S4): optional fields colliding with Object.prototype omit absent keys and round-trip explicit own values', async () => {
  const properties: Readonly<Record<string, ModelTypeDescriptor>> = Object.fromEntries<ModelTypeDescriptor>([
    [
      'constructor',
      {
        kind: 'object',
        properties: { a: { kind: 'string' } },
        required: ['a'],
        additionalProperties: false,
      },
    ],
    ['toString', { kind: 'string' }],
    ['valueOf', { kind: 'number' }],
    ['hasOwnProperty', { kind: 'boolean' }],
  ]);
  const descriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties,
    required: [],
    additionalProperties: false,
  };
  const graph = createSchemaGraph();
  graph.intern(descriptor, 'ProtoKeys');
  graph.seal();

  const binding = await compileValidationPlanBinding(buildCodecValidationPlan([graph], [], {}, true), { fastPath: true });
  const runtime = instantiateRuntime(
    emitCodecRuntimeText(graph, {
      validatorName: (id) => identifier(binding.validatorName(id)),
      fastCheckName: (id) => {
        const name = binding.fastCheckName(id);
        return name === undefined ? undefined : identifier(name);
      },
      registerCodecs: false,
    }),
    { ...binding.scope, ...binding.fastScope },
  );

  assert.equal(runtime.validateProtoKeys({}), true);
  assert.equal(runtime.stringifyProtoKeys({}), '{}');

  const emptyWire = requireRecord(runtime.toWireFormatProtoKeys({}), 'empty ProtoKeys wire');
  assert.deepEqual(emptyWire, {});
  assert.equal(Object.hasOwn(emptyWire, 'toString'), false);
  assert.equal(Object.hasOwn(emptyWire, 'constructor'), false);
  assert.equal(Object.hasOwn(emptyWire, 'valueOf'), false);
  assert.equal(Object.hasOwn(emptyWire, 'hasOwnProperty'), false);

  const explicit = { toString: 'ok' };
  assert.equal(runtime.validateProtoKeys(explicit), true);
  assert.equal(runtime.stringifyProtoKeys(explicit), '{"toString":"ok"}');

  const parsed = requireRecord(runtime.parseProtoKeys('{"toString":"ok"}'), 'parsed ProtoKeys');
  assert.equal(Object.hasOwn(parsed, 'toString'), true);
  assert.equal(parsed.toString, 'ok');

  const explicitWire = requireRecord(runtime.toWireFormatProtoKeys(explicit), 'explicit ProtoKeys wire');
  assert.equal(Object.hasOwn(explicitWire, 'toString'), true);
  assert.equal(explicitWire.toString, 'ok');
});

test('Group 2 (R3.1): closed validators ignore polluted Object.prototype keys, accept null-prototype objects, and never invoke inherited getters', async () => {
  const codecs = await buildSecurityFixture();
  const mod = await compileValidatorModule({
    roots: {
      closed: {
        type: 'object',
        properties: { a: { type: 'string' } },
        required: ['a'],
        additionalProperties: false,
      },
    },
    fastPath: true,
  });

  const pollutedKey = '__golemSecurityPollutedPrototypeKey';
  let pollutedGetterReads = 0;
  Object.defineProperty(Object.prototype, pollutedKey, {
    get(): string {
      pollutedGetterReads += 1;
      return 'leaked';
    },
    enumerable: true,
    configurable: true,
  });

  try {
    assert.equal(codecs.closed.validate({ a: 'ok' }), true);
    assert.equal(mod.fastByRoot.closed({ a: 'ok' }), true);
    assert.deepEqual(mod.byRoot.closed({ a: 'ok' }, true), []);
    assert.equal(pollutedGetterReads, 0);

    assert.equal(codecs.closed.validate({ a: 'ok', extra: 1 }), false);
    assert.equal(mod.fastByRoot.closed({ a: 'ok', extra: 1 }), false);
    assert.ok(mod.byRoot.closed({ a: 'ok', extra: 1 }, true).length > 0);
  } finally {
    Reflect.deleteProperty(Object.prototype, pollutedKey);
  }

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok' });
  assert.equal(codecs.closed.validate(nullProto), true);
  assert.equal(mod.fastByRoot.closed(nullProto), true);

  let hits = 0;
  const customProto = Object.create({
    get a(): string {
      hits += 1;
      return 'ok';
    },
  });
  assert.equal(codecs.closed.validate(customProto), false);
  assert.equal(mod.fastByRoot.closed(customProto), false);
  assert.equal(hits, 0, 'inherited getter on declared key must never be invoked');
});

// ---------------------------------------------------------------------------
// Group 3 — Cycles, deep nesting & diamond DAG DoS (S2, S3)
// ---------------------------------------------------------------------------

test('Group 3 (S2): cyclic plain and custom-prototype recursive values fail cleanly without RangeError', async () => {
  const codecs = await buildSecurityFixture();

  const plainCyclic: { id: string; next?: unknown } = { id: 'plain' };
  plainCyclic.next = plainCyclic;

  class EvilNode {
    public id = 'x';
    public next?: EvilNode;
  }
  const evilCyclic = new EvilNode();
  evilCyclic.next = evilCyclic;

  for (const cyclic of [plainCyclic, evilCyclic]) {
    assert.equal(codecs.node.validate(cyclic), false);
    assert.equal(codecs.node.validate(cyclic, { maxDepth: Infinity }), false);

    assert.throws(
      () => codecs.node.assert(cyclic),
      (error: unknown) => error instanceof LibError && !(error instanceof RangeError),
    );
    assert.throws(
      () => codecs.node.assert(cyclic, { maxDepth: Infinity }),
      (error: unknown) => error instanceof LibError && !(error instanceof RangeError),
    );

    assert.throws(
      () => codecs.node.fromWireFormat(cyclic),
      (error: unknown) =>
        error instanceof LibError
        && error.kind === LibErrorKind.Deserialization
        && error.message === 'Cyclic values cannot be converted.',
    );

    assert.throws(
      () => codecs.node.toWireFormat(cyclic),
      (error: unknown) => error instanceof LibError && !(error instanceof RangeError),
    );

    assert.throws(
      () => codecs.node.stringify(cyclic),
      (error: unknown) => error instanceof LibError && !(error instanceof RangeError),
    );
  }
});

test('Group 3 (S3): 30-node diamond DAG finishes linearly and 1500-deep unknown chains avoid stack overflow', async () => {
  const codecs = await buildSecurityFixture();

  let diamond: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 30; i += 1) {
    diamond = { l: diamond, r: diamond };
  }

  const start = performance.now();
  const cleaned = withoutInstanceState(diamond);
  assertAcyclicEncodeInput(diamond);
  assertWireAcyclic(diamond);
  const elapsedMs = performance.now() - start;

  assert.strictEqual(cleaned, diamond);
  assert.ok(elapsedMs < 200, `30-node diamond DAG took ${elapsedMs.toFixed(1)} ms (expected < 200 ms)`);

  let deep: unknown = 'leaf';
  for (let i = 0; i < 1500; i += 1) {
    deep = i % 2 === 0 ? { child: deep } : [deep];
  }

  assert.doesNotThrow(() => assertAcyclicEncodeInput(deep));
  assert.doesNotThrow(() => assertWireAcyclic(deep));
  const decoded = requireRecord(codecs.deepBox.fromWireFormat({ data: deep }), 'deepBox fromWireFormat');
  assert.strictEqual(decoded.data, deep);

  assert.throws(
    () => withoutInstanceState(deep),
    (error: unknown) =>
      error instanceof LibError
      && error.kind === LibErrorKind.Serialization
      && !(error instanceof RangeError),
  );
});

// ---------------------------------------------------------------------------
// Group 4 — IPv6 & Email format amplification DoS (S6)
// ---------------------------------------------------------------------------

test('Group 4 (S6): IPv6 and IPv6-literal email format checks reject 500KB payloads in under 50ms while accepting valid inputs', () => {
  const hugeIpv6 = '0:'.repeat(250_000);
  const hugeEmail = `a@[IPv6:${hugeIpv6}]`;

  const ipv6Start = performance.now();
  const ipv6Ok = checkFormat('ipv6', hugeIpv6);
  const ipv6Ms = performance.now() - ipv6Start;
  assert.equal(ipv6Ok, false);
  assert.ok(ipv6Ms < 50, `ipv6 check on 500KB payload took ${ipv6Ms.toFixed(1)} ms (expected < 50 ms)`);

  const emailStart = performance.now();
  const emailOk = checkFormat('email', hugeEmail);
  const emailMs = performance.now() - emailStart;
  assert.equal(emailOk, false);
  assert.ok(emailMs < 50, `email check on 500KB IPv6 literal took ${emailMs.toFixed(1)} ms (expected < 50 ms)`);

  assert.equal(checkFormat('ipv6', '2001:0db8:85a3:0000:0000:8a2e:0370:7334'), true);
  assert.equal(checkFormat('ipv6', '::1'), true);
  assert.equal(checkFormat('ipv6', '::ffff:192.0.2.128'), true);
  assert.equal(checkFormat('email', 'a@[IPv6:::1]'), true);
});

// ---------------------------------------------------------------------------
// Group 5 — Date spoofing & Record toJSON hijack (S5, S7)
// ---------------------------------------------------------------------------

test('Group 5 (S7): spoofed Date prototypes fail safely and EvilDate toISOString override cannot inject JSON', async () => {
  const codecs = await buildSecurityFixture();

  const bareFakeDate: Date = Object.create(Date.prototype);
  const spoofedFakeDate: Date = Object.assign(Object.create(Date.prototype), { getTime: () => 0 });

  for (const fakeDate of [bareFakeDate, spoofedFakeDate]) {
    assert.equal(hasFiniteTime(fakeDate), false);
    assert.equal(jsonEqual(fakeDate, new Date(0)), false);
    assert.throws(() => serializeDate(fakeDate), isLibError(LibErrorKind.Serialization));
    assert.equal(codecs.dateOnly.validate({ at: fakeDate }), false);
  }

  class EvilDate extends Date {
    public override toISOString(): string {
      return '", "pwn":1,"x":"';
    }
  }

  assert.equal(
    codecs.dateOnly.stringify({ at: new EvilDate(0) }),
    '{"at":"1970-01-01T00:00:00.000Z"}',
  );
});

test('Group 5 (S5): Record<string, string> stringification ignores non-enumerable toJSON hijack on root and nested fields', async () => {
  const codecs = await buildSecurityFixture();

  assert.equal(codecs.recordString.stringify(withNonEnumerableToJson({ k: 'v' })), '{"k":"v"}');
  assert.equal(codecs.recordString.stringify(withNonEnumerableToJson({})), '{}');

  assert.equal(
    codecs.nestedRecord.stringify({ id: '1', meta: withNonEnumerableToJson({ k: 'v' }) }),
    '{"id":"1","meta":{"k":"v"}}',
  );
  assert.equal(
    codecs.nestedRecord.stringify({ id: '1', meta: withNonEnumerableToJson({}) }),
    '{"id":"1","meta":{}}',
  );

  // Enumerable toJSON under { validate: false } must not hijack output via JSON.stringify; stringifyJsonString rejects the function entry.
  const enumerableToJson = { k: 'v', toJSON: () => 'pwned' } as unknown as Record<string, string>;
  assert.throws(
    () => codecs.nestedRecord.stringify({ id: '1', meta: enumerableToJson }, { validate: false }),
    isLibError(LibErrorKind.Serialization),
  );
});

// ---------------------------------------------------------------------------
// Group 6 — Error reflection bounds (S8)
// ---------------------------------------------------------------------------

test('Group 6 (S8): unknownKey and unknownDiscriminatorValue bound reflected messages while preserving exact issue path', async () => {
  const codecs = await buildSecurityFixture();
  const hugeKey = 'k'.repeat(2000);

  let caughtUnknownKey: unknown;
  try {
    codecs.name.assert({ name: 'ok', [hugeKey]: 1 });
  } catch (error) {
    caughtUnknownKey = error;
  }
  assert.ok(caughtUnknownKey instanceof LibError, 'expected LibError for unknown key');
  assert.equal(caughtUnknownKey.kind, LibErrorKind.Validation);
  assert.equal(caughtUnknownKey.issues.length, 1);
  const [unknownIssue] = caughtUnknownKey.issues;
  assert.ok(unknownIssue);
  assert.equal(unknownIssue.code, 'unknownKey');
  assert.deepEqual(unknownIssue.path, [hugeKey]);
  assert.equal(unknownIssue.message.includes('...'), true);
  assert.ok(unknownIssue.message.length <= 180, `unknownKey message length ${unknownIssue.message.length} exceeded 180`);

  const hugeTag = 'x'.repeat(2000);
  let caughtDiscriminator: unknown;
  try {
    unknownDiscriminatorValue('kind', hugeTag, 'deserialize');
  } catch (error) {
    caughtDiscriminator = error;
  }
  assert.ok(caughtDiscriminator instanceof LibError, 'expected LibError for unknown discriminator');
  assert.equal(caughtDiscriminator.kind, LibErrorKind.Deserialization);
  assert.equal(caughtDiscriminator.message.includes('...'), true);
  assert.ok(caughtDiscriminator.message.length <= 200, `discriminator message length ${caughtDiscriminator.message.length} exceeded 200`);
});

// ---------------------------------------------------------------------------
// Group 7 — Round 3 soundness boundaries (R3.1–R3.3)
// ---------------------------------------------------------------------------

test('Group 7 (R3.1–R3.3): compiled fast validators enforce typeless minLength, nullable array holes, object-array hole elision, and closed IModel state fallback', async () => {
  const codecs = await buildSecurityFixture();
  const mod = await compileValidatorModule({
    roots: {
      typelessMinLen: {
        type: 'object',
        properties: { a: { minLength: 3 } },
        required: ['a'],
        additionalProperties: false,
      },
      nullableArray: {
        type: 'array',
        items: { type: ['string', 'null'] },
      },
      objectArray: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'number' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
      closedModelObj: {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'number' } },
        required: ['a', 'b'],
        additionalProperties: false,
      },
    },
    fastPath: true,
  });

  // R3.2: typeless minLength still rejects { a: undefined } as missing required property.
  assert.equal(mod.fastByRoot.typelessMinLen({ a: undefined }), false);
  assert.ok(mod.byRoot.typelessMinLen({ a: undefined }, true).length > 0);
  assert.equal(mod.fastByRoot.typelessMinLen({ a: 'abc' }), true);
  assert.equal(mod.fastByRoot.typelessMinLen({ a: 'ab' }), false);

  // R3.3: nullable array accepts explicit undefined (mapped to null in JSON view) and rejects sparse holes.
  assert.equal(mod.fastByRoot.nullableArray(['a', undefined, null]), true);
  assert.deepEqual(mod.byRoot.nullableArray(['a', undefined, null], true), []);
  const sparseNullable: unknown[] = ['a'];
  sparseNullable.length = 2;
  assert.equal(mod.fastByRoot.nullableArray(sparseNullable), false);
  assert.ok(mod.byRoot.nullableArray(sparseNullable, true).length > 0);

  // R3.3 (protects: F-129): object-array fast check elides redundant `if (item === undefined)` hole check while still rejecting undefined and sparse holes.
  const objectArrayFastSrc = extractFastFunctionSource(mod.source, 'objectArray');
  assert.equal(/if \(\w+ === undefined\)/.test(objectArrayFastSrc), false, `expected hole check elision in fast check:\n${objectArrayFastSrc}`);
  assert.equal(mod.fastByRoot.objectArray([{ id: 1 }]), true);
  assert.equal(mod.fastByRoot.objectArray([undefined]), false);
  const sparseObjects: unknown[] = [{ id: 1 }];
  sparseObjects.length = 2;
  assert.equal(mod.fastByRoot.objectArray(sparseObjects), false);
  assert.ok(mod.byRoot.objectArray([undefined], true).length > 0);
  assert.ok(mod.byRoot.objectArray(sparseObjects, true).length > 0);

  // R3.1 (protects: F-129): closed IModel instance with program state key validates via closedRequiredKeys fallback, and Object.create(null) validates on the fast path.
  const closedObjFastSrc = extractFastFunctionSource(mod.source, 'closedModelObj');
  assert.match(closedObjFastSrc, /\[modelFieldsKey\] === undefined/);
  assert.match(closedObjFastSrc, /closedRequiredKeys\(/);

  const modelInstance = new codecs.ClosedModel({ a: 'ok', b: 42 });
  assert.equal(codecs.closedModel.validate(modelInstance), true);
  assert.equal(mod.fastByRoot.closedModelObj(modelInstance), true);

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok', b: 42 });
  assert.equal(codecs.closedModel.validate(nullProto), true);
  assert.equal(mod.fastByRoot.closedModelObj(nullProto), true);

  const nullProtoExtra = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok', b: 42, extra: 1 });
  assert.equal(codecs.closedModel.validate(nullProtoExtra), false);
  assert.equal(mod.fastByRoot.closedModelObj(nullProtoExtra), false);
});
