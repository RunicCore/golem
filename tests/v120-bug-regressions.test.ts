import 'reflect-metadata';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BadRequestException, Body, Query, type ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import type { RuntimeResponseContract, ServerObject } from '@exprtlabs/golem/client';
import { ClientRuntime, addQueryParameter } from '@exprtlabs/golem/internal/client-runtime';
import { registerGeneratedModel, withoutInstanceState } from '@exprtlabs/golem/internal/model-runtime';
import { KNOWN_FORMATS, type JsonSchema } from '@exprtlabs/golem/internal/schema';
import { getValidator, validateInstance } from '@exprtlabs/golem/validation';
import { NestModelInterceptor } from '@exprtlabs/golem-ts-openapi/nest';
import { nestModelCodec } from '@exprtlabs/golem-ts-openapi/internal/nest-runtime';
import { lineAt } from '#golem/rewrite-host';
import { generate } from '#ts-openapi/generator';
import { isAssertionFormat } from '#ts-openapi/nest/json-schema-merge';
import { queryFieldTable } from '#ts-openapi/nest/query-fields';
import { decodeQueryField } from '#ts-openapi/runtime/query-decode';
import { createControllerFixture } from './fixture-templates/controllers/project.js';
import { documentOf, responseOf, responseSchema } from './golem-ts-openapi/openapi-document.js';
import { installCodecModel } from './register-codec-model.js';
import { registerPassThroughCodec } from './support/pass-through-codec.js';

function httpContext(klass: Function, handler: Function, request: object = {}, response: object = {}): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => klass,
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
}

// ---------------------------------------------------------------------------
// Bug 1 (P0): Recursive deepObject query DTO decoding
// ---------------------------------------------------------------------------
test('Bug 1: queryFieldTable collects nested deepObject properties with cycle guard and decodeQueryField decodes recursively', () => {
  const wireSchema: JsonSchema = {
    type: 'object',
    properties: {
      filter: {
        type: 'object',
        properties: {
          range: {
            type: 'object',
            properties: {
              min: { type: 'integer' },
              max: { type: 'number' },
              label: { type: 'string' },
            },
          },
        },
      },
      plainNested: {
        type: 'object',
        properties: {
          title: { type: 'string' },
        },
      },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            count: { type: 'integer' },
          },
        },
      },
      recursive: { $ref: '#/$defs/Node' },
    },
    $defs: {
      Node: {
        type: 'object',
        properties: {
          depth: { type: 'integer' },
          next: { $ref: '#/$defs/Node' },
        },
      },
    },
  };

  const table = queryFieldTable(wireSchema, () => undefined);
  assert.ok(table);
  // Flat string-only nested objects stay out of the table.
  assert.equal(table.plainNested, undefined);
  assert.ok(table.filter?.properties?.range?.properties?.min);
  assert.equal(table.filter?.properties?.range?.properties?.label, undefined);
  assert.ok(table.recursive?.properties?.depth);

  const decodedFilter = decodeQueryField(
    { range: { min: '10', max: '25.5', label: '100' } },
    table.filter,
  );
  assert.deepEqual(decodedFilter, { range: { min: 10, max: 25.5, label: '100' } });

  const decodedItems = decodeQueryField([{ count: '3' }, { count: '7' }], table.items);
  assert.deepEqual(decodedItems, [{ count: 3 }, { count: 7 }]);

  // Own __proto__ key stays a safe data property without mutating prototype.
  const protoInput = JSON.parse('{"__proto__":{"min":"42"},"range":{"min":"10"}}') as Record<string, unknown>;
  const decodedProto = decodeQueryField(protoInput, table.filter) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(decodedProto), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(decodedProto, '__proto__')?.value, { min: '42' });
});

// ---------------------------------------------------------------------------
// Bug 2 (P0): Empty null-prototype / class objects & arrays inside deepObject
// ---------------------------------------------------------------------------
test('Bug 2: addQueryParameter handles deepObject arrays and empty null-prototype or class objects', () => {
  const runtime = new ClientRuntime('Params', { baseUrl: 'https://api.test' });

  const deepQuery: string[] = [];
  addQueryParameter(runtime, deepQuery, 'filter', { tags: ['a', 'b'], nested: { ids: [1, 2] } }, 'deepObject', true, false);
  assert.deepEqual(deepQuery, [
    'filter[tags][0]=a',
    'filter[tags][1]=b',
    'filter[nested][ids][0]=1',
    'filter[nested][ids][1]=2',
  ]);

  class EmptyModel {}
  const emptyNullProtoQuery: string[] = [];
  addQueryParameter(runtime, emptyNullProtoQuery, 'filter', Object.create(null), 'form', true, false);
  assert.deepEqual(emptyNullProtoQuery, []);

  const emptyClassQuery: string[] = [];
  addQueryParameter(runtime, emptyClassQuery, 'filter', new EmptyModel(), 'form', true, false);
  assert.deepEqual(emptyClassQuery, []);

  // Non-plain special objects (Date, RegExp, TypedArray) still reject as non-primitives.
  assert.throws(() => addQueryParameter(runtime, [], 'when', new Date(), 'form', true, false), TypeError);
  assert.throws(() => addQueryParameter(runtime, [], 're', /abc/, 'form', true, false), TypeError);
  assert.throws(() => addQueryParameter(runtime, [], 'buf', new Uint8Array(0), 'form', true, false), TypeError);
});

// ---------------------------------------------------------------------------
// Bug 3 (P0): Operation-level OpenAPI servers forward matching serverVariables
// ---------------------------------------------------------------------------
test('Bug 3: ClientRuntime.url forwards matching options.serverVariables to operation-level servers', () => {
  const docServers: ServerObject[] = [
    {
      url: 'https://{region}.api.example/{version}',
      variables: {
        region: { default: 'eu', enum: ['eu', 'us'] },
        version: { default: 'v1' },
      },
    },
  ];
  const opServer: ServerObject = {
    url: 'https://{region}.uploads.example/{bucket}',
    variables: {
      region: { default: 'eu', enum: ['eu', 'us'] },
      bucket: { default: 'default-bucket' },
    },
  };
  const runtime = new ClientRuntime('Uploads', { serverVariables: { region: 'us', version: 'v2' } }, docServers);
  assert.equal(runtime.url('/files', [], opServer), 'https://us.uploads.example/default-bucket/files');

  const strictOpServer: ServerObject = {
    url: 'https://{region}.uploads.example',
    variables: { region: { default: 'eu', enum: ['eu'] } },
  };
  assert.throws(
    () => runtime.url('/files', [], strictOpServer),
    /server variable "region" must be one of eu; got "us"/,
  );
});

// ---------------------------------------------------------------------------
// Bug 4 (P0): Empty application/json response body throws SyntaxError; 204 returns undefined
// ---------------------------------------------------------------------------
test('Bug 4: empty 200 application/json response throws SyntaxError while 204 returns undefined', async () => {
  const runtime = new ClientRuntime('Json', { baseUrl: 'https://api.test' });
  const json200: RuntimeResponseContract = {
    status: '200',
    content: [{ contentType: 'application/json', framing: 'body' }],
    headers: [],
  };
  const json2xx: RuntimeResponseContract = {
    status: '2XX',
    content: [{ contentType: 'application/json', framing: 'body' }],
    headers: [],
  };

  await assert.rejects(
    () => runtime.readResponse('getItem', new Response('', { status: 200, headers: { 'content-type': 'application/json' } }), [json200]),
    SyntaxError,
  );
  await assert.rejects(
    () => runtime.readResponse('getItem', new Response('   ', { status: 200, headers: { 'content-type': 'application/json' } }), [json200]),
    SyntaxError,
  );

  const noContent = await runtime.readResponse<{ status: number; body: unknown }>(
    'deleteItem',
    new Response(null, { status: 204, headers: { 'content-type': 'application/json' } }),
    [json2xx],
  );
  assert.equal(noContent.status, 204);
  assert.equal(noContent.body, undefined);
});

// ---------------------------------------------------------------------------
// Bug 5 (P1): withoutInstanceState safe __proto__ copy & zero-copy fast path
// ---------------------------------------------------------------------------
test('Bug 5: withoutInstanceState returns the same reference when no state keys exist and copies __proto__ safely', () => {
  class CleanModel {
    public name = 'a';
  }
  registerGeneratedModel(CleanModel, { fields: ['name'] });

  const clean = new CleanModel();
  assert.strictEqual(withoutInstanceState(clean), clean, 'zero-copy fast path for clean model instance');

  const dirty = Object.assign(new CleanModel(), { transient: 'hidden' });
  const stripped = withoutInstanceState(dirty);
  assert.notStrictEqual(stripped, dirty);
  assert.deepEqual(stripped, { name: 'a' });

  const withProto = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  withProto.nested = dirty;
  const result = withoutInstanceState(withProto) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(result, '__proto__')?.value, { polluted: true });
  assert.deepEqual(result.nested, { name: 'a' });
});

// ---------------------------------------------------------------------------
// Bug 6 (P1): Single-element @Query('tags') array normalization vs strict @Body()
// ---------------------------------------------------------------------------
test('Bug 6: NestModelInterceptor normalizes single-element @Query arrays while keeping @Body arrays strict', () => {
  const id = 'TagItem_12000006';
  registerPassThroughCodec(id, {
    data: { nest: { count: { types: ['integer'] } } },
    fromWireFormat: (wire) => wire,
  });

  class QueryArrayController {
    list(_tags: unknown) { return undefined; }
    create(_tags: unknown) { return undefined; }
  }
  Query('tags')(QueryArrayController.prototype, 'list', 0);
  nestModelCodec(id, true)(QueryArrayController.prototype, 'list', 0);
  Body('tags')(QueryArrayController.prototype, 'create', 0);
  nestModelCodec(id, true)(QueryArrayController.prototype, 'create', 0);

  const interceptor = new NestModelInterceptor();

  // Single-element query object is normalized to a 1-element array and decoded.
  const singleQueryReq: { query: unknown } = { query: { tags: { count: '5' } } };
  interceptor.intercept(
    httpContext(QueryArrayController, QueryArrayController.prototype.list, singleQueryReq),
    { handle: () => of(undefined) },
  );
  assert.deepEqual(singleQueryReq.query, { tags: [{ count: 5 }] });

  // Missing @Query('tags') (undefined) is still rejected as 400.
  const missingQueryReq: { query: unknown } = { query: {} };
  assert.throws(
    () => interceptor.intercept(
      httpContext(QueryArrayController, QueryArrayController.prototype.list, missingQueryReq),
      { handle: () => of(undefined) },
    ),
    BadRequestException,
  );

  // Non-array @Body('tags') remains strictly rejected as 400.
  const nonArrayBodyReq: { body: unknown } = { body: { tags: { count: 5 } } };
  assert.throws(
    () => interceptor.intercept(
      httpContext(QueryArrayController, QueryArrayController.prototype.create, nonArrayBodyReq),
      { handle: () => of(undefined) },
    ),
    BadRequestException,
  );
});

// ---------------------------------------------------------------------------
// Bug 7 (P1): Format contract single source of truth (KNOWN_FORMATS)
// ---------------------------------------------------------------------------
test('Bug 7: isAssertionFormat matches KNOWN_FORMATS 1:1 with no drift', () => {
  for (const format of KNOWN_FORMATS) {
    assert.equal(isAssertionFormat(format), true, `expected KNOWN_FORMATS entry "${format}" to be an assertion format`);
  }
  assert.equal(isAssertionFormat('media-range'), true);
  for (const unimplemented of ['url', 'idn-email', 'idn-hostname', 'uri-template', 'custom-unknown']) {
    assert.equal(isAssertionFormat(unimplemented), false, `expected unimplemented format "${unimplemented}" not to be an assertion format`);
  }
});

// ---------------------------------------------------------------------------
// Bug 8 (P1): Nest overrideExisting: false & Map | null DTO schema shortcut
// ---------------------------------------------------------------------------
test('Bug 8: Nest overrideExisting: false only skips matching status and Map | null DTO accepts @ApiProperty schema', async (t: TestContext) => {
  const root = createControllerFixture(t, {
    prefix: 'golem-v120-bug8-',
    packageName: 'golem-v120-bug8-fixture',
    source: `
import { Controller, Get } from '@nestjs/common';
import { ApiBadRequestResponse, ApiProperty, ApiResponse } from '@nestjs/swagger';

class MapNullDto {
  @ApiProperty({ type: 'object', nullable: true })
  meta!: Map<string, number> | null;
}

@Controller('bug8')
export class Bug8Controller {
  @ApiResponse({ status: 429, description: 'rate limited' }, { overrideExisting: false })
  @ApiResponse({ status: 400, description: 'ignored duplicate 400' }, { overrideExisting: false })
  @ApiBadRequestResponse({ description: 'kept 400' })
  @Get()
  get(): MapNullDto {
    return { meta: null };
  }
}
`,
  });

  const result = await generate({
    root,
    output: path.join(root, 'openapi.json'),
    info: { title: 'Bug 8', version: '1' },
    profile: { validation: false },
  });
  const document = documentOf(result);
  assert.equal(responseOf(document, '/bug8', 'get', '400').description, 'kept 400');
  assert.equal(responseOf(document, '/bug8', 'get', '429').description, 'rate limited');
  const schema = responseSchema(document, '/bug8', 'get', '200');
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties?.meta);
});

// ---------------------------------------------------------------------------
// Bug 9 (P1): lineAt newline consistency with source-map.ts
// ---------------------------------------------------------------------------
test('Bug 9: lineAt counts CRLF, CR, LF, U+2028, and U+2029 consistently', () => {
  // "a\r\nb\rc\nd\u2028e\u2029f"
  // line 1: "a" (0..0), \r\n (1..2)
  // line 2: "b" (3), \r (4)
  // line 3: "c" (5), \n (6)
  // line 4: "d" (7), \u2028 (8)
  // line 5: "e" (9), \u2029 (10)
  // line 6: "f" (11)
  const text = 'a\r\nb\rc\nd\u2028e\u2029f';
  assert.equal(lineAt(text, 0, undefined), 1);
  assert.equal(lineAt(text, 3, undefined), 2);
  assert.equal(lineAt(text, 5, undefined), 3);
  assert.equal(lineAt(text, 7, undefined), 4);
  assert.equal(lineAt(text, 9, undefined), 5);
  assert.equal(lineAt(text, 11, undefined), 6);
});

// ---------------------------------------------------------------------------
// Bug 10 (P1): Instance rule evaluation prototype safety & cycle consistency
// ---------------------------------------------------------------------------
test('Bug 10: validateInstance avoids prototype leakage on absent optional fields and handles cycles cleanly', async () => {
  class ChildRuleModel {
    public label = 'bad';
  }
  await installCodecModel({
    constructor: ChildRuleModel,
    name: 'Bug10ChildRule',
    fields: ['label'],
    definitions: {
      Bug10ChildRule: {
        kind: 'object',
        required: ['label'],
        additionalProperties: false,
        properties: { label: { kind: 'string' } },
      },
    },
    conversion: {
      decode: (value) => Object.assign(new ChildRuleModel(), value as object),
      encode: (model) => model,
    },
  });

  const protoChild = new ChildRuleModel();
  getValidator(protoChild).extend({ label: () => 'prototype child rule ran' });

  class ParentModel {
    public name = 'ok';
    public optionalChild?: unknown;
  }
  // Attach a model with a failing rule onto the prototype for an absent optional field.
  Object.defineProperty(ParentModel.prototype, 'optionalChild', {
    value: protoChild,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  await installCodecModel({
    constructor: ParentModel,
    name: 'Bug10Parent',
    fields: ['name', 'optionalChild'],
    definitions: {
      Bug10Parent: {
        kind: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: { name: { kind: 'string' }, optionalChild: { kind: 'any' } },
      },
    },
    conversion: {
      decode: (value) => Object.assign(new ParentModel(), value as object),
      encode: (model) => model,
    },
  });

  // Absent optional field must NOT traverse the inherited prototype property.
  const parent = new ParentModel();
  assert.deepEqual(await validateInstance(parent), []);

  // Plain object cycle throws Serialization LibError cleanly.
  const cyclicPlain: Record<string, unknown> = {};
  cyclicPlain.self = cyclicPlain;
  parent.optionalChild = cyclicPlain;
  await assert.rejects(
    () => validateInstance(parent),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Serialization,
  );

  // Class instance cycle terminates cleanly without infinite recursion.
  class CyclicBox {
    public next?: CyclicBox;
  }
  const box = new CyclicBox();
  box.next = box;
  parent.optionalChild = box;
  assert.deepEqual(await validateInstance(parent), []);
});

test('Bug 1 (nested arrays): decodeQueryField decodes nested arrays recursively', () => {
  assert.deepEqual(
    decodeQueryField([['1', '2']], { types: [], item: { types: [], item: { types: ['number'] } } }),
    [[1, 2]],
  );
});
