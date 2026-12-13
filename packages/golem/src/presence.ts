import { DEFAULT_MAX_DEPTH, defineModelProperty } from './conversion.js';
import { conversionError } from './conversion-error.js';
import { LibErrorKind } from './errors.js';
import { MODEL_FIELDS_KEY } from './schema-keywords.js';

/**
 * The JSON view of a field, as `JSON.stringify` writes it: a field is present when it is an own enumerable property
 * whose value is not `undefined`. Every read that judges input uses this one rule: the runtime calls `presentValue`,
 * and the emitters write the same read from `ownEnumerableCode` (tooling/union-conversion.ts).
 */
const propertyIsEnumerable = Object.prototype.propertyIsEnumerable;

/** The value of an own enumerable field, read once; `undefined` for any other key. */
export function presentValue(value: object, key: string): unknown {
  return propertyIsEnumerable.call(value, key) ? Reflect.get(value, key) : undefined;
}

export const modelFieldsKey = Symbol.for(MODEL_FIELDS_KEY);

/**
 * The names that the own model of a golem model instance declares, or `undefined` when the value holds no program
 * state. The nearest prototype that owns the field entry decides, and only an array of names counts as an answer, so a
 * prototype that answers any key (a Proxy) holds no program state. The generated validators import it.
 */
export function instanceFields(value: object): readonly string[] | undefined {
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return undefined;
  const declared: unknown = prototype[modelFieldsKey];
  return Array.isArray(declared) ? declared as readonly string[] : undefined;
}

const fieldSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
const fieldPatterns = new WeakMap<readonly string[], readonly RegExp[]>();

/** Associates compiled `patternProperties` regular expressions with a model's frozen declared-field array. */
export function registerFieldPatterns(fields: readonly string[], patterns: readonly string[]): void {
  if (patterns.length === 0) return;
  fieldPatterns.set(fields, patterns.map(pattern => new RegExp(pattern, 'u')));
}

/** True when a model's declared-field array also accepts dynamic keys via `patternProperties`. */
export function hasFieldPatterns(fields: readonly string[]): boolean {
  return fieldPatterns.has(fields);
}

/** True when `key` is program state of a value whose own model names are `fields` (`undefined`: the value holds none). The one rule: the generated validators import it. */
export function isStateKey(fields: readonly string[] | undefined, key: string): boolean {
  if (fields === undefined) return false;
  let declared: boolean;
  if (fields.length <= 6) {
    declared = fields.includes(key);
  } else {
    let set = fieldSetCache.get(fields);
    if (set === undefined) {
      set = new Set(fields);
      fieldSetCache.set(fields, set);
    }
    declared = set.has(key);
  }
  if (declared) return false;
  const patterns = fieldPatterns.get(fields);
  if (patterns !== undefined && patterns.some(re => re.test(key))) return false;
  return true;
}

/**
 * `value` as data to write: the value itself, or a copy in which every golem model instance, at any depth in arrays and
 * objects, keeps only the own keys that its model declares. An own key outside them is program state, which no codec
 * writes. A value with no model instance inside is returned as it is, and so is an object with its own JSON form (a
 * date, which has a `toJSON` method, or a typed array). A value that holds itself throws a `Serialization` error, which is not caused by input.
 */
export function withoutInstanceState<Value>(value: Value): Value {
  if (value === null || typeof value !== 'object') return value;
  return withoutInstanceStateAt(value, new Set(), new Map(), 0) as Value;
}

function withoutInstanceStateAt(value: object, ancestors: Set<object>, memo: Map<object, object>, depth: number): object {
  if (ancestors.has(value)) throw conversionError(LibErrorKind.Serialization, 'Cyclic values cannot be encoded.');
  const cached = memo.get(value);
  if (cached !== undefined) return cached;
  if (depth > DEFAULT_MAX_DEPTH) throw conversionError(LibErrorKind.Serialization, 'Maximum nesting depth exceeded.');
  if (Array.isArray(value)) {
    ancestors.add(value);
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const element: unknown = value[index];
      const written = element !== null && typeof element === 'object' ? withoutInstanceStateAt(element, ancestors, memo, depth + 1) : element;
      if (written !== element) copy ??= value.slice();
      if (copy !== undefined) copy[index] = written;
    }
    ancestors.delete(value);
    const result = copy ?? value;
    memo.set(value, result);
    return result;
  }
  const declared = instanceFields(value);
  if (declared === undefined && (ArrayBuffer.isView(value) || typeof Reflect.get(value, 'toJSON') === 'function')) return value;
  ancestors.add(value);
  const keys = Object.keys(value);
  let copy: Record<string, unknown> | undefined;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as string;
    if (isStateKey(declared, key)) {
      if (copy === undefined) {
        copy = {};
        for (let earlier = 0; earlier < index; earlier += 1) {
          const earlierKey = keys[earlier] as string;
          defineModelProperty(copy, earlierKey, Reflect.get(value, earlierKey));
        }
      }
      continue;
    }
    const child: unknown = Reflect.get(value, key);
    const written = child !== null && typeof child === 'object' ? withoutInstanceStateAt(child, ancestors, memo, depth + 1) : child;
    if (written !== child && copy === undefined) {
      copy = {};
      for (let earlier = 0; earlier < index; earlier += 1) {
        const earlierKey = keys[earlier] as string;
        defineModelProperty(copy, earlierKey, Reflect.get(value, earlierKey));
      }
    }
    if (copy !== undefined) defineModelProperty(copy, key, written);
  }
  ancestors.delete(value);
  const result = copy ?? value;
  memo.set(value, result);
  return result;
}
