import { assertNever } from './assert-never.js';
import type { IssueDetail, IssuePath, JsonValue } from './errors.js';

/** Type names a schema issue reports. */
type JsonTypeName = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';

export type SchemaIssueDetail =
  | { readonly code: 'type'; readonly expected: readonly JsonTypeName[] }
  | { readonly code: 'instance'; readonly model: string }
  | { readonly code: 'required' | 'unknownKey' | 'invalidKey'; readonly key: string }
  | { readonly code: 'literal'; readonly expected: readonly JsonValue[] }
  | { readonly code: 'union'; readonly matched: number }
  | {
    readonly code: 'tooSmall' | 'tooBig';
    readonly measure: 'length' | 'items' | 'properties' | 'value' | 'matches';
    readonly limit: number;
    readonly inclusive: boolean;
  }
  | { readonly code: 'pattern'; readonly pattern: string }
  | { readonly code: 'format'; readonly format: string }
  | { readonly code: 'multipleOf'; readonly divisor: number }
  | { readonly code: 'unique'; readonly indexes: readonly [number, number] }
  | { readonly code: 'not' }
  | { readonly code: 'never' }
  | { readonly code: 'custom'; readonly reason?: string }
  | { readonly code: 'string_guard'; readonly reason?: string };

export type SchemaIssue = { readonly path: IssuePath; readonly owner?: string } & SchemaIssueDetail;

export const SHARED_ISSUE_PREFIX = 'golem' as const;

export type IssueMessageTemplate =
  | { readonly plural: false; readonly defaultValue: string }
  | { readonly plural: true; readonly defaultValue_one: string; readonly defaultValue_other: string };

/**
 * Single source of truth for every shared golem issue key and its English template.
 * Feeds both default English formatting and the generated i18n scan file.
 */
export const ISSUE_MESSAGE_TEMPLATES = {
  'golem.type': {
    plural: false,
    defaultValue: 'Expected {{expected, list(type: disjunction)}}',
  },
  'golem.type.integer': {
    plural: false,
    defaultValue: 'Expected {{expected, list(type: disjunction)}}: an integer must lie within ±9007199254740991, because JSON numbers in JavaScript cannot carry a larger integer exactly',
  },
  'golem.instance': {
    plural: false,
    defaultValue: 'Expected an instance of {{model}}',
  },
  'golem.required': {
    plural: false,
    defaultValue: 'Missing required property "{{key}}"',
  },
  'golem.unknownKey': {
    plural: false,
    defaultValue: 'Unknown property "{{key}}"',
  },
  'golem.invalidKey': {
    plural: false,
    defaultValue: 'Invalid property name "{{key}}"',
  },
  'golem.literal': {
    plural: false,
    defaultValue: 'Must be {{expected, list(type: disjunction)}}',
  },
  'golem.union.none': {
    plural: false,
    defaultValue: 'Does not match any of the allowed alternatives',
  },
  'golem.union.multiple': {
    plural: false,
    defaultValue: 'Matches more than one alternative; it must match exactly one',
  },
  'golem.tooSmall.value.inclusive': {
    plural: false,
    defaultValue: 'Must be at least {{limit}}',
  },
  'golem.tooSmall.value.exclusive': {
    plural: false,
    defaultValue: 'Must be greater than {{limit}}',
  },
  'golem.tooBig.value.inclusive': {
    plural: false,
    defaultValue: 'Must be at most {{limit}}',
  },
  'golem.tooBig.value.exclusive': {
    plural: false,
    defaultValue: 'Must be less than {{limit}}',
  },
  'golem.tooSmall.length.inclusive': {
    plural: true,
    defaultValue_one: 'Must be at least {{count}} character',
    defaultValue_other: 'Must be at least {{count}} characters',
  },
  'golem.tooSmall.length.exclusive': {
    plural: true,
    defaultValue_one: 'Must be more than {{count}} character',
    defaultValue_other: 'Must be more than {{count}} characters',
  },
  'golem.tooBig.length.inclusive': {
    plural: true,
    defaultValue_one: 'Must be at most {{count}} character',
    defaultValue_other: 'Must be at most {{count}} characters',
  },
  'golem.tooBig.length.exclusive': {
    plural: true,
    defaultValue_one: 'Must be fewer than {{count}} character',
    defaultValue_other: 'Must be fewer than {{count}} characters',
  },
  'golem.tooSmall.items.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at least {{count}} item',
    defaultValue_other: 'Must have at least {{count}} items',
  },
  'golem.tooSmall.items.exclusive': {
    plural: true,
    defaultValue_one: 'Must have more than {{count}} item',
    defaultValue_other: 'Must have more than {{count}} items',
  },
  'golem.tooBig.items.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at most {{count}} item',
    defaultValue_other: 'Must have at most {{count}} items',
  },
  'golem.tooBig.items.exclusive': {
    plural: true,
    defaultValue_one: 'Must have fewer than {{count}} item',
    defaultValue_other: 'Must have fewer than {{count}} items',
  },
  'golem.tooSmall.properties.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at least {{count}} property',
    defaultValue_other: 'Must have at least {{count}} properties',
  },
  'golem.tooSmall.properties.exclusive': {
    plural: true,
    defaultValue_one: 'Must have more than {{count}} property',
    defaultValue_other: 'Must have more than {{count}} properties',
  },
  'golem.tooBig.properties.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at most {{count}} property',
    defaultValue_other: 'Must have at most {{count}} properties',
  },
  'golem.tooBig.properties.exclusive': {
    plural: true,
    defaultValue_one: 'Must have fewer than {{count}} property',
    defaultValue_other: 'Must have fewer than {{count}} properties',
  },
  'golem.tooSmall.matches.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at least {{count}} matching item',
    defaultValue_other: 'Must have at least {{count}} matching items',
  },
  'golem.tooSmall.matches.exclusive': {
    plural: true,
    defaultValue_one: 'Must have more than {{count}} matching item',
    defaultValue_other: 'Must have more than {{count}} matching items',
  },
  'golem.tooBig.matches.inclusive': {
    plural: true,
    defaultValue_one: 'Must have at most {{count}} matching item',
    defaultValue_other: 'Must have at most {{count}} matching items',
  },
  'golem.tooBig.matches.exclusive': {
    plural: true,
    defaultValue_one: 'Must have fewer than {{count}} matching item',
    defaultValue_other: 'Must have fewer than {{count}} matching items',
  },
  'golem.pattern': {
    plural: false,
    defaultValue: 'Must match the pattern {{pattern}}',
  },
  'golem.format': {
    plural: false,
    defaultValue: 'Must be a valid {{format}}',
  },
  'golem.format.int64': {
    plural: false,
    defaultValue: 'Must be a valid int64 within ±9007199254740991, because JSON numbers in JavaScript cannot carry a larger integer exactly',
  },
  'golem.multipleOf': {
    plural: false,
    defaultValue: 'Must be a multiple of {{divisor}}',
  },
  'golem.unique': {
    plural: false,
    defaultValue: 'Items at index {{first}} and {{second}} are equal; items must be unique',
  },
  'golem.not': {
    plural: false,
    defaultValue: 'Must not match the excluded shape',
  },
  'golem.never': {
    plural: false,
    defaultValue: 'No value is allowed here',
  },
  'golem.custom': {
    plural: false,
    defaultValue: 'Invalid value',
  },
  'golem.string_guard': {
    plural: false,
    defaultValue: 'Must not contain HTML markup or unsafe text',
  },
  'golem.invalid_json': {
    plural: false,
    defaultValue: 'The input is not valid JSON.',
  },
  'golem.serialization': {
    plural: false,
    defaultValue: 'Serialization failed.',
  },
  'golem.deserialization': {
    plural: false,
    defaultValue: 'Deserialization failed.',
  },
  'golem.deserialization.unknownDiscriminator': {
    plural: false,
    defaultValue: 'Unknown {{property}} discriminator value: {{value}}.',
  },
  'golem.deserialization.maxDepth': {
    plural: false,
    defaultValue: 'The input nests objects and arrays deeper than {{maxDepth}} levels. Raise the maxDepth option to accept deeper input.',
  },
  'golem.deserialization.expectedObject': {
    plural: false,
    defaultValue: '{{expected}} expected an object.',
  },
  'golem.deserialization.invalidDate': {
    plural: false,
    defaultValue: 'Expected a date-time string.',
  },
  'golem.deserialization.invalidTemporal': {
    plural: false,
    defaultValue: 'Expected a Temporal.{{expected}} string.',
  },
  'golem.deserialization.expectedType': {
    plural: false,
    defaultValue: 'Expected a {{expected}}.',
  },
} as const satisfies Readonly<Record<string, IssueMessageTemplate>>;

export type SharedIssueKey = keyof typeof ISSUE_MESSAGE_TEMPLATES;

/** Single helper building field-specific i18n keys for both runtime lookup and the generated scan file. */
export function fieldIssueKey(owner: string, code: string): string {
  return `${owner}.${code}`;
}

export interface IssueMessageSpec {
  readonly key: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly defaultValue: string;
}

function describeList(items: readonly string[], conjunction: string): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items[items.length - 1]}`;
}

function renderTemplate(key: SharedIssueKey, values: Readonly<Record<string, unknown>>): string {
  const entry: IssueMessageTemplate = ISSUE_MESSAGE_TEMPLATES[key];
  const template = entry.plural
    ? (values.count === 1 ? entry.defaultValue_one : entry.defaultValue_other)
    : entry.defaultValue;
  return template.replace(/\{\{(\w+)(?:,\s*list\(type:\s*disjunction\))?\}\}/g, (match, name: string) => {
    const value = values[name];
    if (match.includes('list(type: disjunction)') && Array.isArray(value)) {
      return describeList(value.map(String), 'or');
    }
    return String(value);
  });
}

function limitKey(detail: Extract<SchemaIssueDetail, { code: 'tooSmall' | 'tooBig' }>): SharedIssueKey {
  const small = detail.code === 'tooSmall';
  const inc = detail.inclusive;
  switch (detail.measure) {
    case 'value':
      return small
        ? (inc ? 'golem.tooSmall.value.inclusive' : 'golem.tooSmall.value.exclusive')
        : (inc ? 'golem.tooBig.value.inclusive' : 'golem.tooBig.value.exclusive');
    case 'length':
      return small
        ? (inc ? 'golem.tooSmall.length.inclusive' : 'golem.tooSmall.length.exclusive')
        : (inc ? 'golem.tooBig.length.inclusive' : 'golem.tooBig.length.exclusive');
    case 'items':
      return small
        ? (inc ? 'golem.tooSmall.items.inclusive' : 'golem.tooSmall.items.exclusive')
        : (inc ? 'golem.tooBig.items.inclusive' : 'golem.tooBig.items.exclusive');
    case 'properties':
      return small
        ? (inc ? 'golem.tooSmall.properties.inclusive' : 'golem.tooSmall.properties.exclusive')
        : (inc ? 'golem.tooBig.properties.inclusive' : 'golem.tooBig.properties.exclusive');
    case 'matches':
      return small
        ? (inc ? 'golem.tooSmall.matches.inclusive' : 'golem.tooSmall.matches.exclusive')
        : (inc ? 'golem.tooBig.matches.inclusive' : 'golem.tooBig.matches.exclusive');
    default:
      return assertNever(detail.measure);
  }
}

function truncateKey(key: string): string {
  return key.length > 128 ? `${key.slice(0, 125)}...` : key;
}

function specFor(key: SharedIssueKey, values: Readonly<Record<string, unknown>>): IssueMessageSpec {
  return { key, values, defaultValue: renderTemplate(key, values) };
}

/** Maps any schema or runtime issue detail to its shared key, interpolation values, and rendered English text. */
export function issueMessageSpec(detail: IssueDetail): IssueMessageSpec {
  switch (detail.code) {
    case 'type':
      return specFor(detail.expected.includes('integer') ? 'golem.type.integer' : 'golem.type', {
        expected: detail.expected,
      });
    case 'instance':
      return specFor('golem.instance', { model: detail.model });
    case 'required':
      return specFor('golem.required', { key: detail.key });
    case 'unknownKey':
      return specFor('golem.unknownKey', { key: truncateKey(detail.key) });
    case 'invalidKey':
      return specFor('golem.invalidKey', { key: truncateKey(detail.key) });
    case 'literal':
      return specFor('golem.literal', { expected: detail.expected.map(value => JSON.stringify(value)) });
    case 'union':
      return specFor(detail.matched === 0 ? 'golem.union.none' : 'golem.union.multiple', {
        matched: detail.matched,
      });
    case 'tooSmall':
    case 'tooBig': {
      const key = limitKey(detail);
      const values = detail.measure === 'value'
        ? { limit: detail.limit }
        : { count: detail.limit, limit: detail.limit };
      return specFor(key, values);
    }
    case 'pattern':
      return specFor('golem.pattern', { pattern: detail.pattern });
    case 'format':
      return specFor(detail.format === 'int64' ? 'golem.format.int64' : 'golem.format', {
        format: detail.format,
      });
    case 'multipleOf':
      return specFor('golem.multipleOf', { divisor: detail.divisor });
    case 'unique':
      return specFor('golem.unique', { first: detail.indexes[0], second: detail.indexes[1] });
    case 'not':
      return specFor('golem.not', {});
    case 'never':
      return specFor('golem.never', {});
    case 'custom':
      return detail.reason === undefined
        ? specFor('golem.custom', {})
        : { key: 'golem.custom', values: {}, defaultValue: detail.reason };
    case 'string_guard':
      return detail.reason === undefined
        ? specFor('golem.string_guard', {})
        : { key: 'golem.string_guard', values: {}, defaultValue: detail.reason };
    case 'invalid_json':
      return specFor('golem.invalid_json', {});
    case 'serialization':
      return specFor('golem.serialization', {});
    case 'deserialization': {
      if (detail.reasonKind === 'unknownDiscriminator' && detail.property !== undefined && detail.value !== undefined) {
        return specFor('golem.deserialization.unknownDiscriminator', {
          property: detail.property,
          value: detail.value,
        });
      }
      if (detail.reasonKind === 'maxDepth' && detail.maxDepth !== undefined) {
        return specFor('golem.deserialization.maxDepth', { maxDepth: detail.maxDepth });
      }
      if (detail.reasonKind === 'expectedObject' && detail.expected !== undefined) {
        return specFor('golem.deserialization.expectedObject', { expected: detail.expected });
      }
      if (detail.reasonKind === 'invalidDate') {
        return specFor('golem.deserialization.invalidDate', {});
      }
      if (detail.reasonKind === 'invalidTemporal' && detail.expected !== undefined) {
        return specFor('golem.deserialization.invalidTemporal', { expected: detail.expected });
      }
      if (detail.reasonKind === 'expectedType' && detail.expected !== undefined) {
        return specFor('golem.deserialization.expectedType', { expected: detail.expected });
      }
      return specFor('golem.deserialization', {});
    }
    case 'external':
      return { key: `${SHARED_ISSUE_PREFIX}.external`, values: {}, defaultValue: '' };
    default:
      return assertNever(detail);
  }
}

/** golem's default English text for an issue; `messages()` overrides replace it. */
export function schemaIssueMessage(detail: SchemaIssueDetail): string {
  return issueMessageSpec(detail).defaultValue;
}
