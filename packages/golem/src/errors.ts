import { fieldIssueKey, issueMessageSpec, type SchemaIssue, type SchemaIssueDetail } from './issue-messages.js';

/**
 * Failures owned by model validation, JSON serialization, and the generated
 * HTTP client transport (`Response`: a response the operation does not declare).
 */
export enum LibErrorKind {
  Validation = 'validation',
  Serialization = 'serialization',
  Deserialization = 'deserialization',
  InvalidJson = 'invalid_json',
  ValidationUnavailable = 'validation_unavailable',
  Response = 'response',
}

export enum IssueSource {
  TypeScript = 'typescript',
  OpenAPI = 'openapi',
  Custom = 'custom',
  External = 'external',
  JSON = 'json',
  Serde = 'serde',
}

export enum IssueRepresentation { Model = 'model', Wire = 'wire' }

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type IssuePath = readonly (string | number)[];

export type DeserializationReasonKind =
  | 'unknownDiscriminator'
  | 'maxDepth'
  | 'expectedObject'
  | 'invalidDate'
  | 'invalidTemporal'
  | 'expectedType'
  | 'serde';

/** What failed, with the typed fields of that code. */
export type IssueDetail =
  | SchemaIssueDetail
  | { readonly code: 'invalid_json' }
  | { readonly code: 'serialization' }
  | {
    readonly code: 'deserialization';
    readonly reasonKind?: DeserializationReasonKind;
    readonly property?: string;
    readonly value?: string;
    readonly maxDepth?: number;
    readonly expected?: string;
  }
  | { readonly code: 'external' };

export type Issue = {
  readonly path: IssuePath;
  readonly message: string;
  readonly source: IssueSource;
  readonly representation?: IssueRepresentation;
} & IssueDetail;

export type IssueCode = Issue['code'];

/** Translator function compatible with i18next's `t(key, options)`. */
export type IssueTranslate = (
  key: string,
  options: { readonly defaultValue: string } & Readonly<Record<string, unknown>>,
) => string;

const ISSUE_OWNER = Symbol.for('@exprtlabs/golem:issueOwner.v1');
const ISSUE_FINAL = Symbol.for('@exprtlabs/golem:issueFinal.v1');
const ISSUE_TRANSLATOR = Symbol.for('@exprtlabs/golem:issueTranslator.v1');

interface IssueMeta {
  readonly [ISSUE_OWNER]?: string;
  readonly [ISSUE_FINAL]?: true;
}

interface TranslatorHost {
  [ISSUE_TRANSLATOR]?: IssueTranslate;
}

/** Set or clear the process-wide issue translator (for example `setIssueTranslator(i18next.t)` in a browser app). */
export function setIssueTranslator(translate: IssueTranslate | undefined): void {
  if (translate !== undefined && typeof translate !== 'function') {
    throw new TypeError('Issue translator must be a function or undefined.');
  }
  (globalThis as TranslatorHost)[ISSUE_TRANSLATOR] = translate;
}

function activeIssueTranslator(): IssueTranslate | undefined {
  return (globalThis as TranslatorHost)[ISSUE_TRANSLATOR];
}

function attachIssueMeta<T extends Issue>(target: T, owner: string | undefined, final: boolean): T {
  if (owner !== undefined) {
    Object.defineProperty(target, ISSUE_OWNER, { value: owner, enumerable: false, configurable: true });
  }
  if (final) {
    Object.defineProperty(target, ISSUE_FINAL, { value: true, enumerable: false, configurable: true });
  }
  return target;
}

/** Internal: reads the field owner (`<Decl>.<field>`) stored on an issue, if any. */
export function issueOwnerOf(issue: Issue): string | undefined {
  const owner = (issue as Issue & IssueMeta)[ISSUE_OWNER];
  return typeof owner === 'string' ? owner : undefined;
}

function isIssueFinal(issue: Issue): boolean {
  return (issue as Issue & IssueMeta)[ISSUE_FINAL] === true;
}

/** Internal: copies non-enumerable owner/final metadata from `source` onto `target`. */
export function copyIssueMeta<T extends Issue>(target: T, source: Issue): T {
  return attachIssueMeta(target, issueOwnerOf(source), isIssueFinal(source));
}

/** Internal: returns a shallow copy of `issue` marked final so `translateIssues` leaves its message unchanged. */
export function markIssueFinal(issue: Issue, source: Issue = issue): Issue {
  return attachIssueMeta({ ...issue }, issueOwnerOf(source), true);
}

/** Internal: true when `detail` carries an explicit caller/guard message that bypasses translation and overrides. */
export function hasExplicitIssueReason(
  detail: IssueDetail,
): detail is Extract<IssueDetail, { readonly code: 'custom' | 'string_guard' }> & { readonly reason: string } {
  return (detail.code === 'custom' || detail.code === 'string_guard') && detail.reason !== undefined;
}

/** Internal: formats `issue` through `translate` with two-level lookup (field key -> shared key -> English default). */
export function formatIssueWithTranslator(issue: Issue, translate: IssueTranslate): string {
  if (isIssueFinal(issue) || issue.code === 'external') return issue.message;
  if (hasExplicitIssueReason(issue)) return issue.reason;
  const spec = issueMessageSpec(issue);
  const owner = issueOwnerOf(issue);
  if (owner !== undefined) {
    const fieldKey = fieldIssueKey(owner, issue.code);
    const fieldResult: unknown = translate(fieldKey, { ...spec.values, defaultValue: '' });
    if (typeof fieldResult !== 'string') throw new TypeError('Issue translator must return a string.');
    if (fieldResult !== '' && fieldResult !== fieldKey) return fieldResult;
  }
  const sharedResult: unknown = translate(spec.key, { ...spec.values, defaultValue: spec.defaultValue });
  if (typeof sharedResult !== 'string') throw new TypeError('Issue translator must return a string.');
  if (sharedResult !== '' && sharedResult !== spec.key) return sharedResult;
  return spec.defaultValue;
}

/** Translate a list of issues with a per-request translator (for example `translateIssues(error.issues, request.t)`). */
export function translateIssues(issues: readonly Issue[], translate: IssueTranslate): readonly Issue[] {
  if (typeof translate !== 'function') throw new TypeError('Issue translator must be a function.');
  return snapshotIssues(issues.map((issue) => {
    const message = formatIssueWithTranslator(issue, translate);
    return message === issue.message ? issue : copyIssueMeta({ ...issue, message }, issue);
  }));
}

export interface CreateTranslatedIssueOptions {
  readonly representation?: IssueRepresentation;
  readonly owner?: string;
  readonly message?: string;
  readonly final?: boolean;
}

/** Internal: builds an `Issue` from a typed detail, applying the active global translator unless marked final. */
export function createTranslatedIssue(
  detail: IssueDetail,
  path: IssuePath,
  source: IssueSource,
  options?: CreateTranslatedIssueOptions,
): Issue {
  const isFinal = options?.final === true
    || detail.code === 'external'
    || hasExplicitIssueReason(detail);
  const defaultMessage = options?.message ?? issueMessageSpec(detail).defaultValue;
  const base: Issue = attachIssueMeta({
    ...detail,
    path,
    message: defaultMessage,
    source,
    ...(options?.representation === undefined ? {} : { representation: options.representation }),
  }, options?.owner, isFinal);
  const translator = activeIssueTranslator();
  if (translator === undefined || isFinal) return base;
  return copyIssueMeta({ ...base, message: formatIssueWithTranslator(base, translator) }, base);
}

/** A validator's issue with golem's default or translated message, the source that produced it and the value plane it checked. */
export function toIssue(issue: SchemaIssue, source: IssueSource, representation?: IssueRepresentation): Issue {
  const { owner, path, ...detail } = issue;
  return createTranslatedIssue(detail, path, source, {
    ...(representation === undefined ? {} : { representation }),
    ...(owner === undefined ? {} : { owner }),
  });
}

function copyJson(value: JsonValue, active: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || active.has(value)) throw new TypeError('Issue values must contain finite, acyclic JSON values.');
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const copied: JsonValue[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError('Issue value arrays must not contain holes.');
        copied.push(copyJson(value[index], active));
      }
      return Object.freeze(copied);
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Issue values must be plain JSON objects.');
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyJson(item, active)])));
  } finally { active.delete(value); }
}

/** The code and its typed fields, copied so the snapshot shares nothing mutable with the caller. */
function snapshotDetail(issue: Issue): IssueDetail {
  switch (issue.code) {
    case 'type': return { code: issue.code, expected: Object.freeze([...issue.expected]) };
    case 'instance': return { code: issue.code, model: issue.model };
    case 'required':
    case 'unknownKey':
    case 'invalidKey': return { code: issue.code, key: issue.key };
    case 'literal': return { code: issue.code, expected: Object.freeze(issue.expected.map(value => copyJson(value, new Set()))) };
    case 'union': return { code: issue.code, matched: issue.matched };
    case 'tooSmall':
    case 'tooBig': return { code: issue.code, measure: issue.measure, limit: issue.limit, inclusive: issue.inclusive };
    case 'pattern': return { code: issue.code, pattern: issue.pattern };
    case 'format': return { code: issue.code, format: issue.format };
    case 'multipleOf': return { code: issue.code, divisor: issue.divisor };
    case 'unique': return { code: issue.code, indexes: Object.freeze([issue.indexes[0], issue.indexes[1]] as const) };
    case 'custom':
    case 'string_guard': return { code: issue.code, ...(issue.reason === undefined ? {} : { reason: issue.reason }) };
    case 'deserialization': return {
      code: issue.code,
      ...(issue.reasonKind === undefined ? {} : { reasonKind: issue.reasonKind }),
      ...(issue.property === undefined ? {} : { property: issue.property }),
      ...(issue.value === undefined ? {} : { value: issue.value }),
      ...(issue.maxDepth === undefined ? {} : { maxDepth: issue.maxDepth }),
      ...(issue.expected === undefined ? {} : { expected: issue.expected }),
    };
    case 'not':
    case 'never':
    case 'invalid_json':
    case 'serialization':
    case 'external': return { code: issue.code };
    default: {
      // Untyped JavaScript callers can send a code the union does not have.
      const unknown: { readonly code: unknown } = issue;
      throw new TypeError(`Unknown issue code: ${String(unknown.code)}.`);
    }
  }
}

export function snapshotIssues(issues: readonly Issue[]): readonly Issue[] {
  return Object.freeze(issues.map(issue => {
    const copied: Issue = {
      ...snapshotDetail(issue),
      message: issue.message,
      path: Object.freeze([...issue.path]),
      source: issue.source,
      ...(issue.representation === undefined ? {} : { representation: issue.representation }),
    };
    return Object.freeze(copyIssueMeta(copied, issue));
  }));
}

export interface LibErrorOptions extends ErrorOptions {
  /** The input value, not the program, caused the failure (for example an HTTP 400). */
  readonly causedByInput?: boolean;
}

/**
 * The registry symbol every copy of golem shares. An application and a standalone SDK each hold their own copy of this
 * module, so `instanceof` on a class cannot see across them; the brand can. The suffix names the error contract
 * (`kind`, `issues`, `causedByInput`): a change to that shape takes a new suffix.
 */
const LIB_ERROR_BRAND = Symbol.for('@exprtlabs/golem:LibError.v1');

export class LibError extends Error {
  static {
    // On the prototype, so the brand is no own property of an instance and every subclass instance carries it.
    Object.defineProperty(LibError.prototype, LIB_ERROR_BRAND, { value: true });
  }

  /**
   * `instanceof LibError` is true for an error of any golem copy. A subclass keeps the ordinary prototype check, so
   * `instanceof MyError` is not true for every LibError.
   */
  public static override [Symbol.hasInstance](this: Function, value: unknown): value is LibError {
    if (this !== LibError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return typeof value === 'object' && value !== null && (value as { readonly [LIB_ERROR_BRAND]?: unknown })[LIB_ERROR_BRAND] === true;
  }

  public readonly kind: LibErrorKind;
  public readonly issues: readonly Issue[];
  /**
   * True when the rejected value is at fault: validation, invalid JSON, wire
   * input that conversion cannot decode, and a TSerde deserializer that throws
   * on wire input. False for program faults such as missing generated metadata
   * or a throwing serializer.
   */
  public readonly causedByInput: boolean;

  public constructor(kind: LibErrorKind, message: string, issues: readonly Issue[] = [], options?: LibErrorOptions) {
    super(message, options);
    this.name = 'LibError';
    this.kind = kind;
    this.issues = snapshotIssues(issues);
    this.causedByInput = options?.causedByInput
      ?? (kind === LibErrorKind.Validation || kind === LibErrorKind.InvalidJson);
  }
}
