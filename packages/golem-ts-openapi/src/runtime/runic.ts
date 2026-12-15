/**
 * Public WeakMap runtime for `@runic/core/http` and `CoreValidationInterceptor` (`@exprtlabs/golem-ts-openapi/runic`).
 * Resolves route codecs registered by the build-time `runic` extension without NestJS, RxJS, or Reflect metadata.
 */
import {
  recordOrUndefined,
  type InternalObjectCodec,
} from '@exprtlabs/golem/internal/model-runtime';
import type { GeneratedModelConstructor } from '@exprtlabs/golem/model';
import { getIModelClass, getObjectCodec, type ObjectCodec, type SerdeOptions } from '@exprtlabs/golem/serde';
import type { QueryFieldTable } from './query-decode.js';
import {
  getRunicRouteCodecSpec,
  type RunicInputSpec,
  type RunicReturnSpec,
  type RunicRouteCodecSpec,
  type RunicUnionVariantSpec,
} from './runic-binding.js';
import {
  createDiscriminatedUnionInput,
  createQueryWireDecoder,
  type DiscriminatedUnionInput,
  type QueryWireDecoder,
} from './wire-binding.js';

export type {
  RunicInputSpec,
  RunicReturnSpec,
  RunicRouteCodecSpec,
  RunicUnionVariantSpec,
};

function assertNever(value: never): never {
  throw new TypeError(`Unexpected value: ${JSON.stringify(value)}`);
}

function hasCodecData(codec: ObjectCodec): codec is InternalObjectCodec {
  return 'data' in codec;
}

function isQueryFieldTable(value: unknown): value is QueryFieldTable {
  return recordOrUndefined(value) !== undefined;
}

/** A resolved tagged union of registered codecs that converts a wire value through the variant its tag picks. */
export type RunicUnionInput = DiscriminatedUnionInput;

/** Resolved runtime binding for a single Runic controller input slot (`body`, `query`, or `headers`). */
export type RunicResolvedInput =
  | {
    readonly kind: 'codec';
    readonly paramIndex: number;
    readonly id: string;
    readonly array: boolean;
    readonly field?: string;
    readonly codec: ObjectCodec;
    readonly construct?: GeneratedModelConstructor;
    readonly decodeQuery?: (query: unknown) => unknown;
    readonly decodeHeaders?: (headers: unknown, options?: SerdeOptions) => unknown;
  }
  | {
    readonly kind: 'union';
    readonly paramIndex: number;
    readonly field?: string;
    readonly union: RunicUnionInput;
  }
  | {
    readonly kind: 'fault';
    readonly paramIndex: number;
    readonly reason: string;
    readonly field?: string;
  };

/** Resolved runtime binding for a Runic controller method's return value. */
export interface RunicResolvedReturn {
  readonly id: string;
  readonly array: boolean;
  readonly codec: ObjectCodec;
}

/** Resolved runtime codecs for a Runic controller method. */
export interface RunicRouteCodec {
  readonly body?: readonly RunicResolvedInput[];
  readonly query?: readonly RunicResolvedInput[];
  readonly headers?: readonly RunicResolvedInput[];
  readonly returns?: RunicResolvedReturn;
}

const queryWireDecoders = new WeakMap<ObjectCodec, QueryWireDecoder>();
const resolvedRouteCache = new WeakMap<RunicRouteCodecSpec, RunicRouteCodec>();

function queryFieldTableOf(codec: ObjectCodec): QueryFieldTable | undefined {
  if (!hasCodecData(codec)) return undefined;
  const data = recordOrUndefined(codec.data);
  if (data === undefined) return undefined;
  const table = data.runic ?? data.nest;
  return isQueryFieldTable(table) ? table : undefined;
}

function queryWireDecoderFor(codec: ObjectCodec): QueryWireDecoder {
  const cached = queryWireDecoders.get(codec);
  if (cached !== undefined) return cached;
  const decoder = createQueryWireDecoder(queryFieldTableOf(codec));
  queryWireDecoders.set(codec, decoder);
  return decoder;
}

/** The headers of a request without empty-string entries (an empty header is treated as not sent), stored in a null-prototype record. */
function presentHeaders(headers: unknown): Record<string, unknown> {
  const present: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const record = recordOrUndefined(headers);
  if (record === undefined) return present;
  for (const [key, value] of Object.entries(record)) {
    if (value !== '') present[key] = value;
  }
  return present;
}

/**
 * Decodes query string values into the scalar, array, tuple, or deepObject shapes declared by `codec.data?.runic`
 * (or `codec.data?.nest` as fallback) before wire validation runs.
 */
export function decodeRunicQuery(codec: ObjectCodec, query: unknown): unknown {
  return queryWireDecoderFor(codec)(query);
}

function resolveRunicInput(spec: RunicInputSpec, isQuery: boolean, isHeaders: boolean): RunicResolvedInput {
  const fieldProp = spec.field === undefined ? {} : { field: spec.field };
  switch (spec.kind) {
    case 'codec': {
      const codec = getObjectCodec(spec.id);
      if (codec === undefined) {
        return {
          kind: 'fault',
          paramIndex: spec.paramIndex,
          ...fieldProp,
          reason: `golem fault: codec "${spec.id}" is not registered; ensure the generated model module loaded.`,
        };
      }
      const construct = getIModelClass(spec.id);
      return {
        kind: 'codec',
        paramIndex: spec.paramIndex,
        id: spec.id,
        array: spec.array,
        ...fieldProp,
        codec,
        ...(construct === undefined ? {} : { construct }),
        ...(isQuery ? { decodeQuery: queryWireDecoderFor(codec) } : {}),
        ...(isHeaders
          ? {
            decodeHeaders: (headers: unknown, options?: SerdeOptions) =>
              codec.fromWireFormat(presentHeaders(headers), {
                ...options,
                strip: true,
                ...(construct === undefined ? {} : { construct }),
              }),
          }
          : {}),
      };
    }
    case 'union': {
      const resolved = createDiscriminatedUnionInput(spec.property, spec.variants, decodeRunicQuery);
      if (!resolved.ok) {
        const missing = resolved.missingIds.map((id) => `"${id}"`);
        return {
          kind: 'fault',
          paramIndex: spec.paramIndex,
          ...fieldProp,
          reason: `golem fault: union variant codec ${missing.join(' and ')} is not registered; ensure the generated model modules loaded.`,
        };
      }
      return { kind: 'union', paramIndex: spec.paramIndex, ...fieldProp, union: resolved.union };
    }
    case 'fault':
      return { kind: 'fault', paramIndex: spec.paramIndex, ...fieldProp, reason: spec.reason };
    default:
      return assertNever(spec);
  }
}

function resolveRunicReturn(spec: RunicReturnSpec): RunicResolvedReturn {
  const codec = getObjectCodec(spec.id);
  if (codec === undefined) {
    throw new TypeError(
      `golem fault: the build marked the return with model "${spec.id}", but the generated module of that model did not load, so its codec is not registered.`,
    );
  }
  return { id: spec.id, array: spec.array, codec };
}

function hasFault(inputs: readonly RunicResolvedInput[] | undefined): boolean {
  return inputs?.some((item) => item.kind === 'fault') === true;
}

/**
 * Resolves the registered WeakMap route codec for `(controller, methodName)` lazily from `@exprtlabs/golem/serde`.
 * Unregistered input codecs fail closed as `{ kind: 'fault', paramIndex, reason }` rather than silently skipping validation.
 */
export function getRunicRouteCodec(
  controller: Function,
  methodName: string,
): RunicRouteCodec | undefined {
  const spec = getRunicRouteCodecSpec(controller, methodName);
  if (spec === undefined) return undefined;
  const cached = resolvedRouteCache.get(spec);
  if (cached !== undefined) return cached;
  const resolved: RunicRouteCodec = {
    ...(spec.body === undefined ? {} : { body: spec.body.map((item) => resolveRunicInput(item, false, false)) }),
    ...(spec.query === undefined ? {} : { query: spec.query.map((item) => resolveRunicInput(item, true, false)) }),
    ...(spec.headers === undefined ? {} : { headers: spec.headers.map((item) => resolveRunicInput(item, false, true)) }),
    ...(spec.returns === undefined ? {} : { returns: resolveRunicReturn(spec.returns) }),
  };
  if (!hasFault(resolved.body) && !hasFault(resolved.query) && !hasFault(resolved.headers)) {
    resolvedRouteCache.set(spec, resolved);
  }
  return resolved;
}
