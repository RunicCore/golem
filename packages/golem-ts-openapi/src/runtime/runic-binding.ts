/**
 * Internal WeakMap registration runtime for `@runic/core` controllers (`@exprtlabs/golem-ts-openapi/internal/runic-runtime`).
 * Called only by build-time rewritten controller files without NestJS, RxJS, or Reflect metadata.
 */
import type { DiscriminatorValue } from '@exprtlabs/golem/internal/model-runtime';
import type { QueryFieldTable } from './query-decode.js';

declare module '@exprtlabs/golem/internal/model-runtime' {
  /** The runic extension's data on a codec: the fields of the model that a query string decodes, by name. */
  interface CodecExtensionData {
    readonly runic?: QueryFieldTable;
  }
}

/** A variant of a discriminated union parameter: the literal tag values and its codec id. */
export type RunicUnionVariantSpec = readonly [values: readonly DiscriminatorValue[], id: string];

/** Compile-time input binding specification registered for one parameter slot of a Runic controller method. */
export type RunicInputSpec =
  | { readonly kind: 'codec'; readonly paramIndex: number; readonly id: string; readonly array: boolean; readonly field?: string }
  | { readonly kind: 'union'; readonly paramIndex: number; readonly property: string; readonly variants: readonly RunicUnionVariantSpec[]; readonly field?: string }
  | { readonly kind: 'fault'; readonly paramIndex: number; readonly reason: string; readonly field?: string };

/** Compile-time return codec specification registered for a Runic controller method. */
export interface RunicReturnSpec {
  readonly id: string;
  readonly array: boolean;
}

/** Compile-time route codec specification registered per `(controller, methodName)` in the WeakMap. */
export interface RunicRouteCodecSpec {
  readonly body?: readonly RunicInputSpec[];
  readonly query?: readonly RunicInputSpec[];
  readonly headers?: readonly RunicInputSpec[];
  readonly returns?: RunicReturnSpec;
}

const routeCodecs = new WeakMap<Function, Map<string, RunicRouteCodecSpec>>();

/**
 * Registers the compile-time codec specification for a Runic controller method in the module-private WeakMap.
 * Emitted at the bottom of rewritten controller classes; uses zero `Reflect` metadata.
 */
export function registerRunicRouteCodec(
  controller: Function,
  methodName: string,
  spec: RunicRouteCodecSpec,
): void {
  let methods = routeCodecs.get(controller);
  if (methods === undefined) {
    methods = new Map<string, RunicRouteCodecSpec>();
    routeCodecs.set(controller, methods);
  }
  methods.set(methodName, spec);
}

/**
 * Looks up the registered codec specification for `(controller, methodName)`, walking the constructor
 * prototype chain so inherited controller methods resolve cleanly while stopping at subclass overrides.
 */
export function getRunicRouteCodecSpec(
  controller: Function,
  methodName: string,
): RunicRouteCodecSpec | undefined {
  let current: unknown = controller;
  while (typeof current === 'function') {
    const spec = routeCodecs.get(current)?.get(methodName);
    if (spec !== undefined) return spec;
    if (typeof current.prototype === 'object' && current.prototype !== null && Object.hasOwn(current.prototype, methodName)) {
      return undefined;
    }
    const proto: unknown = Object.getPrototypeOf(current);
    if (proto === null || proto === Function.prototype || proto === Object.prototype) break;
    current = proto;
  }
  return undefined;
}
