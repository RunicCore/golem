import assert from 'node:assert/strict';
import * as nest from '@exprtlabs/golem-ts-openapi/nest';
import { nestModelCodec } from '@exprtlabs/golem-ts-openapi/internal/nest-runtime';
import { LibError } from '@exprtlabs/golem/errors';
import 'reflect-metadata';
import { codecIdOf } from './codec-id.js';
import type { ComparisonFixture } from './fixture-contract.js';
import { NestQuery } from './http-paths.model.js';
import { PaymentsClient } from './sdk/index.js';

type QueryDecoderOf = (metatype: unknown) => ((query: unknown) => unknown) | undefined;

/**
 * The release check compiles this file against the packages of a base ref, and an older base has no `nestQueryDecoder`. A namespace import
 * keeps the file compiling there; without the export the `nest-query` fixture is left out, and the release check skips the payload (`requires` in cases.ts).
 */
const nestQueryDecoder: QueryDecoderOf | undefined = 'nestQueryDecoder' in nest ? nest.nestQueryDecoder as QueryDecoderOf : undefined;

const VALIDATE_OFF = { validate: false } as const;

function consumeNestQuery(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const query = value as Partial<NestQuery>;
  const limit = typeof query.limit === 'number' ? query.limit : 0;
  const active = query.active ? 1 : 0;
  const ids = Array.isArray(query.ids) ? query.ids.length : 0;
  const tags = Array.isArray(query.tags) ? query.tags.length : 0;
  const since = query.since instanceof Date ? query.since.getUTCFullYear() : 0;
  return limit + active + ids + tags + since;
}

function consumeClientResponse(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const res = value as { status?: unknown; body?: { amount?: unknown; currency?: unknown } };
  const status = typeof res.status === 'number' ? res.status : 0;
  const amount = typeof res.body?.amount === 'number' ? res.body.amount : 0;
  const currency = typeof res.body?.currency === 'string' ? res.body.currency.length : 0;
  return status + amount + currency;
}

/** The query object that Express gives a handler for `?limit=25&active=true&ids=1&ids=2&ids=3&tags=a&tags=b&q=shoes&since=...`: strings, and a repeated key as an array of strings. */
const queryWire = () => ({ limit: '25', active: 'true', ids: ['1', '2', '3'], tags: ['a', 'b'], q: 'shoes', since: '2026-01-01T00:00:00.000Z' });

/**
 * The token that a `@Query()` parameter of this model carries, built as the nest rewrite builds it: `nestModelCodec` binds the codec id
 * to the parameter's `design:paramtypes` entry, and `nestQueryDecoder` reads it from there.
 */
function queryToken(codecId: string): unknown {
  class Handler {}
  nestModelCodec(codecId)(Handler.prototype, 'handle', 0);
  return (Reflect as unknown as { getMetadata(key: string, target: object, property: string): unknown[] }).getMetadata('design:paramtypes', Handler.prototype, 'handle')[0];
}

/**
 * `nest-query`: the decode a NestJS handler does on its query. The query-field table (`codec.data.nest`) comes from the nest extension's
 * `model.codecData` hook, which project.ts turns on for the generated models, as a Nest app's build does.
 */
function nestQueryFixture(validation: boolean, resolve: QueryDecoderOf): ComparisonFixture {
  const token = queryToken(codecIdOf('TNestQuery'));
  // The interceptor resolves the decoder on every request (a cache lookup in `queryWireDecoder`), so each timed call does too.
  const decodeQuery = (query: unknown): unknown => {
    const decoder = resolve(token);
    if (!decoder) throw new Error('nestQueryDecoder found no codec for the query model');
    return decoder(query);
  };
  decodeQuery(queryWire());
  const payload = queryWire();
  const options = validation ? undefined : VALIDATE_OFF;
  return {
    name: 'nest-query', payload, consume: consumeNestQuery,
    operations: { 'object-to-model': () => NestQuery.fromWireFormat(decodeQuery(payload), options) },
    verify: async () => {
      const original = structuredClone(payload);
      const decoded = NestQuery.fromWireFormat(decodeQuery(payload), options);
      assert.ok(decoded instanceof NestQuery);
      assert.deepEqual([decoded.limit, decoded.active, decoded.ids, decoded.tags, decoded.q], [25, true, [1, 2, 3], ['a', 'b'], 'shoes']);
      assert.ok(decoded.since instanceof Date);
      assert.deepEqual(payload, original);
      if (!validation) return;
      // A query that does not fit its type stays a string, so the validator rejects it, and the error blames the input.
      assert.throws(() => NestQuery.fromWireFormat(decodeQuery({ ...queryWire(), limit: 'many' })), (error: unknown) => error instanceof LibError && error.causedByInput);
    },
  };
}

const MONEY = { amount: 12.5, currency: 'USD' };

/**
 * `client-call`: one call of the generated Money client (`createPayment`, a POST with a JSON body) on a fetch stub. No network. A body can be read
 * once, so the stub builds a new `Response` for each call; its constructor is part of the timed work. The stub keeps the request body it got.
 */
function clientCallFixture(): ComparisonFixture {
  const text = JSON.stringify(MONEY);
  const responseInit = { status: 201, headers: { 'content-type': 'application/json' } };
  let sent: unknown;
  const fetchImpl: typeof fetch = async (_url, init) => { sent = init?.body; return new Response(text, responseInit); };
  const createPayment = new PaymentsClient({ baseUrl: 'http://bench.invalid', fetchImpl }).createPayment();
  const input = { body: MONEY };
  return {
    name: 'client-call', payload: MONEY, consume: consumeClientResponse,
    operations: { call: () => createPayment.execute(input) },
    verify: async () => {
      const original = structuredClone(MONEY);
      const response = await createPayment.execute(input);
      assert.equal(response.status, 201);
      assert.deepEqual(response.body, MONEY);
      assert.equal(sent, text, 'the request body is the expected wire text');
      assert.deepEqual(MONEY, original);
    },
  };
}

/** The HTTP-edge payloads of the golem cost table: the NestJS query decode and a generated client call. */
export function createHttpPathFixtures(validation: boolean): readonly ComparisonFixture[] {
  return [...(nestQueryDecoder ? [nestQueryFixture(validation, nestQueryDecoder)] : []), clientCallFixture()];
}
