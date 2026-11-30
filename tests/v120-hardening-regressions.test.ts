import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';

import { runPipeline } from '#golem/cli';
import { openRewriteProject } from '#golem/rewrite-host';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import type { ModelField, ModelInit } from '@exprtlabs/golem/model';
import { getIModelClass } from '@exprtlabs/golem/serde';
import {
  createObjectCodec,
  registerIModelClass,
  registerModelBase,
  requireIModelClass,
  withDiscriminatorValue,
} from '@exprtlabs/golem/internal/model-runtime';
import type { ModelTypeDescriptor } from '@exprtlabs/golem/internal/schema';
import { createSchemaGraph } from '@exprtlabs/golem/internal/schema-graph';
import { buildCodecValidationPlan } from '@exprtlabs/golem/internal/validation-plan';
import { compileDescriptors } from '@exprtlabs/golem/internal/validator-compiler';
import * as validation from '@exprtlabs/golem/validation';
import type { Validator } from '@exprtlabs/golem/validation';
import { writeGeneratedArtifacts } from './fixture-project.js';
import { buildModelProject, createModelProject } from './model-project.js';
import { installCodecModel } from './register-codec-model.js';
import { compileValidationPlan, compileValidatorModule } from './support/compiled-validators.js';
import { workspace } from './support/process.js';
import { stripTypes } from './support/run-module.js';

const runtimeModule = pathToFileURL(path.join(workspace, 'packages/golem/dist/runtime-validation.js')).href;
let tempCounter = 0;

async function loadCompiledSource(
  source: string,
  exportsMap: ReadonlyMap<string, string>,
): Promise<Readonly<Record<string, Validator>>> {
  const dir = mkdtempSync(path.join(tmpdir(), `golem-v120-hardening-${tempCounter++}-`));
  try {
    const file = path.join(dir, 'validators.mjs');
    writeFileSync(file, stripTypes(source));
    const mod = (await import(pathToFileURL(file).href)) as Readonly<Record<string, Validator>>;
    return Object.fromEntries([...exportsMap].map(([root, exported]) => [root, mod[exported]] as const));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function compileDirectGraph(
  graphs: readonly ReturnType<typeof createSchemaGraph>[],
  extraRoots?: ReadonlyMap<string, unknown>,
): Promise<Readonly<Record<string, Validator>>> {
  const result = compileDescriptors(
    {
      graphs,
      defaultValidation: true,
      ...(extraRoots === undefined ? {} : { extraRoots }),
    },
    {
      unknownFormats: 'warn',
      language: 'ts',
      specifiers: { values: { 'validation-runtime': runtimeModule } },
    },
  );
  const errors = result.diagnostics.filter(d => d.severity === GolemDiagnosticSeverity.Error);
  assert.equal(errors.length, 0, `compileDescriptors errors: ${errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
  return loadCompiledSource(result.source, result.exports);
}

// ---------------------------------------------------------------------------
// 1. Differential equivalence: Direct TS-to-IR vs JSON-Schema lowering
// ---------------------------------------------------------------------------

test('differential equivalence: direct TS-to-IR and JSON-Schema lowering agree on ok, issue.code, and issue.path', async () => {
  const addressDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      city: { kind: 'string', constraints: [{ kind: 'minLength', value: 2 }] },
      zip: { kind: 'string', constraints: [{ kind: 'pattern', value: '^[0-9]{5}$' }] },
    },
    required: ['city', 'zip'],
    additionalProperties: false,
  };

  const distinctUnionDescriptor: ModelTypeDescriptor = {
    kind: 'union',
    variants: [
      {
        kind: 'object',
        properties: { kind: { kind: 'literal', value: 'a' }, count: { kind: 'number', constraints: [{ kind: 'integer' }, { kind: 'minimum', value: 1 }] } },
        required: ['kind', 'count'],
        additionalProperties: false,
      },
      {
        kind: 'object',
        properties: { kind: { kind: 'literal', value: 'b' }, label: { kind: 'string', constraints: [{ kind: 'minLength', value: 1 }] } },
        required: ['kind', 'label'],
        additionalProperties: false,
      },
    ],
    discriminator: {
      propertyName: 'kind',
      variants: [{ values: ['a'] }, { values: ['b'] }],
    },
  };

  const overlappingUnionDescriptor: ModelTypeDescriptor = {
    kind: 'union',
    variants: [
      {
        kind: 'object',
        properties: { kind: { kind: 'literal', value: 'dup' }, x: { kind: 'number' } },
        required: ['kind', 'x'],
        additionalProperties: false,
      },
      {
        kind: 'object',
        properties: { kind: { kind: 'literal', value: 'dup' }, y: { kind: 'string' } },
        required: ['kind', 'y'],
        additionalProperties: false,
      },
    ],
    discriminator: {
      propertyName: 'kind',
      variants: [{ values: ['dup'] }, { values: ['dup'] }],
    },
  };

  const integerUnionDescriptor: ModelTypeDescriptor = {
    kind: 'union',
    variants: [{ kind: 'number' }, { kind: 'string' }],
    constraints: [{ kind: 'integer' }],
  };

  const serdeDateDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      at: { kind: 'number', serde: { id: 'epoch', wire: { kind: 'string', constraints: [{ kind: 'minLength', value: 1 }] } } },
    },
    required: ['at'],
    additionalProperties: false,
  };

  const compositeDescriptor: ModelTypeDescriptor = {
    kind: 'object',
    properties: {
      address: { kind: 'reference', name: 'DiffAddress' },
      distinct: distinctUnionDescriptor,
      overlapping: overlappingUnionDescriptor,
      intUnion: integerUnionDescriptor,
      optionalNote: { kind: 'union', variants: [{ kind: 'undefined' }, { kind: 'string', constraints: [{ kind: 'maxLength', value: 5 }] }] },
      pair: { kind: 'tuple', items: [{ kind: 'string' }, { kind: 'number', constraints: [{ kind: 'minimum', value: 0 }] }] },
      tags: { kind: 'array', item: { kind: 'string', constraints: [{ kind: 'minLength', value: 1 }] }, constraints: [{ kind: 'minItems', value: 1 }, { kind: 'uniqueItems' }] },
      serdeField: { kind: 'reference', name: 'DiffSerde' },
    },
    required: ['address', 'distinct', 'overlapping', 'intUnion', 'pair', 'tags', 'serdeField'],
    additionalProperties: false,
  };

  const graph = createSchemaGraph();
  graph.intern(addressDescriptor, 'DiffAddress');
  graph.intern(serdeDateDescriptor, 'DiffSerde');
  graph.intern(compositeDescriptor, 'DiffComposite');
  graph.seal();

  const compositeNode = [...graph.nodes.values()].find(n => n.kind !== 'reference' && n.name === 'DiffComposite');
  const serdeNode = [...graph.nodes.values()].find(n => n.kind !== 'reference' && n.name === 'DiffSerde');
  assert.ok(compositeNode);
  assert.ok(serdeNode);

  const directValidators = await compileDirectGraph([graph]);
  const plan = buildCodecValidationPlan(graph, [], {}, true);
  const schemaValidators = await compileValidationPlan(plan);

  const directModel = directValidators[compositeNode.codecId];
  const schemaModel = schemaValidators[compositeNode.codecId];
  const directWire = directValidators[`${compositeNode.codecId}#wire`];
  const schemaWire = schemaValidators[`${compositeNode.codecId}#wire`];
  assert.equal(typeof directModel, 'function');
  assert.equal(typeof schemaModel, 'function');
  assert.equal(typeof directWire, 'function');
  assert.equal(typeof schemaWire, 'function');

  const validModel = {
    address: { city: 'HCMC', zip: '70000' },
    distinct: { kind: 'a', count: 3 },
    overlapping: { kind: 'dup', x: 10 },
    intUnion: 42,
    pair: ['k', 0],
    tags: ['alpha', 'beta'],
    serdeField: { at: 1700000000 },
  };
  const validWire = {
    ...validModel,
    serdeField: { at: '1700000000' },
  };

  const modelCases: readonly unknown[] = [
    validModel,
    { ...validModel, address: { city: 'A', zip: 'bad' } },
    { ...validModel, distinct: { kind: 'a', count: 1.5 } },
    { ...validModel, distinct: { kind: 'unknown' } },
    { ...validModel, overlapping: { kind: 'dup', x: 1, y: 'both' } },
    { ...validModel, overlapping: { kind: 'dup', y: 'ok' } },
    { ...validModel, intUnion: 3.14 },
    { ...validModel, intUnion: 'not-an-int' },
    { ...validModel, intUnion: true },
    { ...validModel, optionalNote: 'too-long-string' },
    { ...validModel, pair: ['k', -1] },
    { ...validModel, pair: ['k'] },
    { ...validModel, tags: [] },
    { ...validModel, tags: ['a', 'a'] },
    { ...validModel, extra: 123 },
  ];

  const summarize = (issues: readonly { readonly code: string; readonly path: readonly (string | number)[] }[]) => ({
    ok: issues.length === 0,
    issues: issues.map(i => ({ code: i.code, path: i.path })),
  });

  for (const sample of modelCases) {
    for (const all of [false, true]) {
      assert.deepEqual(
        summarize(directModel(sample, all)),
        summarize(schemaModel(sample, all)),
        `model mismatch (all=${all}) for ${JSON.stringify(sample)}`,
      );
    }
  }

  for (const sample of [validWire, { ...validWire, serdeField: { at: '' } }, { ...validWire, serdeField: { at: 123 } }]) {
    for (const all of [false, true]) {
      assert.deepEqual(
        summarize(directWire(sample, all)),
        summarize(schemaWire(sample, all)),
        `wire mismatch (all=${all}) for ${JSON.stringify(sample)}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 2. validation: false node sharing a short name with a compiled node
// ---------------------------------------------------------------------------

test('validation: false node sharing a short name with a compiled node does not cause false ambiguity', async () => {
  const graphUnvalidated = createSchemaGraph();
  graphUnvalidated.intern(
    { kind: 'object', properties: { raw: { kind: 'string' } }, required: ['raw'], additionalProperties: false },
    'SharedName',
    false,
    false,
  );
  graphUnvalidated.seal();

  const graphValidated = createSchemaGraph();
  graphValidated.intern(
    { kind: 'object', properties: { value: { kind: 'number' } }, required: ['value'], additionalProperties: false },
    'SharedName',
    false,
    true,
  );
  graphValidated.intern(
    { kind: 'object', properties: { child: { kind: 'generated-model', id: 'SharedName' } }, required: ['child'], additionalProperties: false },
    'Holder',
    false,
    true,
  );
  graphValidated.seal();

  const holderNode = [...graphValidated.nodes.values()].find(n => n.kind !== 'reference' && n.name === 'Holder');
  assert.ok(holderNode);

  // Neither direct lowering nor plan building should throw an ambiguity error.
  const directValidators = await compileDirectGraph([graphUnvalidated, graphValidated]);
  const plan = buildCodecValidationPlan([graphUnvalidated, graphValidated], [], {}, true);
  const planValidators = await compileValidationPlan(plan);

  assert.deepEqual(directValidators[holderNode.codecId]({ child: { value: 42 } }, true), []);
  assert.deepEqual(planValidators[holderNode.codecId]({ child: { value: 42 } }, true), []);
  assert.equal(directValidators[holderNode.codecId]({ child: { value: 'bad' } }, true).length, 1);
  assert.equal(planValidators[holderNode.codecId]({ child: { value: 'bad' } }, true).length, 1);
});

// ---------------------------------------------------------------------------
// 3. Direct-lowered generated-model referencing an extraRoots schema
// ---------------------------------------------------------------------------

test('direct-lowered generated-model referencing an extraRoots schema routes cleanly through fallback', async () => {
  const graph = createSchemaGraph();
  graph.intern(
    {
      kind: 'object',
      properties: {
        ext: { kind: 'generated-model', id: 'ExternalWidget' },
      },
      required: ['ext'],
      additionalProperties: false,
    },
    'WrapperWithExtraRoot',
    false,
    true,
  );
  graph.seal();

  const wrapperNode = [...graph.nodes.values()].find(n => n.kind !== 'reference' && n.name === 'WrapperWithExtraRoot');
  assert.ok(wrapperNode);

  const extraRoots = new Map<string, unknown>([
    ['ExternalWidget', { type: 'object', required: ['sku'], additionalProperties: false, properties: { sku: { type: 'string', minLength: 3 } } }],
  ]);

  const validators = await compileDirectGraph([graph], extraRoots);
  const validateWrapper = validators[wrapperNode.codecId];
  assert.ok(validateWrapper);
  assert.deepEqual(validateWrapper({ ext: { sku: 'ABC' } }, true), []);
  assert.deepEqual(
    validateWrapper({ ext: { sku: 'X' } }, true).map(i => [i.code, i.path]),
    [['tooSmall', ['ext', 'sku']]],
  );
});

// ---------------------------------------------------------------------------
// 4. export default class Task extends model<TTask>() {} + anonymous + same-name collision
// ---------------------------------------------------------------------------

test('rewrite-scan resolves named default class, diagnoses anonymous default class, and disambiguates same-name classes across files', async (t: TestContext) => {
  const { root } = createModelProject(t, {
    prefix: 'golem-default-hoc-',
    name: 'default-hoc',
    linkTypescript: true,
    packages: { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') },
    compilerOptions: { noEmit: true },
  });
  const write = (rel: string, content: string): void => {
    writeGeneratedArtifacts([{ path: path.join(root, rel), content }]);
  };
  write('golem.yaml', 'version: 1\nvalidation: false\nmodel: {}\n');
  write('src/task.model.ts', "import type { IModel } from '@exprtlabs/golem/model';\nexport type TTask = IModel<{ title: string }>;\n");
  write('src/item.model.ts', "import type { IModel } from '@exprtlabs/golem/model';\nexport type TItem = IModel<{ code: string }>;\n");
  write(
    'src/default-task.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TTask } from './task.model.js';",
      'export default class Task extends model<TTask>() {}',
      '',
    ].join('\n'),
  );
  write(
    'src/use-default-task.ts',
    [
      "import { parse, stringify } from '@exprtlabs/golem/serde';",
      "import Task from './default-task.js';",
      'export const parsed = parse<Task>(\'{"title":"a"}\');',
      'export const text = stringify<Task>(parsed);',
      '',
    ].join('\n'),
  );
  write(
    'src/anon-default.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TTask } from './task.model.js';",
      'export default class extends model<TTask>() {}',
      '',
    ].join('\n'),
  );
  write(
    'src/item-a.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TItem } from './item.model.js';",
      'export class ItemView extends model<TItem>() {}',
      '',
    ].join('\n'),
  );
  write(
    'src/item-b.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TItem } from './item.model.js';",
      'export class ItemView extends model<TItem>() {}',
      '',
    ].join('\n'),
  );

  await runPipeline(path.join(root, 'golem.yaml'));
  const project = await openRewriteProject({ cwd: root });
  t.after(() => project.close());

  // 4a. Named default class works with parse<Task>() and stringify<Task>()
  const useFile = path.join(root, 'src/use-default-task.ts');
  const rewrittenUse = project.rewrite(useFile, fs.readFileSync(useFile, 'utf8'));
  assert.ok(rewrittenUse, 'use-default-task.ts should rewrite');
  assert.match(rewrittenUse.code, /requireObjectCodec\("TTask_[0-9a-f]{8}"\)\.parse\(/);
  assert.match(rewrittenUse.code, /construct: Task/);
  assert.match(rewrittenUse.code, /requireObjectCodec\("TTask_[0-9a-f]{8}"\)\.stringify\(/);

  // 4b. Anonymous default class emits a clear diagnostic
  const anonFile = path.join(root, 'src/anon-default.ts');
  const anonDiagnostics = project.diagnose(anonFile, fs.readFileSync(anonFile, 'utf8'));
  assert.ok(anonDiagnostics.some(d => d.code === 'RUNM1079' && /Name the class/.test(d.message)), `Expected RUNM1079 diagnostic, got: ${JSON.stringify(anonDiagnostics)}`);

  // 4c. Same-name classes across two files for one model get distinct qualified keys
  const itemAFile = path.join(root, 'src/item-a.ts');
  const itemBFile = path.join(root, 'src/item-b.ts');
  const rewrittenA = project.rewrite(itemAFile, fs.readFileSync(itemAFile, 'utf8'));
  const rewrittenB = project.rewrite(itemBFile, fs.readFileSync(itemBFile, 'utf8'));
  assert.ok(rewrittenA && rewrittenB);
  const matchA = /registerIModelClass\("([^"]+)", ItemView\)/.exec(rewrittenA.code);
  const matchB = /registerIModelClass\("([^"]+)", ItemView\)/.exec(rewrittenB.code);
  assert.ok(matchA && matchB);
  assert.notEqual(matchA[1], matchB[1], 'same-name classes in different files must have distinct registration keys');
  assert.match(matchA[1], /#[0-9a-f]{8}:ItemView$/);
  assert.match(matchB[1], /#[0-9a-f]{8}:ItemView$/);
});

// ---------------------------------------------------------------------------
// 5. Detached Model.parse throws TypeError & { construct: undefined } preserves class
// ---------------------------------------------------------------------------

test('detached Model.parse throws TypeError and { construct: undefined } still constructs subclass instance', () => {
  const id = 'DetachedParseModel_11223344';
  const Base = registerModelBase(id, {
    fields: ['title'],
    init: (self, values) => { Object.assign(self, values); },
    decode: (ctor, wire) => new (ctor as new (v: unknown) => object)(wire),
    profile: { validation: false },
  });
  createObjectCodec(id, {
    stringify: (value) => JSON.stringify(value),
    parse: (text, options) => {
      const parsed = JSON.parse(text) as unknown;
      const ctor = options?.construct;
      return ctor ? new (ctor as new (v: unknown) => object)(parsed) : parsed;
    },
    validate: () => true,
    assert: (v) => v,
    toWireFormat: (v) => v,
    fromWireFormat: (wire, options) => {
      const ctor = options?.construct;
      return ctor ? new (ctor as new (v: unknown) => object)(wire) : wire;
    },
  });

  class Task extends (Base as unknown as {
    new (values?: { title?: string }): { title: string };
    parse(text: string, options?: { construct?: unknown }): Task;
    fromWireFormat(wire: unknown, options?: { construct?: unknown }): Task;
  }) {}

  const { parse: detachedParse, fromWireFormat: detachedFromWire } = Task;
  assert.throws(() => detachedParse('{"title":"x"}'), TypeError);
  assert.throws(() => detachedFromWire({ title: 'x' }), TypeError);

  const fromParse = Task.parse('{"title":"hello"}', { construct: undefined });
  assert.ok(fromParse instanceof Task, 'Task.parse with { construct: undefined } still returns a Task instance');
  assert.equal(fromParse.title, 'hello');

  const fromWire = Task.fromWireFormat({ title: 'world' }, { construct: undefined });
  assert.ok(fromWire instanceof Task, 'Task.fromWireFormat with { construct: undefined } still returns a Task instance');
  assert.equal(fromWire.title, 'world');
});

// ---------------------------------------------------------------------------
// 6. Multi-class model<T>() clears default GolemModelBase registration
// ---------------------------------------------------------------------------

test('registering a multi-class # variant clears default GolemModelBase registration', () => {
  const id = 'MultiClassClearBase_aabbccdd';
  const Base = registerModelBase(id, {
    fields: ['name'],
    init: (self, values) => { Object.assign(self, values); },
    decode: (ctor, wire) => new (ctor as new (v: unknown) => object)(wire),
    profile: { validation: false },
  });
  assert.equal(getIModelClass(id), Base);

  class VariantA extends Base {}
  class VariantB extends Base {}
  registerIModelClass(`${id}#VariantA`, VariantA);
  registerIModelClass(`${id}#VariantB`, VariantB);

  assert.equal(getIModelClass(id), undefined, 'default GolemModelBase registration must be cleared');
  assert.throws(
    () => requireIModelClass(id),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.ValidationUnavailable,
  );
  assert.equal(getIModelClass(`${id}#VariantA`), VariantA);
  assert.equal(getIModelClass(`${id}#VariantB`), VariantB);
});

// ---------------------------------------------------------------------------
// 7. $id field on IModel appears in ModelField / ModelInit / ModelValidator
// ---------------------------------------------------------------------------

test('$-prefixed fields like $id are preserved in ModelField, ModelInit, and ModelValidator', async () => {
  interface DollarModelFields {
    $id: string;
    $type: string;
    createdAt: Date;
    pattern: RegExp;
  }

  // Compile-time type assertions: $id and $type must be assignable to ModelField<DollarModelFields>
  const dollarField1: ModelField<DollarModelFields> = '$id';
  const dollarField2: ModelField<DollarModelFields> = '$type';
  assert.equal(dollarField1, '$id');
  assert.equal(dollarField2, '$type');

  // ModelInit must preserve built-in classes like RegExp and accept $id
  const initValue: ModelInit<DollarModelFields> = {
    $id: 'doc-1',
    $type: 'article',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    pattern: /^abc$/,
  };
  assert.equal(initValue.$id, 'doc-1');

  class DollarModel {
    public $id = '';
    public $type = 'article';
    public constructor(values: Partial<DollarModelFields> = {}) {
      Object.assign(this, values);
    }
  }
  await installCodecModel({
    constructor: DollarModel,
    name: 'DollarFieldModel',
    fields: ['$id', '$type'],
    definitions: {
      DollarFieldModel: {
        kind: 'object',
        required: ['$id', '$type'],
        additionalProperties: false,
        properties: {
          $id: { kind: 'string', constraints: [{ kind: 'minLength', value: 3 }] },
          $type: { kind: 'string' },
        },
      },
    },
  });

  const instance = new DollarModel({ $id: 'a', $type: 'article' });
  const validator = validation.getValidator<Pick<DollarModelFields, '$id' | '$type'>, DollarModel>(instance);
  validator.messages({ '$id.tooSmall': '$id must be at least 3 chars' });
  assert.equal(await validator.validate(), false);
  assert.equal(validator.error('$id'), '$id must be at least 3 chars');
});

// ---------------------------------------------------------------------------
// 8. modes.ts fullKeyTest does not emit dead v[key]; read for unconstrained property
// ---------------------------------------------------------------------------

test('modes.ts fullKeyTest does not read or invoke getter for unconstrained bare property', async () => {
  const compiled = await compileValidatorModule({
    roots: {
      Envelope: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string' },
          header: {},
        },
      },
    },
  });

  // Emitted source should have `case "header": break;` with no dead `v[key];` read.
  assert.match(compiled.source, /case "header": break;/);

  let headerReads = 0;
  const value = {
    id: 'ok',
    get header(): string {
      headerReads += 1;
      return 'should-not-be-read';
    },
  };
  assert.deepEqual(compiled.byRoot.Envelope(value, true), []);
  assert.equal(headerReads, 0, 'getter on unconstrained bare property must not be invoked');
});

// ---------------------------------------------------------------------------
// 9. withDiscriminatorValue when discriminator property is 'toString'
// ---------------------------------------------------------------------------

test('withDiscriminatorValue writes discriminator even when property collides with Object.prototype', () => {
  const encoded = { amount: 100 };
  const tagged = withDiscriminatorValue(encoded, 'toString', 'payment') as Record<string, unknown>;
  assert.equal(Object.hasOwn(tagged, 'toString'), true);
  assert.equal(tagged.toString, 'payment');
  assert.equal(tagged.amount, 100);
});

// ---------------------------------------------------------------------------
// 10. ModelValidator.messages() nested dotted shorthand + ownersForIssue own-property guard
// ---------------------------------------------------------------------------

test('ModelValidator.messages() supports nested dotted shorthand and ownersForIssue ignores prototype getters', async () => {
  interface UserFields {
    user: { email: string };
  }
  class UserHolder {
    public user: { email: string };
    public constructor(values: UserFields) {
      this.user = values.user;
    }
  }
  await installCodecModel({
    constructor: UserHolder,
    name: 'NestedDottedMessageModel',
    fields: ['user'],
    definitions: {
      NestedDottedMessageModel: {
        kind: 'object',
        required: ['user'],
        additionalProperties: false,
        properties: {
          user: {
            kind: 'object',
            required: ['email'],
            additionalProperties: false,
            properties: {
              email: { kind: 'string', constraints: [{ kind: 'minLength', value: 5 }] },
            },
          },
        },
      },
    },
  });

  let protoReads = 0;
  Object.defineProperty(UserHolder.prototype, 'ghost', {
    get() {
      protoReads += 1;
      return { nested: true };
    },
    configurable: true,
  });

  try {
    const instance = new UserHolder({ user: { email: 'a@b' } });
    const validator = validation.getValidator<UserFields, UserHolder>(instance);
    validator.messages({ 'user.email.tooSmall': 'Nested email is too short' } as never);
    assert.equal(await validator.validate(), false);
    assert.deepEqual(validator.errorsFor(['user', 'email']), ['Nested email is too short']);
    assert.equal(protoReads, 0);
  } finally {
    Reflect.deleteProperty(UserHolder.prototype, 'ghost');
  }
});

// ---------------------------------------------------------------------------
// 11. Same-name model<T>() classes across two files in a parent model
// ---------------------------------------------------------------------------

test('Parent.fromWireFormat constructs the exact ItemView class from each file when two files share the class name', async (t: TestContext) => {
  const { root } = createModelProject(t, {
    prefix: 'golem-same-name-classes-',
    name: 'same-name-classes',
    linkTypescript: true,
    packages: { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') },
  });
  const write = (rel: string, content: string): void => {
    writeGeneratedArtifacts([{ path: path.join(root, rel), content }]);
  };
  write('golem.yaml', 'version: 1\nvalidation: true\nmodel: {}\n');
  write(
    'src/item.model.ts',
    "import type { IModel } from '@exprtlabs/golem/model';\nexport type TItem = IModel<{ code: string }>;\n",
  );
  write(
    'src/item-a.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TItem } from './item.model.js';",
      'export class ItemView extends model<TItem>() { readonly side = "a"; }',
      '',
    ].join('\n'),
  );
  write(
    'src/item-b.ts',
    [
      "import { model } from '@exprtlabs/golem/model';",
      "import type { TItem } from './item.model.js';",
      'export class ItemView extends model<TItem>() { readonly side = "b"; }',
      '',
    ].join('\n'),
  );
  write(
    'src/parent.model.ts',
    [
      "import { model, type IModel } from '@exprtlabs/golem/model';",
      "import type { ItemView as ItemViewA } from './item-a.js';",
      "import type { ItemView as ItemViewB } from './item-b.js';",
      'export type TParent = IModel<{ first: ItemViewA; second: ItemViewB }>;',
      'export class Parent extends model<TParent>() {}',
      '',
    ].join('\n'),
  );

  const built = await buildModelProject(root);
  assert.equal(built.code, 0, built.stderr);

  const [{ ItemView: ItemViewA }, { ItemView: ItemViewB }, { Parent }] = await Promise.all([
    import(pathToFileURL(path.join(root, 'build/item-a.js')).href) as Promise<{ readonly ItemView: new () => { readonly code: string; readonly side: string } }>,
    import(pathToFileURL(path.join(root, 'build/item-b.js')).href) as Promise<{ readonly ItemView: new () => { readonly code: string; readonly side: string } }>,
    import(pathToFileURL(path.join(root, 'build/parent.model.js')).href) as Promise<{
      readonly Parent: {
        fromWireFormat(wire: unknown): { readonly first: { readonly code: string; readonly side: string }; readonly second: { readonly code: string; readonly side: string } };
      };
    }>,
  ]);

  const parent = Parent.fromWireFormat({ first: { code: 'alpha' }, second: { code: 'beta' } });
  assert.ok(parent.first instanceof ItemViewA, 'first field must be an instance of item-a ItemView');
  assert.equal(parent.first instanceof ItemViewB, false);
  assert.equal(parent.first.side, 'a');
  assert.equal(parent.first.code, 'alpha');

  assert.ok(parent.second instanceof ItemViewB, 'second field must be an instance of item-b ItemView');
  assert.equal(parent.second instanceof ItemViewA, false);
  assert.equal(parent.second.side, 'b');
  assert.equal(parent.second.code, 'beta');
});

// ---------------------------------------------------------------------------
// 12. Anonymous/non-exported model with constraint-free TSerde under noUnusedLocals
// ---------------------------------------------------------------------------

test('anonymous nested model with constraint-free TSerde compiles cleanly under tsc --noUnusedLocals', async (t: TestContext) => {
  const { root } = createModelProject(t, {
    prefix: 'golem-unused-wire-',
    name: 'unused-wire',
    linkTypescript: true,
    packages: { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') },
    compilerOptions: { noUnusedLocals: true, noUnusedParameters: true },
  });
  const write = (rel: string, content: string): void => {
    writeGeneratedArtifacts([{ path: path.join(root, rel), content }]);
  };
  write('golem.yaml', 'version: 1\nvalidation: true\nmodel: {}\n');
  write(
    'src/codec.ts',
    [
      'export function serializeTag(value: bigint): string { return value.toString(); }',
      'export function deserializeTag(value: string): bigint { return BigInt(value); }',
      '',
    ].join('\n'),
  );
  write(
    'src/holder.model.ts',
    [
      "import type { IObject } from '@exprtlabs/golem/model';",
      "import type { TSerde } from '@exprtlabs/golem/tags';",
      "import type { serializeTag, deserializeTag } from './codec.js';",
      'type PlainBigInt = bigint & TSerde<typeof serializeTag, typeof deserializeTag>;',
      'export type THolder = IObject<{ meta: { count: PlainBigInt } }>;',
      '',
    ].join('\n'),
  );

  const built = await buildModelProject(root);
  assert.equal(built.code, 0, built.stderr);
});
