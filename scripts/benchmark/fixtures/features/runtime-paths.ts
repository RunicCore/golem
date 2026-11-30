import 'temporal-polyfill/global';
import assert from 'node:assert/strict';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import type { ComparisonFixture } from './fixture-contract.js';
import { TemporalFields, TreeNode, UniqueNested, UniqueObjects, UniqueSmall, UniqueStrings } from './runtime-paths.model.js';

export type RuntimePathName = 'temporal' | 'recursive' | 'unique-strings' | 'unique-objects' | 'unique-small' | 'unique-nested';

const TREE_BREADTH = [5, 4, 4] as const;
const UNIQUE_NAMES = 1000;
const UNIQUE_POINTS = 100;
const UNIQUE_SMALL = 3;
const UNIQUE_NESTED = 20;
const VALIDATE_OFF = { validate: false } as const;

interface TreeWire { label: string; children: TreeWire[] }

/** The wire value of the temporal payload. Every string is the form its Temporal class writes, so a round trip returns the same text. */
function temporalWire() {
  return {
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T03:04:05Z', expiresAt: '2026-02-01T10:00:00.25Z', shippedAt: '2026-03-31T23:59:59Z',
    opensAt: '2026-01-01T12:00:00+01:00[Europe/Paris]', closesAt: '2026-02-01T08:30:00-05:00[America/New_York]', nextRun: '2026-03-01T00:00:00+00:00[UTC]',
    birthday: '1990-05-17', startDate: '2026-01-01', endDate: '2026-12-31', dueDate: '2026-06-30',
    scheduled: '2026-01-01T09:00:00', reviewed: '2026-02-15T14:30:00', archived: '2026-03-31T23:59:59.5',
    doorOpens: '08:00:00', doorCloses: '18:30:00', lunch: '12:15:00',
    setup: 'PT1H30M', runtime: 'P1DT2H', cooldown: 'PT0.5S',
  };
}

/** A tree three levels below the root (5, 4 and 4 children), 106 nodes in all. */
function treeWire(): TreeWire {
  let count = 0;
  const node = (level: number): TreeWire => ({ label: `node ${count++}`, children: Array.from({ length: TREE_BREADTH[level] ?? 0 }, () => node(level + 1)) });
  return node(0);
}

const nodesOf = (tree: { children: unknown[] }): number => 1 + (tree.children as { children: unknown[] }[]).reduce((sum, child) => sum + nodesOf(child), 0);

/** 1,000 distinct strings. */
const stringsWire = () => ({ names: Array.from({ length: UNIQUE_NAMES }, (_, index) => `name ${index}`) });

/** 100 distinct objects that share their keys, so a `jsonEqual` walk compares object with object. */
const objectsWire = () => ({ points: Array.from({ length: UNIQUE_POINTS }, (_, index) => ({ x: index, y: index * 2, label: `point ${index}` })) });

/** 3 distinct small objects: the common real list. */
const smallWire = () => ({ tags: Array.from({ length: UNIQUE_SMALL }, (_, index) => ({ id: index, name: `tag ${index}` })) });

/** 20 objects that share every top-level field and differ only in a nested one, so the check has to look inside them. */
const nestedWire = () => ({ items: Array.from({ length: UNIQUE_NESTED }, (_, index) => ({ kind: 'item', detail: { id: index, tags: ['a', 'b'] } })) });

function consume(value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return value.length;
  if (typeof value !== 'object' || value === null) return 0;
  const record = value as Record<string, unknown>;
  if ('createdAt' in record && 'cooldown' in record) {
    const createdAt = record.createdAt;
    const birthday = record.birthday;
    const createdPart = createdAt instanceof Temporal.Instant ? createdAt.epochMilliseconds % 1000 + 1
      : typeof createdAt === 'string' ? createdAt.length : 0;
    const birthdayPart = birthday instanceof Temporal.PlainDate ? birthday.year
      : typeof birthday === 'string' ? birthday.length : 0;
    return createdPart + birthdayPart;
  }
  if (typeof record.label === 'string' && Array.isArray(record.children)) {
    const first = record.children[0] as { label?: unknown; children?: unknown[] } | undefined;
    const last = record.children[record.children.length - 1] as { label?: unknown; children?: unknown[] } | undefined;
    return record.label.length + record.children.length
      + (typeof first?.label === 'string' ? first.label.length : 0)
      + (typeof last?.label === 'string' ? last.label.length : 0);
  }
  if (Array.isArray(record.names)) {
    const names = record.names;
    const first = typeof names[0] === 'string' ? names[0].length : 0;
    const last = typeof names[names.length - 1] === 'string' ? names[names.length - 1].length : 0;
    return names.length + first + last;
  }
  if (Array.isArray(record.points)) {
    const points = record.points as { x?: unknown; y?: unknown }[];
    const last = points[points.length - 1];
    return points.length + (typeof last?.x === 'number' ? last.x : 0) + (typeof last?.y === 'number' ? last.y : 0);
  }
  if (Array.isArray(record.tags)) {
    const tags = record.tags as { id?: unknown; name?: unknown }[];
    const last = tags[tags.length - 1];
    return tags.length + (typeof last?.id === 'number' ? last.id : 0) + (typeof last?.name === 'string' ? last.name.length : 0);
  }
  if (Array.isArray(record.items)) {
    const items = record.items as { detail?: { id?: unknown } }[];
    const last = items[items.length - 1];
    return items.length + (typeof last?.detail?.id === 'number' ? last.detail.id : 0);
  }
  return Object.keys(record).length;
}

const validationError = (error: unknown): boolean => error instanceof LibError && error.kind === LibErrorKind.Validation;
const libError = (error: unknown): boolean => error instanceof LibError;

interface RuntimePathOps<M extends object> {
  readonly name: RuntimePathName;
  readonly wire: unknown;
  readonly isInstance: (value: unknown) => value is M;
  readonly fromWireFormat: (wire: unknown, validate: boolean) => M;
  readonly parse: (text: string, validate: boolean) => M;
  readonly toWireFormat: (model: M, validate: boolean) => unknown;
  readonly stringify: (model: M, validate: boolean) => string;
  readonly validate: (value: unknown) => boolean;
  readonly checkModel: (model: M) => void;
  readonly broken: () => unknown;
  readonly isRejection: (error: unknown) => boolean;
}

function makeFixture<M extends object>(path: RuntimePathOps<M>, validation: boolean): ComparisonFixture {
  const payload = path.wire;
  const text = JSON.stringify(payload);
  const model = path.fromWireFormat(payload, validation);
  return {
    name: path.name,
    payload,
    consume,
    operations: {
      'object-to-model': () => path.fromWireFormat(payload, validation),
      'model-to-object': () => path.toWireFormat(model, validation),
      'text-to-model': () => path.parse(text, validation),
      'model-to-text': () => path.stringify(model, validation),
      ...(validation ? {
        validate: () => {
          if (!path.validate(model)) throw new Error('Class validate rejected a valid fixture');
          return true;
        },
      } : {}),
    },
    verify: async () => {
      const original = structuredClone(payload);
      for (const decoded of [path.fromWireFormat(payload, validation), path.parse(text, validation)]) {
        assert.ok(path.isInstance(decoded));
        path.checkModel(decoded);
      }
      assert.deepEqual(JSON.parse(JSON.stringify(path.toWireFormat(model, validation))), original);
      assert.equal(path.stringify(model, validation), text, 'JSON output is the same compact wire representation');
      assert.deepEqual(payload, original);
      if (!validation) return;
      assert.equal(path.validate(model), true);
      assert.throws(() => path.fromWireFormat(path.broken(), true), path.isRejection);
      assert.throws(() => path.parse(JSON.stringify(path.broken()), true), path.isRejection);
    },
  };
}

/**
 * The payloads of the golem cost table that time a runtime path no other payload reaches: Temporal conversion (`temporal`, on the polyfill
 * `temporal-polyfill`), a recursive model (`recursive`) and the `UniqueItems` check of a string list (`unique-strings`) and of an object list (`unique-objects`), of three small objects (`unique-small`) and of twenty objects that differ only in a nested field (`unique-nested`).
 * Each is timed on the IModel adapters only. The verify step proves a round trip back to the same JSON and, in a validating build,
 * that a broken value is rejected.
 */
export function createRuntimePathFixtures(validation: boolean): readonly ComparisonFixture[] {
  return [
    makeFixture<TemporalFields>({
      name: 'temporal',
      wire: temporalWire(),
      isInstance: (value): value is TemporalFields => value instanceof TemporalFields,
      fromWireFormat: (wire, v) => v ? TemporalFields.fromWireFormat(wire) : TemporalFields.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? TemporalFields.parse(text) : TemporalFields.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? TemporalFields.toWireFormat(model) : TemporalFields.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? TemporalFields.stringify(model) : TemporalFields.stringify(model, VALIDATE_OFF),
      validate: (value) => TemporalFields.validate(value),
      checkModel: model => {
        const fields = model as unknown as Record<string, unknown>;
        const classes = { createdAt: Temporal.Instant, opensAt: Temporal.ZonedDateTime, birthday: Temporal.PlainDate, scheduled: Temporal.PlainDateTime, doorOpens: Temporal.PlainTime, setup: Temporal.Duration };
        for (const [field, Class] of Object.entries(classes)) assert.ok(fields[field] instanceof Class, field);
        assert.equal(Object.keys(fields).length, 20);
      },
      // An unreadable instant is a conversion error, not a validation issue, so the check accepts any golem error.
      broken: () => ({ ...temporalWire(), createdAt: 'yesterday' }),
      isRejection: libError,
    }, validation),
    makeFixture<TreeNode>({
      name: 'recursive',
      wire: treeWire(),
      isInstance: (value): value is TreeNode => value instanceof TreeNode,
      fromWireFormat: (wire, v) => v ? TreeNode.fromWireFormat(wire) : TreeNode.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? TreeNode.parse(text) : TreeNode.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? TreeNode.toWireFormat(model) : TreeNode.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? TreeNode.stringify(model) : TreeNode.stringify(model, VALIDATE_OFF),
      validate: (value) => TreeNode.validate(value),
      checkModel: model => assert.equal(nodesOf(model), 106),
      broken: () => { const tree = treeWire(); tree.children[0]!.children[0]!.children[0]!.label = 5 as unknown as string; return tree; },
      isRejection: validationError,
    }, validation),
    makeFixture<UniqueStrings>({
      name: 'unique-strings',
      wire: stringsWire(),
      isInstance: (value): value is UniqueStrings => value instanceof UniqueStrings,
      fromWireFormat: (wire, v) => v ? UniqueStrings.fromWireFormat(wire) : UniqueStrings.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? UniqueStrings.parse(text) : UniqueStrings.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? UniqueStrings.toWireFormat(model) : UniqueStrings.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? UniqueStrings.stringify(model) : UniqueStrings.stringify(model, VALIDATE_OFF),
      validate: (value) => UniqueStrings.validate(value),
      checkModel: model => assert.equal(model.names.length, UNIQUE_NAMES),
      broken: () => { const lists = stringsWire(); lists.names[UNIQUE_NAMES - 1] = lists.names[0]!; return lists; },
      isRejection: validationError,
    }, validation),
    makeFixture<UniqueObjects>({
      name: 'unique-objects',
      wire: objectsWire(),
      isInstance: (value): value is UniqueObjects => value instanceof UniqueObjects,
      fromWireFormat: (wire, v) => v ? UniqueObjects.fromWireFormat(wire) : UniqueObjects.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? UniqueObjects.parse(text) : UniqueObjects.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? UniqueObjects.toWireFormat(model) : UniqueObjects.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? UniqueObjects.stringify(model) : UniqueObjects.stringify(model, VALIDATE_OFF),
      validate: (value) => UniqueObjects.validate(value),
      checkModel: model => assert.equal(model.points.length, UNIQUE_POINTS),
      broken: () => { const lists = objectsWire(); lists.points[UNIQUE_POINTS - 1] = { ...lists.points[0]! }; return lists; },
      isRejection: validationError,
    }, validation),
    makeFixture<UniqueSmall>({
      name: 'unique-small',
      wire: smallWire(),
      isInstance: (value): value is UniqueSmall => value instanceof UniqueSmall,
      fromWireFormat: (wire, v) => v ? UniqueSmall.fromWireFormat(wire) : UniqueSmall.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? UniqueSmall.parse(text) : UniqueSmall.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? UniqueSmall.toWireFormat(model) : UniqueSmall.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? UniqueSmall.stringify(model) : UniqueSmall.stringify(model, VALIDATE_OFF),
      validate: (value) => UniqueSmall.validate(value),
      checkModel: model => assert.equal(model.tags.length, UNIQUE_SMALL),
      broken: () => { const lists = smallWire(); lists.tags[UNIQUE_SMALL - 1] = { ...lists.tags[0]! }; return lists; },
      isRejection: validationError,
    }, validation),
    makeFixture<UniqueNested>({
      name: 'unique-nested',
      wire: nestedWire(),
      isInstance: (value): value is UniqueNested => value instanceof UniqueNested,
      fromWireFormat: (wire, v) => v ? UniqueNested.fromWireFormat(wire) : UniqueNested.fromWireFormat(wire, VALIDATE_OFF),
      parse: (text, v) => v ? UniqueNested.parse(text) : UniqueNested.parse(text, VALIDATE_OFF),
      toWireFormat: (model, v) => v ? UniqueNested.toWireFormat(model) : UniqueNested.toWireFormat(model, VALIDATE_OFF),
      stringify: (model, v) => v ? UniqueNested.stringify(model) : UniqueNested.stringify(model, VALIDATE_OFF),
      validate: (value) => UniqueNested.validate(value),
      checkModel: model => assert.equal(model.items.length, UNIQUE_NESTED),
      broken: () => { const lists = nestedWire(); lists.items[UNIQUE_NESTED - 1] = structuredClone(lists.items[0]!); return lists; },
      isRejection: validationError,
    }, validation),
  ];
}
