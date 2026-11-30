/**
 * The runtime names that compiled validators import (entry `internal/validation-runtime`).
 * The path is internal: golem build requires each built-in generator at the runtime's exact version, so the names may change in any release.
 */
export {
  callValidation, closedKeysMask, closedRequiredKeys, codePointLength, definedKeys, duplicateItems, globalInstanceTest, hasFiniteTime, instanceFields, isMultipleOf, isMultipleOfScaled, isObject, isPresent,
  isStateKey, leafPasses, mergeEvaluation, modelFieldsKey, newEvaluation, readAll, readClosedMask, readClosedSet, selectedModel,
} from './validation-runtime.js';
export { checkFormat, formatTest } from './validation-formats.js';
export { jsonEqual } from './json-equal.js';
