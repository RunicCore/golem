import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveProfile } from '@exprtlabs/golem/generator-api';
import { applyRewrites } from '#golem/rewrite';
import { loadRewriteParticipants } from '#golem/rewrite-participant';
import { scanProject, type ProgramScan } from '#golem/rewrite-scan';
import { generate as generateModels } from '#model/generator';
import { generate as generateOpenApi } from '#ts-openapi/generator';
import { plan } from '#ts-openapi/plan';
import { defaultModelOutput } from '@exprtlabs/golem-model/plan';
import { LibError } from '@exprtlabs/golem/errors';
import { getRunicRouteCodecSpec, registerRunicRouteCodec } from '@exprtlabs/golem-ts-openapi/internal/runic-runtime';
import { decodeRunicQuery, getRunicRouteCodec } from '@exprtlabs/golem-ts-openapi/runic';
import { writeGeneratedArtifacts, type FixtureScope } from '../fixture-project.js';
import { createControllerFixture } from '../fixture-templates/controllers/project.js';
import { documentOf } from '../golem-ts-openapi/openapi-document.js';
import { registerPassThroughCodec } from '../support/pass-through-codec.js';
import { workspace } from '../support/process.js';

const RUNIC_CORE_PACKAGE_JSON = `${JSON.stringify({
  name: '@runic/core',
  version: '0.0.0',
  type: 'module',
  exports: {
    '.': { types: './http.d.ts', default: './http.js' },
    './http': { types: './http.d.ts', default: './http.js' },
  },
}, null, 2)}\n`;

const RUNIC_CORE_HTTP_DTS = `export declare function Controller(prefix?: string | string[] | { path?: string | string[]; version?: string | string[] }): ClassDecorator;
export declare function Get(path?: string | string[]): MethodDecorator;
export declare function Post(path?: string | string[]): MethodDecorator;
export declare function Put(path?: string | string[]): MethodDecorator;
export declare function Patch(path?: string | string[]): MethodDecorator;
export declare function Delete(path?: string | string[]): MethodDecorator;
export declare function Head(path?: string | string[]): MethodDecorator;
export declare function Options(path?: string | string[]): MethodDecorator;
export declare function All(path?: string | string[]): MethodDecorator;
export declare function HttpCode(statusCode: number): MethodDecorator;
export declare function Header(name: string, value: string): MethodDecorator;
export declare function Body(property?: string): ParameterDecorator;
export declare function Query(property?: string): ParameterDecorator;
export declare function Param(property?: string): ParameterDecorator;
export declare function Headers(property?: string): ParameterDecorator;
export declare function ApiExcludeEndpoint(disable?: boolean): MethodDecorator;
export declare function ApiExcludeController(disable?: boolean): ClassDecorator;
export declare function ApiBadRequestResponse(options?: Record<string, unknown>): MethodDecorator & ClassDecorator;
export declare function ApiOkResponse(options?: Record<string, unknown>): MethodDecorator & ClassDecorator;
export declare function ApiResponse(options?: Record<string, unknown>): MethodDecorator & ClassDecorator;
export declare function ApiOperation(options?: Record<string, unknown>): MethodDecorator;
export declare function ApiTags(...tags: string[]): MethodDecorator & ClassDecorator;
`;

const RUNIC_CORE_FILES: Readonly<Record<string, string>> = {
  'node_modules/@runic/core/package.json': RUNIC_CORE_PACKAGE_JSON,
  'node_modules/@runic/core/http.d.ts': RUNIC_CORE_HTTP_DTS,
  'node_modules/@runic/core/http.js': 'export {};\n',
};

const RUNIC_PARTICIPANTS = Object.fromEntries(await Promise.all((['error', 'warn'] as const).map(async (nonModelInputs) => [
  nonModelInputs,
  await loadRewriteParticipants([{
    package: '@exprtlabs/golem-ts-openapi',
    block: 'ts-openapi',
    name: 'runic',
    entry: path.join(workspace, 'packages/golem-ts-openapi/dist/runic/rewrite-participant.js'),
    options: { nonModelInputs },
  }]),
] as const))) as Record<'error' | 'warn', Awaited<ReturnType<typeof loadRewriteParticipants>>>;

function runicProject(t: FixtureScope, files: Readonly<Record<string, string>>): string {
  // Use default links ('nest-declarations') so node_modules is a real temp directory and @runic/core stays isolated inside the fixture.
  const root = createControllerFixture(t, {
    prefix: 'golem-runic-ext-',
    files: {
      'golem.yaml': 'version: 1\nts-openapi:\n  extensions:\n    runic: {}\nmodel: {}\n',
      ...RUNIC_CORE_FILES,
      ...files,
    },
  });
  writeGeneratedArtifacts(generateModels({ root, profile: { validation: true } }).artifacts);
  return root;
}

function scanRunic(root: string, nonModelInputs: 'error' | 'warn' = 'error'): ProgramScan {
  return scanProject({
    root,
    participants: RUNIC_PARTICIPANTS[nonModelInputs],
    boundary: { root, directory: root, output: defaultModelOutput(root), suffixes: ['.model.ts', '.models.ts'] },
    configFile: path.join(root, 'tsconfig.json'),
    codecKeysFile: path.join(root, '.golem/codec-keys.json'),
  });
}

function rewritten(root: string, result: ProgramScan, relative: string): string {
  const entry = result.files.get(relative);
  assert.ok(entry, `${relative} has rewrites`);
  return applyRewrites(fs.readFileSync(path.join(root, relative), 'utf8'), entry).code;
}

function codecIdOf(root: string, file: string, name: string): string {
  const keys = fs.readFileSync(path.join(root, '.golem/codec-keys.json'), 'utf8');
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const id = new RegExp(`${escaped}#${name}": "([^"]+)"`).exec(keys)?.[1];
  assert.ok(id, `${file}#${name} has a codec key`);
  return id;
}

const SHARED_CONTROLLER_BODY = `
export interface CreateOrderInput {
  readonly amount: number;
  readonly currency: string;
}

export interface ListOrdersQuery {
  readonly page?: number;
  readonly status?: string;
}

export interface OrderRecord {
  readonly id: string;
  readonly amount: number;
}

@Controller('orders')
export class OrdersController {
  @Get(':id')
  @Header('X-Order-Source', 'core')
  @ApiBadRequestResponse({ description: 'Invalid order id' })
  findOne(
    @Param('id') id: string,
    @Query() query: ListOrdersQuery,
    @Headers('x-trace') trace?: string,
  ): Promise<OrderRecord> {
    void id;
    void query;
    void trace;
    throw new Error('unused');
  }

  @Post()
  @HttpCode(202)
  @ApiBadRequestResponse({ description: 'Invalid order payload' })
  create(@Body() input: CreateOrderInput): OrderRecord {
    return { id: 'ord_1', amount: input.amount };
  }

  @Get('internal/health')
  @ApiExcludeEndpoint()
  hidden(): string {
    return 'ok';
  }
}
`;

test('OpenAPI 3.1.2 generation produces identical output for a @runic/core/http controller and an equivalent @nestjs/common + @nestjs/swagger controller', async (t: TestContext) => {
  const runicSource = `import {
  ApiBadRequestResponse,
  ApiExcludeEndpoint,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
} from '@runic/core/http';
${SHARED_CONTROLLER_BODY}`;

  const nestSource = `import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBadRequestResponse, ApiExcludeEndpoint } from '@nestjs/swagger';
${SHARED_CONTROLLER_BODY}`;

  const runicRoot = createControllerFixture(t, {
    prefix: 'golem-runic-openapi-parity-',
    packageName: 'golem-runic-openapi-parity',
    sourceFile: 'src/orders.controller.ts',
    source: runicSource,
    files: RUNIC_CORE_FILES,
  });

  const nestRoot = createControllerFixture(t, {
    prefix: 'golem-nest-openapi-parity-',
    packageName: 'golem-nest-openapi-parity',
    sourceFile: 'src/orders.controller.ts',
    source: nestSource,
  });

  const runicDoc = documentOf(await generateOpenApi({
    root: runicRoot,
    output: path.join(runicRoot, 'openapi.json'),
    openapiVersion: '3.1.2',
    framework: 'runic',
    info: { title: 'Orders API', version: '1.0.0' },
    profile: { validation: false },
  }));

  const nestDoc = documentOf(await generateOpenApi({
    root: nestRoot,
    output: path.join(nestRoot, 'openapi.json'),
    openapiVersion: '3.1.2',
    info: { title: 'Orders API', version: '1.0.0' },
    profile: { validation: false },
  }));

  assert.equal(runicDoc.openapi, '3.1.2');
  assert.equal(runicDoc.paths['/orders/internal/health'], undefined, '@ApiExcludeEndpoint omits hidden route');
  assert.deepEqual(runicDoc, nestDoc);
});

const RUNIC_MODELS_SOURCE = `import { model, type IModel } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';

export type TOrder = IModel<{ id: string; amount: number }>;
export class Order extends model<TOrder>() {}
export type TOrderInput = IModel<{ amount: number; note: string }>;
export type TOrderFilter = IModel<{ limit?: number; active?: boolean }>;
export type TTraceHeaders = IModel<{ 'x-trace': string; 'x-retry'?: number }>;
export type TCircle = IModel<{ kind: 'circle'; radius: number }>;
export type TRect = IModel<{ kind: 'rect'; width: number }>;
export type TShape = (TCircle | TRect) & Discriminator<'kind'>;
`;

test('rewriteRunicFile emits bottom-of-class registerRunicRouteCodec calls with per-parameter arrays, field names, and zero Reflect metadata', (t: TestContext) => {
  const controllerPath = 'src/orders.controller.ts';
  const root = runicProject(t, {
    'src/order.model.ts': RUNIC_MODELS_SOURCE,
    [controllerPath]: `import { Body, Controller, Get, Headers, Post, Query } from '@runic/core/http';
import { Order, type TOrder, type TOrderFilter, type TOrderInput, type TShape, type TTraceHeaders } from './order.model.js';

@Controller('orders')
export class OrdersController {
  @Post()
  create(@Body() input: TOrderInput, @Headers() headers: TTraceHeaders): TOrder {
    void input;
    void headers;
    return { id: '1', amount: 10 };
  }

  @Get()
  async list(@Query() filter: TOrderFilter): Promise<Order[]> {
    void filter;
    return [];
  }

  @Post('batch')
  createBatch(@Body() inputs: TOrderInput[]): number {
    return inputs.length;
  }

  @Post('shape')
  shape(@Body() shape: TShape): number {
    void shape;
    return 1;
  }

  @Post('field')
  oneField(@Body('user') input: TOrderInput, @Query('filter') filter: TOrderFilter): number {
    void input;
    void filter;
    return 1;
  }

  @Post('multi')
  multiBody(@Body('a') a: TOrderInput, @Body('b') b: TOrderFilter): number {
    void a;
    void b;
    return 1;
  }
}
`,
  });

  const result = scanRunic(root, 'error');
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, controllerPath);
  const orderId = codecIdOf(root, 'src/order.model.ts', 'TOrder');
  const orderClassId = codecIdOf(root, 'src/order.model.ts', 'Order');
  const inputId = codecIdOf(root, 'src/order.model.ts', 'TOrderInput');
  const filterId = codecIdOf(root, 'src/order.model.ts', 'TOrderFilter');
  const headersId = codecIdOf(root, 'src/order.model.ts', 'TTraceHeaders');
  const circleId = codecIdOf(root, 'src/order.model.ts', 'TCircle');
  const rectId = codecIdOf(root, 'src/order.model.ts', 'TRect');

  assert.ok(code.includes("import '../.golem/models/src/order.model.generated.js';"));
  assert.ok(code.includes("import { registerRunicRouteCodec as __golem_registerRunicRouteCodec } from '@exprtlabs/golem-ts-openapi/internal/runic-runtime';"));

  assert.doesNotMatch(code, /Reflect\.defineMetadata|design:paramtypes|nestModelCodec|nestModelReturn|nestModelHeaders/);

  const expectedCreate = `__golem_registerRunicRouteCodec(OrdersController, "create", ${JSON.stringify({
    body: [{ kind: 'codec', paramIndex: 0, id: inputId, array: false }],
    headers: [{ kind: 'codec', paramIndex: 1, id: headersId, array: false }],
    returns: { id: orderId, array: false },
  })});`;
  const expectedList = `__golem_registerRunicRouteCodec(OrdersController, "list", ${JSON.stringify({
    query: [{ kind: 'codec', paramIndex: 0, id: filterId, array: false }],
    returns: { id: orderClassId, array: true },
  })});`;
  const expectedBatch = `__golem_registerRunicRouteCodec(OrdersController, "createBatch", ${JSON.stringify({
    body: [{ kind: 'codec', paramIndex: 0, id: inputId, array: true }],
  })});`;
  const expectedShape = `__golem_registerRunicRouteCodec(OrdersController, "shape", ${JSON.stringify({
    body: [{ kind: 'union', paramIndex: 0, property: 'kind', variants: [[['circle'], circleId], [['rect'], rectId]] }],
  })});`;
  const expectedOneField = `__golem_registerRunicRouteCodec(OrdersController, "oneField", ${JSON.stringify({
    body: [{ kind: 'codec', paramIndex: 0, field: 'user', id: inputId, array: false }],
    query: [{ kind: 'codec', paramIndex: 1, field: 'filter', id: filterId, array: false }],
  })});`;
  const expectedMulti = `__golem_registerRunicRouteCodec(OrdersController, "multiBody", ${JSON.stringify({
    body: [
      { kind: 'codec', paramIndex: 0, field: 'a', id: inputId, array: false },
      { kind: 'codec', paramIndex: 1, field: 'b', id: filterId, array: false },
    ],
  })});`;

  assert.ok(code.includes(expectedCreate), `missing create registration:\n${code}`);
  assert.ok(code.includes(expectedList), `missing list registration:\n${code}`);
  assert.ok(code.includes(expectedBatch), `missing batch registration:\n${code}`);
  assert.ok(code.includes(expectedShape), `missing shape registration:\n${code}`);
  assert.ok(code.includes(expectedOneField), `missing oneField registration:\n${code}`);
  assert.ok(code.includes(expectedMulti), `missing multiBody registration:\n${code}`);
});

test('rewriteRunicFile reports RUNM1081/RUNM1092, preserves both fault and codec entries under warn, and rejects anonymous controllers', (t: TestContext) => {
  const nonModelController = 'src/plain.controller.ts';
  const mixedController = 'src/mixed.controller.ts';
  const upperHeadersController = 'src/upper.controller.ts';
  const anonController = 'src/anon.controller.ts';
  const root = runicProject(t, {
    'src/order.model.ts': RUNIC_MODELS_SOURCE,
    'src/upper.model.ts': "import type { IModel } from '@exprtlabs/golem/model';\nexport type TUpper = IModel<{ xRequestId: string; 'x-ok': string }>;\n",
    [nonModelController]: `import { Body, Controller, Post, Query } from '@runic/core/http';
interface PlainBody { text: string }
@Controller('plain')
export class PlainController {
  @Post()
  create(@Body() body: PlainBody, @Query() filter: { page: number }): number {
    void body;
    return filter.page;
  }
}
`,
    [mixedController]: `import { Body, Controller, Post } from '@runic/core/http';
import type { TOrder } from './order.model.js';
interface Plain { text: string }
@Controller('mixed')
export class MixedController {
  @Post()
  create(@Body() bad: Plain, @Body('good') good: TOrder): number {
    void bad;
    void good;
    return 1;
  }
}
`,
    [upperHeadersController]: `import { Controller, Get, Headers } from '@runic/core/http';
import type { TUpper } from './upper.model.js';
@Controller('upper')
export class UpperController {
  @Get()
  read(@Headers() headers: TUpper): number {
    void headers;
    return 1;
  }
}
`,
    [anonController]: `import { Body, Controller, Post } from '@runic/core/http';
interface Plain { text: string }
@Controller('x')
export default class {
  @Post()
  create(@Body() b: Plain): void {
    void b;
  }
}
`,
  });

  const orderId = codecIdOf(root, 'src/order.model.ts', 'TOrder');
  const errorScan = scanRunic(root, 'error');
  const plainErrors = errorScan.diagnostics.filter((item) => item.file === nonModelController);
  assert.equal(plainErrors.length, 2);
  assert.deepEqual(plainErrors.map((item) => ({ code: item.code, severity: item.severity })), [
    { code: 'RUNM1081', severity: 'error' },
    { code: 'RUNM1081', severity: 'error' },
  ]);
  assert.equal(errorScan.files.get(nonModelController), undefined, 'no fault registration emitted in error mode');

  const upperErrors = errorScan.diagnostics.filter((item) => item.file === upperHeadersController);
  assert.deepEqual(upperErrors.map(({ code, severity, message }) => ({ code, severity, message })), [{
    code: 'RUNM1092',
    severity: 'error',
    message: 'The field "xRequestId" of the @Headers() model TUpper has an uppercase letter, so no request carries it: Node lowercases the name of each header, and golem matches field names exactly. Rename the field to "xrequestid".',
  }]);

  const anonErrors = errorScan.diagnostics.filter((item) => item.file === anonController);
  assert.deepEqual(anonErrors.map((item) => ({ code: item.code, severity: item.severity })), [
    { code: 'RUNM1081', severity: 'error' },
    { code: 'RUNM1094', severity: 'error' },
  ]);
  assert.equal(errorScan.files.get(anonController), undefined, 'anonymous controller must not emit broken registration');

  const warnScan = scanRunic(root, 'warn');
  const plainWarnings = warnScan.diagnostics.filter((item) => item.file === nonModelController);
  assert.deepEqual(plainWarnings.map((item) => ({ code: item.code, severity: item.severity })), [
    { code: 'RUNM1081', severity: 'warning' },
    { code: 'RUNM1081', severity: 'warning' },
  ]);
  const warnCode = rewritten(root, warnScan, nonModelController);
  assert.ok(warnCode.includes('"kind":"fault","paramIndex":0'), `body fault emitted:\n${warnCode}`);
  assert.ok(warnCode.includes('"kind":"fault","paramIndex":1'), `query fault emitted:\n${warnCode}`);

  // Warn mode preserves BOTH the fault entry for `bad` and the codec entry for `good` in order.
  const mixedWarnCode = rewritten(root, warnScan, mixedController);
  const expectedMixed = `__golem_registerRunicRouteCodec(MixedController, "create", ${JSON.stringify({
    body: [
      { kind: 'fault', paramIndex: 0, reason: 'Plain is not a golem model' },
      { kind: 'codec', paramIndex: 1, field: 'good', id: orderId, array: false },
    ],
  })});`;
  assert.ok(mixedWarnCode.includes(expectedMixed), `mixed warn must keep both fault and codec:\n${mixedWarnCode}`);
});

test('WeakMap runtime resolves per-param arrays, fields, query decoders, numeric/boolean unions, inheritance, override shadowing, and fail-closed faults', () => {
  const bodyId = 'RunicBody_11111111';
  const queryId = 'RunicQuery_22222222';
  const nestFallbackQueryId = 'RunicNestQuery_33333333';
  const headersId = 'RunicHeaders_44444444';
  const returnId = 'RunicReturn_55555555';
  const circleId = 'RunicCircle_66666666';
  const rectId = 'RunicRect_77777777';
  const numOneId = 'RunicNumOne_88888888';
  const numTwoId = 'RunicNumTwo_99999999';
  const boolTrueId = 'RunicBoolTrue_aaaaaaaa';
  const boolFalseId = 'RunicBoolFalse_bbbbbbbb';

  const bodyCodec = registerPassThroughCodec(bodyId, { fromWireFormat: (wire) => ({ body: wire }) });
  const queryCodec = registerPassThroughCodec(queryId, {
    data: {
      runic: Object.defineProperty(
        { limit: { types: ['integer'] }, active: { types: ['boolean'] } },
        '__proto__',
        { value: { types: ['number'] }, enumerable: true },
      ),
    },
  });
  const nestFallbackCodec = registerPassThroughCodec(nestFallbackQueryId, {
    data: { nest: { page: { types: ['integer'] } } },
  });
  const headersCodec = registerPassThroughCodec(headersId);
  const returnCodec = registerPassThroughCodec(returnId);
  registerPassThroughCodec(circleId, {
    fromWireFormat: (wire) => ({ variant: 'circle', wire }),
    data: { runic: { radius: { types: ['number'] } } },
  });
  registerPassThroughCodec(rectId, {
    fromWireFormat: (wire) => ({ variant: 'rect', wire }),
    data: { runic: { width: { types: ['number'] } } },
  });
  registerPassThroughCodec(numOneId, {
    fromWireFormat: (wire) => ({ variant: 1, wire }),
    data: { runic: { version: { types: ['integer'] }, limit: { types: ['integer'] } } },
  });
  registerPassThroughCodec(numTwoId, {
    fromWireFormat: (wire) => ({ variant: 2, wire }),
    data: { runic: { version: { types: ['integer'] }, cursor: { types: ['string'] } } },
  });
  registerPassThroughCodec(boolTrueId, {
    fromWireFormat: (wire) => ({ variant: true, wire }),
    data: { runic: { enabled: { types: ['boolean'] }, count: { types: ['integer'] } } },
  });
  registerPassThroughCodec(boolFalseId, {
    fromWireFormat: (wire) => ({ variant: false, wire }),
    data: { runic: { enabled: { types: ['boolean'] } } },
  });

  class BaseController {
    create(_body: unknown, _query: unknown, _headers: unknown): unknown { return undefined; }
    shape(_body: unknown) { return undefined; }
    numericUnion(_query: unknown) { return undefined; }
    booleanUnion(_query: unknown) { return undefined; }
    missingInput(_body: unknown) { return undefined; }
    missingUnion(_body: unknown) { return undefined; }
    missingReturn() { return undefined; }
    explicitFault(_body: unknown) { return undefined; }
  }
  class ChildController extends BaseController {}
  class ShadowingController extends BaseController {
    override create(_body: unknown, _query: unknown, _headers: unknown) { return 'overridden'; }
  }

  registerRunicRouteCodec(BaseController, 'create', {
    body: [{ kind: 'codec', paramIndex: 0, field: 'user', id: bodyId, array: false }],
    query: [{ kind: 'codec', paramIndex: 1, id: queryId, array: false }],
    headers: [{ kind: 'codec', paramIndex: 2, id: headersId, array: false }],
    returns: { id: returnId, array: true },
  });
  registerRunicRouteCodec(BaseController, 'shape', {
    body: [{ kind: 'union', paramIndex: 0, property: 'kind', variants: [[['circle'], circleId], [['rect'], rectId]] }],
  });
  registerRunicRouteCodec(BaseController, 'numericUnion', {
    query: [{ kind: 'union', paramIndex: 0, property: 'version', variants: [[[1], numOneId], [[2], numTwoId]] }],
  });
  registerRunicRouteCodec(BaseController, 'booleanUnion', {
    query: [{ kind: 'union', paramIndex: 0, property: 'enabled', variants: [[[true], boolTrueId], [[false], boolFalseId]] }],
  });
  registerRunicRouteCodec(BaseController, 'missingInput', {
    body: [{ kind: 'codec', paramIndex: 0, id: 'RunicUnregistered_aaaaaaaa', array: false }],
  });
  registerRunicRouteCodec(BaseController, 'missingUnion', {
    body: [{ kind: 'union', paramIndex: 0, property: 'kind', variants: [[['circle'], circleId], [['rect'], 'RunicUnregistered_bbbbbbbb']] }],
  });
  registerRunicRouteCodec(BaseController, 'missingReturn', {
    returns: { id: 'RunicUnregistered_cccccccc', array: false },
  });
  registerRunicRouteCodec(BaseController, 'explicitFault', {
    body: [{ kind: 'fault', paramIndex: 0, field: 'payload', reason: 'PlainBody is not a golem model' }],
  });

  // Unregistered method returns undefined.
  assert.equal(getRunicRouteCodec(BaseController, 'unknown'), undefined);

  // Subclass override without its own registered codec does NOT inherit BaseController's codec.
  assert.equal(getRunicRouteCodecSpec(ShadowingController, 'create'), undefined);
  assert.equal(getRunicRouteCodec(ShadowingController, 'create'), undefined);

  // Resolves direct and inherited (non-overridden) controller registrations.
  for (const ctor of [BaseController, ChildController]) {
    const resolved = getRunicRouteCodec(ctor, 'create');
    assert.ok(resolved);
    assert.equal(resolved.body?.length, 1);
    const bodyEntry = resolved.body?.[0];
    assert.equal(bodyEntry?.kind, 'codec');
    if (bodyEntry?.kind === 'codec') {
      assert.equal(bodyEntry.codec, bodyCodec);
      assert.equal(bodyEntry.paramIndex, 0);
      assert.equal(bodyEntry.field, 'user');
      assert.equal(bodyEntry.array, false);
    }
    assert.equal(resolved.query?.length, 1);
    const queryEntry = resolved.query?.[0];
    assert.equal(queryEntry?.kind, 'codec');
    if (queryEntry?.kind === 'codec') {
      assert.equal(queryEntry.codec, queryCodec);
      assert.ok(queryEntry.decodeQuery);
      assert.deepEqual(queryEntry.decodeQuery({ limit: '10', active: 'true', note: 'hi' }), { limit: 10, active: true, note: 'hi' });
    }
    assert.equal(resolved.headers?.length, 1);
    const headersEntry = resolved.headers?.[0];
    assert.equal(headersEntry?.kind, 'codec');
    if (headersEntry?.kind === 'codec') {
      assert.equal(headersEntry.codec, headersCodec);
    }
    assert.equal(resolved.returns?.codec, returnCodec);
    assert.equal(resolved.returns?.array, true);
  }

  // decodeRunicQuery handles data.runic, data.nest fallback, and safe __proto__ property definition.
  assert.deepEqual(decodeRunicQuery(nestFallbackCodec, { page: '4', q: 'abc' }), { page: 4, q: 'abc' });
  const protoDecoded = decodeRunicQuery(queryCodec, JSON.parse('{"__proto__":"7"}'));
  assert.equal(Object.getPrototypeOf(protoDecoded), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(protoDecoded, '__proto__')?.value, 7);

  // String union dispatch & query decoding.
  const shapeEntry = getRunicRouteCodec(BaseController, 'shape')?.body?.[0];
  assert.equal(shapeEntry?.kind, 'union');
  if (shapeEntry?.kind === 'union') {
    assert.deepEqual(shapeEntry.union.variantIds, [circleId, rectId]);
    assert.deepEqual(shapeEntry.union.fromWireFormat({ kind: 'rect', width: 5 }), { variant: 'rect', wire: { kind: 'rect', width: 5 } });
    assert.deepEqual(shapeEntry.union.decodeQuery({ kind: 'circle', radius: '3.5' }), { kind: 'circle', radius: 3.5 });
    assert.throws(
      () => shapeEntry.union.fromWireFormat({ kind: 'triangle' }),
      (error: unknown) => error instanceof LibError && error.causedByInput,
    );
  }

  // Numeric @Query() union discriminator decoding & dispatch.
  const numEntry = getRunicRouteCodec(BaseController, 'numericUnion')?.query?.[0];
  assert.equal(numEntry?.kind, 'union');
  if (numEntry?.kind === 'union') {
    const decoded = numEntry.union.decodeQuery({ version: '1', limit: '25' });
    assert.deepEqual(decoded, { version: 1, limit: 25 });
    assert.deepEqual(numEntry.union.fromWireFormat(decoded), { variant: 1, wire: { version: 1, limit: 25 } });
  }

  // Boolean @Query() union discriminator decoding & dispatch.
  const boolEntry = getRunicRouteCodec(BaseController, 'booleanUnion')?.query?.[0];
  assert.equal(boolEntry?.kind, 'union');
  if (boolEntry?.kind === 'union') {
    const decoded = boolEntry.union.decodeQuery({ enabled: 'true', count: '7' });
    assert.deepEqual(decoded, { enabled: true, count: 7 });
    assert.deepEqual(boolEntry.union.fromWireFormat(decoded), { variant: true, wire: { enabled: true, count: 7 } });
  }

  // Fail closed on unregistered input codecs and missing union variants.
  const missingInputEntry = getRunicRouteCodec(BaseController, 'missingInput')?.body?.[0];
  assert.equal(missingInputEntry?.kind, 'fault');
  if (missingInputEntry?.kind === 'fault') {
    assert.equal(missingInputEntry.paramIndex, 0);
    assert.match(missingInputEntry.reason, /RunicUnregistered_aaaaaaaa/);
  }

  const missingUnionEntry = getRunicRouteCodec(BaseController, 'missingUnion')?.body?.[0];
  assert.equal(missingUnionEntry?.kind, 'fault');
  if (missingUnionEntry?.kind === 'fault') {
    assert.equal(missingUnionEntry.paramIndex, 0);
    assert.match(missingUnionEntry.reason, /RunicUnregistered_bbbbbbbb/);
  }

  // Explicit fault spec preserves field.
  assert.deepEqual(getRunicRouteCodec(BaseController, 'explicitFault'), {
    body: [{ kind: 'fault', paramIndex: 0, field: 'payload', reason: 'PlainBody is not a golem model' }],
  });

  // Unregistered return codec throws TypeError.
  assert.throws(
    () => getRunicRouteCodec(BaseController, 'missingReturn'),
    { name: 'TypeError', message: /golem fault:.*RunicUnregistered_cccccccc/ },
  );
});

test('runic source and runtime modules contain zero @nestjs/common, @nestjs/swagger, rxjs, or Reflect metadata calls', () => {
  const srcRoot = path.join(workspace, 'packages/golem-ts-openapi/src');
  const filesToAudit = [
    path.join(srcRoot, 'runic/rewrite-participant.ts'),
    path.join(srcRoot, 'runtime/runic-binding.ts'),
    path.join(srcRoot, 'runtime/runic.ts'),
  ];
  const forbidden = [/@nestjs\/common/, /@nestjs\/swagger/, /\brxjs\b/, /Reflect\.defineMetadata/, /Reflect\.getMetadata/];
  for (const file of filesToAudit) {
    const content = fs.readFileSync(file, 'utf8');
    const codeOnly = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.doesNotMatch(codeOnly, pattern, `${path.relative(workspace, file)} must not reference ${pattern}`);
    }
  }
});

test('plan.declare accepts extensions: { runic: {} }, sets framework: runic on docs jobs, and rejects enabling nest and runic together', () => {
  const baseContext = {
    directory: workspace,
    configFile: 'golem.yaml',
    tsconfig: 'tsconfig.json',
    profile: resolveProfile({ validation: true }),
  };

  // Extension-only block with no docs jobs returns [].
  assert.deepEqual(plan.declare({
    ...baseContext,
    block: { extensions: { runic: {} } },
  }), []);
  assert.deepEqual(plan.declare({
    ...baseContext,
    block: { extensions: { runic: { nonModelInputs: 'warn' } } },
  }), []);

  // Docs job with runic extension carries framework: 'runic'.
  const jobs = plan.declare({
    ...baseContext,
    block: {
      extensions: { runic: {} },
      docs: [{
        output: 'generated/openapi.json',
        openapiVersion: '3.1.2',
        info: { title: 'Runic API', version: '1.0.0' },
      }],
    },
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.options.framework, 'runic');

  // Docs job with nest extension omits framework (defaults to nest).
  const nestJobs = plan.declare({
    ...baseContext,
    block: {
      extensions: { nest: {} },
      docs: [{
        output: 'generated/openapi.json',
        info: { title: 'Nest API', version: '1.0.0' },
      }],
    },
  });
  assert.equal(nestJobs.length, 1);
  assert.equal(nestJobs[0]?.options.framework, undefined);

  // Enabling both nest and runic together is rejected.
  assert.throws(
    () => plan.declare({
      ...baseContext,
      block: { extensions: { nest: {}, runic: {} } },
    }),
    /cannot enable both "nest" and "runic"/,
  );

  // Invalid nonModelInputs on runic is rejected.
  assert.throws(
    () => plan.declare({
      ...baseContext,
      block: { extensions: { runic: { nonModelInputs: 'strict' } } },
    }),
    /nonModelInputs must be "warn" or "error"/,
  );
});
