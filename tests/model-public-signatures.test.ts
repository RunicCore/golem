import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';

import { generate } from '#model/generator';
import { buildModelProject, createModelProject, writeModelGolemYaml, writeModelSources } from './model-project.js';

// The codec and predicate live in their own module (RUNM1065); the preamble shifts every declaration in both files.
const priority = (preamble: string): Record<string, string> => ({
  'rules.ts': `${preamble}export function toWord(value: number): string { return String(value); }
export function fromWord(word: string): number { return Number(word); }
export function short(value: string): boolean { return value.length < 20; }
`,
  'task.model.ts': `${preamble}import { model, type IModel } from '@exprtlabs/golem/model';
import type { TSerde, TValidation } from '@exprtlabs/golem/tags';
import type { fromWord, short, toWord } from './rules.js';

export type TTask = IModel<{ title: string & TValidation<typeof short>; priority: number & TSerde<typeof toWord, typeof fromWord> }>;
export class Task extends model<TTask>() {}
`,
});

test('reformatting model and codec sources leaves every generated file unchanged', t => {
  const generated = (preamble: string) => {
    const { root, sourceRoot } = createModelProject(t, { prefix: 'golem-reformat-', name: null, linkWorkspaceNodeModules: true });
    writeModelSources(sourceRoot, priority(preamble));
    const result = generate({ root, profile: { validation: true } });
    return new Map(result.artifacts.map(artifact => [artifact.path.slice(root.length), artifact.content]));
  };
  const before = generated('');
  const after = generated('// A comment and blank lines shift every declaration.\n\n\n');
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  for (const [file, content] of before) assert.equal(after.get(file), content, file);
});

const CONSUMER = `import type { ModelFields } from '@exprtlabs/golem/model';
import { assert, fromWireFormat, parse, stringify, toWireFormat, validate, type WireFormat } from '@exprtlabs/golem/serde';
import type { TTask } from './task.model.js';

const task: ModelFields<TTask> = { title: 'a', priority: 1 };
export const text: string = stringify<TTask>(task, { validate: false });
export const wire: WireFormat<TTask> = toWireFormat<TTask>(task);
export const decoded: ModelFields<TTask> = fromWireFormat<TTask>(wire);
export const parsed: ModelFields<TTask> = parse<TTask>(text);
export function narrowed(value: unknown): ModelFields<TTask> { return validate<TTask>(value) ? value : assert<TTask>(value); }
// @ts-expect-error a title that is no string is no task
stringify<TTask>({ title: 1, priority: 1 });
`;

test('model companion functions take and return the model types, and assert returns a valid model and throws for another', async t => {
  const { root, sourceRoot } = createModelProject(t, { prefix: 'golem-public-signatures-', name: null, linkWorkspaceNodeModules: true });
  writeModelSources(sourceRoot, { ...priority(''), 'consumer.ts': CONSUMER });
  writeModelGolemYaml(root, { validation: true });
  await buildModelProject(root);
  const { assertTTask } = await import(path.join(root, 'build/__golem__/models/src/task.model.generated.js')) as { assertTTask(value: unknown): unknown };
  assert.deepEqual(assertTTask({ title: 'a', priority: 1 }), { title: 'a', priority: 1 });
  assert.throws(() => assertTTask({ title: 'a'.repeat(20), priority: 1 }), error => error instanceof LibError && error.kind === LibErrorKind.Validation);
});

test('model companion assert functions share one runtime helper', t => {
  // protects: F-129 generated code is lean: each assert function calls the shared helper and carries no check of its own
  const { root, sourceRoot } = createModelProject(t, { prefix: 'golem-assert-helper-', name: null, linkWorkspaceNodeModules: true });
  writeModelSources(sourceRoot, priority(''));
  const companion = generate({ root, profile: { validation: true } }).artifacts.find(artifact => artifact.path.endsWith('task.model.generated.ts'))?.content ?? '';
  assert.match(companion, /^export function assertTTask\(value: unknown, options\?: __GolemValidateOptions\): unknown \{\n  return __golemAssertModel_TTask\(value, options\);/m);
  assert.match(companion, /^function __golemAssertModel_TTask\(value: unknown, options\?: __GolemSerdeOptions\): unknown \{\n  assertModelValue\(value, options, /m);
});

test('a model file that declares only IObject types compiles under noUnusedLocals', async t => {
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-object-only-', name: null, linkWorkspaceNodeModules: true,
    compilerOptions: { noUnusedLocals: true, noUnusedParameters: true },
  });
  writeModelSources(sourceRoot, {
    'note.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
export type TAuthor = IObject<{ name: string & MinLength<1> }>;
export type TNote = IObject<{ text: string; author: TAuthor; at: Date }>;
`,
  });
  writeModelGolemYaml(root, { validation: true });
  await buildModelProject(root, ['--noEmit']);
});
