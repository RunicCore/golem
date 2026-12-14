/**
 * Runtime IObject registry. Generated stringify/parse/validate bind here so
 * the build-time rewrite can turn `stringify<T>` into `requireObjectCodec(id).stringify`.
 */

import {
  createTranslatedIssue,
  IssueRepresentation,
  IssueSource,
  LibError,
  LibErrorKind,
  toIssue,
  type Issue,
} from './errors.js';
import { assertAcyclicGraph, inspectValueDepth, nestingDepthError, readRootFields, resolveMaxDepth, textNestsDeeperThan, valueNestsDeeperThan, type StripPlanRef } from './conversion.js';
import { withoutInstanceState } from './presence.js';
import type { SchemaIssue } from './issue-messages.js';
import type { GeneratedModelConstructor, ModelValidationContext, WireFormat } from './model.js';
import { registerGeneratedModel, type GeneratedModelValidatorEnhancer } from './model-registry.js';
import type { Validator } from './validation-runtime.js';

import { MODEL_CODEC_IDS_KEY } from './schema-keywords.js';
import { linkConstructorToCodec, registerObjectCodec, requireObjectCodec } from './codec-registry.js';

export { findCodecIdForConstructor, getObjectCodec, registerObjectCodec, requireObjectCodec } from './codec-registry.js';

/** The error a generic serde call throws when no build has rewritten its type argument. */
export function untransformedCallError(name: string): LibError {
  return new LibError(
    LibErrorKind.ValidationUnavailable,
    `${name}<T> was not rewritten to a generated function. Build with \`golem build\`, the golem Vite or esbuild plugin, or Node with \`--import @exprtlabs/golem/register\`; a package installed in \`node_modules\` is not rewritten.`,
  );
}

/**
 * The nesting bound of a call on a recursive model: how many levels of objects and arrays its input may nest, 512
 * by default. `Infinity` turns the bound off. A model that reaches no recursive model has no bound.
 */
interface MaxDepthOptions {
  readonly maxDepth?: number;
}

/**
 * The level a call validates at: `true` is the full check, `'sanity'` the shape only (JSON types, required and extra keys,
 * union tags, enums, tuple arity and date-times, without value limits or validation functions), `false` is off.
 */
export type ValidationLevel = boolean | 'sanity';

export interface ValidateOptions extends MaxDepthOptions {
  readonly failFast?: boolean;
  readonly validationContext?: ModelValidationContext;
  /**
   * The level of this call. The default is the level of the model, which the project level caps; a call may lower it,
   * never raise it above the project's, which throws `LibErrorKind.ValidationUnavailable`. Turning a `validate` or `assert`
   * call off has no meaning, so the option names a check only.
   */
  readonly validate?: true | 'sanity';
}

/** The option of one `stringify`, `toWireFormat`, `validate` or `assert` call. Decode does not take it. */
export interface AllowGetterOptions {
  /**
   * Counts a declared field of the root value when a getter or an inherited value supplies it. The default reads own
   * enumerable properties only, as `JSON.stringify` does. Nested values are judged without it.
   */
  readonly allowGetter?: boolean;
}

export interface SerdeOptions extends MaxDepthOptions {
  /** The level of this call: `false` turns validation off, `'sanity'` checks the shape only. See `ValidateOptions.validate`. */
  readonly validate?: ValidationLevel;
  readonly failFast?: boolean;
  readonly validationContext?: ModelValidationContext;
  /** Set by golem's rewrite for `parse<Class>` / `fromWireFormat<Class>`. */
  readonly construct?: GeneratedModelConstructor;
}

/** The `strip` option, the same for a decode and an encode. */
export interface StripOptions {
  /**
   * Removes each key that a closed object (`exact: true`, the default) does not declare, at every level and at every
   * validation level, before the value is checked. The result holds the declared keys only, also when it is a class instance.
   * It keeps the data of a map, an `AdditionalProperties` tag, pattern properties and an open object. A union of objects with
   * no tag keeps exact matching, and a tagged union picks its variant by the tag and then strips that variant.
   * An encode strips the plain objects of the model value, also those that an instance of a class holds in its declared fields, and leaves the value of a TSerde field as it is.
   */
  readonly strip?: true;
}

/** The options of one `parse` or `fromWireFormat` call. */
export interface DecodeOptions extends SerdeOptions, StripOptions {}

/** The options of one `stringify` or `toWireFormat` call. */
export interface EncodeOptions extends SerdeOptions, StripOptions {}

/**
 * What extensions add to a codec, by extension name. An extension adds its key by declaration merging, so the code that reads the key sees its type.
 * The job that writes the codec writes the values that the extensions give it through a hook.
 */
export interface CodecExtensionData {}

/** The data of a registered codec: each key is the name of an extension, and its value is that extension's. */
export type CodecData = { readonly [Name in keyof CodecExtensionData]?: CodecExtensionData[Name] };

export interface ObjectCodec<T = unknown> {
  readonly id: string;
  /** Origin of generated issues; TypeScript IObject/IModel vs OpenAPI SDK. */
  readonly issueSource?: IssueSource;
  stringify(value: T, options?: EncodeOptions & AllowGetterOptions): string;
  parse(text: string, options?: DecodeOptions): T;
  validate(value: unknown, options?: ValidateOptions & AllowGetterOptions): value is T;
  assert(value: unknown, options?: ValidateOptions & AllowGetterOptions): T;
  /** Returns the wire type of the argument; a registry codec (`T = unknown`) still types a model argument. */
  toWireFormat<Value extends T>(value: Value, options?: EncodeOptions & AllowGetterOptions): WireFormat<Value>;
  fromWireFormat(wire: unknown, options?: DecodeOptions): T;
}

/** A registered codec as the runtime of an extension sees it: `data` is on this type only, not on the public `ObjectCodec`. */
export interface InternalObjectCodec<T = unknown> extends ObjectCodec<T> {
  readonly data?: CodecData;
}

export interface ObjectCodecImpl<T = unknown> {
  stringify(value: T, options?: EncodeOptions): string;
  parse(text: string, options?: DecodeOptions): T;
  validate(value: unknown, options?: ValidateOptions): boolean;
  assert(value: unknown, options?: ValidateOptions): T;
  toWireFormat(value: T, options?: EncodeOptions): unknown;
  fromWireFormat(wire: unknown, options?: DecodeOptions): T;
  /** The data that extensions add to the codec, by extension name; absent when none adds any. */
  readonly data?: CodecData;
  /** The declared field names of a root object; `allowGetter` reads these. Another root has none, and the option has no effect. */
  readonly fields?: readonly string[];
  /** Set when the model reaches a recursive model: its input is bounded by `maxDepth` before it is converted or checked. */
  readonly recursive?: true;
  /** The plan of the model, when it has one. A call with `allowGetter` and `strip` does not read a key of the root that the plan removes, and a recursive model with a plan bounds the value that strip keeps, so a call with `strip` leaves the bound of its input to strip. */
  readonly stripPlan?: StripPlanRef;
  readonly issueSource?: IssueSource;
}

const iModelClasses = new Map<string, GeneratedModelConstructor>();
/** A codec schema plane; the validation reference names it (`Id`, `Id#wire`, `Id#model-only`, `Id#wire-only`). */
export type ValidationPlane = 'model' | 'wire' | 'model-only' | 'wire-only';
interface ContextValidatorCache {
  readonly first: Map<string, Validator>;
  readonly all: Map<string, Validator>;
}
const contextValidators = new WeakMap<ModelValidationContext, ContextValidatorCache>();

/** Resolve only within an explicit environment; this function never uses the global fallback. */
export function resolveModelValidationContextValidator(
  context: ModelValidationContext,
  reference: string,
  mode: 'first' | 'all',
): Validator {
  if (context === null || typeof context !== 'object') {
    throw new LibError(LibErrorKind.ValidationUnavailable, 'A model validation context must be an object.');
  }
  let cache = contextValidators.get(context);
  if (!cache) {
    cache = { first: new Map(), all: new Map() };
    contextValidators.set(context, cache);
  }
  const validators = mode === 'first' ? cache.first : cache.all;
  const cached = validators.get(reference);
  if (cached) return cached;

  const resolved: unknown = typeof context.resolve === 'function' ? context.resolve(reference, mode) : undefined;
  if (typeof resolved !== 'function') {
    throw new LibError(
      LibErrorKind.ValidationUnavailable,
      `The model validation context has no validator for schema ${JSON.stringify(reference)} (${mode}).`,
    );
  }
  const validator = resolved as Validator;
  validators.set(reference, validator);
  return validator;
}

/**
 * Codec ids registered for a model class, as a non-enumerable own property of
 * its prototype. Validation reads it without a registry import, so generated
 * validators need no import of this module. The compiler emits the same key.
 */
const MODEL_CODEC_IDS = Symbol.for(MODEL_CODEC_IDS_KEY);

function markModelCodecId(ctor: GeneratedModelConstructor, name: string): void {
  const prototype: object = ctor.prototype;
  const ids: readonly string[] = Object.hasOwn(prototype, MODEL_CODEC_IDS) ? Reflect.get(prototype, MODEL_CODEC_IDS) : [];
  if (ids.includes(name)) return;
  Object.defineProperty(prototype, MODEL_CODEC_IDS, { value: Object.freeze([...ids, name]), configurable: true });
}

const multiClassIds = new Set<string>();

export function registerIModelClass(name: string, ctor: GeneratedModelConstructor): void {
  iModelClasses.set(name, ctor);
  // `<codec id>#<class>` names one of several classes linked to a model; the model has no default class.
  const variant = name.indexOf('#');
  const id = variant > 0 ? name.slice(0, variant) : name;
  if (variant > 0) {
    multiClassIds.add(id);
    if (iModelClasses.get(id) !== undefined && iModelClasses.get(id) === modelBases.get(id)) {
      iModelClasses.delete(id);
    }
  }
  markModelCodecId(ctor, id);
  linkConstructorToCodec(ctor, id);
}

export function getIModelClass(id: string): GeneratedModelConstructor | undefined {
  return iModelClasses.get(id);
}

export function requireIModelClass(id: string): GeneratedModelConstructor {
  const ctor = getIModelClass(id);
  if (!ctor) {
    throw new LibError(
      LibErrorKind.ValidationUnavailable,
      `IModel class ${JSON.stringify(id)} is not registered.`,
    );
  }
  return ctor;
}

export interface ModelBaseDefinition {
  readonly fields: readonly string[];
  readonly init: (self: Record<string, unknown>, values: unknown) => void;
  readonly decode: (constructor: GeneratedModelConstructor, json: unknown) => object;
  readonly profile: { readonly validation: boolean | 'sanity' };
  readonly enhanceValidator?: GeneratedModelValidatorEnhancer;
  readonly additionalProperties?: boolean;
  readonly patternProperties?: readonly string[];
}

const modelBases = new Map<string, GeneratedModelConstructor>();

export function registerModelBase(id: string, definition: ModelBaseDefinition): GeneratedModelConstructor {
  class GolemModelBase {
    constructor(values: unknown = {}) {
      definition.init(this as unknown as Record<string, unknown>, values);
    }
    static parse(text: string, options?: DecodeOptions): unknown {
      if (typeof this !== 'function') throw new TypeError(`${id}.parse must be called on the model class (or bind it: Model.parse.bind(Model)).`);
      return requireObjectCodec(id).parse(text, { ...options, construct: options?.construct ?? (this as unknown as GeneratedModelConstructor) });
    }
    static fromWireFormat(wire: unknown, options?: DecodeOptions): unknown {
      if (typeof this !== 'function') throw new TypeError(`${id}.fromWireFormat must be called on the model class (or bind it: Model.fromWireFormat.bind(Model)).`);
      return requireObjectCodec(id).fromWireFormat(wire, { ...options, construct: options?.construct ?? (this as unknown as GeneratedModelConstructor) });
    }
    static stringify(value: unknown, options?: EncodeOptions & AllowGetterOptions): string {
      return requireObjectCodec(id).stringify(value, options);
    }
    static toWireFormat(value: unknown, options?: EncodeOptions & AllowGetterOptions): unknown {
      return requireObjectCodec(id).toWireFormat(value, options);
    }
    static validate(value: unknown, options?: ValidateOptions & AllowGetterOptions): boolean {
      return requireObjectCodec(id).validate(value, options);
    }
    static assert(value: unknown, options?: ValidateOptions & AllowGetterOptions): unknown {
      return requireObjectCodec(id).assert(value, options);
    }
  }
  registerGeneratedModel(GolemModelBase, {
    fields: definition.fields as readonly never[],
    conversion: {
      decode: (value, ctor) => definition.decode(ctor ?? GolemModelBase, value),
    },
    codecId: id,
    profile: definition.profile,
    ...(definition.enhanceValidator === undefined ? {} : { enhanceValidator: definition.enhanceValidator }),
    ...(definition.additionalProperties === undefined ? {} : { additionalProperties: definition.additionalProperties }),
    ...(definition.patternProperties === undefined ? {} : { patternProperties: definition.patternProperties }),
  });
  modelBases.set(id, GolemModelBase);
  if (multiClassIds.has(id)) {
    markModelCodecId(GolemModelBase, id);
    linkConstructorToCodec(GolemModelBase, id);
  } else {
    registerIModelClass(id, GolemModelBase);
  }
  return GolemModelBase;
}

export function modelBase(id: string): GeneratedModelConstructor {
  const base = modelBases.get(id);
  if (!base) {
    throw new LibError(
      LibErrorKind.ValidationUnavailable,
      `IModel base ${JSON.stringify(id)} is not registered.`,
    );
  }
  return base;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    const issue = createTranslatedIssue(
      { code: 'invalid_json' },
      [],
      IssueSource.JSON,
      { representation: IssueRepresentation.Wire },
    );
    throw new LibError(LibErrorKind.InvalidJson, issue.message, [issue], { cause });
  }
}

/**
 * Quote a string as a JSON token. Clean ASCII/BMP skips `JSON.stringify`;
 * quotes, escapes, controls, surrogates, and JS line separators use it.
 */
export function stringifyJsonString(value: string): string {
  if (typeof value !== 'string') {
    throw new LibError(LibErrorKind.Serialization, 'Expected a string.');
  }
  const length = value.length;
  for (let index = 0; index < length; index += 1) {
    const point = value.charCodeAt(index);
    if (
      point < 32
      || point === 0x22
      || point === 0x5c
      || (point >= 0xd800 && point <= 0xdfff)
      || point === 0x2028
      || point === 0x2029
    ) {
      return JSON.stringify(value);
    }
  }
  return `"${value}"`;
}

export function stringifyJsonNumber(value: number): number {
  if (!Number.isFinite(value)) {
    throw new LibError(LibErrorKind.Serialization, 'JSON numbers must be finite.');
  }
  return value;
}

export function stringifyJsonBoolean(value: boolean): string {
  return value ? 'true' : 'false';
}

export function stringifyJsonScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(stringifyJsonNumber(value));
  if (typeof value === 'string') return stringifyJsonString(value);
  const data = withoutInstanceState(value);
  const encoded = JSON.stringify(data);
  return encoded === undefined ? 'null' : encoded;
}

export function stringifyJsonArray<T>(
  elements: ArrayLike<T | undefined>,
  write: (element: T, index: number) => string | number,
): string {
  const length = Math.min(Math.max(Math.trunc(elements.length) || 0, 0), Number.MAX_SAFE_INTEGER);
  let out = '[';
  for (let index = 0; index < length; index += 1) {
    if (index !== 0) out += ',';
    const element = elements[index];
    out += element === undefined ? 'null' : write(element, index);
  }
  return `${out}]`;
}

/**
 * Rethrows a LibError as it is; wraps anything else in the Validation error of a check that could not finish.
 * A TValidation function that throws, or returns neither boolean nor string, is the application's fault, not the input's.
 */
export function validationUnfinished(error: unknown): never {
  if (error instanceof LibError) throw error;
  throw new LibError(LibErrorKind.Validation, 'Model validation could not finish.', [], { cause: error, causedByInput: false });
}

/** What a validator reports for `value`: the context's validator when the options name one, else the generated one. */
function runModelValidator(
  value: unknown,
  options: SerdeOptions | undefined,
  validator: Validator,
  reference: string,
  defaultLevel: ValidationLevel,
  cap: ValidationLevel,
): readonly SchemaIssue[] {
  const all = options?.failFast === false;
  const run = options?.validationContext === undefined
    ? validator
    : resolveModelValidationContextValidator(options.validationContext, reference, all ? 'all' : 'first');
  // A call that turns validation off never reaches a validator, so only `'sanity'` changes what runs here.
  const sanity = serdeValidates(options, defaultLevel, cap) === 'sanity';
  let issues: unknown;
  try {
    issues = run(value, all, sanity);
  } catch (error) {
    validationUnfinished(error);
  }
  if (Array.isArray(issues)) return issues as readonly SchemaIssue[];
  if (issues !== null && typeof issues === 'object' && typeof Reflect.get(issues, 'then') === 'function') {
    // A synchronous API cannot await this result, but consuming it keeps a rejected override from becoming an unhandled rejection.
    void Promise.resolve(issues).catch(() => undefined);
    throw new LibError(LibErrorKind.ValidationUnavailable, 'Synchronous model validation cannot use an asynchronous validator.');
  }
  throw new TypeError('A validator must return an array of issues.');
}

/** Whether `value` passes the validator, or the context's validator for `reference`. */
export function isValidModelValue(
  value: unknown,
  options: SerdeOptions | undefined,
  validator: Validator,
  reference: string,
  defaultLevel: ValidationLevel = true,
  cap: ValidationLevel = defaultLevel,
): boolean {
  return runModelValidator(value, options, validator, reference, defaultLevel, cap).length === 0;
}

/** The public issues of `value`: from the first failure, or from every failure with `failFast: false`. */
function modelValueIssues(
  value: unknown,
  options: SerdeOptions | undefined,
  validator: Validator,
  reference: string,
  representation: IssueRepresentation,
  source: IssueSource,
  defaultLevel: ValidationLevel,
  cap: ValidationLevel,
): readonly Issue[] {
  // A rule of a TValidation function is the application's, whatever generated the validator.
  return runModelValidator(value, options, validator, reference, defaultLevel, cap)
    .map((issue) => toIssue(issue, issue.code === 'custom' || issue.code === 'string_guard' ? IssueSource.Custom : source, representation));
}

/** The body of a generated assert function: throws the validation error when the value fails. */
export function assertModelValue(
  value: unknown,
  options: SerdeOptions | undefined,
  validator: Validator,
  reference: string,
  representation: IssueRepresentation,
  source: IssueSource,
  defaultLevel: ValidationLevel = true,
  cap: ValidationLevel = defaultLevel,
): void {
  const issues = modelValueIssues(value, options, validator, reference, representation, source, defaultLevel, cap);
  if (issues.length > 0) validationFailure(issues);
}

function validationFailure(issues: readonly Issue[]): never {
  throw new LibError(LibErrorKind.Validation, 'Model validation failed.', issues);
}

function validationUnavailable(message?: string): never {
  throw new LibError(
    LibErrorKind.ValidationUnavailable,
    message ?? 'Validation is not generated for this profile.',
  );
}

/**
 * The level one call runs at, from the call's `validate` option, the default level of the model and the cap, the level the
 * project generated. No option gives the default, `false` turns validation off, and a level up to the cap is the level. A
 * level above the cap throws `LibErrorKind.ValidationUnavailable`: the validators of that level do not exist.
 */
export function serdeValidates(options: SerdeOptions | undefined, defaultLevel: ValidationLevel, cap: ValidationLevel = defaultLevel): ValidationLevel {
  const requested = options?.validate;
  if (requested === undefined) return defaultLevel;
  if (requested === false) return false;
  // A JavaScript caller can pass anything; `null`, `0` or `''` must not read as "off".
  if (requested !== true && requested !== 'sanity') throw new TypeError(`The validate option takes true, 'sanity' or false; got ${String(requested)}.`);
  if (requested === true ? cap !== true : cap === false) {
    validationUnavailable(cap === false ? undefined : 'Full validation is not generated: this project validates at the sanity level.');
  }
  return requested;
}

/**
 * Whether a public entry of a sanity project may answer from its fast check: no validation context decides, and the call
 * does not ask for full. That call must throw whatever the value, and the validator behind the fast check refuses it.
 */
export function fastable(options: SerdeOptions | undefined): boolean {
  return options?.validate !== true && options?.validationContext === undefined;
}

/**
 * The `validate<Id>` and `assert<Id>` of a model generated with validation off. Each model's file types the one stub as
 * its own function, so the file holds no body for it.
 */
export function validationUnavailableStub(value: unknown, options?: ValidateOptions): value is never;
export function validationUnavailableStub(value: unknown, options?: ValidateOptions): never;
export function validationUnavailableStub(): never {
  return validationUnavailable();
}

/** Registers the codec of `id`. */
export function createObjectCodec<T>(id: string, impl: ObjectCodecImpl<T>): ObjectCodec<T> {
  const fields = impl.fields;
  const bounded = impl.recursive === true;
  // Input to a recursive model is walked once, without recursion, before the generated code recurses over it. The walk
  // reads the text of `parse` without parsing it. `validate` answers false for input it will not walk.
  const rejectDeepText = (text: string, options: MaxDepthOptions | undefined): void => {
    const limit = resolveMaxDepth(options?.maxDepth);
    if (typeof text === 'string' && textNestsDeeperThan(text, limit)) throw nestingDepthError(limit);
  };
  const rejectDeepValue = (value: unknown, options: MaxDepthOptions | undefined): void => {
    const limit = resolveMaxDepth(options?.maxDepth);
    if (valueNestsDeeperThan(value, limit)) throw nestingDepthError(limit);
  };
  // A call with `strip` on a codec that bounds the value it keeps leaves the bound to the decode, which strips first.
  const boundsStripped = (options: DecodeOptions | undefined): boolean => options?.strip === true && bounded && impl.stripPlan !== undefined;
  // Without `allowGetter` the value is the root as it is: the check is written in each call, so no function call and no copy.
  // With it, the root is read once into a copy, and a call that strips leaves out the keys that strip removes.
  const readRoot = <Value>(value: Value, strip: StripPlanRef): Value => fields === undefined ? value : readRootFields(value, fields, strip) as Value;
  const codec: InternalObjectCodec<T> = {
    id,
    issueSource: impl.issueSource,
    ...(impl.data ? { data: impl.data } : {}),
    stringify: (value, options) => impl.stringify(options?.allowGetter === true ? readRoot(value, options.strip === true ? impl.stripPlan : undefined) : value, options),
    parse: (text, options) => {
      if (bounded && !boundsStripped(options)) rejectDeepText(text, options);
      return impl.parse(text, options);
    },
    // The bound judges the root the implementation reads, so nesting that a root getter supplies counts with `allowGetter`.
    validate: (value, options): value is T => {
      const checked = options?.allowGetter === true ? readRoot(value, undefined) : value;
      if (bounded && inspectValueDepth(checked, resolveMaxDepth(options?.maxDepth)) !== 'ok') return false;
      return impl.validate(checked, options);
    },
    assert: (value, options) => {
      const checked = options?.allowGetter === true ? readRoot(value, undefined) : value;
      if (bounded) {
        const limit = resolveMaxDepth(options?.maxDepth);
        const depth = inspectValueDepth(checked, limit);
        if (depth === 'tooDeep') throw nestingDepthError(limit);
        if (depth === 'cycle') assertAcyclicGraph(checked, LibErrorKind.Deserialization);
      }
      const result = impl.assert(checked, options);
      return checked === value ? result : value as T;
    },
    // The generated implementation returns the emitted JSON type, which WireFormat mirrors.
    toWireFormat: <Value extends T>(value: Value, options?: EncodeOptions & AllowGetterOptions) => impl.toWireFormat(options?.allowGetter === true ? readRoot(value, options.strip === true ? impl.stripPlan : undefined) : value, options) as WireFormat<Value>,
    fromWireFormat: (wire, options) => {
      if (bounded && !boundsStripped(options)) rejectDeepValue(wire, options);
      return impl.fromWireFormat(wire, options);
    },
  };
  registerObjectCodec(codec);
  return codec;
}

/** Public schema key that addresses one plane of this codec in a validation context: the codec id, then `#plane` for a residual or wire plane. */
export function objectCodecValidationReference(codec: ObjectCodec, plane: ValidationPlane): string {
  return plane === 'model' ? codec.id : `${codec.id}#${plane}`;
}
