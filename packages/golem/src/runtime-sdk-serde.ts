/**
 * The serde, conversion, error and presence names that a standalone generated SDK imports.
 * Bundled as its own domain chunk by `scripts/build-sdk-runtime.mjs` so validator-only or client-only consumers do not pull it in.
 * The path is internal: the names may change in any release.
 */
export {
  assertAcyclicEncodeInput, assertPropertyAcyclic, assertWireAcyclic, beginDecode, beginEncode, constructModel, convertModelField, convertModelItems,
  convertModelRecord, convertModelTupleItems, copyModelRecord, decodeCheckedInput, decodeDetachedInput, defineModelProperty,
  deserializeDate, endDecode, endEncode, isVariantObject, jsonWithDiscriminator, rejectModelObject, wireChecked, requireModelObject, serializeDate,
  stripForDecode, stripForEncode, stripPlan, unknownDiscriminatorValue, withDeclaredFields, withDiscriminatorValue,
} from './conversion.js';
export {
  assertModelValue, fastable, isValidModelValue, parseJson, serdeValidates, stringifyJsonArray, stringifyJsonBoolean,
  stringifyJsonNumber, stringifyJsonScalar, stringifyJsonString, validationUnavailableStub,
} from './object-codec.js';
export { IssueRepresentation, IssueSource, LibError, setIssueTranslator, translateIssues, type IssueTranslate } from './errors.js';
export { withoutInstanceState } from './presence.js';
