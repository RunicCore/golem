import { assertValue, fromWireFormat, parse, stringify, toWireFormat, type DecodeOptions, type EncodeOptions } from '@exprtlabs/golem/serde';
import { validate } from '@exprtlabs/golem/validation';
import type {
  TCompareArray,
  TCompareFlat,
  TCompareNested,
  TCompareOptional,
  TCompareTuple,
  TCompareUnion,
} from './typia-comparison.model.js';

export interface GolemCompareOps<T = unknown> {
  readonly validate: (value: unknown) => boolean;
  readonly assert: (value: unknown) => T;
  readonly fromWireFormat: (wire: unknown, options?: DecodeOptions) => T;
  readonly toWireFormat: (value: T, options?: EncodeOptions) => unknown;
  readonly parse: (text: string, options?: DecodeOptions) => T;
  readonly stringify: (value: T, options?: EncodeOptions) => string;
}

export const golemCompareOps = {
  flat: {
    validate: (value: unknown) => validate<TCompareFlat>(value),
    assert: (value: unknown) => assertValue<TCompareFlat>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareFlat>(wire, options),
    toWireFormat: (value: TCompareFlat, options?: EncodeOptions) => toWireFormat<TCompareFlat>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareFlat>(text, options),
    stringify: (value: TCompareFlat, options?: EncodeOptions) => stringify<TCompareFlat>(value, options),
  } satisfies GolemCompareOps<TCompareFlat>,
  nested: {
    validate: (value: unknown) => validate<TCompareNested>(value),
    assert: (value: unknown) => assertValue<TCompareNested>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareNested>(wire, options),
    toWireFormat: (value: TCompareNested, options?: EncodeOptions) => toWireFormat<TCompareNested>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareNested>(text, options),
    stringify: (value: TCompareNested, options?: EncodeOptions) => stringify<TCompareNested>(value, options),
  } satisfies GolemCompareOps<TCompareNested>,
  union: {
    validate: (value: unknown) => validate<TCompareUnion>(value),
    assert: (value: unknown) => assertValue<TCompareUnion>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareUnion>(wire, options),
    toWireFormat: (value: TCompareUnion, options?: EncodeOptions) => toWireFormat<TCompareUnion>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareUnion>(text, options),
    stringify: (value: TCompareUnion, options?: EncodeOptions) => stringify<TCompareUnion>(value, options),
  } satisfies GolemCompareOps<TCompareUnion>,
  array: {
    validate: (value: unknown) => validate<TCompareArray>(value),
    assert: (value: unknown) => assertValue<TCompareArray>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareArray>(wire, options),
    toWireFormat: (value: TCompareArray, options?: EncodeOptions) => toWireFormat<TCompareArray>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareArray>(text, options),
    stringify: (value: TCompareArray, options?: EncodeOptions) => stringify<TCompareArray>(value, options),
  } satisfies GolemCompareOps<TCompareArray>,
  tuple: {
    validate: (value: unknown) => validate<TCompareTuple>(value),
    assert: (value: unknown) => assertValue<TCompareTuple>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareTuple>(wire, options),
    toWireFormat: (value: TCompareTuple, options?: EncodeOptions) => toWireFormat<TCompareTuple>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareTuple>(text, options),
    stringify: (value: TCompareTuple, options?: EncodeOptions) => stringify<TCompareTuple>(value, options),
  } satisfies GolemCompareOps<TCompareTuple>,
  optional: {
    validate: (value: unknown) => validate<TCompareOptional>(value),
    assert: (value: unknown) => assertValue<TCompareOptional>(value),
    fromWireFormat: (wire: unknown, options?: DecodeOptions) => fromWireFormat<TCompareOptional>(wire, options),
    toWireFormat: (value: TCompareOptional, options?: EncodeOptions) => toWireFormat<TCompareOptional>(value, options),
    parse: (text: string, options?: DecodeOptions) => parse<TCompareOptional>(text, options),
    stringify: (value: TCompareOptional, options?: EncodeOptions) => stringify<TCompareOptional>(value, options),
  } satisfies GolemCompareOps<TCompareOptional>,
} as const;
