import type { ImportedFunction } from '../../model-registry.js';

/** Type names a JSON Schema `type` keyword can test. */
export type IrTypeName = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';

/** `type`: the value must be one of the named types. */
interface IrType {
  readonly kind: 'type';
  readonly names: readonly IrTypeName[];
}

/** `const` and `enum`: the value must equal one of `values` (JSON Schema equality). */
interface IrLiteral {
  readonly kind: 'literal';
  readonly values: readonly unknown[];
}

/** `format` for a format the runtime checks. */
interface IrFormat {
  readonly kind: 'format';
  readonly format: string;
}

/** String keywords; they apply to strings only. Lengths count code points. */
export interface IrString {
  readonly kind: 'string';
  readonly minLength?: number;
  readonly maxLength?: number;
  /** A source already known to compile as `new RegExp(source, 'u')`. */
  readonly pattern?: string;
}

/** Number keywords; they apply to numbers only. */
export interface IrNumber {
  readonly kind: 'number';
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly maximum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
}

/** `contains` with its counts: the number of items that pass `fn` must lie between the two limits. */
export interface IrContains {
  /** The function every item is tried against; its issues are not reported. */
  readonly fn: number;
  /** 1 when `minContains` is absent; 0 makes `contains` pass without a match. */
  readonly min: number;
  readonly max?: number;
}

/**
 * Array keywords; they apply to arrays only. When the compilation uses `unevaluatedItems`, the check is kept
 * even if no keyword in it can fail, because `prefixItems`, `items` and `contains` mark the items they evaluate.
 */
export interface IrArray {
  readonly kind: 'array';
  readonly prefixItems: readonly IrSchema[];
  /** Applies to the items after `prefixItems`. */
  readonly items?: IrSchema;
  /** No item may follow `prefixItems`: `items: false`. One `tooBig` issue says so, with `limit` the prefix length. */
  readonly closed: boolean;
  readonly contains?: IrContains;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems: boolean;
}

export interface IrProperty {
  readonly key: string;
  readonly schema: IrSchema;
  /** Declared `<Decl>.<field>` owner when `issueMessages` is enabled; absent otherwise. */
  readonly owner?: string;
}

/** What `additionalProperties` does with a key that `properties` does not name. */
export type IrAdditional =
  | { readonly kind: 'forbid' }
  | { readonly kind: 'schema'; readonly schema: IrSchema };

/** A `patternProperties` entry; a key that matches `pattern` must pass `schema`. */
export interface IrPatternProperty {
  /** A source already known to compile as `new RegExp(source, 'u')`. */
  readonly pattern: string;
  readonly schema: IrSchema;
}

/** `dependentRequired`: when `trigger` is present, every key in `keys` must be too. */
interface IrDependentRequired {
  readonly trigger: string;
  readonly keys: readonly string[];
}

/**
 * Object keywords; they apply to plain objects only. When the compilation uses `unevaluatedProperties`, the check
 * is kept even if no keyword in it can fail, because `properties`, `patternProperties` and `additionalProperties`
 * mark the keys they evaluate.
 */
export interface IrObject {
  readonly kind: 'object';
  readonly required: readonly string[];
  readonly dependentRequired: readonly IrDependentRequired[];
  readonly properties: readonly IrProperty[];
  readonly patternProperties: readonly IrPatternProperty[];
  readonly additional?: IrAdditional;
  /** A function that every key, read as a string, must pass; a failing key is one `invalidKey` issue. */
  readonly propertyNames?: number;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  /** Declared model name `<Decl>` when `issueMessages` is enabled on a named root object; absent otherwise. */
  readonly ownerPrefix?: string;
}

/** A reference: the value must pass the shared function `fn`; its issues are reported as they are. */
interface IrCall {
  readonly kind: 'call';
  readonly fn: number;
}

/** `allOf`: every branch applies to the value; the issues of all failing branches are reported. */
interface IrAllOf {
  readonly kind: 'allOf';
  readonly branches: readonly IrSchema[];
}

/** A `oneOf` whose branches each state their tag values: the tag selects the one branch to run. */
export interface IrDiscriminator {
  /** The property that holds the tag. */
  readonly property: string;
  /** The tag values of each branch, in branch order; no value belongs to two branches. */
  readonly tags: readonly (readonly unknown[])[];
  /**
   * True when a branch leaves the tag optional: a value that carries one of the tags runs its branch only, and any other
   * value is checked as a plain `oneOf`, so a value without the tag can still match.
   */
  readonly optional?: true;
}

/**
 * `anyOf` and `oneOf`: one `union` issue says how many branches matched. With a discriminator only the selected
 * branch runs and reports its own issues, and an unknown tag is a `literal` issue on the tag property.
 */
export interface IrUnion {
  readonly kind: 'union';
  readonly exactlyOne: boolean;
  /** Function ids; without a discriminator a branch is run only to learn whether it matches. */
  readonly branches: readonly number[];
  readonly discriminator?: IrDiscriminator;
}

/** `if`, `then` and `else`: `then` or `else` applies, by whether `if` passes; the issues of `if` are not reported. */
interface IrConditional {
  readonly kind: 'conditional';
  readonly if: number;
  readonly then?: number;
  readonly else?: number;
  /**
   * Set by the sanity level (see `sanitize`): the schema of `if` reaches a check that level skips, so it would pass more
   * and apply a `then` that full does not. `if`, `then` and `else` only mark what they evaluate, and only when the
   * function keeps an evaluation record.
   */
  readonly relaxed?: true;
}

/** `dependentSchemas`: when `trigger` is present, the whole object must pass `fn`. */
interface IrDependentSchemas {
  readonly kind: 'dependentSchemas';
  readonly entries: readonly { readonly trigger: string; readonly fn: number }[];
}

/** `unevaluatedProperties`: each key no applicator evaluated must pass `schema` (`never` for `false`). Runs after every other check. */
interface IrUnevaluatedProperties {
  readonly kind: 'unevaluatedProperties';
  readonly schema: IrSchema;
}

/** `unevaluatedItems`: each item no applicator evaluated must pass `schema`; `never` gives one `tooBig` issue. Runs after every other check. */
interface IrUnevaluatedItems {
  readonly kind: 'unevaluatedItems';
  readonly schema: IrSchema;
}

/** `not`: the function `fn` must not match. */
interface IrNot {
  readonly kind: 'not';
  readonly fn: number;
}

/**
 * `golemModelClass`: the value must be an instance of the class `name`, which `path` names below the import at `from` (an index
 * into `IrModule.validations`), or below `globalThis` when there is no import. A failure is one `instance` issue naming `name`.
 */
export interface IrClass {
  readonly kind: 'class';
  readonly name: string;
  readonly path: readonly string[];
  readonly from?: number;
  /** The function of the runtime that a global class's instance must also pass (the `valid` of its serde binding). */
  readonly valid?: ImportedFunction;
}

/**
 * `golemModelInstance`: of the model classes `among`, the one the value's encoder selects is the most derived one
 * the value is an instance of. `of`: it must be `of`, always when `required`, otherwise when there is one. `none`: the
 * value must be an instance of none of them. A failure is one `instance` issue naming `of`, or the first of `among`.
 */
export type IrInstance = IrInstanceOf | IrInstanceNone;

interface IrInstanceOf {
  readonly kind: 'instance';
  readonly selects: 'of';
  readonly of: string;
  readonly among: readonly string[];
  readonly required: boolean;
}

interface IrInstanceNone {
  readonly kind: 'instance';
  readonly selects: 'none';
  readonly among: readonly string[];
}

/** A user validation function or class the generated module imports. */
export interface IrValidationImport {
  readonly importPath: string;
  readonly exportName: string;
}

/** A validation call bound to an entry of `IrModule.validations`, tagged with whether it emits `'string_guard'` or `'custom'`. */
export interface IrValidationCall {
  readonly importIndex: number;
  readonly kind: 'string_guard' | 'custom';
}

/**
 * `exprtValidation`: when the structural schema `fn` passes (or when there is none), each function in `calls` runs in
 * order on the value. Each `importIndex` points into `IrModule.validations`. A function returns `true`, `false`, or a
 * string that is the reason it failed; any other result throws a `TypeError`.
 */
export interface IrValidation {
  readonly kind: 'validation';
  readonly fn?: number;
  readonly calls: readonly IrValidationCall[];
}

export type IrCheck =
  | IrType | IrLiteral | IrFormat | IrString | IrNumber | IrArray | IrObject | IrCall | IrAllOf | IrUnion | IrNot
  | IrConditional | IrDependentSchemas | IrClass | IrInstance | IrValidation | IrUnevaluatedProperties | IrUnevaluatedItems;

/** A lowered schema: the `true` schema, the `false` schema, or the checks that apply in order. */
export type IrSchema =
  | { readonly kind: 'always' }
  | { readonly kind: 'never' }
  | { readonly kind: 'checks'; readonly checks: readonly IrCheck[] };

/** The schema that every value passes. */
export const ALWAYS: IrSchema = { kind: 'always' };

/**
 * A schema that something refers to: a root, a `$ref` target, a branch, or a schema that needs a record of its own.
 *
 * Evaluation record: `unevaluatedProperties` and `unevaluatedItems` need to know which keys and items the schema's
 * other keywords, and the schemas that apply to the same value in place, evaluated. A function that holds either
 * keyword `collects`: it keeps a record. A function that a collector reaches through in-place steps `receives`: it
 * is handed the record and fills it. A function can do both.
 */
export interface IrFunction {
  readonly id: number;
  /** What the schema is called, for stack traces and profiles: a root's name, or the last pointer segment of a `$ref` target. Absent for an inline schema and for a whole resource. */
  readonly name?: string;
  readonly body: IrSchema;
  readonly collects: boolean;
  readonly receives: boolean;
  /**
   * The function reaches a check that the sanity level skips (see `reachingSkipped`): it takes the flag `s` before the
   * record, and a skipped check is written under it. Set by the emitter, never by the lowering.
   */
  readonly sanity?: boolean;
}

interface IrExport {
  /** The root name, verbatim. */
  readonly name: string;
  readonly fn: number;
}

export interface IrModule {
  readonly functions: readonly IrFunction[];
  /** The user validation functions the module imports, each once. */
  readonly validations: readonly IrValidationImport[];
  readonly exports: readonly IrExport[];
}
