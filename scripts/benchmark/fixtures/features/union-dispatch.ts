import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import type { ComparisonFixture } from './fixture-contract.js';
import { ClassCircle, ClassEvents, ClassLine, ClassRect, ClassText, TaggedEvents } from './union-dispatch.model.js';

export type UnionDispatchName = 'union-tagged' | 'union-class';
const EVENTS = 100;
const VALIDATE_OFF = { validate: false } as const;

const stamp = (index: number): string => new Date(Date.UTC(2026, 0, 1 + index)).toISOString();

/** One wire value for both payloads: a hundred events that cycle through the four shapes. Each holds one date, so every event converts one value in both models. */
function wire() {
  return {
    events: Array.from({ length: EVENTS }, (_, index) => {
      switch (index % 4) {
        case 0: return { kind: 'circle' as const, radius: index, label: `circle ${index}`, at: stamp(index) };
        case 1: return { kind: 'rect' as const, width: index, height: index + 1, label: `rect ${index}`, at: stamp(index) };
        case 2: return { kind: 'line' as const, length: index, label: `line ${index}`, at: stamp(index) };
        default: return { kind: 'text' as const, text: `text ${index}`, size: index, at: stamp(index) };
      }
    }),
  };
}

function consume(value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return value.length;
  const events = (value as { events?: unknown } | null)?.events;
  return Array.isArray(events) ? events.length : 1;
}

const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;
const isPlain = (value: unknown): boolean => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/**
 * The tagged-union pair of the golem cost table (E-42): the same wire value and text, as a union of inline objects (`union-tagged`: the
 * encoder dispatches on the tag) and as a union of generated model classes (`union-class`: it dispatches on the instance's class first).
 * The verify step proves the model holds plain objects in the first and the variant classes in the second.
 */
export function createUnionDispatchFixtures(validation: boolean): readonly ComparisonFixture[] {
  const options = validation ? undefined : VALIDATE_OFF;
  const taggedPayload = wire();
  const taggedText = JSON.stringify(taggedPayload);
  const taggedModel = TaggedEvents.fromWireFormat(taggedPayload, options);
  const taggedFixture: ComparisonFixture = {
    name: 'union-tagged',
    payload: taggedPayload,
    consume,
    operations: {
      'object-to-model': () => TaggedEvents.fromWireFormat(taggedPayload, options),
      'model-to-object': () => TaggedEvents.toWireFormat(taggedModel, options),
      'text-to-model': () => TaggedEvents.parse(taggedText, options),
      'model-to-text': () => TaggedEvents.stringify(taggedModel, options),
      ...(validation ? {
        validate: () => {
          if (!TaggedEvents.validate(taggedModel)) throw new Error('Class validate rejected a valid fixture');
          return true;
        },
      } : {}),
    },
    verify: async () => {
      const original = structuredClone(taggedPayload);
      for (const decoded of [TaggedEvents.fromWireFormat(taggedPayload, options), TaggedEvents.parse(taggedText, options)]) {
        assert.ok(decoded instanceof TaggedEvents);
        assert.equal(decoded.events.length, EVENTS);
        for (const event of decoded.events) {
          assert.ok(isPlain(event));
          assert.ok(event.at instanceof Date);
        }
      }
      assert.deepEqual(JSON.parse(JSON.stringify(TaggedEvents.toWireFormat(taggedModel, options))), original);
      assert.equal(TaggedEvents.stringify(taggedModel, options), taggedText, 'JSON output is the same compact wire representation');
      assert.deepEqual(taggedPayload, original);
      if (!validation) return;
      assert.equal(TaggedEvents.validate(taggedModel), true);
      const broken = { events: [{ kind: 'triangle', label: 'x' }] };
      assert.throws(() => TaggedEvents.fromWireFormat(broken), validationError);
      assert.throws(() => TaggedEvents.parse(JSON.stringify(broken)), validationError);
    },
  };

  const classPayload = wire();
  const classText = JSON.stringify(classPayload);
  const classModel = ClassEvents.fromWireFormat(classPayload, options);
  const classes = [ClassCircle, ClassRect, ClassLine, ClassText] as const;
  const classFixture: ComparisonFixture = {
    name: 'union-class',
    payload: classPayload,
    consume,
    operations: {
      'object-to-model': () => ClassEvents.fromWireFormat(classPayload, options),
      'model-to-object': () => ClassEvents.toWireFormat(classModel, options),
      'text-to-model': () => ClassEvents.parse(classText, options),
      'model-to-text': () => ClassEvents.stringify(classModel, options),
      ...(validation ? {
        validate: () => {
          if (!ClassEvents.validate(classModel)) throw new Error('Class validate rejected a valid fixture');
          return true;
        },
      } : {}),
    },
    verify: async () => {
      const original = structuredClone(classPayload);
      for (const decoded of [ClassEvents.fromWireFormat(classPayload, options), ClassEvents.parse(classText, options)]) {
        assert.ok(decoded instanceof ClassEvents);
        assert.equal(decoded.events.length, EVENTS);
        decoded.events.forEach((event, index) => {
          assert.ok(event instanceof classes[index % 4]);
          assert.ok(event.at instanceof Date);
        });
      }
      assert.deepEqual(JSON.parse(JSON.stringify(ClassEvents.toWireFormat(classModel, options))), original);
      assert.equal(ClassEvents.stringify(classModel, options), classText, 'JSON output is the same compact wire representation');
      assert.deepEqual(classPayload, original);
      if (!validation) return;
      assert.equal(ClassEvents.validate(classModel), true);
      const broken = { events: [{ kind: 'triangle', label: 'x' }] };
      assert.throws(() => ClassEvents.fromWireFormat(broken), validationError);
      assert.throws(() => ClassEvents.parse(JSON.stringify(broken)), validationError);
    },
  };

  return [taggedFixture, classFixture];
}
