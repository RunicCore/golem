/**
 * Public WeakMap runtime for `@runic/core/http` and `CoreValidationInterceptor` (`@exprtlabs/golem-ts-openapi/runic`).
 * Resolves route codecs registered by the build-time `runic` extension without NestJS, RxJS, or Reflect metadata.
 */
import {
  presentValue,
  recordOrUndefined,
  requireModelObject,
  unknownDiscriminatorValue,
  type DiscriminatorValue,
  type InternalObjectCodec,
} from '@exprtlabs/golem/internal/model-runtime';
import type { GeneratedModelConstructor } from '@exprtlabs/golem/model';
import { getIModelClass, getObjectCodec, type ObjectCodec, type SerdeOptions } from '@exprtlabs/golem/serde';
import { decodeQueryField, type QueryFieldTable } from './query-decode.js';
import {
  getRunicRouteCodecSpec,
  type RunicInputSpec,
  type RunicReturnSpec,
  type RunicRouteCodecSpec,
  type RunicUnionVariantSpec,
} from './runic-binding.js';

export type {
  RunicInputSpec,
  RunicReturnSpec,
  RunicRouteCodecSpec,
  RunicUnionVariantSpec,
};

function assertNever(value: never): never {
  throw new TypeError(`Unexpected value: ${JSON.stringify(value)}`);
}

function isDiscriminatorValue(value: unknown): value is DiscriminatorValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function hasCodecData(codec: ObjectCodec): codec is InternalObjectCodec {
  return 'data' in codec;
}

function isQueryFieldTable(value: unknown): value is QueryFieldTable {
  return recordOrUndefined(value) !== undefined;
}

/** A resolved tagged union of registered codecs that converts a wire value through the variant its tag picks. */
export interface RunicUnionInput {
  fromWireFormat(wire: unknown, options?: SerdeOptions): unknown;
  decodeQuery(query: unknown): unknown;
  readonly key: string;
  readonly variantIds: readonly string[];
}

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

type QueryWireDecoder = (query: unknown) => unknown;

const queryWireDecoders = new WeakMap<ObjectCodec, QueryWireDecoder>();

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
  const decoded = Object.entries(queryFieldTableOf(codec) ?? {});
  const decoder: QueryWireDecoder = decoded.length === 0 ? (query) => query : (query) => {
    const record = recordOrUndefined(query);
    if (!record) return query;
    let copy: Record<string, unknown> | undefined;
    for (const [name, shape] of decoded) {
      if (!Object.hasOwn(record, name)) continue;
      copy ??= { ...record };
      // Define rather than assign so a field named __proto__ stays data.
      Object.defineProperty(copy, name, {
        value: decodeQueryField(record[name], shape),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy ?? query;
  };
  queryWireDecoders.set(codec, decoder);
  return decoder;
}

/**
 * Decodes query string values into the scalar, array, tuple, or deepObject shapes declared by `codec.data?.runic`
 * (or `codec.data?.nest` as fallback) before wire validation runs.
 */
export function decodeRunicQuery(codec: ObjectCodec, query: unknown): unknown {
  return queryWireDecoderFor(codec)(query);
}

function resolveRunicInput(spec: RunicInputSpec, isQuery: boolean): RunicResolvedInput {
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
      };
    }
    case 'union': {
      const members = spec.variants.map(([values, id]) => ({
        values,
        id,
        codec: getObjectCodec(id),
        construct: getIModelClass(id),
      }));
      const missing = members.filter((member) => member.codec === undefined).map((member) => `"${member.id}"`);
      if (missing.length > 0) {
        return {
          kind: 'fault',
          paramIndex: spec.paramIndex,
          ...fieldProp,
          reason: `golem fault: union variant codec ${missing.join(' and ')} is not registered; ensure the generated model modules loaded.`,
        };
      }
      const registered = members.flatMap((member) => member.codec === undefined ? [] : [{
        values: member.values,
        id: member.id,
        codec: member.codec,
        construct: member.construct,
      }]);
      const variantIds = spec.variants.map(([, id]) => id);
      const picked = (record: Readonly<Record<string, unknown>>): (typeof registered)[number] | undefined => {
        const tag = presentValue(record, spec.property);
        return isDiscriminatorValue(tag)
          ? registered.find((member) => member.values.includes(tag))
          : undefined;
      };
      const union: RunicUnionInput = {
        key: JSON.stringify([spec.property, spec.variants]),
        variantIds,
        fromWireFormat(wire, options) {
          const record = requireModelObject(wire, 'The input');
          const member = picked(record);
          if (!member) return unknownDiscriminatorValue(spec.property, presentValue(record, spec.property), 'deserialize');
          return member.codec.fromWireFormat(wire, { ...options, construct: member.construct });
        },
        decodeQuery(query) {
          const record = recordOrUndefined(query);
          const tag = record && presentValue(record, spec.property);
          const member = typeof tag === 'string'
            ? registered.find((each) => each.values.some((value) => String(value) === tag))
            : undefined;
          return member ? decodeRunicQuery(member.codec, query) : query;
        },
      };
      return { kind: 'union', paramIndex: spec.paramIndex, ...fieldProp, union };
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
  return {
    ...(spec.body === undefined ? {} : { body: spec.body.map((item) => resolveRunicInput(item, false)) }),
    ...(spec.query === undefined ? {} : { query: spec.query.map((item) => resolveRunicInput(item, true)) }),
    ...(spec.headers === undefined ? {} : { headers: spec.headers.map((item) => resolveRunicInput(item, false)) }),
    ...(spec.returns === undefined ? {} : { returns: resolveRunicReturn(spec.returns) }),
  };
}
