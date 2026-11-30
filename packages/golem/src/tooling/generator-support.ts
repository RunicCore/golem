/**
 * The helpers that the built-in generators share and an extension generator does not need (`@exprtlabs/golem/internal/generator-support`).
 * The path is internal: golem build requires each built-in generator at the runtime's exact version, so the names may change in any release.
 * The extension API stays on `@exprtlabs/golem/generator-api`.
 */
export {
  canonicalPath, displayPath, isRecord, readOwnPackageVersion, recordOrUndefined, stripSourceSuffix,
  suffixPattern,
} from './generator-core.js';
export {
  NameScope, RESERVED_BINDING_NAMES, RESERVED_MODEL_MEMBERS, assertPortableFilenames, bindingName, camelIdentifier, identifier,
} from './names.js';
export { assertNever } from '../assert-never.js';
export { sourceDigest } from './model-manifest-core.js';
export { parameterIdentity, parameterStyleRule } from '../client-runtime/parameter-styles.js';
export { mediaEssence } from '../client-runtime/media-type.js';
export { responseStatusKind } from '../client-runtime/response-status.js';
export { parseValueKey, statusKey, valueKey, type ValuePlace } from '../client-runtime/value-places.js';
export type { ParameterLocation, ParameterStyleRule } from '../client-runtime/parameter-styles.js';
export {
  fieldIssueKey,
  ISSUE_MESSAGE_TEMPLATES,
  issueMessageSpec,
  schemaIssueMessage,
  SHARED_ISSUE_PREFIX,
  type IssueMessageSpec,
  type IssueMessageTemplate,
  type SharedIssueKey,
} from '../issue-messages.js';
