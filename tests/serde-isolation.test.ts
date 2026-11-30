import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { decodeGeneratedModelTrusted, registerGeneratedModel } from '@exprtlabs/golem/internal/model-runtime';
import { LibError, LibErrorKind, IssueSource, IssueRepresentation } from '@exprtlabs/golem/errors';
import { generate } from '#model/generator';
import { fileFixtureScope, onceShared, readFixture } from './fixture-project.js';
import { buildModelProject, createModelProject, writeModelGolemYaml } from './model-project.js';
import { loadFunctions, loadModelClasses, requireRecord } from './openapi/helpers.js';
import { modelCodec } from './support/model-codec.js';

function cycleAt(path: readonly (string | number)[]): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof LibError);
    assert.equal(error.kind, LibErrorKind.Deserialization);
    assert.equal(error.issues[0]?.code, 'deserialization');
    assert.equal(error.issues[0]?.source, IssueSource.Serde);
    assert.equal(error.issues[0]?.representation, IssueRepresentation.Wire);
    assert.deepEqual(error.issues[0]?.path, path);
    return true;
  };
}

// The tests of one fixture model share one build of it. Each loadCodecs call imports the codecs module afresh, as its own build did.
const fileScope = fileFixtureScope();
const builds = new Map<string, () => Promise<string>>();
let loads = 0;

/** The root of the one build of fixture `name` with `validation`. */
function builtFixture(name: string, validation: boolean): Promise<string> {
  const key = `${name}:${validation}`;
  let build = builds.get(key);
  if (!build) {
    build = onceShared(async () => {
      const { root, sourceRoot } = createModelProject(fileScope, {
        prefix: 'golem-serde-isolation-',
        name: 'serde-isolation',
        linkWorkspaceNodeModules: true,
      });
      fs.writeFileSync(path.join(sourceRoot, `${name}.model.ts`), readFixture(`models/serde-isolation/${name}.model.ts`));
      writeModelGolemYaml(root, { validation });
      await buildModelProject(root);
      return root;
    });
    builds.set(key, build);
  }
  return build();
}

/** The codec functions `names` of a fresh load of the generated codecs of fixture `name`. */
async function loadCodecs<Name extends string>(name: string, names: readonly Name[], validation = false) {
  const root = await builtFixture(name, validation);
  return loadFunctions({ file: path.join(root, `build/__golem__/models/src/${name}.model.generated.js`), load: ++loads }, names);
}

// Retired: the cycle checks of decoding a hand-registered model through the public decode function. That function is deleted, and
// the generated codecs' cycle checks keep their own tests below (recursive and nested models, parse with a decoder that runs user code).
test('decode hands the input to the decoder uncopied', () => {
  let received: unknown;
  class Probe {}
  registerGeneratedModel(Probe, { fields: [], profile: { validation: false }, conversion: {
    decode(input) { received = input; return new Probe(); },
  } });
  const input = { nested: { value: 1 } };
  decodeGeneratedModelTrusted(Probe, input);
  assert.strictEqual(received, input);
  received = undefined;
  decodeGeneratedModelTrusted(Probe, input);
  assert.strictEqual(received, input);
});

test('decode cycle tracking retains multiple contracts and recovers after failure', () => {
  // protects: cycle detection of one input decoded through several model contracts, and the restore after a failed decode
  let recurse = true;
  class First {}
  class Second {}
  class Third {}
  registerGeneratedModel(First, { fields: [], profile: { validation: false }, conversion: {
    decode(input) { decodeGeneratedModelTrusted(Second, input); return new First(); },
  } });
  registerGeneratedModel(Second, { fields: [], profile: { validation: false }, conversion: {
    decode(input) { decodeGeneratedModelTrusted(Third, input); return new Second(); },
  } });
  registerGeneratedModel(Third, { fields: [], profile: { validation: false }, conversion: {
    decode(input) { if (recurse) decodeGeneratedModelTrusted(First, input); return new Third(); },
  } });
  const input = {};
  assert.throws(() => decodeGeneratedModelTrusted(First, input), error => {
    assert.ok(error instanceof LibError);
    assert.equal(error.kind, LibErrorKind.Deserialization);
    return true;
  });
  recurse = false;
  assert.ok(decodeGeneratedModelTrusted(First, input) instanceof First);
  assert.ok(decodeGeneratedModelTrusted(Second, input) instanceof Second);
});

test('generated decode reads each declared property once', async () => {
  const { fromWireFormatTPayment } = await loadCodecs('payment', ['fromWireFormatTPayment']);
  let reads = 0;
  const wire = { id: 'p1', note: 'n', merchant: { id: 'm', name: 'M' }, billing: { name: 'B' }, money: { amount: '1.00', currency: 'USD' } };
  Object.defineProperty(wire, 'merchant', { enumerable: true, get() { reads++; return { id: 'm', name: 'M' }; } });
  fromWireFormatTPayment(wire, { validate: false });
  assert.equal(reads, 1);
});

test('generated decode with a constructor reads each declared property once and checks unknown fields', async () => {
  const { fromWireFormatTPayment } = await loadCodecs('payment', ['fromWireFormatTPayment']);
  const { fromWireFormatTRecord } = await loadCodecs('recursive', ['fromWireFormatTRecord']);
  class Construct { constructor(public fields: unknown) {} }
  let reads = 0;
  const wire = { id: 'p1', note: 'n', merchant: { id: 'm', name: 'M' }, billing: { name: 'B' }, money: { amount: '1.00', currency: 'USD' } };
  Object.defineProperty(wire, 'merchant', { enumerable: true, get() { reads++; return { id: 'm', name: 'M' }; } });
  const built = fromWireFormatTPayment(wire, { validate: false, construct: Construct });
  assert.ok(built instanceof Construct);
  assert.equal(reads, 1);
  const loop: Record<string, unknown> = {};
  loop.again = loop;
  assert.throws(() => fromWireFormatTRecord({ payload: loop }, { validate: false, construct: Construct }), error => {
    assert.ok(error instanceof LibError);
    return true;
  });
});

/** A payment wire whose optional `charge` is an own `undefined` value, or an own non-enumerable object. */
function wireWithCharge(charge: 'undefined' | 'hidden'): Record<string, unknown> {
  const wire: Record<string, unknown> = { id: 'p1', note: 'n', merchant: { id: 'm', name: 'M' }, billing: { name: 'B' }, money: { amount: '1.00', currency: 'USD' } };
  if (charge === 'undefined') wire.charge = undefined;
  else Object.defineProperty(wire, 'charge', { value: { id: 'c', status: 'pending', settlesOn: 'later' }, enumerable: false });
  return wire;
}

function hasOwnCharge(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'charge');
}

test('fromWireFormat leaves out a field that is undefined or not enumerable in the wire', async () => {
  const { fromWireFormatTPayment } = await loadCodecs('payment', ['fromWireFormatTPayment']);
  assert.equal(hasOwnCharge(fromWireFormatTPayment(wireWithCharge('undefined'), { validate: false })), false);
  assert.equal(hasOwnCharge(fromWireFormatTPayment(wireWithCharge('hidden'), { validate: false })), false);
});

test('the generated constructor and decode leave out a field that is undefined or not enumerable in the input', async (t) => {
  const { root, sourceRoot } = createModelProject(t, { prefix: 'golem-serde-isolation-', name: 'serde-isolation', linkWorkspaceNodeModules: true });
  fs.writeFileSync(path.join(sourceRoot, 'payment.model.ts'), readFixture('models/serde-isolation/payment.model.ts'));
  writeModelGolemYaml(root, { validation: false });
  await buildModelProject(root);
  const { Payment } = await loadModelClasses(path.join(root, 'build/payment.model.js'), ['Payment']);
  assert.equal(hasOwnCharge(new Payment(wireWithCharge('undefined'))), false);
  assert.equal(hasOwnCharge(new Payment(wireWithCharge('hidden'))), false);
  assert.equal(hasOwnCharge(modelCodec(Payment).fromWireFormat(wireWithCharge('undefined'), { validate: false })), false);
  assert.equal(hasOwnCharge(modelCodec(Payment).fromWireFormat(wireWithCharge('hidden'), { validate: false })), false);
});

/** The file `file` of the shared build of fixture `name`. */
async function builtPath(name: string, file: string): Promise<string> {
  return path.join(await builtFixture(name, false), 'build', file);
}

function ownKeys(value: unknown, field?: string): readonly string[] {
  const target = field === undefined ? value : typeof value === 'object' && value !== null ? Reflect.get(value, field) : undefined;
  return typeof target === 'object' && target !== null ? Object.keys(target).sort() : [];
}

function stampsWire(change: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 's1', at: '2026-01-01T00:00:00.000Z', stamps: { y: '2026-01-02T00:00:00.000Z' }, ...change };
}

test('the generated constructor and decode read each declared field once', async () => {
  const { Payment } = await loadModelClasses(await builtPath('payment', 'payment.model.js'), ['Payment']);
  let reads = 0;
  const wire = (): Record<string, unknown> => Object.defineProperty(wireWithCharge('undefined'), 'billing', { enumerable: true, get() { reads++; return { name: 'B' }; } });
  new Payment(wire());
  assert.equal(reads, 1);
  reads = 0;
  // The trusted entry runs the generated decode alone, without the caller's cycle check of the input.
  decodeGeneratedModelTrusted(Payment, wire());
  assert.equal(reads, 1);
});

test('decode leaves out an undeclared key whose value is undefined', async () => {
  const { fromWireFormatTStamps } = await loadFunctions(await builtPath('stamps', '__golem__/models/src/stamps.model.generated.js'), ['fromWireFormatTStamps']);
  const { Stamps } = await loadModelClasses(await builtPath('stamps', 'stamps.model.js'), ['Stamps']);
  const { fromWireFormatTBag } = await loadCodecs('bag', ['fromWireFormatTBag']);
  const wire = stampsWire({ stamps: { x: undefined, y: '2026-01-02T00:00:00.000Z' } });
  assert.deepEqual(ownKeys(fromWireFormatTStamps(wire, { validate: false }), 'stamps'), ['y']);
  assert.deepEqual(ownKeys(modelCodec(Stamps).fromWireFormat(wire, { validate: false }), 'stamps'), ['y']);
  assert.deepEqual(ownKeys(fromWireFormatTBag({ k: undefined, j: 'v' }, { validate: false })), ['j']);
});

test('fromWireFormat leaves out a required or optional field that is undefined, and an optional one that is not enumerable', async () => {
  const { fromWireFormatTStamps } = await loadFunctions(await builtPath('stamps', '__golem__/models/src/stamps.model.generated.js'), ['fromWireFormatTStamps']);
  const decode = (wire: Record<string, unknown>): readonly string[] => ownKeys(fromWireFormatTStamps(wire, { validate: false }));
  assert.deepEqual(decode(stampsWire({ id: undefined })), ['at', 'stamps']);
  assert.deepEqual(decode(stampsWire({ at: undefined })), ['id', 'stamps']);
  assert.deepEqual(decode(stampsWire({ label: undefined })), ['at', 'id', 'stamps']);
  assert.deepEqual(decode(Object.defineProperty(stampsWire(), 'label', { value: 'l', enumerable: false })), ['at', 'id', 'stamps']);
  assert.deepEqual(decode(stampsWire({ label: 'l' })), ['at', 'id', 'label', 'stamps']);
});

test('a union tag that is inherited or not enumerable selects no branch', async () => {
  const { fromWireFormatTContact } = await loadCodecs('union', ['fromWireFormatTContact']);
  const unknownTag = (error: unknown): boolean => {
    assert.ok(error instanceof LibError);
    assert.deepEqual(error.issues[0]?.path, ['value', 'kind']);
    return true;
  };
  const inherited = Object.assign(Object.create({ kind: 'email' }), { address: 'a@example.com' });
  const hidden = Object.defineProperty({ address: 'a@example.com' }, 'kind', { value: 'email', enumerable: false });
  assert.throws(() => fromWireFormatTContact({ value: inherited }, { validate: false }), unknownTag);
  assert.throws(() => fromWireFormatTContact({ value: hidden }, { validate: false }), unknownTag);
});

test('a conversion that fails inside a nested model reports the outer field, the index and the inner field', async () => {
  const { fromWireFormatTCalendar } = await loadCodecs('calendar', ['fromWireFormatTCalendar']);
  const note = {};
  assert.throws(() => fromWireFormatTCalendar({ title: 't', event: { at: 'not a date' }, events: [] }, { validate: false }), (error: unknown) => {
    assert.ok(error instanceof LibError);
    assert.equal(error.kind, LibErrorKind.Deserialization);
    assert.deepEqual(error.issues[0]?.path, ['event', 'at']);
    return true;
  });
  assert.throws(() => fromWireFormatTCalendar({ title: 't', event: { at: '2026-01-01T00:00:00Z', note }, events: [{ at: '2026-01-01T00:00:00Z' }, { at: '2026-01-02T00:00:00Z' }, { at: 'x' }] }, { validate: false }), (error: unknown) => {
    assert.ok(error instanceof LibError);
    assert.deepEqual(error.issues[0]?.path, ['events', 2, 'at']);
    return true;
  });
  const event = requireRecord(requireRecord(fromWireFormatTCalendar({ title: 't', event: { at: '2026-01-01T00:00:00Z', note }, events: [] }, { validate: false }), 'decoded').event, 'event');
  assert.ok(event.at instanceof Date);
  assert.strictEqual(event.note, note);
});

test('generated decode copies every level of closed nested objects and rejects a cycle at depth two', async () => {
  const { fromWireFormatTOuter } = await loadCodecs('outer', ['fromWireFormatTOuter']);
  const input = { inner: { deep: { x: 1 } } };
  const decodedDeep = requireRecord(requireRecord(requireRecord(fromWireFormatTOuter(input, { validate: false }), 'decoded').inner, 'inner').deep, 'deep');
  input.inner.deep.x = 2;
  assert.equal(decodedDeep.x, 1);
  assert.notStrictEqual(decodedDeep, input.inner.deep);

  const deep: Record<string, unknown> = { x: 1 };
  deep.extra = deep;
  assert.throws(() => fromWireFormatTOuter({ inner: { deep } }, { validate: false }), cycleAt(['inner', 'deep', 'extra']));
  const outer: { inner: { deep: Record<string, unknown> } } = { inner: { deep: { x: 1 } } };
  outer.inner.deep.extra = outer;
  // The cycle is found by the fill of `deep`, which checks `extra`, so the path runs on to the repeated `deep`.
  assert.throws(() => fromWireFormatTOuter(outer, { validate: false }), cycleAt(['inner', 'deep', 'extra', 'inner', 'deep']));
});

test('generated decode copies maps and arrays and carries only unknown values by reference', async () => {
  const { fromWireFormatTContainers } = await loadCodecs('containers', ['fromWireFormatTContainers']);
  const open = Object.assign(Object.create(null) as Record<string, unknown>, { id: 'o', note: { n: 1 } });
  const wire = { flags: { a: 'x', b: 'y' }, tags: ['t1', 't2'], matrix: [['m']], open, payload: { deep: [1] } };
  const decoded = requireRecord(fromWireFormatTContainers(wire, { validate: false }), 'decoded');
  assert.notStrictEqual(decoded.flags, wire.flags);
  assert.deepEqual(decoded.flags, wire.flags);
  assert.notStrictEqual(decoded.tags, wire.tags);
  assert.deepEqual(decoded.tags, wire.tags);
  assert.notStrictEqual(decoded.matrix, wire.matrix);
  assert.ok(Array.isArray(decoded.matrix));
  assert.notStrictEqual(decoded.matrix[0], wire.matrix[0]);
  assert.deepEqual(decoded.matrix, wire.matrix);
  assert.notStrictEqual(decoded.open, wire.open);
  assert.deepEqual({ ...requireRecord(decoded.open, 'open') }, { id: 'o', note: { n: 1 } });
  assert.strictEqual(decoded.payload, wire.payload);
  wire.flags.a = 'changed';
  wire.tags.push('t3');
  assert.deepEqual(decoded.flags, { a: 'x', b: 'y' });
  assert.deepEqual(decoded.tags, ['t1', 't2']);
  const flags = JSON.parse('{"__proto__":"p","k":"v"}') as Record<string, string>;
  const keptFlags = requireRecord(requireRecord(fromWireFormatTContainers({ ...wire, flags }, { validate: false }), 'kept').flags, 'flags');
  assert.equal(Object.getPrototypeOf(keptFlags), Object.prototype);
  assert.equal(Object.hasOwn(keptFlags, '__proto__'), true);
});

test('generated decode of a recursive model rejects a cycle instead of overflowing the stack', async () => {
  const { fromWireFormatTNode } = await loadCodecs('recursive', ['fromWireFormatTNode']);
  const node: { label: string; children: unknown[] } = { label: 'root', children: [] };
  node.children = [node];
  assert.throws(() => fromWireFormatTNode(node, { validate: false }), cycleAt(['children', 0]));
  const shared = { label: 'leaf', children: [] };
  assert.deepEqual(fromWireFormatTNode({ label: 'root', children: [shared, shared] }, { validate: false }), { label: 'root', children: [shared, shared] });
});

class Construct { constructor(public fields: unknown) {} }

for (const [name, options] of [['default options', undefined], ['validate: true', { validate: true }], ['validate: true with construct', { validate: true, construct: Construct }]] as const) {
  test(`validated decode of a cyclic recursive value throws a deserialization error instead of overflowing the stack, with ${name}`, async () => {
    // protects: T-278 a cyclic value decoded with validation on throws a deserialization LibError, not a RangeError
    const { fromWireFormatTTree, fromWireFormatTNode } = await loadCodecs('recursive', ['fromWireFormatTTree', 'fromWireFormatTNode'], true);
    const self: { next?: unknown } = {};
    self.next = self;
    const toRoot: { next?: unknown } = { next: {} };
    (toRoot.next as { next?: unknown }).next = toRoot;
    const node: { label: string; children: unknown[] } = { label: 'root', children: [] };
    node.children = [node];
    assert.throws(() => fromWireFormatTTree(self, options), cycleAt(['next']));
    assert.throws(() => fromWireFormatTTree(toRoot, options), cycleAt(['next', 'next']));
    assert.throws(() => fromWireFormatTNode(node, options), cycleAt(['children', 0]));
  });
}

test('validated decode of a recursive value that holds no cycle succeeds', async () => {
  // protects: T-278 the cycle check leaves a value without a cycle decoding as before
  const { fromWireFormatTTree, fromWireFormatTNode } = await loadCodecs('recursive', ['fromWireFormatTTree', 'fromWireFormatTNode'], true);
  assert.deepEqual(fromWireFormatTNode({ label: 'root', children: [] }, { validate: true }), { label: 'root', children: [] });
  assert.deepEqual(fromWireFormatTTree({ next: { next: {} } }, { validate: true }), { next: { next: {} } });
});

/** A chain of `length` objects linked by `next` whose getter counts every read, standing in for the visits of one decode. */
function countedChain(length: number, counter: { reads: number }): Record<string, unknown> {
  let node: Record<string, unknown> = {};
  for (let index = 1; index < length; index++) {
    const next = node;
    node = {};
    Object.defineProperty(node, 'next', { enumerable: true, get() { counter.reads++; return next; } });
  }
  return node;
}

test('generated decode of a recursive object visits each level once', async () => {
  const { fromWireFormatTTree } = await loadCodecs('recursive', ['fromWireFormatTTree']);
  const visits = (length: number): number => {
    const counter = { reads: 0 };
    fromWireFormatTTree(countedChain(length, counter), { validate: false });
    return counter.reads;
  };
  const fifty = visits(50);
  const hundred = visits(100);
  assert.equal(fifty, 49);
  assert.equal(hundred, 99);
});

test('a rejected cycle leaves no decode state behind', async () => {
  const { fromWireFormatTTree, fromWireFormatTNode } = await loadCodecs('recursive', ['fromWireFormatTTree', 'fromWireFormatTNode']);
  const tree: { next?: unknown } = {};
  tree.next = tree;
  assert.throws(() => fromWireFormatTTree(tree, { validate: false }), cycleAt(['next']));
  delete tree.next;
  assert.deepEqual(fromWireFormatTTree(tree, { validate: false }), {});
  assert.deepEqual(fromWireFormatTTree({ next: { next: {} } }, { validate: false }), { next: { next: {} } });
  class Construct { constructor(public fields: unknown) {} }
  const node: { label: string; children: unknown[] } = { label: 'root', children: [] };
  node.children = [node];
  assert.throws(() => fromWireFormatTNode(node, { validate: false, construct: Construct }), cycleAt(['children', 0]));
  node.children = [];
  assert.ok(fromWireFormatTNode(node, { validate: false, construct: Construct }) instanceof Construct);
});

test('a decoder that user code runs during a parse still checks its own input for cycles', async () => {
  const { fromWireFormatTTree, parseTTree } = await loadCodecs('recursive', ['fromWireFormatTTree', 'parseTTree']);
  const cyclic: { next?: unknown } = {};
  cyclic.next = cyclic;
  let inner: unknown;
  class Construct {
    constructor(public fields: unknown) {
      try { fromWireFormatTTree(cyclic, { validate: false }); } catch (error) { inner = error; }
    }
  }
  assert.ok(parseTTree('{"next":{}}', { validate: false, construct: Construct }) instanceof Construct);
  assert.ok(inner instanceof LibError);
  assert.equal(inner.kind, LibErrorKind.Deserialization);
  assert.match(inner.message, /Cyclic values cannot be converted/);
  // The rejected cycle left no decode state: once it is cut, the same object decodes.
  delete cyclic.next;
  assert.deepEqual(fromWireFormatTTree(cyclic, { validate: false }), {});
});

test('parsed JSON text is decoded without cycle checks', async (t) => {
  const { fromWireFormatTTree, parseTTree } = await loadCodecs('recursive', ['fromWireFormatTTree', 'parseTTree']);
  assert.deepEqual(parseTTree('{"next":{"next":{}}}', { validate: false }), { next: { next: {} } });
  const tree: { next?: unknown } = {};
  tree.next = tree;
  assert.throws(() => fromWireFormatTTree(tree, { validate: false }), cycleAt(['next']));
});

function generatedSource(t: TestContext, name: string): string {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-serde-isolation-',
    name: 'serde-isolation',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(path.join(sourceRoot, `${name}.model.ts`), readFixture(`models/serde-isolation/${name}.model.ts`));
  const artifact = generate({ root, profile: { validation: false } }).artifacts.find((item) => item.path.endsWith(`${name}.model.generated.ts`));
  assert.ok(artifact);
  return artifact.content;
}

test('fill paths pass converters as module-level functions, not per-value closures', (t) => {
  const source = generatedSource(t, 'calendar');
  // Kept pins (here and below): the claim is an allocation budget of the emitted code, which only its text shows; the conversion results are proven by the tests above.
  assert.match(source, /convertModelField\("event", __golemDecode_TCalendar_\d+, /);
  assert.match(source, /convertModelItems\(__golemDecode_TCalendar_\d+, [$\w]+ as readonly unknown\[\]\)/);
  assert.doesNotMatch(source, /convertModelItems\([^\n]*=>/);
  assert.doesNotMatch(source, /convertModelField\([^\n]*, \(\w+\) =>/);
});

test('a nested fill that cannot throw runs without a conversion scope', (t) => {
  const source = generatedSource(t, 'nested');
  const fill = /function fillTTop[\s\S]*?\n}\n/.exec(source)?.[0];
  assert.ok(fill);
  assert.match(fill, /out\["middle"\] = fillTMiddle\(/);
  assert.doesNotMatch(fill, /convertModelField/);
});

test('a nested union reads its tag once', async () => {
  const { fromWireFormatTContact } = await loadCodecs('union', ['fromWireFormatTContact']);
  let reads = 0;
  const value = { address: 'a@example.com' };
  Object.defineProperty(value, 'kind', { enumerable: true, get() { reads++; return 'email'; } });
  assert.deepEqual({ ...requireRecord(requireRecord(fromWireFormatTContact({ value }, { validate: false }), 'contact').value, 'value') }, { kind: 'email', address: 'a@example.com' });
  assert.equal(reads, 1);
  assert.throws(() => fromWireFormatTContact({ value: { kind: 'fax' } }, { validate: false }), (error: unknown) => {
    assert.ok(error instanceof LibError);
    assert.deepEqual(error.issues[0]?.path, ['value', 'kind']);
    return true;
  });
});

test('an open object without declared fields keeps an own __proto__ key instead of changing the prototype', async () => {
  const { fromWireFormatTBag, fromWireFormatTShelfOfBag } = await loadCodecs('bag', ['fromWireFormatTBag', 'fromWireFormatTShelfOfBag']);
  const wire = (): Record<string, unknown> => JSON.parse('{"__proto__":{"x":1},"k":"v"}') as Record<string, unknown>;
  const plain = requireRecord(fromWireFormatTBag(wire(), { validate: false }), 'plain');
  assert.equal(Object.getPrototypeOf(plain), Object.prototype);
  assert.equal(Object.hasOwn(plain, '__proto__'), true);
  assert.equal(plain.k, 'v');
  const nested = requireRecord(requireRecord(fromWireFormatTShelfOfBag({ bag: wire() }, { validate: false }), 'shelf').bag, 'bag');
  assert.equal(Object.getPrototypeOf(nested), Object.prototype);
  assert.equal(Object.hasOwn(nested, '__proto__'), true);
  class Construct { constructor(public fields: Record<string, unknown> = {}) {} }
  const built = fromWireFormatTBag(wire(), { validate: false, construct: Construct });
  assert.ok(built instanceof Construct);
  assert.equal(Object.getPrototypeOf(built.fields), Object.prototype);
  assert.equal(Object.hasOwn(built.fields, '__proto__'), true);
});

test('generated decode copies declared objects and carries unknown values by reference', async () => {
  const { fromWireFormatTRecord, fromWireFormatTShelf } = await loadCodecs('recursive', ['fromWireFormatTRecord', 'fromWireFormatTShelf']);
  const wire = { payload: { nested: { a: 1 } } };
  const decoded = requireRecord(fromWireFormatTRecord(wire, { validate: false }), 'decoded');
  wire.payload.nested.a = 2;
  assert.equal(requireRecord(requireRecord(decoded.payload, 'payload').nested, 'nested').a, 2);
  assert.strictEqual(decoded.payload, wire.payload);

  const shelf = { owner: { id: 'o' }, extras: { tag: { deep: 1 } } };
  const copy = requireRecord(fromWireFormatTShelf(shelf, { validate: false }), 'copy');
  shelf.owner.id = 'changed';
  assert.equal(requireRecord(copy.owner, 'owner').id, 'o');
  assert.notStrictEqual(copy.owner, shelf.owner);
  assert.notStrictEqual(copy.extras, shelf.extras);
  assert.strictEqual(requireRecord(copy.extras, 'extras').tag, shelf.extras.tag);

  const loop: Record<string, unknown> = {};
  loop.again = loop;
  assert.throws(() => fromWireFormatTRecord({ payload: { loop } }, { validate: false }), cycleAt(['payload', 'loop', 'again']));
  assert.throws(() => fromWireFormatTShelf({ owner: { id: 'o' }, extras: { loop } }, { validate: false }), cycleAt(['extras', 'loop', 'again']));
});

