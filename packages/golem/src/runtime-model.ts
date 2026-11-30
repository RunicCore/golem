/**
 * The runtime names that generated model code and rewritten sources import (`@exprtlabs/golem/internal/model-runtime`).
 * The path is internal: golem build requires each built-in generator at the runtime's exact version, so the names may change in any release.
 */
export type { DiscriminatorValue, GeneratedModelConversion, GeneratedModelValidatorEnhancer } from './model-registry.js';
export type { CodecData, CodecExtensionData, InternalObjectCodec, ModelBaseDefinition, ObjectCodecImpl } from './object-codec.js';
export { findGeneratedModelDefinition, findGeneratedModelDefinitionForConstructor, registerGeneratedModel } from './model-registry.js';
export {
  assertAcyclicEncodeInput, assertPropertyAcyclic, assertWireAcyclic, beginDecode, beginEncode, constructModel, convertModelField, convertModelItems,
  convertModelRecord, convertModelTupleItems, copyModelRecord, decodeCheckedInput, decodeDetachedInput, decodeGeneratedModelTrusted,
  defineModelProperty, deserializeDate, endDecode, endEncode, isVariantObject, jsonWithDiscriminator, nestingDepthError, rejectModelObject, wireChecked,
  requireModelObject, resolveMaxDepth, serializeDate, stripForDecode, stripForEncode, stripPlan, unknownDiscriminatorValue, withDeclaredFields, withDiscriminatorValue,
} from './conversion.js';
export {
  assertModelValue, createObjectCodec, fastable, isValidModelValue, modelBase, parseJson, registerIModelClass, registerModelBase, requireIModelClass, requireObjectCodec, serdeValidates,
  stringifyJsonArray, stringifyJsonBoolean, stringifyJsonNumber, stringifyJsonScalar, stringifyJsonString, validationUnavailableStub,
} from './object-codec.js';
export { IssueRepresentation, IssueSource, setIssueTranslator, translateIssues, type IssueTranslate } from './errors.js';
export { recordOrUndefined } from './record.js';
export { presentValue, withoutInstanceState } from './presence.js';
