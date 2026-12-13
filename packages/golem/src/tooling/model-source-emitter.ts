import type { ModelTypeDescriptor } from '../model-registry.js';
import type { StringifySerdeResolver } from './stringify-emitter.js';
export {
  emitCodecRuntimeCode,
  RUNTIME_SERDE,
  emitStringifyFunction,
  fillFunctionName,
  fromWireFunctionName,
  MODULE_CONSTANT_HELPERS,
  parseFunctionName,
  reachesRecursiveNode,
  stringifyFunctionName,
  stripPlanName,
  extraKeyValues,
  wireDiffers,
  wireStringifyExportName,
  siblingWireWrite,
  writesWireStringify,
  toWireFunctionName,
  validateFunctionName,
  type CodecRuntimeOptions,
  type NestedImportedSerde,
  type SiblingWireWrite,
  type StringifySerdeResolver,
  wireCheckedDeserializer,
} from './stringify-emitter.js';
export { type TupleConversionDescriptor } from './sequence-conversion.js';
export { presentKeysCode } from './union-conversion.js';
/** The built-in classes (Date and the Temporal classes) that golem converts with no tag. */
export { BUILTIN_CLASS_ROOTS, builtinClassByOpenApiFormat, builtinClassDescriptor, type BuiltinClass } from './builtin-classes.js';
/** The Code values and the functions that build, join and render them: generators write their files from these. */
export {
  aliased, bindInput, blockComment, code, codeKey, docComment, documentLiteral, exportedName, exportedNames, fileImports, helper, helperName, helperSet, identifier, importedNames, indentation, inputCount, importGroups, importLines, ImportSource, inputOf, inputSlot, isEmpty, join, lineBreak, literal, localCode, nameOf, NameTable, nameSlot, nest, packageExport, packageKeysOf, placeHelpers, propertyKey, render, renderModule, sameCode,
  type Code, type Helper, type ImportGroup, type ImportOptions, type InputSlot, type JsonValue, type NameSlot, type RenderedModule,
} from './code.js';
export { copiedRuntimeSpecifiers, rt, rtType, type RuntimeModule } from './rt.js';
/** The operation codec module writer that the OpenAPI-to-TypeScript generator and the model generator share. */
export { moduleSpecifier, SDK_CODECS_EXPORT, sdkCodecsFile, sdkCodecsTable, writeOperationCodecs, type OperationCodecsModule, type SdkOperationShape } from './sdk-codecs.js';
/** The allOf object merge, for generators that read schemas (the OpenAPI-to-TypeScript generator). */
export {
  composeObjects,
  CompositionConflictError,
  conversionKey,
  descriptorSlotRule,
  isRejected,
  type ModelBases,
  type ObjectExtra,
  type ObjectPart,
  type ObjectResult,
  type Rejected,
  type SlotRule,
} from './composition.js';
import { createHash } from 'node:crypto';
import { blockComment, bindInput, code, codeKey, helperName, identifier, importGroups, importLines, inputOf, inputSlot, isEmpty, join, literal, localCode, render, sameCode, selfPlacedHelper, type Code, type Helper, type ImportOptions } from './code.js';
import { rt } from './rt.js';
import { MODEL_MANIFEST_FILENAME, MODEL_MANIFEST_MARKER } from './model-manifest-core.js';
export { assertUniqueExportNames, type PublicModule } from './names.js';
import { CompositionConflictError, requireComposedObject, type ModelBases } from './composition.js';
import { FIELD_CONVERSION_INPUT, calleeOf, emitArrayConversion, emitTupleConversion, type SequenceItems } from './sequence-conversion.js';
import {
  ObjectUnionDiscriminatorError,
  objectValueExpression,
  emitDispatch,
  emitUnionConversion,
  withUnionInput,
  keyIsListed,
  keyIsNotListed,
  PRESENT_KEY,
  presentKeysCode,
  unionDispatch,
  valueConversion,
  type ObjectTypeDescriptor,
} from './union-conversion.js';
import { extraKeyValues, isRecordExpression } from './stringify-emitter.js';
import { patternSchemas } from './schema-graph.js';

/** Generators read tag values through the same rule as the shared union conversion. */
export { AmbiguousUnionConversionError, descriptorNeedsConversion, ObjectUnionDiscriminatorError, serdeFunctions } from './union-conversion.js';

export type ModelConversionDescriptor = ModelTypeDescriptor;

/** The local that a projection decoder reads the field at `index` into. */
const projectionLocal = (index: number): Code => localCode('projected', index);
/** The array that a projection decoder collects the keys it does not declare in. */
const EXTRA_KEYS = localCode('extra');

/**
 * Each answer of a resolver is Code that holds the callee as a part, so the file imports it. A resolver reads the value it
 * converts as Code, and writes it into its call.
 */
export interface FromJsonModelResolver {
  readonly className: Code;
  /** The models that this model extends, so a derived model narrows its bases where they judge one property. */
  readonly bases?: readonly string[];
  /** Internal generated-model wire decoder expression. */
  readonly decode: (value: Code) => Code;
  /** Construct a domain model from a nested model initializer. */
  readonly fromInit?: (value: Code) => Code;
  /** A projection whose value converts to itself: a use writes no call. */
  readonly identity?: true;
  /**
   * Plain data that another module converts (a node of a golem-mode SDK): `decode` turns the wire value into the model value, and the
   * model value needs no conversion. A value is not tested against `className`, since a plain object is never an instance of it.
   */
  readonly plain?: true;
  /** The model is a named node that holds an array or tuple (a recursive array alias): a union tells its value from an object by `Array.isArray`, as the stringify walker does (see `nodeHoldsSequence`). */
  readonly sequence?: true;
}

/**
 * Resolve a compiler-emitted serde pair to a call expression.  The model
 * compiler owns the import and lazy wrapper; this emitter only decides where
 * the wrapper is applied in a nested conversion tree.
 */
export type SerdeResolver = StringifySerdeResolver;

type GeneratedModelDescriptor = Extract<
  ModelConversionDescriptor,
  { readonly kind: 'generated-model' }
>;
type ObjectDescriptor = ObjectTypeDescriptor;

function generatedModel(
  descriptor: ModelConversionDescriptor,
): GeneratedModelDescriptor | undefined {
  const conversion = valueConversion(descriptor);
  if (conversion.kind === 'generated-model') return conversion.descriptor;
  if (descriptor.kind !== 'union') return undefined;

  const generated = descriptor.variants.filter(
    (variant): variant is GeneratedModelDescriptor => variant.kind === 'generated-model',
  );
  // A generated model with a serde converts by the serde, not as the model: it is no model beside the plain variants.
  if (generated.length !== 1 || valueConversion(generated[0]).kind !== 'generated-model') return undefined;

  const alternatives = descriptor.variants.filter(
    (variant) => variant.kind !== 'generated-model',
  );
  // `unknown`, `any`, arrays, intersections, and an object branch can all
  // accept the same runtime value as a generated model. A union with a
  // declared tag table never comes here: its default is the table's.
  const objectAlternatives = alternatives.filter(
    (variant): variant is ObjectDescriptor => variant.kind === 'object',
  );
  if (alternatives.some((variant) =>
    variant.kind === 'any'
      || variant.kind === 'unknown'
      || variant.kind === 'array'
      || variant.kind === 'intersection'
  )) return undefined;
  if (objectAlternatives.length > 0) return undefined;
  return generated[0];
}

/** The record view of an expression: a record input as it is, any other expression cast once. */
function recordExpression(expression: Code): Code {
  return isRecordExpression(expression) ? expression : code`(${expression} as Record<string, unknown>)`;
}

function recordIndex(expression: Code, property: Code): Code {
  return code`${recordExpression(expression)}[${property}]`;
}

/** The construction of a model from its initializer: the resolver's own, or `new <class>(<value>)`. */
function fromInitCall(model: FromJsonModelResolver, expression: Code): Code {
  return model.fromInit
    ? model.fromInit(expression)
    : code`new ${model.className}(${expression})`;
}

/** A model instance as it is, or the model built from the value by `convertToModel`. */
function modelFromConversion(
  model: FromJsonModelResolver,
  expression: Code,
  convertToModel: (model: FromJsonModelResolver, expression: Code) => Code,
): Code {
  if (model.plain) return convertToModel(model, expression);
  return code`${expression} instanceof ${model.className} ? ${expression} : ${convertToModel(model, expression)}`;
}

/** The union with a generated model beside plain variants: an object becomes the model. */
function unionGeneratedFrom(
  descriptor: Extract<ModelConversionDescriptor, { readonly kind: 'union' }>,
  expression: Code,
  resolveModel: (id: string) => FromJsonModelResolver,
  convertToModel: (model: FromJsonModelResolver, expression: Code) => Code,
): Code | undefined {
  const generated = generatedModel(descriptor);
  if (!generated) return undefined;
  return code`${objectValueExpression(expression)} ? ${modelFromConversion(resolveModel(generated.id), expression, convertToModel)} : ${expression}`;
}

/** The input of a field conversion that is emitted once to find its shape, and the parameter of a field conversion function. No nested conversion binds this name. */
const FIELD_INPUT = identifier(FIELD_CONVERSION_INPUT);

/**
 * A converted value at a nested field. `emit(FIELD_INPUT)` shows the conversion's shape: a single call
 * passes its function and the value to `convertModelField`; any other conversion becomes a value-taking arrow,
 * so no conversion captures the enclosing loop.
 */
/** Hoist a pure single-parameter conversion callback to a module-scope constant when it captures no outer slots. */
function hoistItemCallback(param: Code, body: Code): Code {
  if (body.parts.some((part) => part.kind === 'input' || part.kind === 'name' || part.kind === 'export')) {
    return code`(${param}: unknown) => (${body})`;
  }
  const arrow = code`(${param}: unknown): unknown => (${body})`;
  const id = `__golemItem_${createHash('sha256').update(render(arrow)).digest('hex').slice(0, 10)}`;
  return helperName(selfPlacedHelper(id, () => code`const ${identifier(id)} = ${arrow};`));
}

function atField(emit: (value: Code) => Code, input: Code, field: Code, direction: 'fromJSON' | 'fromInit', hoist: boolean): Code {
  if (direction === 'fromInit') return emit(input);
  const converted = emit(FIELD_INPUT);
  if (sameCode(converted, FIELD_INPUT)) return input;
  const convert = calleeOf(converted) ?? (hoist ? hoistItemCallback(FIELD_INPUT, converted) : code`(${FIELD_INPUT}: unknown) => (${converted})`);
  return code`${rt.conversion.convertModelField}(${field}, ${convert}, ${input})`;
}

/** The item conversion of a tuple or an array in the model family: `fromInit` has no error paths, the other directions have. */
function sequenceItems(
  direction: 'fromJSON' | 'fromInit',
  resolveModel: (id: string) => FromJsonModelResolver,
  resolveSerde: SerdeResolver | undefined,
  ctx: EmitContext,
): SequenceItems {
  return {
    output: 'value',
    ...(direction === 'fromInit' ? {} : { paths: true }),
    ...(ctx.hoist ? { hoist: hoistItemCallback } : {}),
    item: (item, value) => {
      const converted = emitNested(item, value, direction, resolveModel, resolveSerde, ctx);
      return { code: converted, throws: !sameCode(converted, value) };
    },
  };
}

function emitNestedUnion(
  descriptor: Extract<ModelConversionDescriptor, { readonly kind: 'union' }>,
  expression: Code,
  direction: 'fromJSON' | 'fromInit',
  resolveModel: (id: string) => FromJsonModelResolver,
  resolveSerde: SerdeResolver | undefined,
  ctx: EmitContext,
): Code {
  const value = expression;
  const convert = (variant: ModelConversionDescriptor): Code =>
    emitNested(variant, expression, direction, resolveModel, resolveSerde, ctx);
  return emitUnionConversion(descriptor, expression, 'nested', {
    convert,
    holdsSequence: (variant) => resolveModel(variant.kind === 'reference' ? variant.name : variant.id).sequence === true,
    items: sequenceItems(direction, resolveModel, resolveSerde, ctx),
    tagged: ({ indices, rest, restIsInstance, fallback, fallbackVariant }) => {
      const variants = indices.map((index) => descriptor.variants[index]);
      const dispatch = unionDispatch(descriptor, indices);
      if (!dispatch) return undefined;
      // Plain data has no class: the tag selects its branch.
      const classOfModel = (id: string): Code | undefined => {
        const model = resolveModel(id);
        return model.plain ? undefined : model.className;
      };
      const classOf = (variant: ModelConversionDescriptor): Code | undefined => {
        const conversion = valueConversion(variant);
        if (conversion.kind === 'generated-model') return classOfModel(conversion.descriptor.id);
        return variant.kind === 'reference' && !variant.projection ? classOfModel(variant.name) : undefined;
      };
      const branches = variants.map((variant, position) => ({
        values: dispatch.values[position],
        className: classOf(variant),
        convert: convert(variant),
      }));
      const fallbackClass = fallbackVariant && classOf(fallbackVariant);
      // Objects that convert to themselves, with nothing outside the tag to convert, need no dispatch.
      const converts = fallback !== undefined || variants.some((variant) => variant.kind === 'reference' || variant.kind === 'generated-model')
        || branches.some((branch) => !sameCode(branch.convert, value));
      if (!converts) return rest === undefined ? undefined : sameCode(rest, value) ? value : code`(${objectValueExpression(expression, restIsInstance)} ? ${value} : ${rest})`;
      return emitDispatch({
        expression,
        property: dispatch.property,
        direction: 'decode',
        branches,
        standalone: true,
        ...(rest === undefined ? {} : { rest, restIsInstance }),
        ...(fallback === undefined ? {} : { fallback }),
        ...(fallbackClass ? { fallbackClass } : {}),
      });
    },
    declaredDefault: (variant) => {
      const conversion = valueConversion(variant);
      if (conversion.kind !== 'generated-model') return undefined;
      return modelFromConversion(resolveModel(conversion.descriptor.id), expression, direction === 'fromInit' ? fromInitCall : (model, input) => model.decode(input));
    },
    afterGenerated: (present) => {
      const result = unionGeneratedFrom(descriptor, expression, resolveModel, direction === 'fromInit' ? fromInitCall : (model, input) => model.decode(input));
      const objects = present.filter((variant): variant is ObjectDescriptor => variant.kind === 'object');
      const convertedObjects = objects.map((object) => ({ object, converted: convert(object) }));
      if (convertedObjects.some(({ converted }) => !sameCode(converted, value))) {
        if (objects.length > 1 || descriptor.variants.some((variant) => ['reference', 'generated-model', 'any', 'unknown', 'intersection'].includes(variant.kind))) {
          throw new ObjectUnionDiscriminatorError(descriptor.variants);
        }
        let chain = result ?? value;
        for (const { converted } of convertedObjects.reverse()) {
          chain = code`${objectValueExpression(expression)} ? (${converted}) : (${chain})`;
        }
        return chain;
      }
      return result;
    },
  });
}

/**
 * Per-emit state: memoizes the Code written for each descriptor and input expression so work does not double per level,
 * and carries whether pure item callbacks are hoisted to module scope.
 */
interface EmitContext {
  readonly cache: Map<ModelConversionDescriptor, Map<string, Code>>;
  readonly hoist: boolean;
}

function emitNested(
  descriptor: ModelConversionDescriptor,
  expression: Code,
  direction: 'fromJSON' | 'fromInit',
  resolveModel: (id: string) => FromJsonModelResolver,
  resolveSerde: SerdeResolver | undefined,
  ctx: EmitContext,
): Code {
  const key = codeKey(expression);
  const known = ctx.cache.get(descriptor) ?? new Map<string, Code>();
  ctx.cache.set(descriptor, known);
  let emitted = known.get(key);
  if (emitted === undefined) {
    emitted = emitNestedUncached(descriptor, expression, direction, resolveModel, resolveSerde, ctx);
    known.set(key, emitted);
  }
  return emitted;
}

function emitNestedUncached(
  descriptor: ModelConversionDescriptor,
  expression: Code,
  direction: 'fromJSON' | 'fromInit',
  resolveModel: (id: string) => FromJsonModelResolver,
  resolveSerde: SerdeResolver | undefined,
  ctx: EmitContext,
): Code {
  const value = expression;
  const serde = descriptor.serde;
  if (serde && resolveSerde) {
    if (direction !== 'fromJSON') return value;
    return resolveSerde.deserialize(serde, value);
  }
  if (descriptor.kind === 'intersection') {
    const bases: ModelBases = { basesOf: (id) => resolveModel(id).bases ?? [] };
    const merged = descriptor.variants.every(variant => !variant.serde) ? requireComposedObject(descriptor.variants, bases) : undefined;
    if (merged) return emitNested(merged, expression, direction, resolveModel, resolveSerde, ctx);
    // A scalar intersection converts by its one converting part.
    const conversions: Code[] = [];
    for (const variant of descriptor.variants) {
      const converted = emitNested(variant, expression, direction, resolveModel, resolveSerde, ctx);
      if (!sameCode(converted, value) && !conversions.some(known => sameCode(known, converted))) conversions.push(converted);
    }
    if (conversions.length > 1) throw new CompositionConflictError('two parts convert it differently');
    return conversions[0] ?? value;
  }
  if (descriptor.kind === 'union') {
    return withUnionInput(expression, (union) => emitNestedUnion(descriptor, union, direction, resolveModel, resolveSerde, ctx));
  }
  if (descriptor.kind === 'generated-model' || descriptor.kind === 'reference') {
    const modelName = descriptor.kind === 'reference' ? descriptor.name : descriptor.id;
    const model = resolveModel(modelName);
    if (model.plain) return direction === 'fromInit' ? value : model.decode(expression);
    if (descriptor.kind === 'reference' && descriptor.projection) {
      if (model.identity) return value;
      return direction === 'fromInit' ? (model.fromInit ?? model.decode)(expression) : model.decode(expression);
    }
    const convert = direction === 'fromInit' ? fromInitCall(model, expression) : model.decode(expression);
    return code`${value} == null || ${value} instanceof ${model.className} ? ${value} : ${convert}`;
  }
  if (descriptor.kind === 'array') {
    return emitArrayConversion(descriptor.item, expression, sequenceItems(direction, resolveModel, resolveSerde, ctx));
  }
  if (descriptor.kind === 'tuple') {
    return emitTupleConversion(descriptor, expression, sequenceItems(direction, resolveModel, resolveSerde, ctx));
  }
  if (descriptor.kind === 'object') {
    // A projection copies its fields inside a function whose `source` parameter is the record.
    const source = identifier('source');
    const sourceRecord = inputSlot('source', 'name', true);
    const fieldSource = descriptor.projection ? inputOf(sourceRecord) : expression;
    const assignments = Object.entries(descriptor.properties).map(([name, item], index) => {
      const property = literal(name);
      // A record is read as it is. Another expression is cast once here, so its read is not a chain.
      const slot = inputSlot(name, isRecordExpression(fieldSource) ? 'chain' : 'other');
      const sourceValue = recordIndex(fieldSource, property);
      const convert = (input: Code): Code => atField(nested => emitNested(item, nested, direction, resolveModel, resolveSerde, ctx), input, property, direction, ctx.hoist);
      const piece = convert(inputOf(slot));
      return { name, property, sourceValue, unchanged: sameCode(piece, inputOf(slot)), value: bindInput(piece, slot, sourceValue), presentValue: convert(projectionLocal(index)) };
    });
    const additionalItem = descriptor.additionalProperties;
    const plainValue = identifier('value');
    const additional = typeof additionalItem === 'object'
      ? atField(nested => emitNested(additionalItem, nested, direction, resolveModel, resolveSerde, ctx), plainValue, identifier('key'), direction, ctx.hoist)
      : plainValue;
    const patterns = patternSchemas(descriptor);
    const patternEntries = patterns.map(({ pattern, schema }) => {
      const converted = schema !== undefined
        ? atField(nested => emitNested(schema, nested, direction, resolveModel, resolveSerde, ctx), plainValue, identifier('key'), direction, ctx.hoist)
        : plainValue;
      const id = `__golemPattern_${createHash('sha256').update(pattern).digest('hex').slice(0, 10)}`;
      const regex = helperName(selfPlacedHelper(id, () => code`const ${identifier(id)} = /*#__PURE__*/ new RegExp(${literal(pattern)}, 'u');`));
      return { regex, converted, changed: !sameCode(converted, plainValue) };
    });
    const patternsChanged = patternEntries.some(({ changed }) => changed);
    const additionalChanged = !sameCode(additional, plainValue);
    const knownChanged = assignments.some(({ unchanged }) => !unchanged);
    const knownNames = Object.keys(descriptor.properties);
    const unlisted = knownNames.length === 0 ? code`` : code` && ${keyIsNotListed(identifier('key'), knownNames)}`;
    const defineProperty = rt.conversion.defineModelProperty;
    // A decoder reads the declared fields of any object by the JSON view, so it builds the copy from one Object.keys pass.
    // A projection does so in both directions, and also drops the keys it does not declare.
    if (descriptor.projection || knownChanged || additionalChanged || patternsChanged) {
      // An additionalProperties tag declares the other keys of a projection as data: they are copied as they are or by
      // the tag's type. Another object keeps its other keys the same way.
      const hasAdditional = !descriptor.projection || extraKeyValues(descriptor) !== undefined;
      const hasExtras = hasAdditional || patterns.length > 0;
      // A record with no declared field walks its entries in the runtime, which takes the conversion of one value.
      if (knownNames.length === 0 && hasExtras && patterns.length === 0) {
        const converted = typeof additionalItem === 'object'
          ? emitNested(additionalItem, FIELD_INPUT, direction, resolveModel, resolveSerde, ctx)
          : FIELD_INPUT;
        const convert = sameCode(converted, FIELD_INPUT) ? undefined : calleeOf(converted) ?? (ctx.hoist ? hoistItemCallback(FIELD_INPUT, converted) : code`(${FIELD_INPUT}: unknown) => (${converted})`);
        const walk = direction !== 'fromInit' && convert
          ? code`${rt.conversion.convertModelRecord}(${convert}, ${recordExpression(expression)})`
          : code`${rt.conversion.copyModelRecord}(${recordExpression(expression)}${convert ? code`, ${convert}` : code``})`;
        return code`${objectValueExpression(expression)} ? ${walk} : ${value}`;
      }
      // A decoder reads its input by the JSON view: one Object.keys pass reads each field once into a local.
      const captured = assignments.length > 0;
      // The same pass collects the other keys, and the copy writes them after the fields, in key order.
      const collectExtras = hasExtras && captured;
      const capture = captured
        ? [code`${collectExtras ? code`let ${EXTRA_KEYS}: string[] | undefined; ` : code``}${presentKeysCode(source, assignments.map(({ name }, index) => [name, projectionLocal(index)] as const), {
          declare: (local) => code`${local}: unknown`,
          ...(collectExtras ? { otherwise: code`(${EXTRA_KEYS} ??= []).push(${PRESENT_KEY});` } : {}),
        })}`]
        : [];
      const extraBody = join([
        ...patternEntries.map(({ regex, converted }) => code`if (${regex}.test(key)) { ${defineProperty}(out, key, ${converted}); continue; }`),
        ...(hasAdditional ? [code`${defineProperty}(out, key, ${additional});`] : []),
      ], code` `);
      const extras = !hasExtras
        ? join([])
        : patterns.length === 0
          ? collectExtras
            ? code`if (${EXTRA_KEYS} !== undefined) for (const key of ${EXTRA_KEYS}) { const value = source[key]; if (value !== undefined) ${defineProperty}(out, key, ${additional}); }`
            : code`for (const [key, value] of Object.entries(source)) if (value !== undefined${unlisted}) ${defineProperty}(out, key, ${additional});`
          : collectExtras
            ? code`if (${EXTRA_KEYS} !== undefined) for (const key of ${EXTRA_KEYS}) { const value = source[key]; if (value === undefined) continue; ${extraBody} }`
            : code`for (const [key, value] of Object.entries(source)) { if (value === undefined${knownNames.length === 0 ? code`` : code` || ${keyIsListed(identifier('key'), knownNames)}`}) continue; ${extraBody} }`;
      const fields = assignments.map(({ property, presentValue }, index) =>
        code`if (${projectionLocal(index)} !== undefined) ${defineProperty}(out, ${property}, ${presentValue});`);
      const body = bindInput(join([...capture, ...fields, extras].filter(piece => !isEmpty(piece)), code` `), sourceRecord, source);
      return code`${objectValueExpression(expression)} ? ((source: Record<string, unknown>) => { const out: Record<string, unknown> = {}; ${body} return out; })(${recordExpression(expression)}) : ${value}`;
    }
    return value;
  }
  return value;
}

export function emitModelFromJSON(
  descriptor: ModelConversionDescriptor,
  expression: Code,
  resolveModel: (id: string) => FromJsonModelResolver,
  resolveSerde?: SerdeResolver,
  options?: { readonly hoist?: boolean },
): Code {
  return emitNested(descriptor, expression, 'fromJSON', resolveModel, resolveSerde, { cache: new Map(), hoist: options?.hoist === true });
}

/** Emit nested construction of domain models from partial model initializers. */
export function emitModelFromInit(
  descriptor: ModelConversionDescriptor,
  expression: Code,
  resolveModel: (id: string) => FromJsonModelResolver,
  options?: { readonly hoist?: boolean },
): Code {
  return emitNested(descriptor, expression, 'fromInit', resolveModel, undefined, { cache: new Map(), hoist: options?.hoist === true });
}

/** The marker comment of a file that names its model manifest, as Code. */
export function manifestMarkerComment(relative = `./${MODEL_MANIFEST_FILENAME}`): Code {
  return blockComment(`${MODEL_MANIFEST_MARKER} ${relative}`);
}

/** A line of a generated file, or a helper that stands where its definition goes if the code calls the helper. */
export type Piece = Code | Helper;

export const isCode = (piece: Piece): piece is Code => 'parts' in piece;

/**
 * `emit(FIELD_INPUT)` shows the shape of a field conversion. A single call passes its function and the
 * field value to `convertModelField`; any other conversion becomes a module-level function of the field value,
 * so no field allocates a closure.
 */
export function wrapRootConversion(
  helpers: Code[],
  helperName: (index: number) => string,
  field: Code,
  input: Code,
  emit: (value: Code) => Code,
  inputType: Code,
): Code {
  const converted = emit(FIELD_INPUT);
  if (sameCode(converted, FIELD_INPUT)) return input;
  let convert = calleeOf(converted);
  if (!convert) {
    const name = identifier(helperName(helpers.length));
    helpers.push(code`function ${name}(${FIELD_INPUT}: ${inputType}) { return ${converted}; }`);
    convert = name;
  }
  return code`${rt.conversion.convertModelField}(${field}, ${convert}, ${input})`;
}

const SERDE_IMPORT_ORDER: readonly string[] = [
  'assertModelValue', 'createObjectCodec', 'fastable', 'isValidModelValue', 'parseJson', 'registerIModelClass', 'requireIModelClass', 'requireObjectCodec',
  'serdeValidates', 'stringifyJsonArray', 'stringifyJsonBoolean', 'stringifyJsonNumber', 'stringifyJsonScalar', 'stringifyJsonString',
  'validationUnavailableStub', 'withoutInstanceState', 'IssueRepresentation', 'IssueSource', 'DecodeOptions', 'EncodeOptions', 'SerdeOptions', 'StripPlan', 'ValidateOptions',
];

/** The order of the names in the model, conversion and serde imports of a generated model file: the model generator and the OpenAPI-to-TypeScript generator write the same. */
export const MODEL_IMPORT_ORDER: NonNullable<ImportOptions['order']> = {
  model: [
    'findGeneratedModelDefinition', 'findGeneratedModelDefinitionForConstructor', 'GeneratedModel', 'GeneratedModelConstructor',
    'generatedModelFieldsBrand', 'generatedModelResultBrand', 'GeneratedModelWire', 'generatedModelWireBrand', 'ModelInit', 'registerGeneratedModel',
  ],
  conversion: [
    'assertAcyclicEncodeInput', 'assertPropertyAcyclic', 'assertWireAcyclic', 'beginDecode', 'beginEncode', 'constructModel', 'convertModelField', 'convertModelItems',
    'convertModelRecord', 'convertModelTupleItems', 'copyModelRecord', 'decodeCheckedInput', 'decodeDetachedInput', 'decodeGeneratedModelTrusted', 'defineModelProperty', 'deserializeDate',
    'endDecode', 'endEncode', 'isVariantObject', 'jsonWithDiscriminator', 'rejectModelObject', 'requireModelObject', 'serializeDate', 'stripForDecode', 'stripForEncode', 'stripPlan', 'unknownDiscriminatorValue',
    'wireChecked', 'withDeclaredFields', 'withDiscriminatorValue',
  ],
  serde: SERDE_IMPORT_ORDER,
};

/**
 * The runtime import lines of what `root` calls: each call lists the runtime modules to write, and a specifier that serves
 * several of them is written once, by the first call that lists one of them. A module that the code does not use writes none.
 */
export function runtimeLinesOf(root: Code, options: ImportOptions): (...modules: readonly string[]) => readonly Code[] {
  const groups = importGroups(root, options);
  const written = new Set<string>();
  return (...modules) => modules.flatMap((module) => groups.flatMap((group) => {
    if (written.has(group.specifier) || !group.modules.includes(module)) return [];
    written.add(group.specifier);
    return importLines(group, options);
  }));
}
