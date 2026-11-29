import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';

import { runPipeline } from '#golem/cli';
import { hasCoreRewriteSyntax, openRewriteProject } from '#golem/rewrite-host';
import * as ts from '#golem/typescript-ns';
import { golem as vitePlugin } from '#golem/vite';
import { createFixtureProject, writeGeneratedArtifacts } from './fixture-project.js';
import { createModelProject } from './model-project.js';
import { compileGeneratedSdk, generateMaterializedSdk } from './openapi/helpers.js';
import { workspace } from './support/process.js';

const SERDE = '@exprtlabs/golem/serde';
const MODEL = '@exprtlabs/golem/model';

function write(root: string, relative: string, text: string): void {
  writeGeneratedArtifacts([{ path: path.join(root, relative), content: text }]);
}

async function createRewriteFixture(t: TestContext, name: string): Promise<string> {
  const { root } = createModelProject(t, {
    prefix: 'golem-prefilter-',
    name,
    linkTypescript: true,
    packages: { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') },
    compilerOptions: { noEmit: true },
  });
  write(root, 'golem.yaml', 'version: 1\nvalidation: false\nmodel: {}\n');
  write(
    root,
    'src/money.model.ts',
    "import type { IModel } from '@exprtlabs/golem/model';\nexport type TMoney = IModel<{ currency: string; value: string }>;\n",
  );
  write(
    root,
    'src/task.model.ts',
    "import type { IModel } from '@exprtlabs/golem/model';\nexport type TTask = IModel<{ title: string }>;\n",
  );
  write(root, 'src/barrel.ts', `export { parse as myParse } from '${SERDE}';\n`);
  await runPipeline(path.join(root, 'golem.yaml'));
  return root;
}

test('hasCoreRewriteSyntax filters non-rewrite files and matches calls, instantiation expressions, and classes', () => {
  using session = new ts.ProgramSession({ cwd: workspace });
  const check = (source: string): boolean => hasCoreRewriteSyntax(ts, session.parseSourceFile('/virtual/test.ts', source));

  assert.equal(check('export const x = 1 + 2;'), false);
  assert.equal(check('export async function f(items: Array<string>): Promise<void> { void items; }'), false);
  assert.equal(check('export const cmp = a < b && c > d;'), false);

  assert.equal(check('parse<User>(text);'), true);
  assert.equal(check('myParse<User>(text);'), true);
  assert.equal(check('const fn = parse<User>;'), true);
  assert.equal(check('class Task extends model<TTask>() {}'), true);
  assert.equal(check('class SubTask extends Task {}'), true);
});

test('openRewriteProject skips non-Golem files via pre-filter while rewriting direct, aliased, and HOC sites', async (t) => {
  const root = await createRewriteFixture(t, 'prefilter');
  const project = await openRewriteProject({ cwd: root });
  t.after(() => project.close());

  // Files outside tsconfig.include with no Golem syntax (plain + generic type annotations only)
  const plainFile = path.join(root, 'outside/plain.test.ts');
  const genericTypesFile = path.join(root, 'outside/generics.test.ts');
  assert.equal(project.rewrite(plainFile, 'export const answer = 42;\n'), undefined);
  assert.equal(
    project.rewrite(genericTypesFile, 'export async function run(xs: Array<string>): Promise<Map<string, number>> { return new Map(xs.map((x, i) => [x, i])); }\n'),
    undefined,
  );

  // Direct parse<TMoney>(...) call
  const directFile = path.join(root, 'src/direct.ts');
  const directSource = `import { parse } from '${SERDE}';\nimport type { TMoney } from './money.model.js';\nexport const m = parse<TMoney>('{"currency":"USD","value":"1"}');\n`;
  write(root, 'src/direct.ts', directSource);
  const direct = project.rewrite(directFile, directSource);
  assert.ok(direct, 'direct parse<TMoney> is rewritten');
  assert.match(direct.code, /requireObjectCodec\(/);

  // Barrel-aliased myParse<TMoney>(...) call
  const aliasFile = path.join(root, 'src/aliased.ts');
  const aliasSource = `import { myParse } from './barrel.js';\nimport type { TMoney } from './money.model.js';\nexport const m = myParse<TMoney>('{"currency":"USD","value":"2"}');\n`;
  write(root, 'src/aliased.ts', aliasSource);
  const aliased = project.rewrite(aliasFile, aliasSource);
  assert.ok(aliased, 'barrel-aliased myParse<TMoney> is rewritten');
  assert.match(aliased.code, /requireObjectCodec\(/);

  // HOC class Task extends model<TTask>()
  const hocFile = path.join(root, 'src/task-class.ts');
  const hocSource = `import { model } from '${MODEL}';\nimport type { TTask } from './task.model.js';\nexport class Task extends model<TTask>() {}\n`;
  write(root, 'src/task-class.ts', hocSource);
  const hoc = project.rewrite(hocFile, hocSource);
  assert.ok(hoc, 'HOC class Task extends model<TTask>() is rewritten');
  assert.match(hoc.code, /modelBase\(/);
  assert.match(hoc.code, /registerIModelClass\(/);
});

test('codec-keys.json mtime cache serves repeated scans and invalidates when modified', async (t) => {
  const root = await createRewriteFixture(t, 'codec-keys-cache');
  const keysFile = path.join(root, '.golem/codec-keys.json');
  const useFile = path.join(root, 'src/use.ts');
  const useSource = `import { parse } from '${SERDE}';\nimport type { TMoney } from './money.model.js';\nexport const m = parse<TMoney>('{}');\n`;
  write(root, 'src/use.ts', useSource);

  const project = await openRewriteProject({ cwd: root });
  t.after(() => project.close());

  const originalKeys = JSON.parse(fs.readFileSync(keysFile, 'utf8')) as { version: number; keys: Record<string, string> };
  const moneyKey = Object.keys(originalKeys.keys).find((key) => key.endsWith('#TMoney'));
  assert.ok(moneyKey, 'codec-keys.json contains TMoney');
  const firstId = originalKeys.keys[moneyKey]!;

  const first = project.rewrite(useFile, useSource);
  assert.ok(first?.code.includes(firstId));

  // Second scan hits cache and returns identical codec id.
  const second = project.rewrite(useFile, useSource);
  assert.ok(second?.code.includes(firstId));

  // Update codec-keys.json with a new codec id and different size/mtime.
  const updatedId = `${firstId}_updated`;
  const updatedKeys = { ...originalKeys, keys: { ...originalKeys.keys, [moneyKey]: updatedId } };
  fs.writeFileSync(keysFile, JSON.stringify(updatedKeys, null, 2));
  const future = new Date(Date.now() + 2_000);
  fs.utimesSync(keysFile, future, future);

  project.changed([keysFile]);
  const third = project.rewrite(useFile, useSource);
  assert.ok(third?.code.includes(updatedId), 'updated codec-keys.json invalidates the mtime cache');
});

test('vite plugin closeBundle/closeWatcher releases cleanly and re-opens on subsequent transform', async (t) => {
  const root = await createRewriteFixture(t, 'vite-release');
  const plugin = vitePlugin();
  const configResolved = plugin.configResolved;
  assert.equal(typeof configResolved, 'function');
  if (typeof configResolved === 'function') {
    configResolved.call({} as never, { root } as never);
  }

  const useFile = path.join(root, 'src/use.ts');
  const useSource = `import { parse } from '${SERDE}';\nimport type { TMoney } from './money.model.js';\nexport const m = parse<TMoney>('{}');\n`;
  write(root, 'src/use.ts', useSource);
  const transformHook = plugin.transform;
  assert.equal(typeof transformHook, 'function');
  const ctx = { meta: { watchMode: false }, addWatchFile() {} } as never;

  const first = typeof transformHook === 'function' ? await transformHook.call(ctx, useSource, useFile) : undefined;
  assert.ok(first && typeof first === 'object' && 'code' in first && typeof first.code === 'string');
  assert.match(first.code, /requireObjectCodec\(/);

  // Release via closeBundle and closeWatcher — neither should throw.
  const closeBundle = plugin.closeBundle;
  const closeWatcher = plugin.closeWatcher;
  if (typeof closeBundle === 'function') closeBundle.call(ctx);
  if (typeof closeWatcher === 'function') closeWatcher.call(ctx);

  // Subsequent transform re-opens cleanly and produces the rewritten output.
  const second = typeof transformHook === 'function' ? await transformHook.call(ctx, useSource, useFile) : undefined;
  assert.ok(second && typeof second === 'object' && 'code' in second && typeof second.code === 'string');
  assert.match(second.code, /requireObjectCodec\(/);

  if (typeof closeWatcher === 'function') closeWatcher.call(ctx);
});

test('E5: standalone OpenAPI SDK emits split tree-shakable validator modules with shared helpers', async (t) => {
  const document = {
    openapi: '3.1.0',
    info: { title: 'SplitShop', version: '1' },
    paths: {
      '/pets': {
        get: {
          operationId: 'listPets',
          responses: {
            200: {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['pets', 'shelterAddress'],
                    additionalProperties: false,
                    properties: {
                      pets: { type: 'array', items: { type: 'string', minLength: 1 } },
                      shelterAddress: { $ref: '#/components/schemas/Address' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/orders': {
        post: {
          operationId: 'createOrder',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['shippingAddress', 'note'],
                  additionalProperties: false,
                  properties: {
                    shippingAddress: { $ref: '#/components/schemas/Address' },
                    note: { $ref: '#/components/schemas/OrderNote' },
                  },
                },
              },
            },
          },
          responses: {
            201: { description: 'created' },
          },
        },
      },
    },
    components: {
      schemas: {
        Address: {
          type: 'object',
          additionalProperties: false,
          required: ['street', 'postalCode'],
          properties: {
            street: { type: 'string', minLength: 2 },
            postalCode: { type: 'string', pattern: '^[0-9]{5}$' },
          },
        },
        OrderNote: {
          type: 'object',
          additionalProperties: false,
          required: ['giftWrap', 'memo'],
          properties: {
            giftWrap: { type: 'boolean' },
            memo: { type: 'string', pattern: '^ORDER-NOTE-[0-9]+$' },
          },
        },
      },
    },
  };

  const output = path.join(createFixtureProject(t, 'golem-sdk-split-'), 'sdk');
  const result = await generateMaterializedSdk(document, {
    output,
    name: 'SplitShop',
    profile: { validation: true, allowAny: false },
  });

  const relPaths = result.artifacts.map((artifact) => path.relative(output, artifact.path).split(path.sep).join('/'));
  assert.equal(relPaths.includes('validators.generated.ts'), false, 'monolithic validators.generated.ts is not emitted');
  assert.equal(relPaths.includes('validators/_shared.generated.ts'), true, 'shared validator chunk is emitted');
  assert.equal(relPaths.includes('validators/listPets.generated.ts'), true, 'listPets validator chunk is emitted');
  assert.equal(relPaths.includes('validators/createOrder.generated.ts'), true, 'createOrder validator chunk is emitted');

  const sharedSource = fs.readFileSync(path.join(output, 'validators/_shared.generated.ts'), 'utf8');
  const listPetsSource = fs.readFileSync(path.join(output, 'validators/listPets.generated.ts'), 'utf8');
  const createOrderSource = fs.readFileSync(path.join(output, 'validators/createOrder.generated.ts'), 'utf8');
  const listPetsCodec = fs.readFileSync(path.join(output, 'codecs/listPets.ts'), 'utf8');
  const createOrderCodec = fs.readFileSync(path.join(output, 'codecs/createOrder.ts'), 'utf8');

  // listPets validator chunk must NOT contain OrderNote validation logic.
  assert.equal(listPetsSource.includes('ORDER-NOTE-'), false, 'listPets validator has no OrderNote pattern');
  assert.equal(listPetsSource.includes('giftWrap'), false, 'listPets validator has no OrderNote fields');
  // createOrder validator chunk DOES contain OrderNote validation logic.
  assert.equal(createOrderSource.includes('ORDER-NOTE-'), true, 'createOrder validator has OrderNote pattern');

  // Codecs import ONLY their own operation's validator file.
  assert.match(listPetsCodec, /\.\.\/validators\/listPets\.generated\.js/);
  assert.doesNotMatch(listPetsCodec, /validators\.generated\.js|createOrder\.generated\.js|_shared\.generated\.js/);
  assert.match(createOrderCodec, /\.\.\/validators\/createOrder\.generated\.js/);
  assert.doesNotMatch(createOrderCodec, /validators\.generated\.js|listPets\.generated\.js|_shared\.generated\.js/);

  // Shared Address check is defined once in _shared and imported by both operations (zero duplication).
  assert.equal(sharedSource.includes('postalCode'), true, '_shared defines Address check');
  assert.equal(listPetsSource.includes('postalCode'), false, 'listPets does not duplicate Address check');
  assert.equal(createOrderSource.includes('postalCode'), false, 'createOrder does not duplicate Address check');
  assert.match(listPetsSource, /from "\.\/_shared\.generated\.js"/);
  assert.match(createOrderSource, /from "\.\/_shared\.generated\.js"/);

  // Compile and run both operations' validators end-to-end.
  const outDir = path.join(output, 'dist');
  compileGeneratedSdk(output, [], { strict: true, skipLibCheck: true, outDir });

  type OpValidator = (value: unknown, all: boolean) => readonly { readonly code: string; readonly path: readonly unknown[] }[];
  const listPetsValidators = await import(pathToFileURL(path.join(outDir, 'validators/listPets.generated.js')).href) as Record<string, OpValidator>;
  const createOrderValidators = await import(pathToFileURL(path.join(outDir, 'validators/createOrder.generated.js')).href) as Record<string, OpValidator>;

  const validateListPetsResponse = listPetsValidators.validate_listPets_response_200_application_json!;
  const validateCreateOrderInput = createOrderValidators.validate_createOrder_input!;

  assert.deepEqual(
    validateListPetsResponse({ pets: ['Miso'], shelterAddress: { street: 'Main St', postalCode: '12345' } }, true),
    [],
  );
  assert.deepEqual(
    validateListPetsResponse({ pets: ['Miso'], shelterAddress: { street: 'Main St', postalCode: 'bad' } }, true).map((i) => [i.code, i.path]),
    [['pattern', ['shelterAddress', 'postalCode']]],
  );

  assert.deepEqual(
    validateCreateOrderInput({
      body: {
        shippingAddress: { street: 'Oak Ave', postalCode: '90210' },
        note: { giftWrap: true, memo: 'ORDER-NOTE-42' },
      },
    }, true),
    [],
  );
  assert.deepEqual(
    validateCreateOrderInput({
      body: {
        shippingAddress: { street: 'Oak Ave', postalCode: '90210' },
        note: { giftWrap: true, memo: 'invalid' },
      },
    }, true).map((i) => [i.code, i.path]),
    [['pattern', ['body', 'note', 'memo']]],
  );
});
