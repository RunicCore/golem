/**
 * Shared, framework-free query wire decoding and discriminated union input resolution used by both
 * `nest-binding.ts` and `runic.ts`. Contains zero NestJS, RxJS, or Reflect dependencies.
 */
import {
  presentValue,
  recordOrUndefined,
  requireModelObject,
  unknownDiscriminatorValue,
  type DiscriminatorValue,
} from '@exprtlabs/golem/internal/model-runtime';
import { getIModelClass, getObjectCodec, type ObjectCodec, type SerdeOptions } from '@exprtlabs/golem/serde';
import { decodeQueryField, type QueryFieldTable } from './query-decode.js';

export type QueryWireDecoder = (query: unknown) => unknown;

/** A resolved discriminated union input that dispatches `fromWireFormat` and `decodeQuery` by tag value. */
export interface DiscriminatedUnionInput {
  fromWireFormat(wire: unknown, options?: SerdeOptions): unknown;
  decodeQuery(query: unknown): unknown;
  readonly key: string;
  readonly variantIds: readonly string[];
}

function isDiscriminatorValue(value: unknown): value is DiscriminatorValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Builds a decoder that turns query string values into the scalar, array, tuple, or deepObject shapes
 * declared in `table`, defining fields via `Object.defineProperty` so `__proto__` stays data.
 */
export function createQueryWireDecoder(table: QueryFieldTable | undefined): QueryWireDecoder {
  const decoded = Object.entries(table ?? {});
  if (decoded.length === 0) return (query) => query;
  return (query) => {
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
}

/**
 * Resolves a discriminated union of registered codecs by `property` and `variants`.
 * Returns `{ ok: false, missingIds }` if any variant codec is not yet registered.
 */
export function createDiscriminatedUnionInput(
  property: string,
  variants: readonly (readonly [readonly DiscriminatorValue[], string])[],
  decodeVariantQuery: (codec: ObjectCodec, query: unknown) => unknown,
): { readonly ok: true; readonly union: DiscriminatedUnionInput } | { readonly ok: false; readonly missingIds: readonly string[] } {
  const members = variants.map(([values, id]) => ({
    values,
    id,
    codec: getObjectCodec(id),
    construct: getIModelClass(id),
  }));
  const missingIds = members.filter((member) => member.codec === undefined).map((member) => member.id);
  if (missingIds.length > 0) return { ok: false, missingIds };

  const registered = members.flatMap((member) => member.codec === undefined ? [] : [{
    values: member.values,
    id: member.id,
    codec: member.codec,
    construct: member.construct,
  }]);
  const variantIds = variants.map(([, id]) => id);
  const picked = (record: Readonly<Record<string, unknown>>): (typeof registered)[number] | undefined => {
    const tag = presentValue(record, property);
    return isDiscriminatorValue(tag)
      ? registered.find((member) => member.values.includes(tag))
      : undefined;
  };

  return {
    ok: true,
    union: {
      key: JSON.stringify([property, variants]),
      variantIds,
      fromWireFormat(wire, options) {
        const record = requireModelObject(wire, 'The input');
        const member = picked(record);
        if (!member) return unknownDiscriminatorValue(property, presentValue(record, property), 'deserialize');
        return member.codec.fromWireFormat(wire, { ...options, construct: member.construct });
      },
      decodeQuery(query) {
        const record = recordOrUndefined(query);
        const tag = record && presentValue(record, property);
        // A query tag is text: the picked variant decodes it to a number or a boolean when its tag has that type.
        const member = typeof tag === 'string'
          ? registered.find((each) => each.values.some((value) => String(value) === tag))
          : undefined;
        return member ? decodeVariantQuery(member.codec, query) : query;
      },
    },
  };
}
