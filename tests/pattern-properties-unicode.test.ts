import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { LibError } from '@exprtlabs/golem/errors';
import { createSchemaGraph } from '@exprtlabs/golem/internal/schema-graph';
import type { ModelTypeDescriptor } from '@exprtlabs/golem/internal/schema';
import { instantiateRuntime, emitCodecRuntimeText } from './emitted-runtime.js';
import { buildModelProject, createModelProject, writeModelSources } from './model-project.js';
import { DATE_FIELD, DATE_SERDE } from './support/date-field.js';

/** A map whose keys are matched by two patterns that need the `u` flag, each with a date-time value. */
function datesByKeyGraph(): ReturnType<typeof createSchemaGraph> {
  const dates: ModelTypeDescriptor = {
    kind: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
    constraints: [
      { kind: 'patternProperties', pattern: '^\\p{L}+$', schema: DATE_FIELD },
      { kind: 'patternProperties', pattern: '^\\u{1F600}$', schema: DATE_FIELD },
    ],
  };
  const graph = createSchemaGraph();
  graph.intern(dates, 'DatesByKey', true);
  graph.seal();
  return graph;
}

test('a patternProperties key that only the u flag matches decodes to its declared type', () => {
  // protects: T-483 the generated conversion matches Unicode keys like the validator
  const runtime = instantiateRuntime(emitCodecRuntimeText(datesByKeyGraph(), { validationLevel: false, serde: DATE_SERDE }));
  const wire = { 'é': '1970-01-01T00:00:00.000Z', '\u{1F600}': '1970-01-01T00:00:01.000Z', ascii: '1970-01-01T00:00:02.000Z' };
  const decoded = runtime.fromWireFormatDatesByKey(wire, { validate: false }) as Record<string, unknown>;
  assert.deepEqual(decoded, {
    'é': new Date(0),
    '\u{1F600}': new Date(1000),
    ascii: new Date(2000),
  });
});

test('closed IModel with patternProperties preserves and converts matched keys, ignores private state, and never invokes removed-key getters on strip', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-closed-pp-' });
  writeModelSources(project.sourceRoot, {
    'closed-pp.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
import type { AdditionalProperties, PatternProperties } from '@exprtlabs/golem/tags';

export type TClosedPattern = IModel<
  { id: string }
  & PatternProperties<{
      '^x-': Date;
      '^y-': { name: string } & AdditionalProperties<never>;
    }>
  & AdditionalProperties<never>
>;
export class ClosedPattern extends model<TClosedPattern>() {
  privateState = 'internal-only';
}

export type TRecursivePattern = IModel<
  { id: string }
  & PatternProperties<{ '^child-': RecursivePattern }>
  & AdditionalProperties<never>
>;
export class RecursivePattern extends model<TRecursivePattern>() {}

export type TParentWithClosedPattern = IModel<{
  child: ClosedPattern;
}>;
export class ParentWithClosedPattern extends model<TParentWithClosedPattern>() {}
`,
  });
  fs.writeFileSync(path.join(project.root, 'golem.yaml'), 'version: 1\nmodel: {}\n');
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  const { ClosedPattern, RecursivePattern, ParentWithClosedPattern } = await import(pathToFileURL(path.join(project.root, 'build/closed-pp.model.js')).href) as {
    readonly ClosedPattern: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      parse(text: string): Record<string, unknown>;
      fromWireFormat(wire: unknown): Record<string, unknown>;
      toWireFormat(value: unknown, options?: { readonly strip?: boolean }): Record<string, unknown>;
      stringify(value: unknown, options?: { readonly strip?: boolean }): string;
      validate(value: unknown): boolean;
    };
    readonly RecursivePattern: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      toWireFormat(value: unknown): Record<string, unknown>;
    };
    readonly ParentWithClosedPattern: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      toWireFormat(value: unknown): Record<string, unknown>;
      stringify(value: unknown): string;
    };
  };

  const iso = '2026-01-01T00:00:00.000Z';
  const parsed = ClosedPattern.parse(JSON.stringify({ id: 'a1', 'x-at': iso, 'y-meta': { name: 'ok' } }));
  assert.equal(parsed.id, 'a1');
  assert.ok(parsed['x-at'] instanceof Date);
  assert.equal((parsed['x-at'] as Date).toISOString(), iso);
  assert.deepEqual(parsed['y-meta'], { name: 'ok' });
  assert.equal(parsed.privateState, 'internal-only');

  // Unknown key fails validation on closed patternProperties model.
  assert.throws(() => ClosedPattern.parse(JSON.stringify({ id: 'a1', unknownKey: 1 })), LibError);

  // Encode & validate preserve pattern-matched keys and omit privateState.
  assert.equal(ClosedPattern.validate(parsed), true);
  const wire = ClosedPattern.toWireFormat(parsed);
  assert.deepEqual(wire, { id: 'a1', 'x-at': iso, 'y-meta': { name: 'ok' } });
  assert.equal('privateState' in wire, false);
  assert.deepEqual(JSON.parse(ClosedPattern.stringify(parsed)), { id: 'a1', 'x-at': iso, 'y-meta': { name: 'ok' } });

  // strip: true strips nested extras inside pattern-matched objects while preserving matched keys & ignoring privateState.
  const withNestedExtra = new ClosedPattern({ id: 'a1', 'x-at': new Date(iso), 'y-meta': { name: 'ok', extra: 123 } });
  assert.deepEqual(ClosedPattern.toWireFormat(withNestedExtra, { strip: true }), { id: 'a1', 'x-at': iso, 'y-meta': { name: 'ok' } });
  assert.deepEqual(JSON.parse(ClosedPattern.stringify(withNestedExtra, { strip: true })), { id: 'a1', 'x-at': iso, 'y-meta': { name: 'ok' } });

  // Custom non-IModel class instance: strip must never execute a getter on a removed own enumerable key.
  let removedGetterCalls = 0;
  class CustomCarrier {
    id = 'c1';
    'x-at' = new Date(iso);
  }
  const custom = new CustomCarrier();
  Object.defineProperty(custom, 'removedExtra', {
    enumerable: true,
    configurable: true,
    get() {
      removedGetterCalls += 1;
      throw new Error('getter on removed key must not run');
    },
  });
  assert.deepEqual(ClosedPattern.toWireFormat(custom, { strip: true }), { id: 'c1', 'x-at': iso });
  assert.equal(removedGetterCalls, 0);

  // Closed IModel with patternProperties must not invoke unmatched enumerable getters during stringify or toWireFormat (direct or nested).
  let privateGetterCalls = 0;
  const withPrivateGetter = new ClosedPattern({ id: 'g1', 'x-at': new Date(iso) });
  Object.defineProperty(withPrivateGetter, 'privateGetter', {
    enumerable: true,
    configurable: true,
    get() {
      privateGetterCalls += 1;
      throw new Error('unmatched enumerable getter must not run');
    },
  });
  assert.deepEqual(JSON.parse(ClosedPattern.stringify(withPrivateGetter)), { id: 'g1', 'x-at': iso });
  assert.deepEqual(ClosedPattern.toWireFormat(withPrivateGetter), { id: 'g1', 'x-at': iso });
  const parent = new ParentWithClosedPattern({ child: withPrivateGetter });
  assert.deepEqual(ParentWithClosedPattern.toWireFormat(parent), { child: { id: 'g1', 'x-at': iso } });
  assert.deepEqual(JSON.parse(ParentWithClosedPattern.stringify(parent)), { child: { id: 'g1', 'x-at': iso } });
  assert.equal(privateGetterCalls, 0);

  // Cycle detection walks patternProperties keys on closed IModel instances and throws LibError instead of RangeError.
  const cyclic = new RecursivePattern({ id: 'root' });
  cyclic['child-loop'] = cyclic;
  assert.throws(
    () => RecursivePattern.toWireFormat(cyclic),
    (error: unknown) => error instanceof LibError && error.message === 'Cyclic values cannot be converted.',
  );
});
