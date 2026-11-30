import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Type } from '@nestjs/common';
import { fileFixtureScope } from './fixture-project.js';
import { createModelProject } from './model-project.js';
import { build, importBuilt, write } from './support/build-project.js';
import { startNestApp } from './support/nest-app.js';
import { workspace } from './support/process.js';

const scope = fileFixtureScope();

function findGeneratedIn(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.includes('.generated.')) found.push(full);
    }
  };
  visit(directory);
  return found.sort();
}

const ITEMS_CONTROLLER = `import { Body, Controller, Post } from '@nestjs/common';
import type { IObject } from '@exprtlabs/golem/model';
import type { MinLength, Minimum } from '@exprtlabs/golem/tags';

export type CreateItemBody = IObject<{
  name: string & MinLength<2>;
  quantity: number & Minimum<1>;
}>;

export type CreatedItemResponse = IObject<{
  id: string;
  name: string;
  quantity: number;
}>;

@Controller('items')
export class ItemsController {
  @Post()
  create(@Body() body: CreateItemBody): CreatedItemResponse {
    return { id: 'item-1', name: body.name, quantity: body.quantity };
  }
}
`;

test('auto-discovers inline IObject DTOs in Nest controllers, emits strictly under .golem/models/, and runs NestModelInterceptor E2E', async (t) => {
  const { root } = createModelProject(t, {
    prefix: 'golem-controller-centralized-',
    name: 'controller-centralized',
    linkWorkspaceNodeModules: true,
    packages: {
      '@exprtlabs/golem-ts-openapi': path.join(workspace, 'packages/golem-ts-openapi'),
    },
    rootDir: 'src',
    include: ['src/**/*.ts'],
    compilerOptions: {
      declaration: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
  });

  // Note: NO `.controller.ts` in `model.suffixes`! Auto-discovery comes from ts-openapi linking.
  write(root, 'golem.yaml', [
    'version: 1',
    'validation: true',
    'model: {}',
    'ts-openapi:',
    '  docs:',
    '    - output: openapi.json',
    '      info:',
    '        title: Items API',
    '        version: 1.0.0',
    '  extensions:',
    '    nest: {}',
    '',
  ].join('\n'));
  write(root, 'src/items.controller.ts', ITEMS_CONTROLLER);

  const result = await build(root);
  assert.equal(result.exitCode, 0);

  // Zero *.generated.ts files anywhere inside src/.
  assert.deepEqual(findGeneratedIn(path.join(root, 'src')), []);

  // Controller DTO codec emitted strictly under .golem/models/.
  const centralized = findGeneratedIn(path.join(root, '.golem/models'));
  assert.ok(centralized.some((file) => file.endsWith('items.controller.generated.ts')));

  // OpenAPI document generated cleanly.
  const openapi = JSON.parse(fs.readFileSync(path.join(root, 'openapi.json'), 'utf8')) as { paths?: Record<string, unknown> };
  assert.ok(openapi.paths?.['/items']);

  // Boot Nest app with the built controller and exercise NestModelInterceptor E2E.
  const mod = await importBuilt(root, 'items.controller.js');
  const ItemsController = mod.ItemsController as Type;
  const errors: string[] = [];
  const app = await startNestApp([ItemsController], { errors });
  try {
    const baseUrl = await app.getUrl();

    const okResponse = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Widget', quantity: 3 }),
    });
    const okText = await okResponse.text();
    assert.equal(okResponse.status, 201, `expected 201, got ${okResponse.status}: ${okText} errors=${JSON.stringify(errors)}`);
    assert.deepEqual(JSON.parse(okText), { id: 'item-1', name: 'Widget', quantity: 3 });

    const invalidResponse = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', quantity: 0 }),
    });
    assert.equal(invalidResponse.status, 400, `got ${invalidResponse.status}: ${await invalidResponse.text()} errors=${JSON.stringify(errors)}`);
  } finally {
    await app.close();
  }
});

void scope;
