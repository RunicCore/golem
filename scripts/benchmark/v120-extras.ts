import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Ajv, type SchemaObject } from 'ajv';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import * as esbuild from 'esbuild';
import { z } from 'zod';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { generate as generateModels } from '@exprtlabs/golem-model/generator';
import { generate as generateOpenApi } from '@exprtlabs/golem-openapi-ts/generator';
import { independentSources } from './generation.js';
import { prepare, root } from './project.js';
import { summarize, type BatchSample } from './results.js';
import { makeSyncSampler, schedule } from './sampling.js';

const SETTINGS = { warmupMs: 100, batchMs: 60, batches: 6 };

const FIVE_OP_OPENAPI = `openapi: 3.1.0
info:
  title: Orders API
  version: 1.0.0
paths:
  /orders:
    post:
      operationId: createOrder
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/CreateOrderRequest'
      responses:
        '201':
          description: Created
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
    get:
      operationId: listOrders
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: array
                items:
                  $ref: '#/components/schemas/Order'
  /orders/{id}:
    get:
      operationId: getOrder
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
            minLength: 1
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
    patch:
      operationId: updateOrder
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
            minLength: 1
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/UpdateOrderRequest'
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
    delete:
      operationId: cancelOrder
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
            minLength: 1
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/CancelReceipt'
components:
  schemas:
    LineItem:
      type: object
      additionalProperties: false
      required: [sku, quantity, unitPrice]
      properties:
        sku: { type: string, minLength: 3, maxLength: 32 }
        quantity: { type: integer, minimum: 1 }
        unitPrice: { type: number, minimum: 0 }
    CreateOrderRequest:
      type: object
      additionalProperties: false
      required: [customerId, currency, items]
      properties:
        customerId: { type: string, minLength: 3 }
        currency: { type: string, pattern: '^[A-Z]{3}$' }
        items:
          type: array
          minItems: 1
          items:
            $ref: '#/components/schemas/LineItem'
        note: { type: string, maxLength: 200 }
    UpdateOrderRequest:
      type: object
      additionalProperties: false
      properties:
        status: { type: string, enum: [pending, paid, shipped, cancelled] }
        note: { type: string, maxLength: 200 }
    Order:
      type: object
      additionalProperties: false
      required: [id, customerId, currency, status, items, createdAt]
      properties:
        id: { type: string, minLength: 1 }
        customerId: { type: string, minLength: 3 }
        currency: { type: string, pattern: '^[A-Z]{3}$' }
        status: { type: string, enum: [pending, paid, shipped, cancelled] }
        items:
          type: array
          minItems: 1
          items:
            $ref: '#/components/schemas/LineItem'
        createdAt: { type: string, format: date-time }
        note: { type: string, maxLength: 200 }
    CancelReceipt:
      type: object
      additionalProperties: false
      required: [id, cancelledAt, reason]
      properties:
        id: { type: string, minLength: 1 }
        cancelledAt: { type: string, format: date-time }
        reason: { type: string, minLength: 1 }
`;

interface BundleSizeRow {
  readonly label: string;
  readonly rawBytes: number;
  readonly minBytes: number;
  readonly gzipBytes: number;
}

function measureBundle(entryFile: string, cwd: string): { rawBytes: number; minBytes: number; gzipBytes: number } {
  const raw = esbuild.buildSync({
    entryPoints: [entryFile],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: false,
    write: false,
    absWorkingDir: cwd,
  });
  const minified = esbuild.buildSync({
    entryPoints: [entryFile],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
    absWorkingDir: cwd,
  });
  const rawFile = raw.outputFiles[0];
  const minFile = minified.outputFiles[0];
  if (rawFile === undefined || minFile === undefined) throw new Error(`esbuild produced no output for ${entryFile}`);
  const rawContent = rawFile.contents;
  const minContent = minFile.contents;
  return {
    rawBytes: rawContent.byteLength,
    minBytes: minContent.byteLength,
    gzipBytes: gzipSync(minContent, { level: 9 }).byteLength,
  };
}

async function runBundleSizeDimension(directory: string): Promise<BundleSizeRow[]> {
  const work = path.join(directory, 'bundle-size');
  const sdkDir = path.join(work, 'sdk');
  mkdirSync(work, { recursive: true });
  symlinkSync(path.join(root, 'node_modules'), path.join(work, 'node_modules'), 'dir');
  const specPath = path.join(work, 'orders.yaml');
  writeFileSync(specPath, FIVE_OP_OPENAPI);

  const generated = await generateOpenApi({
    input: specPath,
    output: sdkDir,
    name: 'Orders',
    profile: { validation: true },
  });
  for (const artifact of generated.artifacts) {
    mkdirSync(path.dirname(artifact.path), { recursive: true });
    writeFileSync(artifact.path, artifact.content);
  }

  const validatorsDir = path.join(sdkDir, 'validators');
  const opValidator = readdirSync(validatorsDir).find(name => name.startsWith('createOrder') && name.endsWith('.generated.ts'));
  if (!opValidator) throw new Error(`Expected split validator for createOrder in ${validatorsDir}`);

  const zodEntry = path.join(work, 'zod-entry.ts');
  writeFileSync(zodEntry, `import { z } from 'zod';
const lineItem = z.strictObject({ sku: z.string().min(3).max(32), quantity: z.number().int().min(1), unitPrice: z.number().min(0) });
export const createOrderRequest = z.strictObject({
  customerId: z.string().min(3),
  currency: z.string().regex(/^[A-Z]{3}$/),
  items: z.array(lineItem).min(1),
  note: z.string().max(200).optional(),
});
`);

  const ajvEntry = path.join(work, 'ajv-entry.ts');
  writeFileSync(ajvEntry, `import { Ajv } from 'ajv';
const ajv = new Ajv();
export const validateCreateOrder = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['customerId', 'currency', 'items'],
  properties: {
    customerId: { type: 'string', minLength: 3 },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sku', 'quantity', 'unitPrice'],
        properties: {
          sku: { type: 'string', minLength: 3, maxLength: 32 },
          quantity: { type: 'integer', minimum: 1 },
          unitPrice: { type: 'number', minimum: 0 },
        },
      },
    },
    note: { type: 'string', maxLength: 200 },
  },
});
`);

  return [
    { label: `golem split validator (${opValidator})`, ...measureBundle(path.join(validatorsDir, opValidator), work) },
    { label: 'golem full 5-op SDK (index.ts)', ...measureBundle(path.join(sdkDir, 'index.ts'), work) },
    { label: 'zod (createOrder schema)', ...measureBundle(zodEntry, work) },
    { label: 'ajv (createOrder schema)', ...measureBundle(ajvEntry, work) },
  ];
}

interface ErrorCollectionRow {
  readonly library: string;
  readonly validOpsPerSec: number;
  readonly invalidOpsPerSec: number;
  readonly errorCount: number;
}

async function runErrorCollectionDimension(directory: string): Promise<ErrorCollectionRow[]> {
  const builtCases = prepare(path.join(directory, 'errors-work'), 'validating');
  const buildDir = path.dirname(builtCases);

  const shared = await import(pathToFileURL(path.join(buildDir, 'shared.js')).href) as {
    createFixtureInputs(): readonly { name: string; payload: Record<string, unknown>; text: string }[];
  };
  const golemModels = await import(pathToFileURL(path.join(buildDir, 'golem.constrained.model.js')).href) as {
    ConstrainedObjectHierarchical: {
      fromWireFormat(wire: unknown, options?: { readonly validate?: false }): object;
      assert(value: unknown, options?: { readonly failFast?: boolean }): object;
    };
  };
  const cvModels = await import(pathToFileURL(path.join(buildDir, 'class-validator.models.js')).href) as {
    ConstrainedObjectHierarchical: new () => object;
  };

  const nestedInput = shared.createFixtureInputs().find(input => input.name === 'ObjectHierarchical-Constrained');
  if (!nestedInput) throw new Error('Missing ObjectHierarchical-Constrained fixture');
  const validPayload = structuredClone(nestedInput.payload);
  // Multi-error invalid payload: 5 distinct violations across root, channel, member, href, and ip.
  const invalidPayload = structuredClone(nestedInput.payload);
  invalidPayload.id = 0;
  (invalidPayload.channel as Record<string, unknown>).code = 'X';
  (invalidPayload.member as Record<string, unknown>).emails = [];
  invalidPayload.href = 'http://bad';
  invalidPayload.ip = [127, 0, 0];

  const golemValid = golemModels.ConstrainedObjectHierarchical.fromWireFormat(validPayload);
  const golemInvalid = golemModels.ConstrainedObjectHierarchical.fromWireFormat(invalidPayload, { validate: false });

  const int1 = z.number().int().min(1);
  const timestamp = z.strictObject({ time: z.number(), zone: z.number() });
  const account = z.strictObject({ id: int1, code: z.string().min(3), created_at: timestamp });
  const enterprise = z.strictObject({ id: int1, account, name: z.string().min(2), grade: int1, created_at: timestamp });
  const channel = z.strictObject({
    id: int1, code: z.string().min(2).max(16).regex(/^[a-z]+$/), name: z.string().min(2), sequence: int1,
    exclusive: z.boolean(), priority: z.number().int().min(0), created_at: timestamp,
  });
  const member = z.strictObject({
    id: int1, account, enterprise: enterprise.nullable(), emails: z.array(z.string().min(3)).min(1).max(3),
    created_at: timestamp, authorized: z.boolean(),
  });
  const zodNested = z.strictObject({
    id: int1, channel, member: member.nullable(), account: account.nullable(),
    href: z.string().min(8).regex(/^https:\/\//), referrer: z.string().min(8).regex(/^https:\/\//),
    ip: z.tuple([z.number(), z.number(), z.number(), z.number()]), created_at: timestamp,
  });

  const ajvObj = (properties: Record<string, SchemaObject>): SchemaObject =>
    ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
  const ajvNullable = (schema: SchemaObject): SchemaObject => ({ anyOf: [schema, { type: 'null' }] });
  const ajvInt1: SchemaObject = { type: 'integer', minimum: 1 };
  const ajvTs = ajvObj({ time: { type: 'number' }, zone: { type: 'number' } });
  const ajvAccount = ajvObj({ id: ajvInt1, code: { type: 'string', minLength: 3 }, created_at: ajvTs });
  const ajvEnterprise = ajvObj({ id: ajvInt1, account: ajvAccount, name: { type: 'string', minLength: 2 }, grade: ajvInt1, created_at: ajvTs });
  const ajvChannel = ajvObj({
    id: ajvInt1, code: { type: 'string', minLength: 2, maxLength: 16, pattern: '^[a-z]+$' }, name: { type: 'string', minLength: 2 },
    sequence: ajvInt1, exclusive: { type: 'boolean' }, priority: { type: 'integer', minimum: 0 }, created_at: ajvTs,
  });
  const ajvMember = ajvObj({
    id: ajvInt1, account: ajvAccount, enterprise: ajvNullable(ajvEnterprise),
    emails: { type: 'array', items: { type: 'string', minLength: 3 }, minItems: 1, maxItems: 3 },
    created_at: ajvTs, authorized: { type: 'boolean' },
  });
  const ajvNestedSchema = ajvObj({
    id: ajvInt1, channel: ajvChannel, member: ajvNullable(ajvMember), account: ajvNullable(ajvAccount),
    href: { type: 'string', minLength: 8, pattern: '^https://' }, referrer: { type: 'string', minLength: 8, pattern: '^https://' },
    ip: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }, created_at: ajvTs,
  });
  const ajvAll = new Ajv({ allErrors: true });
  const ajvValidate = ajvAll.compile(ajvNestedSchema);

  const cvValid = plainToInstance(cvModels.ConstrainedObjectHierarchical, validPayload);
  const cvInvalid = plainToInstance(cvModels.ConstrainedObjectHierarchical, invalidPayload);

  const runGolem = (value: object): number => {
    try {
      golemModels.ConstrainedObjectHierarchical.assert(value, { failFast: false });
      return 1;
    } catch (error: unknown) {
      if (error instanceof LibError && error.kind === LibErrorKind.Validation) return error.issues.length;
      throw error;
    }
  };
  const runZod = (value: unknown): number => {
    const result = zodNested.safeParse(value);
    return result.success ? 1 : result.error.issues.length;
  };
  const runAjv = (value: unknown): number => (ajvValidate(value) ? 1 : (ajvValidate.errors?.length ?? 0));
  const runCv = (value: object): number => {
    const errors = validateSync(value, { stopAtFirstError: false });
    return errors.length === 0 ? 1 : errors.length;
  };

  const cases = [
    { library: 'golem (failFast: false)', valid: () => runGolem(golemValid), invalid: () => runGolem(golemInvalid) },
    { library: 'zod (safeParse)', valid: () => runZod(validPayload), invalid: () => runZod(invalidPayload) },
    { library: 'ajv (allErrors: true)', valid: () => runAjv(validPayload), invalid: () => runAjv(invalidPayload) },
    { library: 'class-validator (stopAtFirstError: false)', valid: () => runCv(cvValid), invalid: () => runCv(cvInvalid) },
  ] as const;

  const errorCounts = new Map<string, number>();
  for (const item of cases) {
    assert.equal(item.valid(), 1, `${item.library} must accept valid nested payload`);
    const count = item.invalid();
    assert.ok(count > 1, `${item.library} must collect multiple errors on invalid payload (got ${count})`);
    errorCounts.set(item.library, count);
  }

  const allRuns = cases.flatMap(item => [
    { key: `${item.library}/valid`, sampler: makeSyncSampler(item.valid, value => typeof value === 'number' ? value : 1) },
    { key: `${item.library}/invalid`, sampler: makeSyncSampler(item.invalid, value => typeof value === 'number' ? value : 1) },
  ]);
  const samples = new Map<string, BatchSample[]>(allRuns.map(r => [r.key, []]));
  const requireEntry = <T>(value: T | undefined, label: string): T => {
    if (value === undefined) throw new Error(`Missing benchmark entry: ${label}`);
    return value;
  };
  for (const step of schedule(allRuns.length, SETTINGS)) {
    const item = requireEntry(allRuns[step.index], `run index ${step.index}`);
    const sampled = item.sampler(step.durationMs);
    if (step.timed) requireEntry(samples.get(item.key), item.key).push({ iterations: sampled.iterations, elapsedMs: sampled.elapsedMs });
  }

  return cases.map(item => ({
    library: item.library,
    validOpsPerSec: summarize(requireEntry(samples.get(`${item.library}/valid`), `${item.library}/valid`)).median,
    invalidOpsPerSec: summarize(requireEntry(samples.get(`${item.library}/invalid`), `${item.library}/invalid`)).median,
    errorCount: requireEntry(errorCounts.get(item.library), `${item.library} errorCount`),
  }));
}

interface CodegenSpeedRow {
  readonly models: number;
  readonly wallMs: number;
  readonly files: number;
  readonly emittedKb: number;
}

function runCodegenSpeedDimension(directory: string): CodegenSpeedRow[] {
  const counts = [10, 50, 100] as const;
  return counts.map(count => {
    const project = mkdtempSync(path.join(directory, `codegen-${count}-`));
    mkdirSync(path.join(project, 'src'));
    symlinkSync(path.join(root, 'node_modules'), path.join(project, 'node_modules'), 'dir');
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', skipLibCheck: true, rootDir: 'src', outDir: 'build' },
      include: ['src/**/*.ts'],
    }));
    for (const [name, content] of Object.entries(independentSources(count))) {
      writeFileSync(path.join(project, 'src', name), content);
    }
    const started = performance.now();
    const result = generateModels({ root: project, profile: { validation: true } });
    const wallMs = Math.round(performance.now() - started);
    const totalBytes = result.artifacts.reduce((sum, artifact) => sum + Buffer.byteLength(artifact.content), 0);
    return { models: count, wallMs, files: result.artifacts.length, emittedKb: Number((totalBytes / 1024).toFixed(1)) };
  });
}

function formatTable(rows: readonly (readonly string[])[]): string {
  const header = rows[0];
  if (header === undefined) return '';
  const widths = header.map((_, col) => Math.max(...rows.map(row => (row[col] ?? '').length)));
  return rows.map(row => row.map((cell, col) => {
    const width = widths[col] ?? 0;
    return col === 0 ? cell.padEnd(width) : cell.padStart(width);
  }).join('  ')).join('\n');
}

export async function main(): Promise<void> {
  mkdirSync(path.join(root, '.cache'), { recursive: true });
  const directory = mkdtempSync(path.join(root, '.cache/v120-extras-work-'));
  try {
    const bundles = await runBundleSizeDimension(directory);
    const errors = await runErrorCollectionDimension(directory);
    const codegen = runCodegenSpeedDimension(directory);

    const bundleRows = [
      ['target', 'raw B', 'min B', 'gzip B'],
      ...bundles.map(b => [b.label, b.rawBytes.toLocaleString('en-US'), b.minBytes.toLocaleString('en-US'), b.gzipBytes.toLocaleString('en-US')]),
    ];
    const errorRows = [
      ['library', 'valid ops/s', 'invalid ops/s', 'errors'],
      ...errors.map(e => [e.library, Math.round(e.validOpsPerSec).toLocaleString('en-US'), Math.round(e.invalidOpsPerSec).toLocaleString('en-US'), String(e.errorCount)]),
    ];
    const codegenRows = [
      ['models', 'wall ms', 'files', 'emitted KB'],
      ...codegen.map(c => [String(c.models), String(c.wallMs), String(c.files), c.emittedKb.toFixed(1)]),
    ];

    process.stdout.write(`Dimension 1 — Split SDK Validator Bundle Size (5-operation standalone SDK)\n${formatTable(bundleRows)}\n\n`);
    process.stdout.write(`Dimension 2 — Full Error Collection (failFast: false on nested payload)\n${formatTable(errorRows)}\n\n`);
    process.stdout.write(`Dimension 3 — Direct TS-to-IR Build & Codegen Speed\n${formatTable(codegenRows)}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
