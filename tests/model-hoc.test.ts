import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isObservable } from 'mobx';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { model } from '@exprtlabs/golem/model';
import { getValidator } from '@exprtlabs/golem/validation';
import { fileFixtureScope } from './fixture-project.js';
import { createModelProject } from './model-project.js';
import { build, importBuilt, TSC, write } from './support/build-project.js';
import { command, workspace } from './support/process.js';

const scope = fileFixtureScope();

function findFiles(directory: string, predicate: (filename: string) => boolean): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && predicate(full)) found.push(full);
    }
  };
  visit(directory);
  return found.sort();
}

const TASK_MODEL_SOURCE = `import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
import { parse, stringify } from '@exprtlabs/golem/serde';

export type TTag = IModel<{
  label: string & MinLength<1>;
}>;

export class Tag extends model<TTag>() {
  format(): string {
    return \`#\${this.label}\`;
  }
}

export type TTask = IModel<{
  title: string & MinLength<1>;
  done: boolean;
  dueAt?: Date;
  tag?: Tag;
}>;

export class Task extends model<TTask>() {
  summary(): string {
    return \`\${this.title}:\${this.done ? 'done' : 'open'}\`;
  }
}

export class UrgentTask extends Task {
  priority = 'high';
}

export type TEvent = IModel<{
  kind: string;
  at: Date;
}>;

export abstract class BaseEvent extends model<TEvent>() {
  abstract describe(): string;
}

export class ClickEvent extends BaseEvent {
  describe(): string {
    return \`click:\${this.kind}\`;
  }
}

export type TShared = IModel<{
  code: string;
}>;

export class VariantA extends model<TShared>() {
  readonly variant = 'A';
}

export class VariantB extends model<TShared>() {
  readonly variant = 'B';
}

export type THolder = IModel<{
  a: VariantA;
  b: VariantB;
}>;

export class Holder extends model<THolder>() {}

export function standaloneParseTask(json: string): Task {
  return parse<Task>(json);
}

export function standaloneStringifyTask(task: Task): string {
  return stringify<Task>(task);
}
`;

test('calling model<T>() without build rewrite throws ValidationUnavailable', () => {
  assert.throws(
    () => {
      model<{ id: string }>();
    },
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.ValidationUnavailable,
  );
});

for (const rootDir of ['src', '.'] as const) {
  test(`zero-import model<T>() type-checks before generate and builds end-to-end with rootDir "${rootDir}"`, async (t) => {
    const { root } = createModelProject(t, {
      prefix: `golem-model-hoc-${rootDir === '.' ? 'dot' : rootDir}-`,
      name: `model-hoc-${rootDir === '.' ? 'dot' : rootDir}`,
      linkTypescript: true,
      packages: {
        '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model'),
        '@exprtlabs/golem-openapi-ts': path.join(workspace, 'packages/golem-openapi-ts'),
        mobx: path.join(workspace, 'node_modules/mobx'),
      },
      rootDir,
      include: ['src/**/*.ts'],
      compilerOptions: { declaration: true, sourceMap: true },
    });

    write(root, 'golem.yaml', [
      'version: 1',
      'validation: true',
      'model: {}',
      'openapi-ts:',
      '  extensions:',
      '    mobx: {}',
      '',
    ].join('\n'));
    write(root, 'src/task.model.ts', TASK_MODEL_SOURCE);

    // 1. Proves class Task extends model<TTask>() type-checks BEFORE golem generate (zero generated imports!).
    const preGenerateCheck = await command(root, process.execPath, [TSC, '-p', 'tsconfig.json', '--noEmit'], { allowFailure: true });
    assert.equal(preGenerateCheck.code, 0, `Pre-generate tsc --noEmit failed:\n${preGenerateCheck.stdout}\n${preGenerateCheck.stderr}`);

    // 2. Build with golem build.
    const result = await build(root);
    assert.equal(result.exitCode, 0);

    // 3. Zero *.generated.ts in src/; generated files live strictly under .golem/models/.
    assert.deepEqual(findFiles(path.join(root, 'src'), (file) => file.includes('.generated.')), []);
    const centralized = findFiles(path.join(root, '.golem/models'), (file) => file.endsWith('.ts'));
    assert.ok(centralized.some((file) => file.endsWith('task.model.generated.ts')));

    // 4. Clean .d.ts emitted without BaseModel or .generated imports.
    const relJs = rootDir === 'src' ? 'task.model.js' : 'src/task.model.js';
    const relDts = rootDir === 'src' ? 'task.model.d.ts' : 'src/task.model.d.ts';
    const dts = fs.readFileSync(path.join(root, 'build', relDts), 'utf8');
    assert.doesNotMatch(dts, /BaseModel|\.generated/);

    // 5. Runtime behavior of the built module.
    const mod = await importBuilt(root, relJs);
    const Tag = mod.Tag as typeof import('@exprtlabs/golem/model').model extends never ? never : any;
    const Task = mod.Task as any;
    const UrgentTask = mod.UrgentTask as any;
    const ClickEvent = mod.ClickEvent as any;
    const VariantA = mod.VariantA as any;
    const VariantB = mod.VariantB as any;
    const Holder = mod.Holder as any;
    const standaloneParseTask = mod.standaloneParseTask as (json: string) => any;
    const standaloneStringifyTask = mod.standaloneStringifyTask as (task: any) => string;

    // Constructor + nested IModel init
    const constructed = new Task({ title: 'Ship v1.2', done: false, tag: { label: 'release' } });
    assert.ok(constructed instanceof Task);
    assert.equal(constructed.summary(), 'Ship v1.2:open');
    assert.ok(constructed.tag instanceof Tag);
    assert.equal(constructed.tag.format(), '#release');

    // Static parse / fromWireFormat / stringify / toWireFormat / validate / assert
    const dueIso = '2026-12-01T10:00:00.000Z';
    const wire = { title: 'Write docs', done: true, dueAt: dueIso, tag: { label: 'docs' } };
    const parsed = Task.parse(JSON.stringify(wire));
    assert.ok(parsed instanceof Task);
    assert.equal(parsed.summary(), 'Write docs:done');
    assert.ok(parsed.dueAt instanceof Date);
    assert.equal(parsed.dueAt.toISOString(), dueIso);
    assert.ok(parsed.tag instanceof Tag);
    assert.equal(parsed.tag.format(), '#docs');

    const fromWire = Task.fromWireFormat(wire);
    assert.ok(fromWire instanceof Task);
    assert.equal(fromWire.title, 'Write docs');

    const json = Task.stringify(parsed);
    assert.deepEqual(JSON.parse(json), wire);
    assert.deepEqual(Task.toWireFormat(parsed), wire);

    assert.equal(Task.validate(parsed), true);
    assert.equal(Task.validate({ title: '', done: true }), false);
    assert.equal(Task.assert(parsed), parsed);
    assert.throws(() => Task.assert({ title: '', done: true }), (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation);

    // Standalone parse<Task> / stringify<Task>
    const standalone = standaloneParseTask(json);
    assert.ok(standalone instanceof Task);
    assert.equal(standalone.summary(), 'Write docs:done');
    assert.deepEqual(JSON.parse(standaloneStringifyTask(standalone)), wire);

    // getValidator + MobX enhanceValidatorWithMobX
    const validator = getValidator(constructed);
    assert.equal(await validator.validate(), true);
    assert.equal(isObservable(validator), true);

    // Subclass inheritance
    const urgent = UrgentTask.parse(JSON.stringify({ title: 'Hotfix', done: false }));
    assert.ok(urgent instanceof UrgentTask);
    assert.ok(urgent instanceof Task);
    assert.equal(urgent.summary(), 'Hotfix:open');

    // Abstract base class
    const click = ClickEvent.parse(JSON.stringify({ kind: 'button', at: dueIso }));
    assert.ok(click instanceof ClickEvent);
    assert.equal(click.describe(), 'click:button');
    assert.ok(click.at instanceof Date);

    // Multiple classes extending model<TShared>() (<id>#VariantA, <id>#VariantB)
    const holder = Holder.parse(JSON.stringify({ a: { code: 'x' }, b: { code: 'y' } }));
    assert.ok(holder instanceof Holder);
    assert.ok(holder.a instanceof VariantA);
    assert.ok(holder.b instanceof VariantB);
    assert.equal(holder.a.variant, 'A');
    assert.equal(holder.b.variant, 'B');
  });
}

// Keep scope referenced for cleanup on file exit.
void scope;
