import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { RuntimeResponseContract, WireBinaryCodec } from '@exprtlabs/golem/client';
import { LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { ClientRuntime, encodeBody } from '@exprtlabs/golem/internal/client-runtime';
import { responseCheck } from '@exprtlabs/golem/internal/client-validation-runtime';
import type { SchemaIssue } from '@exprtlabs/golem/validation';
import { createFixtureProject } from './fixture-project.js';
import { compileStrictUnusedSdk, generateMaterializedSdk, loadGeneratedClient } from './openapi/helpers.js';

const BIN_TYPE = 'application/vnd.htrp+bin';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function createTestCodec(overrides: Partial<WireBinaryCodec> = {}): {
  readonly codec: WireBinaryCodec;
  readonly encodedValues: unknown[];
  readonly decodedHeaders: Array<Headers | undefined>;
} {
  const encodedValues: unknown[] = [];
  const decodedHeaders: Array<Headers | undefined> = [];
  const codec: WireBinaryCodec = {
    mediaType: BIN_TYPE,
    encode(value: unknown): Uint8Array {
      encodedValues.push(value);
      return encoder.encode(JSON.stringify(value));
    },
    decode(bytes: Uint8Array, headers?: Headers): unknown {
      decodedHeaders.push(headers);
      return JSON.parse(decoder.decode(bytes));
    },
    ...overrides,
  };
  return { codec, encodedValues, decodedHeaders };
}

interface DecodedResponse<Body> {
  matched: 'status' | 'range' | 'default';
  status: number;
  contentType: string | null;
  body: Body;
  headers: Record<string, unknown>;
}

const jsonContract = (status: string, contentType = 'application/json'): RuntimeResponseContract => ({
  status,
  content: [{ contentType, framing: 'body' }],
  headers: [],
});

const binResponse = (status: number, payload: unknown, headers: Record<string, string> = {}): Response =>
  new Response(encoder.encode(JSON.stringify(payload)), {
    status,
    headers: { 'content-type': BIN_TYPE, ...headers },
  });

test('codec sets default Accept header, validates mediaType, and preserves explicit caller Accept', () => {
  const { codec } = createTestCodec();
  const defaultRuntime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });
  assert.equal(defaultRuntime.defaultHeaders.get('accept'), `${BIN_TYPE}, application/json;q=0.9, */*;q=0.1`);

  const customAccept = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec: { ...codec, accept: `${BIN_TYPE};v=1` },
  });
  assert.equal(customAccept.defaultHeaders.get('accept'), `${BIN_TYPE};v=1`);

  const callerAccept = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec,
    headers: { Accept: 'application/json' },
  });
  assert.equal(callerAccept.defaultHeaders.get('accept'), 'application/json');

  for (const invalidMediaType of ['', '   ', ';v=1', 'application', 'application/', '/bin', '*/*', 'application/*']) {
    assert.throws(
      () => new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec: { ...codec, mediaType: invalidMediaType } }),
      TypeError,
      `expected invalid mediaType ${JSON.stringify(invalidMediaType)} to throw TypeError`,
    );
  }
});

test('encodeBody uses WireBinaryCodec for JSON bodies, leaves non-JSON untouched, and lets bodyEncoders override', () => {
  const shared = new Uint8Array([1, 2, 3]);
  const { codec, encodedValues } = createTestCodec({
    encode(value: unknown): Uint8Array {
      encodedValues.push(value);
      return shared;
    },
  });
  const runtime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });

  const jsonEncoded = encodeBody(runtime, 'createItem', { ok: true }, 'application/json', {});
  assert.equal(jsonEncoded.contentType, BIN_TYPE);
  assert.ok(jsonEncoded.body instanceof Uint8Array);
  assert.deepEqual([...jsonEncoded.body], [1, 2, 3]);
  jsonEncoded.body[0] = 9;
  assert.equal(shared[0], 1, 'encodeBody copies bytes into a fresh ArrayBuffer-backed Uint8Array');

  const mergePatch = encodeBody(runtime, 'patchItem', { name: 'a' }, 'application/merge-patch+json; charset=utf-8', {});
  assert.deepEqual(mergePatch, {
    body: JSON.stringify({ name: 'a' }),
    contentType: 'application/merge-patch+json; charset=utf-8',
  });
  assert.equal(encodedValues.length, 1, 'structured +json patch subtypes keep their wire Content-Type');

  const form = encodeBody(runtime, 'submit', { a: '1' }, 'application/x-www-form-urlencoded', {});
  assert.deepEqual(form, { body: 'a=1', contentType: 'application/x-www-form-urlencoded' });
  const multipart = encodeBody(runtime, 'upload', { name: 'a' }, 'multipart/form-data', {});
  assert.ok(multipart.body instanceof FormData);
  assert.equal(encodedValues.length, 1, 'non-JSON bodies bypass WireBinaryCodec');

  const overriding = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec,
    bodyEncoders: { 'application/json': () => 'explicit' },
  });
  assert.deepEqual(encodeBody(overriding, 'createItem', { ok: true }, 'application/json', {}), {
    body: 'explicit',
    contentType: 'application/json',
  });
});

test('readResponse decodes binary 200 via codec, runs validation and model decoders, and keeps application/json contract', async () => {
  const { codec, decodedHeaders } = createTestCodec();
  const runtime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });
  const validated: Array<{ status: string; contentType: string | null; value: unknown }> = [];
  const check = async (selected: { status: string; contentType: string | null }, value: unknown): Promise<void> => {
    validated.push({ status: selected.status, contentType: selected.contentType, value });
  };
  const decode = (selected: { status: string; contentType: string | null }, value: unknown): unknown => {
    assert.equal(selected.contentType, 'application/json');
    if (typeof value !== 'object' || value === null || !('at' in value) || typeof value.at !== 'string') {
      throw new TypeError('expected { at: string }');
    }
    return { at: new Date(value.at) };
  };

  const result = await runtime.readResponse<DecodedResponse<{ at: Date }>>(
    'getItem',
    binResponse(200, { at: '2026-01-02T03:04:05.000Z' }, { 'x-codec-version': '1' }),
    [jsonContract('200')],
    check,
    decode,
  );
  assert.equal(result.status, 200);
  assert.equal(result.contentType, 'application/json');
  assert.ok(result.body.at instanceof Date);
  assert.equal(result.body.at.toISOString(), '2026-01-02T03:04:05.000Z');
  assert.equal(decodedHeaders[0]?.get('x-codec-version'), '1');
  assert.deepEqual(validated, [{ status: '200', contentType: 'application/json', value: { at: '2026-01-02T03:04:05.000Z' } }]);

  const reject = (): readonly SchemaIssue[] => [{ code: 'custom', path: [] }];
  const validators = { input: reject, responses: new Map([['200:application/json', reject]]) };
  await assert.rejects(
    runtime.readResponse('getItem', binResponse(200, { at: 'bad' }), [jsonContract('200')], responseCheck(validators)),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation,
  );
});

test('readResponse cancels 204 responses without calling codec.decode', async () => {
  const { codec, decodedHeaders } = createTestCodec();
  const runtime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });

  const noContentContract: RuntimeResponseContract = { status: '204', content: [], headers: [] };
  const plain204 = await runtime.readResponse<DecodedResponse<unknown>>(
    'deleteItem',
    new Response(null, { status: 204 }),
    [noContentContract],
  );
  assert.equal(plain204.status, 204);
  assert.equal(plain204.body, undefined);

  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode('ignored')); },
    cancel() { cancelled = true; },
  });
  const response = new Response(stream, { status: 200, headers: { 'content-type': BIN_TYPE } });
  Object.defineProperty(response, 'status', { value: 204 });
  const range204 = await runtime.readResponse<DecodedResponse<unknown>>(
    'deleteItem',
    response,
    [jsonContract('2XX')],
  );
  assert.equal(range204.status, 204);
  assert.equal(range204.body, undefined);
  assert.equal(cancelled, true);
  assert.equal(decodedHeaders.length, 0);
});

test('readResponse handles both fallback application/json and binary codec error responses', async () => {
  const { codec, decodedHeaders } = createTestCodec();
  const runtime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });
  const contracts = [jsonContract('200'), jsonContract('400', 'application/problem+json'), jsonContract('500')];

  const json400 = await runtime.readResponse<DecodedResponse<{ error: string }>>(
    'getItem',
    new Response(JSON.stringify({ error: 'bad' }), { status: 400, headers: { 'content-type': 'application/problem+json' } }),
    contracts,
  );
  assert.equal(json400.status, 400);
  assert.equal(json400.contentType, 'application/problem+json');
  assert.deepEqual(json400.body, { error: 'bad' });
  assert.equal(decodedHeaders.length, 0);

  const json500 = await runtime.readResponse<DecodedResponse<{ error: string }>>(
    'getItem',
    new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } }),
    contracts,
  );
  assert.equal(json500.status, 500);
  assert.deepEqual(json500.body, { error: 'boom' });
  assert.equal(decodedHeaders.length, 0);

  const bin400 = await runtime.readResponse<DecodedResponse<{ error: string }>>(
    'getItem',
    binResponse(400, { error: 'bin-bad' }),
    contracts,
  );
  assert.equal(bin400.status, 400);
  assert.equal(bin400.contentType, 'application/problem+json');
  assert.deepEqual(bin400.body, { error: 'bin-bad' });

  const bin500 = await runtime.readResponse<DecodedResponse<{ error: string }>>(
    'getItem',
    binResponse(500, { error: 'bin-boom' }),
    contracts,
  );
  assert.equal(bin500.status, 500);
  assert.equal(bin500.contentType, 'application/json');
  assert.deepEqual(bin500.body, { error: 'bin-boom' });
  assert.equal(decodedHeaders.length, 2);
});

test('generated client exports <Name>WireBinaryCodec and accepts codec strictly under TS 7.1', async (t) => {
  const output = path.join(createFixtureProject(t, 'golem-wire-codec-sdk-'), 'sdk');
  const document = {
    openapi: '3.1.0',
    info: { title: 'CodecApi', version: '1' },
    components: {
      schemas: {
        Event: {
          type: 'object',
          required: ['at'],
          properties: { at: { type: 'string', format: 'date-time' } },
        },
        Problem: {
          type: 'object',
          required: ['message'],
          properties: { message: { type: 'string' } },
        },
      },
    },
    paths: {
      '/events': {
        post: {
          operationId: 'createEvent',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          responses: {
            200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
            400: { description: 'bad', content: { 'application/json': { schema: { $ref: '#/components/schemas/Problem' } } } },
          },
        },
      },
    },
  };
  await generateMaterializedSdk(document, { output, name: 'CodecApi', profile: { validation: true } });
  const assertFile = path.join(output, 'wire-codec-assert.ts');
  fs.writeFileSync(assertFile, `import {
  CodecApiClient,
  type CodecApiClientOptions,
  type CodecApiWireBinaryCodec,
} from './client.js';

const codec: CodecApiWireBinaryCodec = {
  mediaType: '${BIN_TYPE}',
  encode: (value) => new TextEncoder().encode(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
};
const options: CodecApiClientOptions = { baseUrl: 'https://example.test', codec };
const client = new CodecApiClient(options);
void client;
`);
  compileStrictUnusedSdk(output, [assertFile]);

  const Client = await loadGeneratedClient(output, 'CodecApi');
  const { codec } = createTestCodec();
  const seen: Array<{ accept: string | null; contentType: string | null; body: unknown }> = [];
  let mode: 'bin-200' | 'json-400' = 'bin-200';
  const client = new Client({
    baseUrl: 'https://api.test',
    codec,
    fetchImpl: async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        accept: headers.get('accept'),
        contentType: headers.get('content-type'),
        body: init?.body,
      });
      if (mode === 'json-400') {
        return new Response(JSON.stringify({ message: 'invalid' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return binResponse(200, { at: '2026-01-02T03:04:05.000Z' });
    },
  });

  const ok = await client.createEvent().execute({ body: { at: new Date('2026-01-01T00:00:00.000Z') } });
  assert.equal(ok.status, 200);
  assert.equal(ok.contentType, 'application/json');
  assert.ok(typeof ok.body === 'object' && ok.body !== null && 'at' in ok.body && ok.body.at instanceof Date);
  assert.equal(ok.body.at.toISOString(), '2026-01-02T03:04:05.000Z');
  const first = seen[0];
  assert.ok(first !== undefined);
  assert.equal(first.accept, `${BIN_TYPE}, application/json;q=0.9, */*;q=0.1`);
  assert.equal(first.contentType, BIN_TYPE);
  assert.ok(first.body instanceof Uint8Array);
  assert.deepEqual(JSON.parse(decoder.decode(first.body)), { at: '2026-01-01T00:00:00.000Z' });

  mode = 'json-400';
  const err = await client.createEvent().execute({ body: { at: new Date('2026-01-01T00:00:00.000Z') } });
  assert.equal(err.status, 400);
  assert.deepEqual(err.body, { message: 'invalid' });
});

test('responseDecoders override codec.decode for BIN_TYPE or */*, while application/json decoder only runs on JSON wire responses', async () => {
  const { codec: binOverrideCodec, decodedHeaders: binOverrideDecoded } = createTestCodec();
  const binOverride = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec: binOverrideCodec,
    responseDecoders: { [BIN_TYPE]: async () => ({ source: 'bin-decoder' }) },
  });
  const binResult = await binOverride.readResponse<DecodedResponse<{ source: string }>>(
    'getItem',
    binResponse(200, { source: 'codec' }),
    [jsonContract('200')],
  );
  assert.deepEqual(binResult.body, { source: 'bin-decoder' });
  assert.equal(binOverrideDecoded.length, 0);

  const { codec: wildOverrideCodec, decodedHeaders: wildOverrideDecoded } = createTestCodec();
  const wildOverride = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec: wildOverrideCodec,
    responseDecoders: { '*/*': async () => ({ source: 'wildcard-decoder' }) },
  });
  const wildResult = await wildOverride.readResponse<DecodedResponse<{ source: string }>>(
    'getItem',
    binResponse(200, { source: 'codec' }),
    [jsonContract('200')],
  );
  assert.deepEqual(wildResult.body, { source: 'wildcard-decoder' });
  assert.equal(wildOverrideDecoded.length, 0);

  const { codec: jsonOnlyCodec, decodedHeaders: jsonOnlyDecoded } = createTestCodec();
  const jsonOnly = new ClientRuntime('Codec', {
    baseUrl: 'https://api.test',
    codec: jsonOnlyCodec,
    responseDecoders: { 'application/json': async () => ({ source: 'json-decoder' }) },
  });
  const binaryWire = await jsonOnly.readResponse<DecodedResponse<{ source: string }>>(
    'getItem',
    binResponse(200, { source: 'codec' }),
    [jsonContract('200')],
  );
  assert.deepEqual(binaryWire.body, { source: 'codec' });
  assert.equal(jsonOnlyDecoded.length, 1);

  const jsonWire = await jsonOnly.readResponse<DecodedResponse<{ source: string }>>(
    'getItem',
    new Response(JSON.stringify({ source: 'raw-json' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    [jsonContract('200')],
  );
  assert.deepEqual(jsonWire.body, { source: 'json-decoder' });
  assert.equal(jsonOnlyDecoded.length, 1);
});

test('selectResponse prefers body-framed application/json over wildcard ranges and skips codec.decode for wildcard-only contracts', async () => {
  for (const wildcard of ['*/*', 'application/*']) {
    const { codec, decodedHeaders } = createTestCodec();
    const runtime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec });
    const contract: RuntimeResponseContract = {
      status: '200',
      content: [
        { contentType: wildcard, framing: 'body' },
        { contentType: 'application/json', framing: 'body' },
      ],
      headers: [],
    };
    const validated: Array<{ status: string; contentType: string | null }> = [];
    const check = async (selected: { status: string; contentType: string | null }): Promise<void> => {
      validated.push({ status: selected.status, contentType: selected.contentType });
    };
    const decode = (selected: { status: string; contentType: string | null }, value: unknown): unknown => {
      assert.equal(selected.contentType, 'application/json');
      if (typeof value !== 'object' || value === null || !('at' in value) || typeof value.at !== 'string') {
        throw new TypeError('expected { at: string }');
      }
      return { at: new Date(value.at) };
    };
    const result = await runtime.readResponse<DecodedResponse<{ at: Date }>>(
      'getItem',
      binResponse(200, { at: '2026-01-02T03:04:05.000Z' }),
      [contract],
      check,
      decode,
    );
    assert.equal(result.contentType, 'application/json');
    assert.ok(result.body.at instanceof Date);
    assert.equal(result.body.at.toISOString(), '2026-01-02T03:04:05.000Z');
    assert.deepEqual(validated, [{ status: '200', contentType: 'application/json' }]);
    assert.equal(decodedHeaders.length, 1);
  }

  const { codec: wildcardOnlyCodec, decodedHeaders: wildcardOnlyDecoded } = createTestCodec();
  const wildcardOnlyRuntime = new ClientRuntime('Codec', { baseUrl: 'https://api.test', codec: wildcardOnlyCodec });
  const wildcardOnlyContract: RuntimeResponseContract = {
    status: '200',
    content: [{ contentType: '*/*', framing: 'body' }],
    headers: [],
  };
  await assert.rejects(
    wildcardOnlyRuntime.readResponse('getItem', binResponse(200, { ok: true }), [wildcardOnlyContract]),
    /No response decoder configured for media type: application\/vnd\.htrp\+bin/,
  );
  assert.equal(wildcardOnlyDecoded.length, 0);
});
