import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import {
  emitCodecRuntimeCode,
  identifier,
  localCode,
  presentKeysCode,
  render,
} from '@exprtlabs/golem/internal/emitter';
import { createSchemaGraph, internDescriptors } from '@exprtlabs/golem/internal/schema-graph';
import type { ModelTypeDescriptor } from '@exprtlabs/golem/internal/schema';
import * as ts from '@exprtlabs/golem/internal/ts';
import { functionIndexOf } from '@exprtlabs/golem/internal/type-analysis';
import {
  buildCodecValidationPlan,
  compilePlanValidators,
} from '@exprtlabs/golem/internal/validation-plan';
import { compileDescriptors } from '@exprtlabs/golem/internal/validator-compiler';
import type { Validator } from '@exprtlabs/golem/validation';
import { build as esbuild } from 'esbuild';
import { generate as generateOpenApi } from '@exprtlabs/golem-openapi-ts/generator';
import { generate } from '#model/generator';
import { MAX_CONTROL_SPREAD, parseRunArguments } from '../scripts/benchmark/run.js';

import { writeGeneratedArtifacts } from './fixture-project.js';
import { createModelProject } from './model-project.js';
import { compileValidatorModule } from './support/compiled-validators.js';
import { workspace } from './support/process.js';
import { stripTypes } from './support/run-module.js';

const runtimeModule = pathToFileURL(path.join(workspace, 'packages/golem/dist/runtime-validation.js')).href;
let tempCounter = 0;

async function loadCompiledValidators(
  source: string,
  exports: ReadonlyMap<string, string>,
  modules: Readonly<Record<string, string>> = {},
): Promise<Readonly<Record<string, Validator>>> {
  const dir = mkdtempSync(path.join(tmpdir(), `golem-direct-ir-${tempCounter++}-`));
  try {
    const file = path.join(dir, 'validators.mjs');
    writeFileSync(file, stripTypes(source));
    for (const [name, content] of Object.entries(modules)) writeFileSync(path.join(dir, name), content);
    const ns = await import(pathToFileURL(file).href) as Readonly<Record<string, Validator>>;
    return Object.fromEntries([...exports].map(([root, exported]) => [root, ns[exported]] as const));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('1. Direct IR parity: compileDescriptors matches JSON Schema compilePlanValidators across rich TS models', async () => {
  const rulesSource = `
export function isPositive(v) { return typeof v === 'number' && v > 0 ? true : 'must be positive'; }
export function isEvenLength(v) { return typeof v === 'string' && v.length % 2 === 0; }
`;
  const validations = new Map([
    ['rules#isPositive', { importPath: './rules.mjs', exportName: 'isPositive' }],
    ['rules#isEvenLength', { importPath: './rules.mjs', exportName: 'isEvenLength' }],
  ]);

  const dateSerde = {
    id: 'builtin:Date',
    wireDescriptor: { kind: 'string' as const, constraints: [{ kind: 'format' as const, value: 'date-time' }] },
  };

  const leafDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      id: { kind: 'number', constraints: [{ kind: 'integer' }, { kind: 'minimum', value: 1 }, { kind: 'maximum', value: 1000 }] },
      email: { kind: 'string', constraints: [{ kind: 'format', value: 'email' }] },
      code: { kind: 'string', constraints: [{ kind: 'pattern', value: '^[A-Z]{2}\\d{2}$' }], validations: ['rules#isEvenLength'] },
      createdAt: { kind: 'class-value', typeName: 'Date', classRef: { path: ['Date'] }, serde: dateSerde },
      next: { kind: 'union', variants: [{ kind: 'reference', name: 'Leaf' }, { kind: 'null' }] },
    },
    required: ['id', 'email', 'code', 'createdAt', 'next'],
    additionalProperties: false,
  };

  const unionDescriptor: ModelTypeDescriptor = {
    kind: 'union',
    variants: [
      { kind: 'object', properties: { kind: { kind: 'literal', value: 'a' }, score: { kind: 'number', validations: ['rules#isPositive'] } }, required: ['kind', 'score'], additionalProperties: false },
      { kind: 'object', properties: { kind: { kind: 'literal', value: 'b' }, tags: { kind: 'array', item: { kind: 'string' }, constraints: [{ kind: 'minItems', value: 1 }, { kind: 'uniqueItems' }] } }, required: ['kind', 'tags'], additionalProperties: false },
    ],
    discriminator: {
      propertyName: 'kind',
      variants: [{ values: ['a'] }, { values: ['b'] }],
    },
  };

  const rootDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      leaf: { kind: 'reference', name: 'Leaf' },
      pair: { kind: 'tuple', items: [{ kind: 'string' }, { kind: 'number', constraints: [{ kind: 'integer' }] }] },
      choice: { kind: 'reference', name: 'Choice', projection: true },
    },
    required: ['leaf', 'pair', 'choice'],
    additionalProperties: false,
  };

  const graph = createSchemaGraph({
    Leaf: leafDescriptor,
    Choice: unionDescriptor,
    Root: rootDescriptor,
  });
  graph.seal();

  const direct = compileDescriptors(
    { graphs: [graph], defaultValidation: true, validations },
    { unknownFormats: 'error', language: 'ts', fastPath: 'all', specifiers: { values: { 'validation-runtime': runtimeModule } } },
  );
  assert.deepEqual(direct.diagnostics.filter(d => d.severity === GolemDiagnosticSeverity.Error), []);

  const plan = buildCodecValidationPlan([graph], [], {}, true);
  const viaPlan = compilePlanValidators(plan, {
    owner: 'test',
    unknownFormats: 'error',
    documentName: 'test',
    validations,
    specifiers: { values: { 'validation-runtime': runtimeModule } },
  });
  assert.deepEqual(viaPlan.diagnostics.filter(d => d.severity === GolemDiagnosticSeverity.Error), []);

  const directFns = await loadCompiledValidators(direct.source, direct.exports, { 'rules.mjs': rulesSource });
  const planFns = await loadCompiledValidators(viaPlan.source, viaPlan.exports, { 'rules.mjs': rulesSource });

  const rootNode = graph.nodeFor(rootDescriptor, 'Root');
  assert.ok(rootNode);
  const modelKey = rootNode.codecId;
  const wireKey = `${rootNode.codecId}#wire`;

  const validModel = {
    leaf: { id: 42, email: 'a@example.com', code: 'AB12', createdAt: new Date('2026-01-01T00:00:00Z'), next: null },
    pair: ['ok', 7],
    choice: { kind: 'a', score: 10 },
  };
  const validWire = {
    leaf: { id: 42, email: 'a@example.com', code: 'AB12', createdAt: '2026-01-01T00:00:00Z', next: null },
    pair: ['ok', 7],
    choice: { kind: 'b', tags: ['x', 'y'] },
  };
  const invalidModelSamples: readonly unknown[] = [
    {
      leaf: { id: 1.5, email: 'not-an-email', code: 'BAD', createdAt: 'not-a-date', next: { id: 0, email: 'x@y.z', code: 'AB12', createdAt: new Date(), next: null } },
      pair: ['ok', 2.5, 'extra'],
      choice: { kind: 'a', score: -5 },
      extra: true,
    },
    {
      leaf: { id: 10, email: 'a@b.c', code: 'AB12', createdAt: new Date(), next: null },
      pair: ['ok', 1],
      choice: { kind: 'unknown' },
    },
    {
      leaf: { id: 10, email: 'a@b.c', code: 'AB12', createdAt: new Date(), next: null },
      pair: ['ok', 1],
      choice: { kind: 'b', tags: ['dup', 'dup'] },
    },
  ];
  const invalidWireSamples: readonly unknown[] = [
    {
      leaf: { id: 10, email: 'a@b.c', code: 'AB12', createdAt: 'not-a-date-time', next: null },
      pair: ['ok', 1],
      choice: { kind: 'b', tags: [] },
    },
  ];

  for (const sample of [validModel, ...invalidModelSamples]) {
    const directIssues = directFns[modelKey](sample, true);
    const planIssues = planFns[modelKey](sample, true);
    assert.deepEqual(
      directIssues.map(i => ({ path: i.path, code: i.code })),
      planIssues.map(i => ({ path: i.path, code: i.code })),
    );
  }
  assert.equal(directFns[modelKey](validModel, true).length, 0);

  for (const sample of [validWire, ...invalidWireSamples]) {
    const directIssues = directFns[wireKey](sample, true);
    const planIssues = planFns[wireKey](sample, true);
    assert.deepEqual(
      directIssues.map(i => ({ path: i.path, code: i.code })),
      planIssues.map(i => ({ path: i.path, code: i.code })),
    );
  }
  assert.equal(directFns[wireKey](validWire, true).length, 0);
});

test('2. Single-pass full validator: no definedKeys, single Object.keys, exact issue order, skips non-enum/undefined, single getter call', async () => {
  const schema = {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'number' },
    },
    required: ['a', 'b'],
    minProperties: 2,
    additionalProperties: false,
  };
  const mod = await compileValidatorModule({ roots: { closed: schema } });
  const validate = mod.byRoot.closed;

  assert.equal(mod.source.includes('definedKeys'), false, 'full validator must not call definedKeys');
  const objectKeysMatches = mod.source.match(/Object\.keys\(/g) ?? [];
  assert.ok(objectKeysMatches.length <= 1, `expected at most one Object.keys call, found ${objectKeysMatches.length}`);

  // Valid object with non-enumerable extra and undefined extra: accepted, getters called once.
  let aReads = 0;
  let bReads = 0;
  let extraReads = 0;
  const obj: Record<string, unknown> = {
    get a() { aReads++; return 'ok'; },
    get b() { bReads++; return 42; },
    get undefExtra() { extraReads++; return undefined; },
  };
  Object.defineProperty(obj, 'hidden', { value: 'secret', enumerable: false });
  assert.deepEqual(validate(obj, true), []);
  assert.equal(aReads, 1);
  assert.equal(bReads, 1);
  assert.equal(extraReads, 1);

  // Invalid object: verify exact issue order (properties -> required -> unknownKey -> field issues).
  const invalid = { a: 123, extra1: 'bad' };
  const issues = validate(invalid, true);
  assert.deepEqual(
    issues.map(i => ({ code: i.code, path: i.path })),
    [
      { code: 'required', path: ['b'] },
      { code: 'unknownKey', path: ['extra1'] },
      { code: 'type', path: ['a'] },
    ],
  );
  // Also trigger minProperties failure alongside required and unknownKey.
  const tooSmall = { extra1: 'bad' };
  const tooSmallIssues = validate(tooSmall, true);
  assert.deepEqual(
    tooSmallIssues.map(i => ({ code: i.code, path: i.path })),
    [
      { code: 'tooSmall', path: [] },
      { code: 'required', path: ['a'] },
      { code: 'required', path: ['b'] },
      { code: 'unknownKey', path: ['extra1'] },
    ],
  );
});

test('3. Small-object presentKeysCode: <= 4 fields uses propertyIsEnumerable without Object.keys and invokes getters once', () => {
  const v0 = localCode('value', 0);
  const v1 = localCode('value', 1);
  const v2 = localCode('value', 2);
  const rendered = render(presentKeysCode(
    identifier('obj'),
    [
      ['a', v0],
      ['b', v1],
      ['c', v2],
    ],
  ));
  assert.match(rendered, /propertyIsEnumerable/);
  assert.equal(rendered.includes('Object.keys'), false);

  // Verify runtime semantics: skips inherited & non-enumerable properties, reads own enumerable getters once.
  const fn = new Function('obj', `${rendered} return [${render(v0)}, ${render(v1)}, ${render(v2)}];`) as (obj: object) => readonly unknown[];
  const proto = { a: 'inherited' };
  let bReads = 0;
  const target = Object.create(proto) as Record<string, unknown>;
  Object.defineProperty(target, 'b', { get() { bReads++; return 99; }, enumerable: true });
  Object.defineProperty(target, 'c', { value: 'non-enum', enumerable: false });
  assert.deepEqual(fn(target), [undefined, 99, undefined]);
  assert.equal(bReads, 1);
});

test('4. Lenient single-required-field stringify omits dead fallback loop and returns "{}" when absent', () => {
  const singleField: ModelTypeDescriptor = {
    kind: 'object',
    properties: { id: { kind: 'string' } },
    required: ['id'],
    additionalProperties: false,
  };
  const graph = createSchemaGraph();
  internDescriptors(graph, [{ name: 'Single', descriptor: singleField, validation: false }]);
  graph.seal();

  const source = render(emitCodecRuntimeCode(graph, {
    validationLevel: false,
    modelBases: { basesOf: () => [] },
    registerCodecs: false,
  }));
  assert.equal(source.includes("let out = '{';"), false, 'must not emit dead fallback loop for single required field');
  assert.equal(source.includes('let sep = false;'), false);
  assert.match(source, /return '\{\}';/);
});

test('5. Pass-through class model emit omits decode*Model helper and redundant arrow wrapper', (t: TestContext) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-passthrough-emit-',
    name: 'passthrough-emit',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(
    path.join(sourceRoot, 'plain.model.ts'),
    `import type { IModel } from '@exprtlabs/golem/model';
export type TPlain = IModel<{ id: string; count: number }>;
`,
  );
  const result = generate({ root, profile: { validation: true } });
  const companion = result.artifacts.find(a => a.path.endsWith('plain.model.generated.ts'));
  assert.ok(companion, 'expected generated companion');
  assert.equal(companion.content.includes('function decodeTPlainModel'), false, 'must not emit pass-through decode helper');
  assert.equal(companion.content.includes('decode: (constructor, json) => decodeTPlainModel'), false);
  assert.match(companion.content, /decode: \(constructor, json\) => constructModel\(constructor, requireModelObject\(json, "TPlain"\)\) as object,/);
});

test('6. Tag-index E-115: generic TValidation<F> does not mark TSerde roles incomplete', (t: TestContext) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-tag-index-e115-',
    name: 'tag-index-e115',
    linkWorkspaceNodeModules: true,
  });
  const file = path.join(sourceRoot, 'sample.ts');
  fs.writeFileSync(
    file,
    `import type { TSerde, TValidation } from '@exprtlabs/golem/tags';
export function ser(v: number): string { return String(v); }
export function deser(v: string): number { return Number(v); }
export type Wrapped<F extends (v: string) => boolean> = string & TValidation<F>;
export type NumWire = number & TSerde<typeof ser, typeof deser>;
`,
  );
  const program = ts.createProgramFromSources({ root, sources: [file] });
  try {
    const checker = program.getTypeChecker();
    const index = functionIndexOf(checker, () => program.getSourceFiles().filter(f => !program.isSourceFileDefaultLibrary(f)));
    assert.equal(index.incompleteRoles.has('validation'), true);
    assert.equal(index.incompleteRoles.has('serialize'), false);
    assert.equal(index.incompleteRoles.has('deserialize'), false);
  } finally {
    program.close();
  }
});

test('7. Benchmark stability guard: MAX_CONTROL_SPREAD is 0.10 and parseRunArguments supports --force', () => {
  assert.equal(MAX_CONTROL_SPREAD, 0.10);
  assert.deepEqual(parseRunArguments(['--force']), { force: true });
  assert.deepEqual(parseRunArguments([]), {});
});

test('8. Direct IR delegates array/object constraints on union and reference descriptors to lower.ts', async () => {
  const unionArrayDescriptor: ModelTypeDescriptor = {
    kind: 'union',
    variants: [
      { kind: 'array', item: { kind: 'string' } },
      { kind: 'array', item: { kind: 'number' } },
    ],
    constraints: [{ kind: 'minItems', value: 1 }],
  };
  const baseDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: { a: { kind: 'string' } },
    required: [],
    additionalProperties: true,
  };
  const minPropsModelDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      x: {
        kind: 'reference',
        name: 'TBase',
        constraints: [{ kind: 'minProperties', value: 1 }],
      },
    },
    required: ['x'],
    additionalProperties: false,
  };

  const graph = createSchemaGraph({
    UnionArray: unionArrayDescriptor,
    TBase: baseDescriptor,
    MinPropsModel: minPropsModelDescriptor,
  });
  graph.seal();

  const compiled = compileDescriptors(
    { graphs: [graph], defaultValidation: true },
    { unknownFormats: 'error', language: 'ts', fastPath: 'all', specifiers: { values: { 'validation-runtime': runtimeModule } } },
  );
  assert.deepEqual(compiled.diagnostics.filter(d => d.severity === GolemDiagnosticSeverity.Error), []);

  const fns = await loadCompiledValidators(compiled.source, compiled.exports);
  const unionArrayNode = graph.nodeFor(unionArrayDescriptor, 'UnionArray');
  const minPropsNode = graph.nodeFor(minPropsModelDescriptor, 'MinPropsModel');
  assert.ok(unionArrayNode);
  assert.ok(minPropsNode);

  assert.ok(fns[unionArrayNode.codecId]([], true).length > 0, 'expected [] to be rejected by MinItems<1>');
  assert.deepEqual(fns[unionArrayNode.codecId](['a'], true), []);
  assert.deepEqual(fns[unionArrayNode.codecId]([1], true), []);

  assert.ok(fns[minPropsNode.codecId]({ x: {} }, true).length > 0, 'expected { x: {} } to be rejected by MinProperties<1>');
  assert.deepEqual(fns[minPropsNode.codecId]({ x: { a: 'x' } }, true), []);
});

test('9. Streaming stringify* skips intermediate wire allocation without wireOnlyJsonSchema and toWireFormat*Core avoids spread allocations', () => {
  const customSerde = {
    id: 'test:custom-raw',
    wireDescriptor: { kind: 'unknown' as const },
  };
  const eventDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      id: { kind: 'string' },
      payload: { kind: 'number', serde: customSerde },
      note: { kind: 'string' },
    },
    required: ['id', 'payload'],
    additionalProperties: false,
  };
  const graph = createSchemaGraph();
  internDescriptors(graph, [{ name: 'Event', descriptor: eventDescriptor, validation: true }]);
  graph.seal();
  const node = graph.nodeFor(eventDescriptor, 'Event');
  assert.ok(node);
  assert.equal(node.wireOnlyJsonSchema, undefined);

  const source = render(emitCodecRuntimeCode(graph, {
    validationLevel: true,
    validatorName: (id) => identifier(`v_${id.replace(/[^A-Za-z0-9_]/g, '_')}`),
    modelBases: { basesOf: () => [] },
    registerCodecs: false,
  }));

  const stringifyMatch = /export function stringifyEvent\([\s\S]*?\n\}/.exec(source);
  assert.ok(stringifyMatch, 'expected exported stringifyEvent');
  assert.equal(stringifyMatch[0].includes('const wire ='), false, 'stringify* must not allocate intermediate wire object without wireOnlyJsonSchema');
  assert.match(stringifyMatch[0], /return stringifyEventCore\(value as never\);/);

  const toWireCoreMatch = /function toWireFormatEventCore\([\s\S]*?\n\}/.exec(source);
  assert.ok(toWireCoreMatch, 'expected toWireFormatEventCore');
  assert.equal(toWireCoreMatch[0].includes('...('), false, 'toWireFormat*Core must not use spread throwaway objects for optional fields');
  assert.match(toWireCoreMatch[0], /defineModelProperty\(wire, "note",/);
});

test('10. Full validator parity: no double Array.isArray, no literal .some closure, hoisted formatTest', async () => {
  const schema = {
    type: 'object',
    properties: {
      tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
      status: { enum: ['open', 'closed', 'pending'] },
      createdAt: { type: 'string', format: 'date-time' },
    },
    required: ['tags', 'status', 'createdAt'],
    additionalProperties: false,
  };
  const mod = await compileValidatorModule({ roots: { item: schema } });
  const validate = mod.byRoot.item;

  assert.equal(mod.source.includes('.some(item => jsonEqual'), false, 'full validator must not allocate .some closure for primitive enums');
  assert.equal(mod.source.includes('checkFormat('), false, 'full validator must hoist formatTest instead of calling checkFormat');
  assert.match(mod.source, /formatTest\("date-time"\)/);
  assert.equal(/if \(!Array\.isArray\([^\n]*\)\)[\s\S]{0,200}?\}\s*\n\s*if \(Array\.isArray\(/.test(mod.source), false, 'full validator must not emit duplicate Array.isArray guard');

  assert.deepEqual(validate({ tags: ['a'], status: 'open', createdAt: '2026-01-01T00:00:00Z' }, true), []);
  const bad = validate({ tags: 'not-array', status: 'bad', createdAt: 'not-a-date' }, true);
  assert.deepEqual(
    bad.map(i => ({ path: i.path, code: i.code })),
    [
      { path: ['tags'], code: 'type' },
      { path: ['status'], code: 'literal' },
      { path: ['createdAt'], code: 'format' },
    ],
  );
});

test('11. Open small object validator (<= 4 fields) uses inline propertyIsEnumerable without Object.keys even with instanceFields', async () => {
  const schema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      count: { type: 'number' },
    },
    required: ['id'],
  };
  const mod = await compileValidatorModule({ roots: { openSmall: schema } });
  const validate = mod.byRoot.openSmall;

  assert.match(mod.source, /propertyIsEnumerable/);
  assert.equal(mod.source.includes('Object.keys('), false, 'open small object validator must not allocate Object.keys array');
  assert.deepEqual(validate({ id: 'abc', count: 3, extra: true }, true), []);
  assert.deepEqual(
    validate({ count: 'nope' }, true).map(i => ({ path: i.path, code: i.code })),
    [
      { path: ['id'], code: 'required' },
      { path: ['count'], code: 'type' },
    ],
  );
});

test('12. Standalone SDK split runtime: validator imports ../runtime/validation.js and esbuild bundle excludes ClientRuntime and fetch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), `golem-sdk-split-${tempCounter++}-`));
  try {
    const specPath = path.join(dir, 'pet.yaml');
    writeFileSync(specPath, `openapi: 3.1.0
info:
  title: Pet API
  version: 1.0.0
paths:
  /pets:
    post:
      operationId: createPet
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name:
                  type: string
                  minLength: 1
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id:
                    type: string
`);
    const outDir = path.join(dir, 'sdk');
    const generated = await generateOpenApi({
      input: specPath,
      output: outDir,
      name: 'PetClient',
      mode: 'standalone',
      profile: { validation: true },
    });
    writeGeneratedArtifacts(generated.artifacts);
    const validatorArtifact = generated.artifacts.find(a => a.path.includes('validators/') && a.path.endsWith('.generated.ts'));
    assert.ok(validatorArtifact, 'expected a generated validator file');
    assert.match(validatorArtifact.content, /\.\.\/runtime\/validation\.js/);
    assert.equal(validatorArtifact.content.includes('../runtime/runtime.js'), false, 'validator must import slim validation.js facade, not monolithic runtime.js');

    const bundled = await esbuild({
      entryPoints: [path.resolve(outDir, validatorArtifact.path)],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      write: false,
    });
    const bundleText = bundled.outputFiles[0].text;
    assert.equal(bundleText.includes('ClientRuntime'), false, 'validator bundle must not pull in ClientRuntime');
    assert.equal(/\bfetch\(/.test(bundleText), false, 'validator bundle must not pull in fetch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. Closed-object fast validator (is*): zero Object.keys, uses for..in + closedRequiredKeys/closedKeysMask, exact parity with validate* and 1 getter read per field', async () => {
  const allReqSchema = {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'number' },
    },
    required: ['a', 'b'],
    additionalProperties: false,
  };
  const withOptSchema = {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'number' },
      c: { type: 'boolean' },
    },
    required: ['a'],
    additionalProperties: false,
  };
  const mod = await compileValidatorModule({
    roots: { allReq: allReqSchema, withOpt: withOptSchema },
    fastPath: true,
  });

  // Extract the fast check functions referenced by `export const is_allReq` / `is_withOpt` and verify zero Object.keys and expected runtime helpers.
  const fastFnNames = [...mod.source.matchAll(/^export const is_(?:allReq|withOpt)\b[^=]*=\s*(\w+);/gm)].map(m => m[1]);
  assert.equal(fastFnNames.length, 2, 'expected two fast check exports');
  for (const fnName of fastFnNames) {
    const fnMatch = new RegExp(`^function ${fnName}\\([\\s\\S]*?\\n\\}`, 'm').exec(mod.source);
    assert.ok(fnMatch, `expected fast check function ${fnName}`);
    const fnSrc = fnMatch[0];
    assert.equal(fnSrc.includes('Object.keys('), false, `fast check must not call Object.keys:\n${fnSrc}`);
    assert.match(fnSrc, /for \(const \w+ in /);
  }
  assert.match(mod.source, /closedRequiredKeys\(/);
  assert.match(mod.source, /closedKeysMask\(/);

  const fieldsSym = Symbol.for('@exprtlabs/golem:modelFields');

  // Build representative instances: plain, IModel-like with program state, Object.create(null), inherited enumerable, non-enumerable, undefined extra.
  class ModelWithState {
    a = 'hi';
    b = 42;
    _internalState = 'ignored';
  }
  Object.defineProperty(ModelWithState.prototype, fieldsSym, { value: Object.freeze(['a', 'b']) });

  class ModelWithDeclaredExtra {
    a = 'hi';
    b = 42;
    extra = 'forbidden';
  }
  Object.defineProperty(ModelWithDeclaredExtra.prototype, fieldsSym, { value: Object.freeze(['a', 'b', 'extra']) });

  const nullProtoValid = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok', b: 1 });
  const nullProtoExtra = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok', b: 1, z: 9 });

  const inheritedProto = { inherited: 'from-proto' };
  const inheritedObj = Object.create(inheritedProto) as Record<string, unknown>;
  inheritedObj.a = 'ok';
  inheritedObj.b = 7;

  const nonEnumObj: Record<string, unknown> = { a: 'ok', b: 7 };
  Object.defineProperty(nonEnumObj, 'hidden', { value: 'secret', enumerable: false });

  const samples: readonly unknown[] = [
    { a: 'ok', b: 1 },
    { a: 'ok', b: 1, c: true },
    { a: 'ok' },
    { a: 'ok', b: 'wrong' },
    { a: 'ok', b: 1, extra: 'bad' },
    { a: 'ok', b: 1, extra: undefined },
    { a: 'ok', b: undefined },
    { b: 1 },
    {},
    null,
    [],
    new ModelWithState(),
    new ModelWithDeclaredExtra(),
    nullProtoValid,
    nullProtoExtra,
    inheritedObj,
    nonEnumObj,
  ];

  for (const root of ['allReq', 'withOpt'] as const) {
    const validate = mod.byRoot[root];
    const fast = mod.fastByRoot[root];
    for (const sample of samples) {
      assert.equal(
        fast(sample),
        validate(sample, false).length === 0,
        `fast(${root}) disagreed with validate(${root}) on ${JSON.stringify(sample)}`,
      );
    }
  }

  // Verify 1 getter read per declared field on valid objects for both all-required and optional closed schemas.
  let aReads = 0;
  let bReads = 0;
  const allReqGetters = {
    get a() { aReads++; return 'ok'; },
    get b() { bReads++; return 10; },
  };
  assert.equal(mod.fastByRoot.allReq(allReqGetters), true);
  assert.equal(aReads, 1);
  assert.equal(bReads, 1);

  let oaReads = 0;
  let obReads = 0;
  let ocReads = 0;
  const optGetters = {
    get a() { oaReads++; return 'ok'; },
    get b() { obReads++; return 20; },
    get c() { ocReads++; return false; },
  };
  assert.equal(mod.fastByRoot.withOpt(optGetters), true);
  assert.equal(oaReads, 1);
  assert.equal(obReads, 1);
  assert.equal(ocReads, 1);
});

test('14. Identity IObject parse(text) returns validated parseJson tree directly without fill*, while fromWireFormat detaches', (t: TestContext) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-identity-parse-',
    name: 'identity-parse',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(
    path.join(sourceRoot, 'item.model.ts'),
    `import type { IObject } from '@exprtlabs/golem/model';
export type TItem = IObject<{ id: string; count: number; tags: string[] }>;
`,
  );
  const result = generate({ root, profile: { validation: true } });
  const companion = result.artifacts.find(a => a.path.endsWith('item.model.generated.ts'));
  assert.ok(companion, 'expected generated companion');

  const parseMatch = /export function parseTItem\([\s\S]*?\n\}/.exec(companion.content);
  assert.ok(parseMatch, 'expected exported parseTItem');
  const parseSrc = parseMatch[0];
  assert.match(parseSrc, /if \(validates\) \{[\s\S]*?return wire as TItemFields;\s*\}/);
  assert.equal(parseSrc.includes('fillTItem'), false, 'identity parseTItem must not call fillTItem');

  const fromWireMatch = /export function fromWireFormatTItem\([\s\S]*?\n\}/.exec(companion.content);
  assert.ok(fromWireMatch, 'expected exported fromWireFormatTItem');
  assert.match(fromWireMatch[0], /decodeCheckedInput\(convertFromWireTItem, wire, options\)/);
});

test('15. Date-only models stream directly through stringify*Core with zero wire allocation or __golemAssertWireOnly_*, while constrained custom TSerde keeps wire validation', (t: TestContext) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-builtin-stream-',
    name: 'builtin-stream',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(
    path.join(sourceRoot, 'code-serde.ts'),
    `import type { MinLength } from '@exprtlabs/golem/tags';

export function serCode(v: number): string & MinLength<4> {
  return String(v) as string & MinLength<4>;
}
export function deserCode(v: string & MinLength<4>): number {
  return Number(v);
}
`,
  );
  fs.writeFileSync(
    path.join(sourceRoot, 'events.model.ts'),
    `import type { IObject } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { deserCode, serCode } from './code-serde.js';

export type TDateOnly = IObject<{ id: string; at: Date }>;
export type TCustomWire = IObject<{ id: string; code: number & TSerde<typeof serCode, typeof deserCode> }>;
`,
  );
  const result = generate({ root, profile: { validation: true } });
  const companion = result.artifacts.find(a => a.path.endsWith('events.model.generated.ts'));
  assert.ok(companion, 'expected generated companion');

  const dateStringify = /export function stringifyTDateOnly\([\s\S]*?\n\}/.exec(companion.content);
  assert.ok(dateStringify, 'expected exported stringifyTDateOnly');
  assert.equal(dateStringify[0].includes('const wire ='), false, 'Date-only stringify must not allocate intermediate wire object');
  assert.match(dateStringify[0], /return stringifyTDateOnlyCore\(value as never\);/);
  assert.equal(companion.content.includes('__golemAssertWireOnly_TDateOnly'), false, 'Date-only model must not emit __golemAssertWireOnly_TDateOnly');

  const customStringify = /export function stringifyTCustomWire\([\s\S]*?\n\}/.exec(companion.content);
  assert.ok(customStringify, 'expected exported stringifyTCustomWire');
  assert.match(customStringify[0], /const wire =/);
  assert.match(customStringify[0], /__golemAssertWireOnly_TCustomWire\(wire, options\);/);
});

test('16. Nested plain IObjects emit 1-line decode* and const init* = decode* with zero Object.keys IIFE', (t: TestContext) => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-identity-iobject-',
    name: 'identity-iobject',
    linkWorkspaceNodeModules: true,
  });
  fs.writeFileSync(
    path.join(sourceRoot, 'nested.model.ts'),
    `import type { IObject } from '@exprtlabs/golem/model';
export type TLeaf = IObject<{ name: string; count: number }>;
export type TParent = IObject<{ leaf: TLeaf; items: TLeaf[] }>;
`,
  );
  const result = generate({ root, profile: { validation: true } });
  const companion = result.artifacts.find(a => a.path.endsWith('nested.model.generated.ts'));
  assert.ok(companion, 'expected generated companion');

  const decodeLeaf = /function decodeTLeaf\([^\n]*\n?/.exec(companion.content);
  assert.ok(decodeLeaf, 'expected decodeTLeaf');
  assert.match(decodeLeaf[0], /^function decodeTLeaf\(value: unknown\): TLeafFields \{ const data = requireModelObject\(value, "TLeaf"\); return \(data\) as TLeafFields; \}/);
  assert.match(companion.content, /const initTLeaf = decodeTLeaf;/);

  const decodeParent = /function decodeTParent\([^\n]*\n?/.exec(companion.content);
  assert.ok(decodeParent, 'expected decodeTParent');
  assert.match(decodeParent[0], /^function decodeTParent\(value: unknown\): TParentFields \{ const data = requireModelObject\(value, "TParent"\); return \(data\) as TParentFields; \}/);
  assert.equal(decodeParent[0].includes('Object.keys'), false, 'decodeTParent must not contain Object.keys IIFE');
  assert.match(companion.content, /const initTParent = decodeTParent;/);
});
