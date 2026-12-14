/**
 * Emit specialized JSON stringify/parse functions from a schema graph.
 * Nested nodes compose by call; bodies are never inlined twice. TSerde and
 * Date convert in the same pass as concat / JSON.parse.
 */

import { assertNever } from '../assert-never.js';
import type { DescriptorSerde, ModelTypeDescriptor, SerdeFunctions } from '../model-registry.js';
import type { ValidationLevel, ValidationPlane } from '../object-codec.js';
import type { SchemaGraph, SchemaNode } from './schema-graph.js';
import { codecShortName, nodeHoldsSequence, patternSchemas } from './schema-graph.js';
import { isProvablyValidBuiltinSerde } from './builtin-classes.js';
import { serdeWireDescriptor } from './schema.js';
import { requireComposedObject, type ModelBases } from './composition.js';
import { STRIP_PLAN, StripPlans, type StripPlanEnv } from './strip-plan.js';
import {
  aliased, asObjectLiteral, bindInput, bindRead, code, documentLiteral, helper, helperName, helperSet, selfPlacedHelper, identifier, indentation, inputCount, inputOf, inputSlot, isEmpty, join, literal, localCode, readShape, sameCode,
  type Code, type Helper, type InputSlot, type JsonValue, type ReadShape,
} from './code.js';
import { rt, rtType, runtimeFunctionCode } from './rt.js';
import { calleeOf, emitArrayConversion, emitTupleConversion, JSON_SCALAR } from './sequence-conversion.js';
import {
  descriptorNeedsConversion,
  valueConversion,
  isScalarishDescriptor,
  emitDispatch,
  emitUnionConversion,
  keyIsListed,
  keyIsNotListed,
  ObjectUnionDiscriminatorError,
  objectValueExpression,
  presentKeysCode,
  declaredTable,
  serdeFunctions,
  unionDispatch,
  withUnionInput,
  type DispatchOptions,
  type ObjectTypeDescriptor,
  type TaggedUnion,
  type UnionConversion,
  type UnionTypeDescriptor,
  type VariantPick,
} from './union-conversion.js';

/**
 * Resolve the serde of a descriptor to a call expression: the one place that turns a serde into its two functions. A generator
 * says how it calls a function it is bound to; every binding, a TSerde tag's or a built-in class's, goes through that call.
 */
export interface StringifySerdeResolver {
  readonly deserialize: (serde: DescriptorSerde, value: Code) => Code;
  readonly serialize: (serde: DescriptorSerde, value: Code) => Code;
}

/** What `serdeWireKind` reads of a serde: its wire form alone. */
type SerdeWire = Pick<SerdeFunctions, 'id' | 'wire' | 'wireDescriptor'>;

/**
 * The JSON type of the wire of a serde when it is a string, a number or a boolean. Such a serde reads only a value of that type (F-39), so
 * its deserializer is wrapped once, by `wireChecked`, where the file binds it.
 */
function serdeWireKind(serde: SerdeWire): 'string' | 'number' | 'boolean' | undefined {
  const kind = serdeWireDescriptor(serde)?.kind;
  return kind === 'string' || kind === 'number' || kind === 'boolean' ? kind : undefined;
}

/** The deserializer `deserialize` of a serde, as a function that rejects a wire value of another JSON type than the wire's. */
export function wireCheckedDeserializer(serde: SerdeWire, deserialize: Code): Code {
  const kind = serdeWireKind(serde);
  return kind === undefined ? deserialize : code`${rt.conversion.wireChecked}(${literal(kind)}, ${deserialize})`;
}

/** The deserializer of a runtime function, bound once per file where a decode reaches it. */
const checkedDeserializers = new Map<string, Helper>();
function checkedDeserializer(serde: SerdeFunctions): Helper {
  const name = `__golemDeserialize_${serde.deserialize.exportName}`;
  let known = checkedDeserializers.get(name);
  if (known === undefined) {
    known = selfPlacedHelper(name, () => code`const ${identifier(name)} = ${wireCheckedDeserializer(serde, code`${runtimeFunctionCode(serde.deserialize)} as (value: unknown) => unknown`)};`);
    checkedDeserializers.set(name, known);
  }
  return known;
}

/**
 * The resolver of a generator whose bindings are functions of the golem runtime (OpenAPI documents hold no TSerde tag). Conversion code holds
 * values as `unknown`; wire validation has already checked them, so the call casts. The file imports exactly the functions it calls. A serde
 * that names no functions throws a `TypeError` (`serdeFunctions`).
 */
export const RUNTIME_SERDE: StringifySerdeResolver = {
  deserialize: (serde, value) => {
    const functions = serdeFunctions(serde);
    return serdeWireKind(functions) === undefined
      ? code`${runtimeFunctionCode(functions.deserialize)}((${value}) as never)`
      : code`${helperName(checkedDeserializer(functions))}(${value})`;
  },
  serialize: (serde, value) => code`${runtimeFunctionCode(serdeFunctions(serde).serialize)}((${value}) as never)`,
};

/** The functions of a codec that another module generated, as the names this module imports them under. */
export interface NestedImportedSerde {
  readonly stringify: Code;
  readonly fromWire: Code;
  readonly toWire: Code;
  /** The node is a recursive array alias (it holds an array or tuple): the graph of the importing module holds only a placeholder for it, so this module's answer comes from the graph that owns the node. */
  readonly sequence: boolean;
  /** The wire stringify of the node, which writes a wire value as it is; none when the node's module writes none (`writesWireStringify`), and the model stringify then writes it. */
  readonly wireStringify: Code | undefined;
  /** Direct generated helper for converted anonymous object dependencies. */
  readonly fill?: Code;
}

export interface CodecRuntimeOptions {
  /** The validation level of the project (`golem.yaml` `validation`): the highest level any call of this module may ask for. */
  readonly validationLevel?: ValidationLevel;
  /**
   * The name the module imports the validator of a root under; the root is a codec id and plane (`Id`, `Id#wire`,
   * `Id#model-only`, `Id#wire-only`). The name is Code that holds an imported part, so the file imports the validators its code uses.
   */
  readonly validatorName?: (id: string) => Code;
  /**
   * The name the module imports the fast check of a root under, by the same keys; undefined for a root that has none,
   * which keeps the validator's route. Called once for each use, as `validatorName` is.
   */
  readonly fastCheckName?: (id: string) => Code | undefined;
  /**
   * The names the module imports the structure check and the predicates-only pass of a root under, by the same keys;
   * undefined for a root that has none (it has a fast check, or runs the validator). Called once for each use.
   */
  readonly passCheckNames?: (id: string) => { readonly structure: Code; readonly predicates: Code } | undefined;
  readonly serde?: StringifySerdeResolver;
  readonly nestedConstruct?: (name: string, className?: string, classFile?: string) => Code;
  /** The name a class model's rejection of a non-object input carries (`<Name> expected an object.`); a node with no name keeps its text. */
  readonly modelClassName?: (node: SchemaNode) => string | undefined;
  /** The class an instance of the model `name` is tested against in a union, when the module binds it. */
  readonly nestedBase?: (name: string, className?: string, classFile?: string) => Code | undefined;
  readonly nestedImportedSerde?: (id: string) => NestedImportedSerde | undefined;
  /** The name of the wire stringify that the companion of a sibling codec exports; without it, `wireStringifyExportName`. */
  readonly siblingWireName?: (codecId: string) => Code;
  /** Internal fill helpers needed by other generated graph modules. */
  readonly exportedFillFunctionIds?: ReadonlySet<string>;
  /** The name this module imports the strip plan of another module's node under (by codec id); undefined for a node whose module exports none. */
  readonly importedStripPlan?: (codecId: string) => Code | undefined;
  /** Export the strip plan of every node, also of a node whose codec is private: another module's models reach it by name. */
  readonly exportStripPlans?: boolean;
  readonly issueSource?: 'TypeScript' | 'OpenAPI';
  /** Type expression of a local node's emitted JSON type; `toWireFormat${id}` returns it. */
  readonly wireType?: (node: SchemaNode) => Code | undefined;
  /** Type expression of a local node's decoded value: parse, fromWireFormat, validate and assert produce it; stringify and toWireFormat accept it. */
  readonly fieldsType?: (node: SchemaNode) => Code | undefined;
  /** How this module writes the wire value of each sibling codec whose wire form differs from its model form (`SiblingWireWrite`); a codec with no entry has one form, and the model stringify writes it. */
  readonly siblingWire?: ReadonlyMap<string, SiblingWireWrite>;
  /** Whether a sibling codec's model is recursive, by codec id. A sibling the job does not know is treated as recursive. */
  readonly siblingRecursion?: ReadonlyMap<string, boolean>;
  /** Export the wire stringify of the public codecs that the function accepts (`writesWireStringify`, `wireStringifyExportName`), for other generated modules to import. */
  readonly exportWireStringify?: (node: SchemaNode) => boolean;
  /** Export anonymous codecs' functions: OpenAPI group modules import them from each other. Model companions keep them private. */
  readonly exportAnonymousCodecs?: boolean;
  /** A closed object root's `toWireFormat` keeps only the declared fields of a class instance: its other own keys are program state, not unknown keys. */
  readonly projectsInstanceState?: boolean;
  /** Whether each codec is registered by id (`createObjectCodec`); default true. A standalone SDK reads no registry, so it registers nothing. */
  readonly registerCodecs?: boolean;
  /** Codecs whose functions stay module-private, such as derived projections. */
  readonly privateCodec?: (node: SchemaNode) => boolean;
  /**
   * The data that extensions add to the codec of a node, by extension name, or undefined for none. A codec registration writes `data: { <name>: <value> }`;
   * a value must be JSON data. Without this callback no codec carries data.
   */
  readonly codecData?: (graph: SchemaGraph, node: SchemaNode) => Readonly<Record<string, unknown>> | undefined;
  /** The bases the generator declares for each model, by model name. */
  readonly modelBases: ModelBases;
}

/** The options of the module that every function of it reads, plus the state of the function being emitted. */
interface EmitCtx
  extends Pick<
    CodecRuntimeOptions,
    | 'validatorName'
    | 'fastCheckName'
    | 'passCheckNames'
    | 'serde'
    | 'nestedConstruct'
    | 'modelClassName'
    | 'nestedBase'
    | 'nestedImportedSerde'
    | 'siblingWireName'
    | 'exportedFillFunctionIds'
    | 'importedStripPlan'
    | 'exportStripPlans'
    | 'wireType'
    | 'fieldsType'
    | 'siblingWire'
    | 'siblingRecursion'
    | 'exportWireStringify'
    | 'exportAnonymousCodecs'
    | 'projectsInstanceState'
    | 'registerCodecs'
    | 'privateCodec'
    | 'codecData'
  > {
  readonly graph: SchemaGraph;
  readonly modelBases: ModelBases;
  /** The strip plans of this module's nodes. */
  readonly stripPlans?: StripPlans;
  /** The node is a recursive union: each inline array, tuple and object branch of its encoders checks its value for a cycle. */
  readonly guardInline?: boolean;
  readonly issueSource: 'TypeScript' | 'OpenAPI';
  readonly wireIdentity?: boolean;
  /** An object root writes each field it holds, and a missing required field is no error: validation did not run. */
  readonly lenientRoot?: boolean;
  /** Nodes whose `stringify<Id>Wire` function this module emits; wire stringify calls them instead of inlining. */
  readonly wireStringifyIds?: ReadonlySet<string>;
  /** Nodes being inlined into the current wire stringify, to reject unbounded expansion. */
  readonly wireInlining?: ReadonlySet<string>;
  readonly inlineLocals?: Set<Code>;
  /**
   * Nodes whose `stringify<Id>Core` and `toWireFormat<Id>Core` this module emits.
   * A nested trusted call to one skips its validating wrapper.
   */
  readonly localCoreIds?: ReadonlySet<string>;
  /** Local nodes whose Core keeps the all-required fast path: a lenient caller runs their public function instead. */
  readonly strictCoreIds?: ReadonlySet<string>;
  /** Expression of the trusted options passed to a nested call; the module-level constant when the module declares one. */
  readonly trustedOptions?: Code;
  /** Emit stringify functions that take no options; they only run trusted. */
  readonly withoutOptions?: boolean;
  /**
   * The field or key of the property whose decode is a class model alone or beside null: a rejected non-object joins the path
   * with it, so the property runs without a path of its own. Unset elsewhere, where the surrounding conversion holds the path.
   */
  readonly rejectKey?: Code;
  /** Counts the conversions emitted for the current node that can throw (`fallible`) and the rejections that carry their own path (`keyed`); see `fallibleConversion`. */
  readonly effects?: { fallible: number; keyed: number };
  /** Module-level converter functions of the current node; without it a converter is emitted inline. */
  readonly hoisted?: HoistedConverters;
  /** Whether the fill of a local node can throw, by node id. */
  readonly fillThrows?: Map<string, boolean>;
  /** The name of the module constant of each patternProperties pattern, by pattern text; the module declares them all once. */
  readonly patternConstants?: Map<string, Code>;
  /** Locals a decoder assigns; the function that holds the decoder declares them. Without it the decoder re-reads. */
  readonly decodeLocals?: Code[];
  /**
   * Reads a union above holds in a local; a decoder below reads the input of the read where it would read the property.
   * A read is known by the text of its expression, so a scope that binds a new parameter (an item, a field source, a
   * hoisted converter) starts with none.
   */
  readonly knownReads?: readonly KnownRead[];
  /** The name of the function a stringify emitter writes, when it is not `stringify<Id>`: the module decides it before the body. */
  readonly functionName?: string;
  /** The root input of a decoder whose wire is `unknown`: a property of it is cast where it is read. */
  readonly castWire?: InputSlot;
}

/** The read of `property` of the decoded `expression`, which the union above binds to its local once the variants are written. */
interface KnownRead {
  readonly expression: Code;
  readonly property: string;
  readonly input: InputSlot;
}

interface HoistedConverters {
  readonly prefix: string;
  /** The hoisted bodies with their function names, so an equal body finds its function again. */
  readonly bodies: { readonly body: Code; readonly name: string }[];
  readonly sources: Code[];
}

const TRUSTED = code`{ validate: false }`;
const STRINGIFY_OPTIONS = code`_options?: { readonly validate?: boolean | 'sanity'; readonly failFast?: boolean }`;
/** Declared once per emitted module that passes trusted options to a function in another module. */
const TRUSTED_HELPER: Helper = helper('__golemTrusted', () => code`const __golemTrusted = Object.freeze({ validate: false });`);
/**
 * The options of a nested call whose caller already checked the whole value. The mark is a symbol key from the global
 * symbol registry, so options a user writes or parses from JSON cannot carry it by accident, and every generated module
 * reads the same key. A function that has a lenient copy runs its all-required fast path for it, and any other options
 * run the lenient copy.
 */
const CHECKED_KEY_HELPER: Helper = helper('__golemMark', () => code`const __golemMark = Symbol.for('@exprtlabs/golem:checked');`);
const CHECKED_HELPER: Helper = helper('__golemChecked', () => code`const __golemChecked = Object.freeze({ validate: false, [${helperName(CHECKED_KEY_HELPER)}]: true });`);
// Generated modules import these as `type ValidateOptions as __GolemValidateOptions` and
// `type SerdeOptions as __GolemSerdeOptions` from @exprtlabs/golem/serde.
const VALIDATE_OPTIONS = aliased(rtType.serde.ValidateOptions, '__GolemValidateOptions');
const SERDE_OPTIONS = aliased(rtType.serde.SerdeOptions, '__GolemSerdeOptions');
const DECODE_OPTIONS = aliased(rtType.serde.DecodeOptions, '__GolemDecodeOptions');
const ENCODE_OPTIONS = aliased(rtType.serde.EncodeOptions, '__GolemEncodeOptions');

function trustedOptions(ctx: EmitCtx): Code {
  return ctx.trustedOptions ?? TRUSTED;
}

/**
 * How the wire value of a sibling codec is written when its wire form differs from its model form: by the wire stringify its
 * companion exports (`writesWireStringify`), or as the JSON data it is when the companion exports none because its calls do not validate.
 */
export type SiblingWireWrite = 'exported' | 'json';

/** The write of the wire value of a sibling codec, or undefined when the codec has one form and the model stringify writes it. */
function emitSiblingWire(codecId: string, value: Code, ctx: EmitCtx): Code | undefined {
  const write = ctx.siblingWire?.get(codecId);
  switch (write) {
    case undefined: return undefined;
    case 'exported': return code`${ctx.siblingWireName ? ctx.siblingWireName(codecId) : identifier(wireStringifyExportName(codecId))}(${value} as never)`;
    case 'json': return code`${rt.serde.stringifyJsonScalar}(${value})`;
    default: return assertNever(write);
  }
}

/** A nested stringify call that skips validation: the node's Core function when this module emits it. */
function nestedStringifyCall(id: string, expression: Code, ctx: EmitCtx): Code {
  const value = expression;
  if (ctx.localCoreIds?.has(id) && !(ctx.lenientRoot && ctx.strictCoreIds?.has(id))) {
    return code`${identifier(`${stringifyFunctionName(id)}Core`)}(${value} as never)`;
  }
  const options = ctx.trustedOptions !== undefined && !ctx.lenientRoot ? helperName(CHECKED_HELPER) : trustedOptions(ctx);
  const imported = ctx.nestedImportedSerde?.(id);
  return code`${imported ? imported.stringify : identifier(stringifyFunctionName(id))}(${value} as never, ${options})`;
}

/** A nested toWireFormat call that skips validation: the node's Core function when this module emits it. */
function nestedToWireCall(id: string, expression: Code, ctx: EmitCtx): Code {
  const value = expression;
  return ctx.localCoreIds?.has(id)
    ? code`${identifier(`${toWireFunctionName(id)}Core`)}(${value} as never)`
    : code`${ctx.nestedImportedSerde?.(id)?.toWire ?? identifier(toWireFunctionName(id))}(${value} as never, ${trustedOptions(ctx)})`;
}

export function stringifyFunctionName(id: string): string {
  return `stringify${id}`;
}

/**
 * Export name of a codec's wire-JSON stringify. A companion that references
 * the codec as a sibling writes its already encoded wire value with it.
 */
export function wireStringifyExportName(codecId: string): string {
  return `__golemStringifyWire_${codecId.replace(/[^A-Za-z0-9_$]/g, '_')}`;
}

export function fillFunctionName(id: string): string {
  return `fill${id}`;
}

/** The constant that holds the strip plan of a node. It is named by the codec id, so another module that imports it finds it under the same name. */
export function stripPlanName(codecId: string): string {
  return `__golemStripPlan_${codecId.replace(/[^A-Za-z0-9_$]/g, '_')}`;
}

export function parseFunctionName(id: string): string {
  return `parse${id}`;
}

export function fromWireFunctionName(id: string): string {
  return `fromWireFormat${id}`;
}

export function toWireFunctionName(id: string): string {
  return `toWireFormat${id}`;
}

export function validateFunctionName(id: string): string {
  return `validate${id}`;
}

/** Whether the code is one input that stands for a record, whose properties a read takes without a cast. */
export function isRecordExpression(expression: Code): boolean {
  const [only, ...more] = expression.parts;
  return only?.kind === 'input' && more.length === 0 && only.slot.record;
}

/**
 * The read of a property of `expression`, and the shape of that read. A record that is not a plain name is cast first.
 * `bare` says the expression is already a record; a caller that reads through an input part of its own passes it.
 */
function accessRead(expression: Code, name: string, bare: boolean = isRecordExpression(expression)): { readonly read: Code; readonly shape: ReadShape } {
  const value = expression;
  const read = code`${bare ? value : code`(${value} as Record<string, unknown>)`}[${literal(name)}]`;
  return { read, shape: bare && readShape(value) === 'name' ? 'chain' : 'other' };
}

/**
 * Like `accessRead`, but for optional fields whose name exists on `Object.prototype`
 * (`constructor`, `toString`, `valueOf`, `hasOwnProperty`, etc.), guards the read with
 * `Object.prototype.propertyIsEnumerable.call` so inherited prototype members are never serialized or copied.
 * Normal field names emit the exact same fast direct property read.
 */
function accessOptionalRead(expression: Code, name: string, bare: boolean = isRecordExpression(expression)): { readonly read: Code; readonly shape: ReadShape } {
  const base = accessRead(expression, name, bare);
  if (!(name in Object.prototype)) return base;
  const target = bare ? expression : code`(${expression} as Record<string, unknown>)`;
  return {
    read: code`(Object.prototype.propertyIsEnumerable.call(${target}, ${literal(name)}) ? ${base.read} : undefined)`,
    shape: 'other',
  };
}

/**
 * The read of a property of a decoded expression, and its shape: the input of a read that a union above holds in a local, a
 * cast read of the root `wire`, or the read itself.
 */
function decodeRead(ctx: EmitCtx, expression: Code, name: string): { readonly read: Code; readonly shape: ReadShape } {
  const value = expression;
  const known = ctx.knownReads?.find((candidate) => candidate.property === name && sameCode(candidate.expression, value));
  if (known) return { read: inputOf(known.input), shape: known.input.shape };
  if (ctx.castWire && sameCode(value, inputOf(ctx.castWire))) return { read: code`(${inputOf(ctx.castWire)} as Record<string, unknown>)[${literal(name)}]`, shape: 'chain' };
  return accessRead(value, name);
}

function emitJsonLiteral(value: unknown): Code {
  if (value === null) return code`'null'`;
  if (value === true) return code`'true'`;
  if (value === false) return code`'false'`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JSON literal numbers must be finite.');
    return literal(value);
  }
  if (typeof value === 'string') return literal(JSON.stringify(value));
  return code`${rt.serde.stringifyJsonScalar}(${literal(value as JsonValue)} as never)`;
}

function memberPrefix(name: string, leadingComma: boolean): Code {
  return literal(`${leadingComma ? ',' : ''}${JSON.stringify(name)}:`);
}

function isObjectish(descriptor: ModelTypeDescriptor): boolean {
  return descriptor.kind === 'object' || descriptor.kind === 'reference' || descriptor.kind === 'generated-model';
}

function emitRequiredObjectConcat(
  properties: ReadonlyArray<readonly [string, ModelTypeDescriptor]>,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const chunks = properties.map(([name, property], index) => emitInlineObjectField(
    name,
    property,
    true,
    expression,
    index,
    index > 0,
    ctx,
  ));
  return code`${join(chunks, code` + `)} + '}'`;
}

/** The member of one field. Its piece reads the field as an input; the piece reads a local when it reads it more than once. */
function emitInlineObjectField(
  name: string,
  property: ModelTypeDescriptor,
  required: boolean,
  expression: Code,
  index: number,
  leadingComma: boolean,
  ctx: EmitCtx,
): Code {
  const { read, shape } = required ? accessRead(expression, name) : accessOptionalRead(expression, name);
  const input = inputSlot(name, shape);
  const piece = emitValue(property, inputOf(input), ctx);
  const local = localCode('inlineField', ctx.inlineLocals?.size ?? index);
  // An optional field reads its input once more, in the `!== undefined` test.
  const bound = bindRead(piece, input, read, local, required ? 0 : 1);
  const member = code`${memberPrefix(name, leadingComma)} + ${bound.code}`;
  if (!bound.local) return required ? member : code`(${read} !== undefined ? ${member} : '')`;
  ctx.inlineLocals?.add(local);
  return required
    ? code`(${local} = ${read}, ${member})`
    : code`(${local} = ${read}, (${local} !== undefined ? ${member} : ''))`;
}

function inlineLocalLines(ctx: EmitCtx): Code[] {
  return [...(ctx.inlineLocals ?? [])].map((local) => code`  let ${local}: unknown;`);
}

/**
 * The wire write of a recursive model met again inside its own inline write. A model of another module has its wire
 * stringify imported; one with no encoded value under it writes as the model does; any other has no function to call.
 */
function emitRecursiveWireCall(named: SchemaNode, expression: Code, ctx: EmitCtx): Code {
  const sibling = emitSiblingWire(named.codecId, expression, ctx);
  if (sibling) return sibling;
  if (named.sameSchema && !reachesEncodedValue(named.descriptor, ctx)) return nestedStringifyCall(named.id, expression, ctx);
  throw new Error(named.validation === false
    ? `Recursive model ${named.name} has validation turned off, so its wire form has no function to write it; turn validation on for it.`
    : `Internal error: recursive model ${named.name} reached its wire write with no function to call.`);
}

/** Whether a value under `descriptor` holds one a codec encodes (a serde type, a model of another module or one with its own wire form). */
function reachesEncodedValue(descriptor: ModelTypeDescriptor, ctx: Pick<EmitCtx, 'graph'>, seen: Set<string> = new Set()): boolean {
  if (descriptor.serde || descriptor.kind === 'generated-model') return true;
  if (descriptor.kind === 'reference') {
    const node = ctx.graph.nodeFor(descriptor);
    if (!node || !node.sameSchema || node.descriptor.kind === 'reference') return true;
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    return reachesEncodedValue(node.descriptor, ctx, seen);
  }
  return heldDescriptors(descriptor).some((held) => reachesEncodedValue(held, ctx, seen));
}

function emitValue(
  descriptor: ModelTypeDescriptor,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  const conversion = valueConversion(descriptor);
  if (conversion.kind === 'serde') {
    const { serde } = conversion;
    const wire = serdeWireDescriptor(serde) ?? { kind: 'unknown' as const };
    if (ctx.wireIdentity) return emitValue(wire, value, ctx);
    const serialized = ctx.serde
      ? ctx.serde.serialize(serde, value)
      : value;
    return emitValue(wire, serialized, ctx);
  }
  if (conversion.kind === 'generated-model') {
    const named = ctx.graph.nodeFor(conversion.descriptor);
    // A wire value goes to the wire stringify of its node, the one its module exports or this module's own: the model stringify would encode the value again.
    const wire = named && ctx.wireIdentity ? importedSerdeOf(named, ctx)?.wireStringify ?? localWireStringify(named, ctx) : undefined;
    if (wire) return code`${wire}(${value} as never)`;
    // A wire value of a generated model that holds an array is written by the wire writer of its node, below, as a recursive alias is.
    if (named && !(ctx.wireIdentity && nodeHoldsSequence(named))) {
      return nestedStringifyCall(named.id, value, ctx);
    }
    if (!named) throw new Error(`Internal error: the schema graph has no node for the generated model ${JSON.stringify(conversion.descriptor.id)}.`);
  }
  const named = ctx.graph.nodeFor(descriptor);
  if (named?.siblingCodec && ctx.wireIdentity) {
    // An encoded wire value of a sibling codec: its companion's wire stringify writes it.
    return emitSiblingWire(named.codecId, value, ctx) ?? nestedStringifyCall(named.id, value, ctx);
  }
  if (named && isObjectish(descriptor)) {
    if (
      ctx.wireIdentity
      // The local node only, as above: a node of another module writes its wire value by `wireStringify`.
      && (named.descriptor.kind === 'object' || nodeHoldsSequence(named) || (descriptor.kind === 'reference' && descriptor.projection === true))
      && wireDiffers(named)
    ) {
      // Call the node's own wire stringify: inlining would repeat the child for
      // every path to it and never terminate for a recursive model.
      const wire = localWireStringify(named, ctx);
      if (wire) return code`${wire}(${value} as never)`;
      if (ctx.wireInlining?.has(named.id)) return emitRecursiveWireCall(named, value, ctx);
      const inlining = { ...ctx, wireInlining: new Set([...(ctx.wireInlining ?? []), named.id]) };
      return named.descriptor.kind === 'object'
        ? emitObjectInline(named.descriptor, value, inlining)
        : emitValue(named.descriptor, value, inlining);
    }
    return nestedStringifyCall(named.id, value, ctx);
  }
  if (descriptor.kind === 'string') return code`${rt.serde.stringifyJsonString}(${value} as string)`;
  if (descriptor.kind === 'number') return code`${rt.serde.stringifyJsonNumber}(${value} as number)`;
  if (descriptor.kind === 'boolean') return code`${rt.serde.stringifyJsonBoolean}(${value} as boolean)`;
  if (descriptor.kind === 'null') return code`'null'`;
  if (descriptor.kind === 'literal') return emitJsonLiteral(descriptor.value);
  if (descriptor.kind === 'array') {
    return emitArrayConversion(descriptor.item, value, {
      output: 'json',
      item: (item, itemValue) => {
        const itemNode = ctx.graph.nodeFor(item);
        return {
          code: itemNode && isObjectish(item) && !ctx.wireIdentity
            ? nestedStringifyCall(itemNode.id, itemValue, ctx)
            : emitValue(item, itemValue, ctx),
          throws: false,
        };
      },
    });
  }
  if (descriptor.kind === 'tuple') {
    return emitTupleConversion(descriptor, value, {
      output: 'json',
      item: (item, itemValue) => ({ code: emitValue(item, itemValue, ctx), throws: false }),
    });
  }
  if (descriptor.kind === 'union') return withUnionInput(value, (union) => emitUnionValue(descriptor, union, ctx));
  if (descriptor.kind === 'object') {
    const node = ctx.graph.nodeFor(descriptor);
    if (node) return nestedStringifyCall(node.id, value, ctx);
    return emitObjectInline(descriptor, value, ctx);
  }
  return code`${rt.serde.stringifyJsonScalar}(${value} as never)`;
}

function emitObjectInline(
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  const required = new Set(descriptor.required);
  const properties = Object.entries(descriptor.properties);
  const patterns = patternSchemas(descriptor);
  const hasExtras = extraKeyValues(descriptor) !== undefined || patterns.length > 0;
  // An object with no declared field writes `{}`, unless it declares its other names as data.
  if (properties.length === 0 && !hasExtras) return code`'{}'`;
  if (isPlainDataMap(descriptor)) {
    const mapAdditional = extraKeyValues(descriptor);
    const mapEntry = identifier('entry');
    const writeEntry = mapAdditional !== undefined
      ? emitValue(mapAdditional, mapEntry, ctx)
      : code`${rt.serde.stringifyJsonScalar}(${mapEntry})`;
    const fallback = code`((map: Record<string, unknown>) => { let out = '{', sep = false; for (const key of Object.keys(map)) { const ${mapEntry} = map[key]; if (${mapEntry} === undefined) continue; if (sep) out += ','; out += ${rt.serde.stringifyJsonString}(key) + ':' + ${writeEntry}; sep = true; } return out + '}'; })(${value} as Record<string, unknown>)`;
    return code`(typeof (${value} as Record<string, unknown>)['toJSON'] !== 'function' ? ${rt.serde.stringifyJsonScalar}(${value} as never) : ${fallback})`;
  }
  if (hasExtras) {
    // The other names are data: the encoded record keeps them, and a wire value is already encoded.
    return code`${rt.serde.stringifyJsonScalar}(${ctx.wireIdentity ? value : emitEncodedRecord(descriptor, value, ctx)} as never)`;
  }
  if (properties.every(([name]) => required.has(name))) {
    return code`'{' + ${emitRequiredObjectConcat(properties, value, ctx)}`;
  }
  // Each present member carries its comma before it, so the first comma is cut off and no list is built when the code runs.
  const parts = properties.map(([name, property], index) => emitInlineObjectField(
    name,
    property,
    required.has(name),
    value,
    index,
    true,
    ctx,
  ));
  return code`'{' + (${join(parts, code` + `)}).slice(1) + '}'`;
}

function stringifyParameters(value: Code, ctx: EmitCtx): Code {
  return ctx.withoutOptions ? value : code`${value}, ${STRINGIFY_OPTIONS}`;
}

/** The header of a stringify function, given the name of its value parameter. */
type StringifyHeader = (parameter: Code) => Code;

function stringifyHeader(name: Code, type: Code, ctx: EmitCtx): StringifyHeader {
  return (parameter) => code`function ${name}(${stringifyParameters(code`${parameter}: ${type}`, ctx)}): string {`;
}

/** The body lines of a stringify function with the cycle guard around them when the node reaches itself. */
function guardedBody(body: readonly Code[], guard: boolean, value: InputSlot): Code[] {
  const open = guard ? [code`  ${rt.conversion.beginEncode}(${inputOf(value)});`, code`  try {`] : [];
  const close = guard ? [code`  } finally {`, code`    ${rt.conversion.endEncode}(${inputOf(value)});`, code`  }`] : [];
  return [...open, ...body, ...close];
}

/**
 * A stringify function: its header, its body lines, and the cycle guard around the body when the node reaches itself.
 * The guard registers the value while the body writes it, so a value that holds itself throws at its first repeat. The
 * parameter is `value` when the body reads it and `_value` when it does not: the callers pass it either way, and a
 * parameter that nothing reads fails a build with noUnusedParameters.
 */
function stringifyFunction(header: StringifyHeader, body: readonly Code[], guard: boolean, value: InputSlot): Code {
  const lines = guardedBody(body, guard, value);
  const parameter = identifier(lines.some((line) => inputCount(line, value) > 0) ? 'value' : '_value');
  return bindInput(functionCode(header(parameter), lines), value, parameter);
}

/** A function: its header, its body lines and the closing brace. */
function functionCode(header: Code, body: readonly Code[]): Code {
  return join([header, ...body, code`}`, code``], code`\n`);
}

/** `build` written against the cast read `(value as never)` of `value`, the read of the parameter. */
function onCastValue(build: (cast: Code) => Code, value: Code = code`value`): Code {
  const cast = inputSlot('value as never', 'other');
  return bindInput(build(inputOf(cast)), cast, code`(${value} as never)`);
}

/** The schema of the values of a map with no declared field, or undefined for any other object. */
function fieldlessMapValues(descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>): ModelTypeDescriptor | undefined {
  return Object.keys(descriptor.properties).length === 0
    && patternSchemas(descriptor).length === 0
    && typeof descriptor.additionalProperties === 'object'
    ? descriptor.additionalProperties
    : undefined;
}

/**
 * Whether the object is a map with no declared field whose values are plain data (non-numeric scalars, or lists of
 * them). The keys of a map are data, and plain values hold no model instance and need no conversion, so the native
 * JSON writer writes the value as the encoder would. A number stays out: the native writer turns NaN into null, where
 * the encoder throws on a non-finite number. A map of numbers has its own writer, `isNumberMap`.
 */
function isPlainDataMap(descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>): boolean {
  const isPlainData = (value: ModelTypeDescriptor): boolean => {
    if (descriptorNeedsConversion(value)) return false;
    if (value.kind === 'array') return isPlainData(value.item);
    if (value.kind === 'union') return value.variants.every(isPlainData);
    return value.kind !== 'number' && isScalarishDescriptor(value);
  };
  const values = fieldlessMapValues(descriptor);
  return values !== undefined && isPlainData(values);
}

/**
 * Whether the object is a map with no declared field whose values are plain numbers. It is written by a finite check
 * of each value, which throws on NaN and Infinity as the per-entry writer does, and then by the native JSON writer. A value
 * with a `toJSON` takes the per-entry writer.
 */
function isNumberMap(descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>): boolean {
  const values = fieldlessMapValues(descriptor);
  return values !== undefined && values.kind === 'number' && !descriptorNeedsConversion(values);
}

/**
 * The writer of an object with validation off that has required fields and no other names. Each declared field is read
 * once, in declaration order, into a local and converted at once when it is present. While every required field is
 * present, one joined string is the result; otherwise the present fields are written one by one from the same locals.
 */
function emitLenientObjectStringify(
  fn: string,
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  ctx: EmitCtx,
  guard: boolean,
  value: InputSlot,
): Code {
  const properties = Object.entries(descriptor.properties);
  const header = stringifyHeader(identifier(fn), code`Record<string, unknown>`, ctx);
  const lines: Code[] = [];
  const fields = properties.map(([name, property], index) => {
    const { read } = accessOptionalRead(inputOf(value), name);
    const field = localCode('field', index);
    const piece = localCode('piece', index);
    lines.push(
      code`  const ${field} = ${read};`,
      code`  const ${piece} = ${field} !== undefined ? ${emitValue(property, field, ctx)} : undefined;`,
    );
    return { name, piece, required: descriptor.required.includes(name) };
  });
  // The first required field has no comma before it: a field before it carries its comma after it, and one after it before.
  const first = fields.findIndex((field) => field.required);
  const chunks = fields.map((field, index) => {
    const member = code`${memberPrefix(field.name, index > first)} + ${field.piece}`;
    if (field.required) return member;
    return code`(${field.piece} !== undefined ? ${member}${index < first ? code` + ","` : code``} : '')`;
  });
  const present = join(fields.filter((field) => field.required).map((field) => code`${field.piece} !== undefined`), code` && `);
  lines.push(code`  if (${present}) return '{' + ${join(chunks, code` + `)} + '}';`);
  if (fields.length === 1 && fields[0].required) {
    lines.push(code`  return '{}';`);
    return stringifyFunction(header, [...inlineLocalLines(ctx), ...lines], guard, value);
  }
  lines.push(
    code`  let out = '{';`,
    code`  let sep = false;`,
  );
  for (const field of fields) {
    lines.push(
      code`  if (${field.piece} !== undefined) {`,
      code`    if (sep) out += ",";`,
      code`    out += ${memberPrefix(field.name, false)} + ${field.piece};`,
      code`    sep = true;`,
      code`  }`,
    );
  }
  lines.push(code`  return out + '}';`);
  return stringifyFunction(header, [...inlineLocalLines(ctx), ...lines], guard, value);
}

function emitObjectStringify(
  fn: string,
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  ctx: EmitCtx,
  guard: boolean,
  valueSlot: InputSlot,
): Code {
  const value = inputOf(valueSlot);
  // With validation off a required field can be missing, so a lenient object writes each field that is present.
  const required = new Set(ctx.lenientRoot ? [] : descriptor.required);
  const properties = Object.entries(descriptor.properties);
  const additional = extraKeyValues(descriptor);
  const patterns = patternSchemas(descriptor);
  const hasDynamic = additional !== undefined || patterns.length > 0;
  const name = identifier(fn);
  if (properties.length === 0 && !hasDynamic) {
    return stringifyFunction(stringifyHeader(name, code`Record<string, unknown>`, ctx), [code`  return '{}';`], guard, valueSlot);
  }
  const header = stringifyHeader(name, code`Record<string, unknown>`, ctx);
  if (!hasDynamic && properties.every(([property]) => required.has(property))) {
    const concatenated = emitRequiredObjectConcat(properties, value, ctx);
    return stringifyFunction(header, [...inlineLocalLines(ctx), code`  return '{' + ${concatenated};`], guard, valueSlot);
  }
  if (ctx.lenientRoot && !hasDynamic && properties.some(([property]) => descriptor.required.includes(property))) return emitLenientObjectStringify(fn, descriptor, ctx, guard, valueSlot);
  const lines: Code[] = [
    // The native writer calls a `toJSON` of the value, which the per-entry writer below never does: a value that has one takes that writer.
    ...(isPlainDataMap(descriptor) ? [
      code`  if (typeof ${value}['toJSON'] !== 'function') return ${rt.serde.stringifyJsonScalar}(${value} as never);`,
    ] : []),
    ...(isNumberMap(descriptor) ? [
      code`  if (typeof ${value}['toJSON'] !== 'function') {`,
      code`    for (const entry of Object.values(${value})) {`,
      code`      if (entry !== undefined) ${rt.serde.stringifyJsonNumber}(entry as number);`,
      code`    }`,
      code`    return JSON.stringify(${value});`,
      code`  }`,
    ] : []),
    code`  let out = '{';`,
    code`  let sep = false;`,
  ];
  for (const [index, [property, schema]] of properties.entries()) {
    const { read, shape } = required.has(property) ? accessRead(value, property) : accessOptionalRead(value, property);
    const input = inputSlot(property, shape);
    const piece = emitValue(schema, inputOf(input), ctx);
    const local = localCode('value', index);
    // An optional field reads its input once more, in the `!== undefined` test.
    const bound = bindRead(piece, input, read, local, required.has(property) ? 0 : 1);
    const key = memberPrefix(property, false);
    if (bound.local) lines.push(code`  const ${local} = ${read};`);
    if (required.has(property)) {
      lines.push(
        code`  if (sep) out += ",";`,
        code`  out += ${key};`,
        code`  out += ${bound.code};`,
        code`  sep = true;`,
      );
    } else {
      lines.push(
        code`  if (${bound.local ? local : read} !== undefined) {`,
        code`    if (sep) out += ",";`,
        code`    out += ${key};`,
        code`    out += ${bound.code};`,
        code`    sep = true;`,
        code`  }`,
      );
    }
  }
  if (additional || patterns.length > 0) {
    // Pattern-matched keys and any declared additional properties are written after the listed names.
    lines.push(
      code`  for (const key of Object.keys(${value})) {`,
      ...(properties.length === 0 ? [] : [code`    if (${keyIsListed(identifier('key'), properties.map(([property]) => property))}) continue;`]),
      ...(additional ? [
        code`    const ${EXTRA_VALUE} = ${value}[key];`,
        code`    if (${EXTRA_VALUE} === undefined) continue;`,
      ] : []),
    );
    for (const { pattern, schema } of patterns) {
      const written = schema ? emitValue(schema, EXTRA_VALUE, ctx) : code`${rt.serde.stringifyJsonScalar}(${EXTRA_VALUE} as never)`;
      lines.push(
        code`    if (${patternConstant(ctx, pattern)}.test(key)) {`,
        ...(additional ? [] : [
          code`      const ${EXTRA_VALUE} = ${value}[key];`,
          code`      if (${EXTRA_VALUE} === undefined) continue;`,
        ]),
        code`      if (sep) out += ",";`,
        code`      out += ${rt.serde.stringifyJsonString}(key) + ":" + ${written};`,
        code`      sep = true;`,
        code`      continue;`,
        code`    }`,
      );
    }
    if (additional) {
      lines.push(
        code`    if (sep) out += ",";`,
        code`    out += ${rt.serde.stringifyJsonString}(key) + ":" + ${emitValue(additional, EXTRA_VALUE, ctx)};`,
        code`    sep = true;`,
      );
    }
    lines.push(code`  }`);
  }
  lines.push(code`  return out + '}';`);
  return stringifyFunction(header, [...inlineLocalLines(ctx), ...lines], guard, valueSlot);
}

/** The stringify function of a node. */
export function emitStringifyFunction(
  node: SchemaNode,
  graph: SchemaGraph,
  serde: StringifySerdeResolver | undefined,
  extra: Partial<EmitCtx> & Pick<EmitCtx, 'modelBases'>,
): Code {
  const ctx: EmitCtx = {
    graph,
    serde,
    nestedConstruct: extra.nestedConstruct,
    siblingWireName: extra.siblingWireName,
    nestedBase: extra.nestedBase,
    nestedImportedSerde: extra.nestedImportedSerde,
    issueSource: extra.issueSource ?? 'TypeScript',
    wireIdentity: extra.wireIdentity,
    lenientRoot: extra.lenientRoot,
    wireStringifyIds: extra.wireStringifyIds,
    siblingWire: extra.siblingWire,
    siblingRecursion: extra.siblingRecursion,
    localCoreIds: extra.localCoreIds,
    strictCoreIds: extra.strictCoreIds,
    trustedOptions: extra.trustedOptions,
    withoutOptions: extra.withoutOptions,
    modelBases: extra.modelBases,
    patternConstants: extra.patternConstants,
    wireInlining: extra.wireIdentity ? new Set([node.id]) : undefined,
    inlineLocals: new Set(),
    guardInline: !extra.wireIdentity && node.descriptor.kind === 'union' && reachesNode(node.descriptor, node.id, { graph }),
  };
  const fn = extra.functionName ?? stringifyFunctionName(node.id);
  const valueSlot = inputSlot('value', 'name', true);
  // An intersection (allOf) is one merged object: the root writes its declared fields, as decode and encode do. With
  // validation off a required field can be missing, so a lenient root writes each field that is present. A checked
  // root, such as the validated wire stringify, keeps the all-required fast path.
  const merged = node.descriptor.kind === 'intersection' && node.descriptor.variants.every(variant => resolveObjectDescriptor(variant, ctx) !== undefined)
    ? resolveObjectDescriptor(node.descriptor, ctx)
    : undefined;
  const root = node.descriptor.kind === 'object' ? node.descriptor : merged;
  const delegates = node.descriptor.kind === 'generated-model' || node.descriptor.kind === 'reference';
  const startsLevel = !passesValueOn(node.descriptor, root !== undefined);
  const guard = !ctx.wireIdentity && !delegates && startsLevel && reachesNode(node.descriptor, node.id, ctx);
  if (root) return emitObjectStringify(fn, root, ctx, guard, valueSlot);
  if (delegates) {
    return stringifyFunction(
      (parameter) => code`function ${identifier(fn)}(${parameter}: unknown, options?: { readonly validate?: boolean | 'sanity'; readonly failFast?: boolean }): string {`,
      [code`  return ${rt.serde.requireObjectCodec}(${literal(node.codecId)}).stringify(${inputOf(valueSlot)} as never, options);`],
      false,
      valueSlot,
    );
  }
  const value = onCastValue((cast) => emitValue(node.descriptor, cast, ctx), inputOf(valueSlot));
  const header = stringifyHeader(identifier(fn), code`unknown`, ctx);
  return stringifyFunction(header, [...inlineLocalLines(ctx), code`  return ${value};`], guard, valueSlot);
}

function asRecordCode(expression: Code): Code {
  return code`(${expression} as Record<string, unknown>)`;
}

function shouldConstructNested(descriptor: ModelTypeDescriptor, ctx: EmitCtx): boolean {
  const node = ctx.graph.nodeFor(descriptor);
  return (descriptor.kind === 'reference' && descriptor.construct === true)
    || (descriptor.kind === 'generated-model' && node?.emitClass === true);
}

function nestedFromWireOptions(descriptor: ModelTypeDescriptor, ctx: EmitCtx): Code {
  if (!shouldConstructNested(descriptor, ctx)) return trustedOptions(ctx);
  const node = ctx.graph.nodeFor(descriptor);
  const id = node?.codecId
    ?? (descriptor.kind === 'reference' ? descriptor.name : descriptor.kind === 'generated-model' ? descriptor.id : undefined);
  if (!id) return trustedOptions(ctx);
  const given = ctx.nestedConstruct?.(
    id,
    descriptor.kind === 'reference' ? descriptor.className : undefined,
    descriptor.kind === 'reference' ? descriptor.classFile : undefined,
  );
  const ctor = given === undefined ? code`${rt.serde.requireIModelClass}(${literal(id)})` : given;
  return code`{ validate: false, construct: ${ctor} }`;
}

function extrasAllowed(descriptor: ModelTypeDescriptor): boolean {
  return descriptor.kind !== 'object' || descriptor.additionalProperties !== false;
}

/** The schema every undeclared property of an object follows: its `additionalProperties` type or constraint. */
function additionalSchemaOf(descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>): unknown {
  if (typeof descriptor.additionalProperties === 'object') return descriptor.additionalProperties;
  const constraint = descriptor.constraints?.find((candidate) => candidate.kind === 'additionalProperties');
  return constraint && constraint.kind === 'additionalProperties'
    && constraint.schema !== false
    && !(typeof constraint.schema === 'object'
      && constraint.schema !== null
      && 'kind' in constraint.schema
      && (constraint.schema.kind === 'never' || constraint.schema.kind === 'undefined'))
    ? constraint.schema
    : undefined;
}

/** The type of the values of a map object (`Record<string, V>`); decoding copies the map and decodes each value as `V`. */
function mapValueDescriptor(descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>): ModelTypeDescriptor | undefined {
  const schema = additionalSchemaOf(descriptor);
  return typeof schema === 'object' && schema !== null && 'kind' in schema ? schema as ModelTypeDescriptor : undefined;
}

/**
 * A value that holds no object, so assigning it copies it. It also accepts `never` and an intersection of scalars, which
 * `isScalarishDescriptor` (the JSON-scalar test of the union walkers) does not: a copied closed object may hold them.
 */
function isScalarDescriptor(descriptor: ModelTypeDescriptor): boolean {
  switch (descriptor.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'null':
    case 'undefined':
    case 'never':
    case 'literal':
      return true;
    case 'union':
    case 'intersection':
      return descriptor.variants.every(isScalarDescriptor);
    case 'any': case 'array': case 'class-value': case 'generated-model': case 'object': case 'reference': case 'tuple': case 'unknown':
      return false;
    default: return assertNever(descriptor);
  }
}

/**
 * A closed object of required scalar properties is copied by one literal. A property that holds an
 * object needs its own copy, which the object's `fill*` makes.
 */
function emitClosedIdentityObject(
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  expression: Code,
  ctx: EmitCtx,
): Code | undefined {
  if (patternSchemas(descriptor).length > 0) return undefined;
  const required = new Set(descriptor.required);
  const names = Object.keys(descriptor.properties);
  if (names.length === 0) return undefined;
  if (names.some((name) => name === '__proto__' || !required.has(name))) return undefined;
  if (names.some((name) => !isScalarDescriptor(descriptor.properties[name]))) return undefined;
  return code`(${emitComputedRecord(names.map((name) => ({ name, code: decodeRead(ctx, expression, name).read, spread: false })))})`;
}

/**
 * A conversion that can throw: nested `fill*`/`convertFromWire*`/`fromWireFormat*` calls, trusted model
 * decodes, `Date` and `TSerde` decoders. A caller compares the count across one `emitDecodeValue` to learn
 * whether the expression can throw, since the field then needs to be on the conversion path for the error
 * to report it.
 */
function fallibleConversion(ctx: EmitCtx, call: Code): Code {
  if (ctx.effects) ctx.effects.fallible++;
  return call;
}

function fallibleCount(ctx: EmitCtx): number {
  return ctx.effects?.fallible ?? 0;
}

/** Whether an expression emitted since `before` can throw, so it runs under its field's path. */
function emittedFallible(before: number, decoded: Code, ctx: EmitCtx): boolean {
  return fallibleCount(ctx) !== before
    || decoded.parts.some((part) => part.kind === 'runtime' && part.module === 'conversion' && part.name === 'unknownDiscriminatorValue');
}

/**
 * A decoder of the identifier `input` as a module-level function, so converting a value allocates no closure. `named` says the converter
 * is a function name, which a caller can call on the value instead of writing the decoder in place.
 */
function hoistConverter(input: Code, decoded: Code, locals: readonly Code[], ctx: EmitCtx): { readonly converter: Code; readonly named: boolean } {
  // A decoder that is one call on its value is the function itself, for every binding.
  const callee = calleeOf(decoded, input);
  if (callee) return { converter: callee, named: true };
  if (!ctx.hoisted) return { converter: code`(${input}) => (${decoded})`, named: false };
  const declarations = locals.length > 0 ? code`  let ${join(locals.map((local) => code`${local}: unknown`), code`, `)};\n` : code``;
  const body = code`(${input}: unknown): unknown {\n${declarations}  return (${decoded});\n}\n`;
  const known = ctx.hoisted.bodies.find((candidate) => sameCode(candidate.body, body));
  if (known) return { converter: identifier(known.name), named: true };
  const name = `__golemDecode_${ctx.hoisted.prefix}_${ctx.hoisted.bodies.length}`;
  ctx.hoisted.bodies.push({ body, name });
  ctx.hoisted.sources.push(code`function ${identifier(name)}${body}`);
  return { converter: identifier(name), named: true };
}

/** `convertModelField` for the decoder of `property` written against `local`, with the field value passed in as `input`. */
function emitFieldConversion(field: Code, local: Code, property: ModelTypeDescriptor, input: Code, ctx: EmitCtx): Code {
  const scope: EmitCtx = { ...ctx, decodeLocals: [], knownReads: undefined };
  const decoded = emitDecodeValue(property, local, scope);
  const { converter } = hoistConverter(local, decoded, scope.decodeLocals ?? [], ctx);
  return code`${rt.conversion.convertModelField}(${field}, ${converter}, ${input})`;
}

/** Whether the fill of `node` can throw, so a caller runs it under its field's path. */
function fillCanThrow(node: SchemaNode, ctx: EmitCtx): boolean {
  const known = ctx.fillThrows?.get(node.id);
  if (known !== undefined || !ctx.fillThrows) return known ?? true;
  // A node reached again while it is emitted is recursive, and a recursive fill throws on a cycle.
  ctx.fillThrows.set(node.id, true);
  const fill = emitFillFunction(node, { ...ctx, effects: { fallible: 0, keyed: 0 }, hoisted: undefined, decodeLocals: undefined });
  ctx.fillThrows.set(node.id, fill.fallible);
  return fill.fallible;
}

/**
 * Whether decoding `descriptor` hands a value of the input to the result by reference, so the
 * decoder has to check it for cycles. Values of `unknown`/`any`, open objects that need no
 * conversion and `Record<string, unknown>` are carried this way; nested models check their own fields.
 */
function sharesInput(descriptor: ModelTypeDescriptor, ctx: EmitCtx, seen: Set<ModelTypeDescriptor> = new Set()): boolean {
  if (seen.has(descriptor)) return false;
  seen.add(descriptor);
  if (descriptor.serde) {
    const wire = serdeWireDescriptor(descriptor.serde);
    return wire !== undefined && sharesInput(wire, ctx, seen);
  }
  switch (descriptor.kind) {
    case 'any':
    case 'unknown':
      return true;
    case 'array':
      return sharesInput(descriptor.item, ctx, seen);
    case 'tuple':
      return descriptor.items.some((item) => sharesInput(item, ctx, seen))
        || (descriptor.rest !== undefined && sharesInput(descriptor.rest.item, ctx, seen));
    case 'union':
    case 'intersection':
      return descriptor.variants.some((variant) => sharesInput(variant, ctx, seen));
    case 'object': {
      const values = mapValueDescriptor(descriptor);
      // A named object is decoded by its own fill, which checks the values it carries by reference.
      if (ctx.graph.nodeFor(descriptor) && !(values !== undefined && descriptorNeedsConversion(descriptor))) return false;
      // Undeclared properties of an open object are values of unknown type.
      if (values === undefined && extrasAllowed(descriptor)) return true;
      return Object.values(descriptor.properties).some((property) => sharesInput(property, ctx, seen))
        || (values !== undefined && sharesInput(values, ctx, seen))
        || (descriptor.constraints ?? []).some((constraint) => constraint.kind === 'patternProperties');
    }
    case 'reference':
    case 'generated-model': {
      if (shouldConstructNested(descriptor, ctx)) return false;
      // A node is decoded by its own fill or convert function, which checks what it carries by reference.
      return ctx.graph.nodeFor(descriptor) === undefined;
    }
    case 'bigint': case 'boolean': case 'class-value': case 'literal': case 'never': case 'null': case 'number': case 'string': case 'undefined':
      return false;
    default: return assertNever(descriptor);
  }
}

/** The descriptors a value of `descriptor` holds directly, the wire of a TSerde value included, which a decode and a strip read; a model or reference is followed through its node. */
function heldDescriptors(descriptor: ModelTypeDescriptor): readonly ModelTypeDescriptor[] {
  const wire = serdeWireDescriptor(descriptor.serde);
  return wire !== undefined && wire !== descriptor ? [...ownDescriptors(descriptor), wire] : ownDescriptors(descriptor);
}

function ownDescriptors(descriptor: ModelTypeDescriptor): readonly ModelTypeDescriptor[] {
  switch (descriptor.kind) {
    case 'array':
      return [descriptor.item];
    case 'tuple':
      return [...descriptor.items, ...(descriptor.rest !== undefined ? [descriptor.rest.item] : [])];
    case 'union':
    case 'intersection':
      return descriptor.variants;
    case 'object': {
      const values = mapValueDescriptor(descriptor);
      return [...Object.values(descriptor.properties), ...(values === undefined ? [] : [values]), ...patternSchemas(descriptor).flatMap(({ schema }) => schema === undefined ? [] : [schema])];
    }
    case 'any': case 'bigint': case 'boolean': case 'class-value': case 'generated-model': case 'literal': case 'never': case 'null': case 'number':
    case 'reference': case 'string': case 'undefined': case 'unknown':
      return [];
    default: return assertNever(descriptor);
  }
}

/** Whether decoding `descriptor` can reach the model node `id` again, so a cyclic input would recurse. */
function reachesNode(
  descriptor: ModelTypeDescriptor,
  id: string,
  ctx: Pick<EmitCtx, 'graph'>,
  seen: Set<string> = new Set(),
): boolean {
  if (descriptor.kind === 'reference' || descriptor.kind === 'generated-model') {
    const node = ctx.graph.nodeFor(descriptor);
    if (!node) return false;
    if (node.id === id) return true;
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    return reachesNode(node.descriptor, id, ctx, seen);
  }
  return heldDescriptors(descriptor).some((held) => reachesNode(held, id, ctx, seen));
}

/** Whether `descriptor` reaches a recursive model node, so a cyclic value under it would run a validator or encoder forever. */
function reachesRecursion(descriptor: ModelTypeDescriptor, ctx: Pick<EmitCtx, 'graph' | 'siblingRecursion'>, seen: Set<string> = new Set()): boolean {
  if (descriptor.kind === 'reference' || descriptor.kind === 'generated-model') {
    const node = ctx.graph.nodeFor(descriptor);
    if (!node || seen.has(node.id)) return false;
    seen.add(node.id);
    // A model of another module is a node whose descriptor is the reference itself. It guards its own encoders; the
    // job knows whether it is recursive.
    if (node.descriptor.kind === 'reference' || node.descriptor.kind === 'generated-model') return ctx.siblingRecursion?.get(node.codecId) ?? true;
    return reachesNode(node.descriptor, node.id, ctx) || reachesRecursion(node.descriptor, ctx, seen);
  }
  return heldDescriptors(descriptor).some((held) => reachesRecursion(held, ctx, seen));
}

/**
 * Whether the model `node` reaches a recursive model (itself or another). A manifest publishes it, so a job that holds
 * the model knows whether its value needs the cycle walk before a validator.
 */
export function reachesRecursiveNode(graph: SchemaGraph, node: SchemaNode, siblingRecursion?: ReadonlyMap<string, boolean>): boolean {
  return node.descriptor.kind !== 'reference' && node.descriptor.kind !== 'generated-model'
    && reachesRecursion(node.descriptor, { graph, siblingRecursion });
}

/**
 * Whether the encoder of `descriptor` hands the same value to another encoder: a union picks a variant, and an
 * intersection that is not one merged object writes its parts. Only an encoder that starts a new level (an object,
 * array or tuple) guards the value; a guard here would meet the variant's guard on the same value and report a cycle.
 */
function passesValueOn(descriptor: ModelTypeDescriptor, writesMergedObject: boolean): boolean {
  return descriptor.kind === 'union' || (descriptor.kind === 'intersection' && !writesMergedObject);
}

function emitInternedObjectDecode(
  node: SchemaNode,
  descriptor: ModelTypeDescriptor,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  if (shouldConstructNested(descriptor, ctx)) {
    const imported = importedSerdeOf(node, ctx);
    const local = !isExternalCodecNode(node) && !imported;
    const options = nestedFromWireOptions(descriptor, ctx);
    return fallibleConversion(ctx, local
      ? code`${identifier(`convertFromWire${node.id}`)}(${value}, ${options})`
      : code`${imported ? imported.fromWire : identifier(fromWireFunctionName(node.id))}(${value}, ${options})`);
  }
  // A class model rejects a value that is no object, as its class-level decode does; the test is one inline check and the
  // rejection names the class. The rejection joins the path itself where the property has no path of its own.
  const className = node.emitClass ? ctx.modelClassName?.(node) : undefined;
  const guarded = (decoded: Code, ownPath: boolean): Code => {
    if (className === undefined) return decoded;
    const key = ownPath ? undefined : ctx.rejectKey;
    if (key !== undefined && ctx.effects) ctx.effects.keyed++;
    const reject = key === undefined
      ? code`${rt.conversion.rejectModelObject}(${literal(className)})`
      : code`${rt.conversion.rejectModelObject}(${literal(className)}, ${key})`;
    return code`(${objectValueExpression(value)} ? ${ownPath || key !== undefined ? decoded : fallibleConversion(ctx, decoded)} : ${reject})`;
  };
  if (
    node.kind === 'object'
    && node.descriptor.kind === 'object'
    && !descriptorNeedsConversion(node.descriptor)
  ) {
    // An open object or a map is copied by its `fill*`; only a closed object of scalars is one literal.
    const closed = extrasAllowed(node.descriptor) ? undefined : emitClosedIdentityObject(node.descriptor, value, ctx);
    if (closed) return guarded(closed, false);
  }
  if (node.kind === 'object') {
    const imported = importedSerdeOf(node, ctx);
    const fill = imported?.fill === undefined ? identifier(fillFunctionName(node.id)) : imported.fill;
    const call = code`${fill}({} as Record<string, unknown>, ${asRecordCode(value)})`;
    // A local fill that cannot throw runs without its field's path.
    const throws = imported !== undefined || fillCanThrow(node, ctx);
    return guarded(throws ? fallibleConversion(ctx, call) : call, throws);
  }
  const importedWire = importedSerdeOf(node, ctx);
  return fallibleConversion(ctx, code`${importedWire ? importedWire.fromWire : identifier(fromWireFunctionName(node.id))}(${value}, ${trustedOptions(ctx)})`);
}

/**
 * The bases the generator declares, read in the names a descriptor uses: a descriptor names a model by its name or by the
 * codec id of its node, so a model's name comes from its node and a base answers under its name and each codec id of that name.
 */
function modelBasesOf({ graph, modelBases }: EmitCtx): ModelBases {
  return {
    basesOf(id) {
      const declared = modelBases.basesOf(graph.nodeFor({ kind: 'reference', name: id })?.name ?? id);
      return declared.flatMap((base) => [base, ...[...graph.nodes.values()].filter((node) => node.name === base).map((node) => node.codecId)]);
    },
    ...(modelBases.complete ? { complete: true as const } : {}),
  };
}

function variantModelId(variant: ModelTypeDescriptor, ctx: EmitCtx): string | undefined {
  const node = ctx.graph.nodeFor(variant);
  if (node) return node.codecId;
  if (variant.kind === 'reference') return variant.name;
  if (variant.kind === 'generated-model') return variant.id;
  return undefined;
}

function resolveObjectDescriptor(
  descriptor: ModelTypeDescriptor,
  ctx: EmitCtx,
): ObjectTypeDescriptor | undefined {
  if (descriptor.kind === 'object') return descriptor;
  if (descriptor.kind === 'intersection') {
    const objects = descriptor.variants.flatMap((variant) => resolveObjectDescriptor(variant, ctx) ?? []);
    return objects.length > 1 ? requireComposedObject(objects, modelBasesOf(ctx)) : objects[0];
  }
  const short = descriptor.kind === 'generated-model'
    ? codecShortName(descriptor.id)
    : descriptor.kind === 'reference'
      ? codecShortName(descriptor.name)
      : undefined;
  const node = ctx.graph.nodeFor(descriptor)
    ?? (short ? ctx.graph.nodeFor(descriptor, short) : undefined);
  if (node?.descriptor && node.descriptor !== descriptor) {
    if (node.descriptor.kind === 'object') return node.descriptor;
    if (node.descriptor.kind === 'intersection') return resolveObjectDescriptor(node.descriptor, ctx);
  }
  const ids = new Set(
    [
      descriptor.kind === 'generated-model' ? descriptor.id : undefined,
      descriptor.kind === 'reference' ? descriptor.name : undefined,
      short,
      node?.codecId,
      node?.name,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0),
  );
  for (const candidate of ctx.graph.nodes.values()) {
    if (!ids.has(candidate.codecId) && !ids.has(candidate.name) && !ids.has(candidate.id)) continue;
    if (candidate.descriptor.kind === 'object') return candidate.descriptor;
    if (candidate.descriptor.kind === 'intersection') return resolveObjectDescriptor(candidate.descriptor, ctx);
  }
  return undefined;
}

/**
 * Dispatch the union variants at `indices` by tag (and by class for a
 * generated model instance) by the declared tag table. Returns undefined when the union has no table
 * and `unresolved` is 'skip'.
 */
function emitTaggedVariantUnion(
  union: UnionTypeDescriptor,
  { indices, rest, restIsInstance, fallback, fallbackVariant }: TaggedUnion,
  expression: Code,
  ctx: EmitCtx,
  convert: (variant: ModelTypeDescriptor, scope: EmitCtx) => Code,
  direction: DispatchOptions['direction'],
  options: { readonly unresolved?: 'throw' | 'skip'; readonly localsBefore: number },
): Code | undefined {
  const value = expression;
  const variants = indices.map((index) => union.variants[index]);
  const objectFor = (variant: ModelTypeDescriptor) => resolveObjectDescriptor(variant, ctx);
  if (variants.length === 0 || (!declaredTable(union, indices) && variants.some((variant) => !objectFor(variant)))) return undefined;
  const dispatch = unionDispatch(union, indices);
  // A decoder in a function that declares its locals reads the tag once and reuses it in the variant's copy: the variants
  // are decoded with that read known, so they use the local where they would read the tag.
  const tagLocal = dispatch && direction === 'decode' && ctx.decodeLocals && readShape(value) === 'name'
    && variants.every((variant) => variantClassName(variant, ctx, 'decode') === undefined)
    ? localCode('tag', ctx.decodeLocals.length)
    : undefined;
  if (tagLocal) ctx.decodeLocals?.push(tagLocal);
  const tag = inputSlot('tag', 'name');
  const scope: EmitCtx = tagLocal && dispatch
    ? { ...ctx, knownReads: [...(ctx.knownReads ?? []), { expression: value, property: dispatch.property, input: tag }] }
    : ctx;
  const conversions = variants.map((variant) => {
    const converted = convert(variant, scope);
    return tagLocal ? bindInput(converted, tag, tagLocal) : converted;
  });
  if (!dispatch) {
    if (direction !== 'encode-json' && conversions.every((converted) => sameCode(converted, value))) return value;
    if (options?.unresolved === 'skip') return undefined;
    throw new ObjectUnionDiscriminatorError(variants);
  }
  const pickDirection = direction === 'decode' ? 'decode' : 'encode';
  const fallbackClass = fallbackVariant && variantClassName(fallbackVariant, ctx, pickDirection);
  return emitDispatch({
    expression: value,
    property: dispatch.property,
    direction,
    modelBases: modelBasesOf(ctx),
    // A branch that assigned a local of the writer's function (see `writerLocals`) cannot stand in a function of its own.
    ...(writerLocals(ctx) === options.localsBefore ? { standalone: true as const } : {}),
    ...(tagLocal === undefined ? {} : { tagLocal }),
    ...(direction === 'encode-json' ? { nullish: code`'null'` } : {}),
    ...(rest === undefined ? {} : { rest, restIsInstance }),
    ...(fallback === undefined ? {} : { fallback }),
    ...(fallbackClass === undefined ? {} : { fallbackClass, fallbackModelId: fallbackVariant ? variantModelId(fallbackVariant, ctx) : undefined }),
    branches: variants.map((variant, position) => ({
      values: dispatch.values[position],
      className: variantClassName(variant, ctx, pickDirection),
      modelId: variantModelId(variant, ctx),
      convert: conversions[position],
      writesTag: (() => {
        const object = objectFor(variant);
        if (!object) return undefined;
        // The all-required Core of a closed object writes a required literal tag as a constant, also for an instance that holds none.
        const node = ctx.graph.nodeFor(variant);
        const constant = direction === 'encode-json' && node !== undefined && ctx.strictCoreIds?.has(node.id) === true && !ctx.lenientRoot
          && object.required.includes(dispatch.property) && object.properties[dispatch.property]?.kind === 'literal'
          && extraKeyValues(object) === undefined && patternSchemas(object).length === 0;
        return constant ? 'always' : object.properties[dispatch.property] !== undefined;
      })(),
    })),
  });
}

/** How many locals the function being written declares so far: the locals a decoder assigns, and the inline field locals of a writer. */
function writerLocals(ctx: EmitCtx): number {
  return (ctx.decodeLocals?.length ?? 0) + (ctx.inlineLocals?.size ?? 0);
}

/**
 * The class expression of a variant whose values are model instances: a
 * reference the codec constructs. Only a class the
 * emitting module binds is used, so a guard never looks up a registry.
 */
function variantClassName(variant: ModelTypeDescriptor, ctx: EmitCtx, direction: VariantPick['direction']): Code | undefined {
  if (variant.kind !== 'reference') return undefined;
  const node = ctx.graph.nodeFor(variant);
  const base = node
    ? (ctx.nestedBase?.(node.codecId, variant.className, variant.classFile) ?? ctx.nestedBase?.(node.name, variant.className, variant.classFile))
    : ctx.nestedBase?.(variant.name, variant.className, variant.classFile);
  if (shouldConstructNested(variant, ctx)) return base ?? ctx.nestedConstruct?.(node?.codecId ?? variant.name, variant.className, variant.classFile);
  // A model of this module that a writer receives as an instance is told by its generated base class; a decoder and a wire write see plain data and have none.
  return direction === 'encode' && !ctx.wireIdentity && !variant.projection ? base : undefined;
}

/**
 * The branch of a recursive union that writes an inline array, tuple or object registers its value while it writes, so a
 * value that holds itself throws at its first repeat. A named node guards itself.
 */
function inlineBranchGuard(ctx: EmitCtx, expression: Code): UnionConversion['guard'] {
  if (!ctx.guardInline) return undefined;
  const value = expression;
  return (variant, converted) => ctx.graph.nodeFor(variant)
    ? converted
    : code`(() => { ${rt.conversion.beginEncode}(${value}); try { return ${converted}; } finally { ${rt.conversion.endEncode}(${value}); } })()`;
}

/** What a walker gives `emitUnion`: how it converts a variant, and the steps that only its direction has. */
interface UnionWalker extends Pick<UnionConversion, 'items' | 'joinSequence' | 'beforeGenerated' | 'afterGenerated'> {
  /** The conversion of one variant, against the union's expression. */
  readonly walk: (variant: ModelTypeDescriptor, scope: EmitCtx) => Code;
  /** The conversion of a variant under tagged dispatch, when it differs from `walk`. */
  readonly walkTagged?: (variant: ModelTypeDescriptor, scope: EmitCtx) => Code;
}

/** The wire stringify of a node of this module, which writes a wire value as it is; none when this module writes none for it. */
function localWireStringify(node: SchemaNode, ctx: EmitCtx): Code | undefined {
  return ctx.wireStringifyIds?.has(node.id) ? identifier(`${stringifyFunctionName(node.id)}Wire`) : undefined;
}

/** The codec functions of the node when another module generated them. */
function importedSerdeOf(node: SchemaNode, ctx: EmitCtx): NestedImportedSerde | undefined {
  return ctx.nestedImportedSerde?.(node.codecId) ?? ctx.nestedImportedSerde?.(node.id);
}

/** Whether the node of a named variant holds an array or tuple (a recursive array alias), in this graph or in the graph of the module that owns its codec. */
function holdsSequence(variant: ModelTypeDescriptor, ctx: EmitCtx): boolean {
  const node = ctx.graph.nodeFor(variant);
  return nodeHoldsSequence(node) || (node !== undefined && importedSerdeOf(node, ctx)?.sequence === true);
}

/** The dispatch direction of each union direction. A decoder reads the wire; the others write a value or JSON text. */
const UNION_DISPATCH = { stringify: 'encode-json', decode: 'decode', encode: 'encode-value' } as const;

/**
 * The one option set of the stringify, decode and encode union conversions: the variant conversion, tagged dispatch, and
 * the generated model beside scalars, built from the direction and the walker. The walker's own items and steps join it.
 */
function emitUnion(
  direction: keyof typeof UNION_DISPATCH,
  descriptor: UnionTypeDescriptor,
  value: Code,
  ctx: EmitCtx,
  { walk, walkTagged, ...steps }: UnionWalker,
): Code {
  const decoding = direction === 'decode';
  const dispatch = UNION_DISPATCH[direction];
  const localsBefore = writerLocals(ctx);
  return emitUnionConversion(descriptor, value, direction, {
    ...(decoding ? {} : { guard: inlineBranchGuard(ctx, value) }),
    convert: (variant) => walk(variant, ctx),
    tagged: (spec) => emitTaggedVariantUnion(
      descriptor,
      spec,
      value,
      ctx,
      walkTagged ?? walk,
      dispatch,
      { ...(decoding ? {} : { unresolved: 'skip' as const }), localsBefore },
    ),
    declaredDefault: (variant) => walk(variant, ctx),
    holdsSequence: (variant) => holdsSequence(variant, ctx),
    generated: {
      text: (generated) => walk(generated, ctx),
      takesEveryObject: decoding,
    },
    ...steps,
  });
}

function emitUnionValue(
  descriptor: UnionTypeDescriptor,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  let itemsUnchanged = true;
  const plain = code`${rt.serde.stringifyJsonScalar}(${value} as never)`;
  return emitUnion('stringify', descriptor, value, ctx, {
    walk: (variant) => emitValue(variant, value, ctx),
    walkTagged: (variant) => {
      if (!ctx.wireIdentity && valueConversion(variant).kind !== 'serde') {
        const node = ctx.graph.nodeFor(variant);
        if (node && isObjectish(variant)) {
          return nestedStringifyCall(node.id, value, ctx);
        }
      }
      return emitValue(variant, value, ctx);
    },
    items: {
      output: 'json',
      item: (item, itemValue) => {
        const converted = emitValue(item, itemValue, ctx);
        if (!sameCode(converted, JSON_SCALAR)) itemsUnchanged = false;
        return { code: converted, throws: false };
      },
    },
    joinSequence: (items, scalar) => itemsUnchanged && sameCode(scalar, plain)
      ? plain
      : code`(Array.isArray(${value}) ? ${items} : (${scalar}))`,
    beforeGenerated: (present) => {
      const objects = present.filter((variant): variant is ObjectTypeDescriptor => variant.kind === 'object');
      // Several structured objects need a declared tag table to be told apart; without one they are rejected.
      if (objects.length > 1 && !present.some((variant) => valueConversion(variant).kind === 'generated-model')) {
        const structured = objects.some((object) => {
          const node = ctx.graph.nodeFor(object);
          return Boolean(node) || Object.keys(object.properties).length > 0 || object.additionalProperties === false;
        });
        if (structured) throw new ObjectUnionDiscriminatorError(objects);
      }
      return present.every(isScalarishDescriptor) ? plain : undefined;
    },
  });
}

/** The decoder of an array item: an item that can throw runs under its index, as a module-level function when it is hoisted. */
function decodeItem(ctx: EmitCtx): (item: ModelTypeDescriptor, value: Code) => { readonly code: Code; readonly throws: boolean } {
  return (item, value) => {
    const before = fallibleCount(ctx);
    const decoded = emitDecodeValue(item, value, { ...ctx, decodeLocals: undefined, knownReads: undefined });
    if (!emittedFallible(before, decoded, ctx)) return { code: decoded, throws: false };
    const scope: EmitCtx = { ...ctx, decodeLocals: [], knownReads: undefined };
    const scoped = emitDecodeValue(item, value, scope);
    const { converter, named } = hoistConverter(value, scoped, scope.decodeLocals ?? [], ctx);
    return { code: named ? code`${converter}(${value})` : scoped, throws: true };
  };
}

function emitUnionDecode(
  descriptor: UnionTypeDescriptor,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  return emitUnion('decode', descriptor, value, ctx, {
    walk: (variant, scope) => emitDecodeValue(variant, value, scope),
    items: { output: 'value', paths: true, item: decodeItem(ctx) },
  });
}

function emitUnionEncode(
  descriptor: UnionTypeDescriptor,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  return emitUnion('encode', descriptor, value, ctx, {
    walk: (variant) => emitEncodeValue(variant, value, ctx),
    items: {
      output: 'value',
      item: (item, itemValue) => ({ code: emitEncodeValue(item, itemValue, ctx), throws: false }),
    },
    afterGenerated: (present) => {
      const objects = present.filter((variant): variant is ObjectTypeDescriptor => variant.kind === 'object');
      if (objects.length === present.length && objects.some((object) => descriptorNeedsConversion(object))) {
        throw new ObjectUnionDiscriminatorError(objects);
      }
      return undefined;
    },
  });
}

function emitDecodeValue(descriptor: ModelTypeDescriptor, expression: Code, ctx: EmitCtx): Code {
  const value = expression;
  const conversion = valueConversion(descriptor);
  if (conversion.kind === 'serde') {
    const { serde } = conversion;
    const deserialized = ctx.serde ? fallibleConversion(ctx, ctx.serde.deserialize(serde, value)) : value;
    const wire = serdeWireDescriptor(serde);
    if (wire && (wire.kind === 'object' || wire.kind === 'reference' || wire.kind === 'generated-model')) {
      return code`(${objectValueExpression(value)} ? ${deserialized} : ${value})`;
    }
    return deserialized;
  }
  if (descriptor.kind === 'union') {
    return withUnionInput(value, (union) => emitUnionDecode(descriptor, union, ctx));
  }
  // An intersection of objects decodes as the one merged object, so each member's fields convert.
  const decodedMerge = descriptor.kind === 'intersection' ? requireComposedObject(descriptor.variants, modelBasesOf(ctx)) : undefined;
  if (decodedMerge) return emitDecodeValue(decodedMerge, value, ctx);
  if (descriptor.kind === 'object' && typeof descriptor.additionalProperties === 'object') {
    const listed = Object.keys(descriptor.properties);
    // A node's fill converts each listed name by its own schema and every other name by the additional schema.
    if (listed.length > 0 || !descriptorNeedsConversion(descriptor)) {
      const named = ctx.graph.nodeFor(descriptor);
      if (named) return emitInternedObjectDecode(named, descriptor, value, ctx);
    }
    const before = fallibleCount(ctx);
    const decoded = emitDecodeValue(descriptor.additionalProperties, identifier('value'), { ...ctx, decodeLocals: undefined, knownReads: undefined });
    const entry = emittedFallible(before, decoded, ctx)
      ? emitFieldConversion(identifier('key'), identifier('value'), descriptor.additionalProperties, identifier('value'), ctx)
      : decoded;
    const entries = code`Object.entries((${value} ?? {}) as Record<string, unknown>)`;
    if (listed.length === 0) return code`Object.fromEntries(${entries}.map(([key, value]) => [key, ${entry}]))`;
    const extras = code`Object.fromEntries(${entries}.filter(([key]) => ${keyIsNotListed(identifier('key'), listed)}).map(([key, value]) => [key, ${entry}]))`;
    return asObjectLiteral(code`{ ...${extras}, ...${emitDecodedRecord(descriptor, value, ctx)} }`);
  }
  const named = ctx.graph.nodeFor(descriptor);
  if (named && isObjectish(descriptor)) {
    return emitInternedObjectDecode(named, descriptor, value, ctx);
  }
  if (descriptor.kind === 'array') {
    return emitArrayConversion(descriptor.item, value, { output: 'value', paths: true, item: decodeItem(ctx) });
  }
  if (descriptor.kind === 'tuple') {
    return emitTupleConversion(descriptor, value, {
      output: 'value',
      paths: true,
      item: (item, itemValue) => {
        const before = fallibleCount(ctx);
        const decoded = emitDecodeValue(item, itemValue, { ...ctx, knownReads: undefined });
        return { code: decoded, throws: emittedFallible(before, decoded, ctx) };
      },
    });
  }
  if (descriptor.kind === 'object') {
    const node = ctx.graph.nodeFor(descriptor);
    if (node) return emitInternedObjectDecode(node, descriptor, value, ctx);
    return emitDecodedRecord(descriptor, value, ctx);
  }
  return value;
}

/** A field of a record literal: its name and value, or a spread that stands for several fields and is written as it is. */
interface RecordField {
  readonly name: string;
  readonly code: Code;
  readonly spread: boolean;
}

function emitComputedRecord(fields: readonly RecordField[]): Code {
  if (fields.length === 0) return asObjectLiteral(code`{}`);
  return asObjectLiteral(code`{ ${join(fields.map((field) => field.spread ? field.code : code`[${literal(field.name)}]: ${field.code}`), code`, `)} }`);
}

function emitDecodedRecord(
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  const fields = Object.entries(descriptor.properties);
  if (fields.length === 0) return value;
  const required = new Set(descriptor.required);
  return emitComputedRecord(fields.map(([name, property]) => {
    const { read, shape } = required.has(name) ? decodeRead(ctx, value, name) : (name in Object.prototype ? accessOptionalRead(value, name) : decodeRead(ctx, value, name));
    const input = inputSlot(name, shape);
    const before = fallibleCount(ctx);
    const decoded = emitDecodeValue(property, inputOf(input), { ...ctx, decodeLocals: undefined });
    // A source property is read once: a conversion that can throw runs under its field's path with the
    // property as its argument, and another conversion binds it to a parameter when it uses it again.
    const converted = emittedFallible(before, decoded, ctx)
      ? emitFieldConversion(literal(name), NESTED_SOURCE, property, read, ctx)
      : inputCount(decoded, input) > 1
        ? code`((${NESTED_SOURCE}) => ${emitDecodeValue(property, NESTED_SOURCE, { ...ctx, knownReads: undefined })})(${read})`
        : bindInput(decoded, input, read);
    // An optional property that converts is read only when the input has it.
    if (!required.has(name) && !sameCode(decoded, inputOf(input))) {
      return { name, code: code`...(${read} !== undefined ? { [${literal(name)}]: ${converted} } : {})`, spread: true };
    }
    return { name, code: converted, spread: false };
  }));
}

/** Parameter of an inline decoder that reads a nested property once; inner decoders shadow it. */
const NESTED_SOURCE = localCode('source');
/** The value of an undeclared key in a loop over the keys of an object. */
const EXTRA_VALUE = localCode('extra');

function emitFillPropertyWrite(name: string, decoded: Code, indent: number): Code {
  if (name === '__proto__') {
    return code`${indentation(indent)}${rt.conversion.defineModelProperty}(out, ${literal(name)}, ${decoded});`;
  }
  return code`${indentation(indent)}out[${literal(name)}] = ${decoded};`;
}

/** A row of a function body, moved right by `spaces`. */
function indented(row: Code, spaces: number): Code {
  return code`${indentation(spaces)}${row}`;
}

/** Result of emitting how one source property reaches the fill output. */
interface FillValue {
  /** Statements that run before the write; they read the source property once into a local. */
  readonly statements: readonly Code[];
  readonly value: Code;
  /** The conversion changes the value. */
  readonly converted: boolean;
  /** The value is carried by reference, so it was checked for cycles. */
  readonly checked: boolean;
  /** The conversion can throw, so the fill that holds it can throw too. */
  readonly fallible: boolean;
}

/**
 * Reads the source property once. A value the result shares with the input is checked for cycles against
 * `wire` first (a recursive node's fill registers its own wire); a conversion that can throw runs under the field's path.
 */
function emitFillValue(
  property: ModelTypeDescriptor,
  read: Code,
  shape: ReadShape,
  field: Code,
  local: Code,
  ctx: EmitCtx,
): FillValue {
  const before = fallibleCount(ctx);
  const keyedBefore = ctx.effects?.keyed ?? 0;
  const readInput = inputSlot('read', shape);
  // A class model alone, or beside null, rejects a non-object with the field in its path, so it runs without a path of its own.
  const scope: EmitCtx = { ...ctx, rejectKey: isNullableClassModel(property, ctx) ? field : undefined };
  const decoded = emitDecodeValue(property, inputOf(readInput), { ...scope, decodeLocals: undefined });
  const fallible = emittedFallible(before, decoded, ctx);
  // The fill can throw, so a caller runs it under its own field's path.
  const rejects = fallible || (ctx.effects?.keyed ?? 0) !== keyedBefore;
  const checked = sharesInput(property, ctx);
  const converted = !sameCode(decoded, inputOf(readInput));
  if (!checked && !fallible && inputCount(decoded, readInput) <= 1) {
    return { statements: [], value: bindInput(decoded, readInput, read), converted, checked, fallible: rejects };
  }
  const input = checked ? code`${rt.conversion.assertPropertyAcyclic}(wire, ${field}, ${read})` : read;
  if (fallible) {
    return { statements: [], value: emitFieldConversion(field, local, property, input, ctx), converted, checked, fallible: rejects };
  }
  return { statements: [code`const ${local} = ${input};`], value: emitDecodeValue(property, local, scope), converted, checked, fallible: rejects };
}

/** Whether `property` is a class model, or a class model beside null or undefined. */
function isNullableClassModel(property: ModelTypeDescriptor, ctx: EmitCtx): boolean {
  if (property.kind !== 'union') return ctx.graph.nodeFor(property)?.emitClass === true;
  const present = property.variants.filter((variant) => variant.kind !== 'null' && variant.kind !== 'undefined');
  return present.length === 1 && isNullableClassModel(present[0], ctx);
}

/**
 * The name of the module constant that holds the regular expression of `pattern`, as the validator reads it, with the `u`
 * flag. The module declares one for each pattern text (`withModuleConstants`), so the expression is built once, not for
 * each key of each call. A function name is a verb followed by a node id (`fill<Id>`, `parse<Id>`), so a node id cannot
 * make the name `__golemPattern<N>`, and one pattern text has one name in the whole module.
 */
function patternConstant(ctx: EmitCtx, pattern: string): Code {
  const constants = ctx.patternConstants;
  if (!constants) throw new Error('Internal error: the emitter has no module table for the patternProperties expressions.');
  let name = constants.get(pattern);
  if (!name) {
    name = identifier(`__golemPattern${constants.size}`);
    constants.set(pattern, name);
  }
  return name;
}

function emitFillFunction(
  node: SchemaNode,
  ctx: EmitCtx,
  descriptor: ModelTypeDescriptor = node.descriptor,
): { readonly source: Code; readonly copyIdentity: boolean; readonly needsFill: boolean; readonly fallible: boolean } {
  const fn = identifier(fillFunctionName(node.id));
  const exported = ctx.exportedFillFunctionIds?.has(node.id) ? code`export ` : code``;
  if (descriptor.kind !== 'object') {
    return {
      source: functionCode(code`${exported}function ${fn}(out: Record<string, unknown>, _wire: Record<string, unknown>): Record<string, unknown> {`, [code`  return out;`]),
      copyIdentity: false,
      needsFill: false,
      fallible: false,
    };
  }
  const properties = Object.entries(descriptor.properties);
  const additionalSchema = additionalSchemaOf(descriptor);
  // An open object keeps its undeclared properties, as values of unknown type.
  const carriesExtras = additionalSchema === undefined && descriptor.additionalProperties !== false;
  const patterns = patternSchemas(descriptor);
  if (properties.length === 0 && !additionalSchema && patterns.length === 0) {
    // Every property is carried over as it is and checked; an own `__proto__` stays a data property.
    return {
      source: functionCode(code`${exported}function ${fn}(out: Record<string, unknown>, wire: Record<string, unknown>): Record<string, unknown> {`, [
        code`  for (const key of Object.keys(wire)) {`,
        code`    const extra = wire[key];`,
        code`    if (extra === undefined) continue;`,
        code`    const value = ${rt.conversion.assertPropertyAcyclic}(wire, key, extra);`,
        code`    if (out !== wire) ${rt.conversion.defineModelProperty}(out, key, value);`,
        code`  }`,
        code`  return out;`,
      ]),
      copyIdentity: false,
      needsFill: true,
      fallible: true,
    };
  }
  const required = new Set(descriptor.required);
  const wireRoot = inputSlot('wire', 'name', true);
  // A recursive node registers the wire it decodes, so a cycle in the input stops at the repeated object.
  const recursive = reachesNode(descriptor, node.id, ctx);
  const identityWrites: Code[] = [];
  const propertyWrites: Code[] = [];
  let copyIdentity = false;
  let needsFill = false;
  // A recursive fill throws on a cycle; a carried value is checked for cycles.
  let fallible = recursive;
  // Fields whose write depends on presence; one Object.keys pass reads them all at the top of the function.
  const captured: [key: string, local: Code][] = [];
  properties.forEach(([name, property], index) => {
    const field = literal(name);
    // The JSON view: a wire field is present when it is own, enumerable and not undefined. Where a write depends on
    // presence, the field is read into a local by the one Object.keys pass; a carried required field reads the wire.
    const optional = !required.has(name);
    const presentName = localCode('present', index);
    const fill = emitFillValue(property, presentName, 'name', field, localCode('wire', index), ctx);
    const proto = name === '__proto__';
    if (fill.converted || fill.checked || proto) needsFill = true;
    if (fill.fallible || fill.checked) fallible = true;
    if (!fill.converted && !fill.checked && !proto) {
      copyIdentity = true;
      captured.push([name, presentName]);
      identityWrites.push(
        code`    if (${presentName} !== undefined) {`,
        emitFillPropertyWrite(name, fill.value, 6),
        code`    }`,
      );
      return;
    }
    if (!fill.converted && !proto) {
      // Carried by reference: checked on every call, written only when the caller wants identity fields copied.
      copyIdentity = true;
      const write = (value: Code): Code[] => [code`  if (copyIdentity) {`, emitFillPropertyWrite(name, value, 4), code`  }`];
      if (optional) captured.push([name, presentName]);
      if (!optional) {
        // A required field that is carried reads the wire itself, so it is written against that read.
        const direct = accessOptionalRead(inputOf(wireRoot), name);
        const carried = emitFillValue(property, direct.read, direct.shape, field, localCode('wire', index), ctx);
        const onWire = (piece: Code): Code => bindInput(piece, wireRoot, code`wire`);
        propertyWrites.push(...carried.statements.map((row) => indented(onWire(row), 2)), ...write(onWire(carried.value)));
      } else {
        propertyWrites.push(
          code`  if (${presentName} !== undefined) {`,
          ...fill.statements.map((row) => indented(row, 4)),
          ...write(fill.value).map((row) => indented(row, 2)),
          code`  }`,
        );
      }
      return;
    }
    captured.push([name, presentName]);
    propertyWrites.push(
      code`  if (${presentName} !== undefined) {`,
      ...fill.statements.map((row) => indented(row, 4)),
      emitFillPropertyWrite(name, fill.value, 4),
      code`  }`,
    );
  });
  const declaration = copyIdentity
    ? code`${exported}function ${fn}(out: Record<string, unknown>, wire: Record<string, unknown>, copyIdentity = true): Record<string, unknown> {`
    : code`${exported}function ${fn}(out: Record<string, unknown>, wire: Record<string, unknown>): Record<string, unknown> {`;
  const rows: Code[] = [
    ...(captured.length > 0 ? [code`  ${presentKeysCode(identifier('wire'), captured, { declare: (local) => code`${local}: unknown` })}`] : []),
    ...(identityWrites.length > 0
      ? [code`  if (copyIdentity) {`, ...identityWrites, code`  }`]
      : []),
    ...propertyWrites,
  ];
  if (additionalSchema || carriesExtras || patterns.length > 0) {
    rows.push(
      code`  for (const key of Object.keys(wire)) {`,
      ...(properties.length > 0 ? [code`    if (${keyIsListed(identifier('key'), properties.map(([name]) => name))}) continue;`] : []),
      // An undeclared key whose value is undefined is absent, as the validator and encode treat it.
      code`    const ${EXTRA_VALUE} = wire[key];`,
      code`    if (${EXTRA_VALUE} === undefined) continue;`,
    );
    const emitExtra = (schema: ModelTypeDescriptor | undefined, indent: number): Code[] => {
      // A pattern without a field schema carries the value by reference.
      const value: FillValue = schema === undefined
        ? { statements: [], value: code`${rt.conversion.assertPropertyAcyclic}(wire, key, ${EXTRA_VALUE})`, converted: false, checked: true, fallible: true }
        : emitFillValue(schema, EXTRA_VALUE, 'name', identifier('key'), localCode('value'), ctx);
      if (value.converted || value.checked) needsFill = true;
      if (value.fallible || value.checked) fallible = true;
      return [
        ...value.statements.map((row) => indented(row, indent)),
        indented(code`${rt.conversion.defineModelProperty}(out, key, ${value.value});`, indent),
      ];
    };
    for (const { pattern, schema } of patterns) {
      rows.push(
        code`    if (${patternConstant(ctx, pattern)}.test(key)) {`,
        ...emitExtra(schema, 6),
        code`      continue;`,
        code`    }`,
      );
    }
    if (additionalSchema && typeof additionalSchema === 'object' && additionalSchema !== null && 'kind' in additionalSchema) {
      rows.push(...emitExtra(additionalSchema as ModelTypeDescriptor, 4));
    }
    if (carriesExtras) rows.push(...emitExtra(undefined, 4));
    rows.push(code`  }`);
  }
  rows.push(code`  return out;`);
  const body = recursive
    ? [code`  ${rt.conversion.beginDecode}(wire);`, code`  try {`, ...rows.map((row) => indented(row, 2)), code`  } finally {`, code`    ${rt.conversion.endDecode}(wire);`, code`  }`]
    : rows;
  return { source: functionCode(declaration, body), copyIdentity, needsFill, fallible };
}

function emitEncodeValue(descriptor: ModelTypeDescriptor, expression: Code, ctx: EmitCtx): Code {
  const value = expression;
  const conversion = valueConversion(descriptor);
  if (conversion.kind === 'serde') {
    return ctx.serde ? ctx.serde.serialize(conversion.serde, value) : value;
  }
  if (conversion.kind === 'generated-model') {
    const named = ctx.graph.nodeFor(conversion.descriptor);
    if (named) {
      return nestedToWireCall(named.id, value, ctx);
    }
    throw new Error(`Internal error: the schema graph has no node for the generated model ${JSON.stringify(conversion.descriptor.id)}.`);
  }
  const named = ctx.graph.nodeFor(descriptor);
  if (named && isObjectish(descriptor)) {
    return nestedToWireCall(named.id, value, ctx);
  }
  if (descriptor.kind === 'array') {
    return emitArrayConversion(descriptor.item, value, {
      output: 'value',
      item: (item, itemValue) => ({ code: emitEncodeValue(item, itemValue, ctx), throws: false }),
    });
  }
  if (descriptor.kind === 'tuple') {
    return emitTupleConversion(descriptor, value, {
      output: 'value',
      item: (item, itemValue) => ({ code: emitEncodeValue(item, itemValue, ctx), throws: false }),
    });
  }
  const encodedMerge = descriptor.kind === 'intersection' ? requireComposedObject(descriptor.variants, modelBasesOf(ctx)) : undefined;
  if (encodedMerge) return emitEncodeValue(encodedMerge, value, ctx);
  if (descriptor.kind === 'union') {
    return withUnionInput(value, (union) => emitUnionEncode(descriptor, union, ctx));
  }
  if (descriptor.kind === 'object') {
    const node = ctx.graph.nodeFor(descriptor);
    if (node) return nestedToWireCall(node.id, value, ctx);
    return emitEncodedRecord(descriptor, value, ctx);
  }
  // An intersection with a member that is no object is written as it is, without the program state of a model instance.
  if (descriptor.kind === 'intersection') return code`${rt.serde.withoutInstanceState}(${value})`;
  // A value of unknown type can hold a model instance at any depth.
  if (descriptor.kind === 'unknown' || descriptor.kind === 'any') return code`${rt.serde.withoutInstanceState}(${value})`;
  return value;
}

/** Whether a value of `descriptor` can be `undefined`, so a required key of that type can hold an own undefined value. */
function admitsUndefined(descriptor: ModelTypeDescriptor): boolean {
  return descriptor.kind === 'undefined' || (descriptor.kind === 'union' && descriptor.variants.some(admitsUndefined));
}

function emitEncodedPropertyWrite(out: Code, name: string, encoded: Code): Code {
  return code`${rt.conversion.defineModelProperty}(${out}, ${literal(name)}, ${encoded});`;
}

/**
 * Build an encoded wire record at statement level: one object literal for the leading contiguous prefix of
 * always-present required fields, followed by statement-level writes in exact declaration order for all remaining
 * fields (optional, undefinable, and subsequent required fields) and a key loop for additional properties.
 */
function emitEncodedRecordStatements(
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  expression: Code,
  out: Code,
  ctx: EmitCtx,
  indent: number,
): Code[] {
  const fields = Object.entries(descriptor.properties);
  const required = new Set(descriptor.required);
  const bare = isRecordExpression(expression);
  const leadingRequiredEntries: Code[] = [];
  const tailLines: Code[] = [];
  let inTail = false;
  for (const [index, [name, property]] of fields.entries()) {
    const { read, shape } = !required.has(name) || admitsUndefined(property) ? accessOptionalRead(expression, name, bare) : accessRead(expression, name, bare);
    const input = inputSlot(name, shape);
    const encoded = emitEncodeValue(property, inputOf(input), ctx);
    // A field whose value is undefined is omitted, as stringify and JSON.stringify do; a required field is omitted only when its type admits undefined.
    if (!required.has(name) || admitsUndefined(property)) {
      inTail = true;
      const local = allocateInlineLocal(ctx, 'field');
      if (local) {
        tailLines.push(code`${indentation(indent)}if ((${local} = ${read}) !== undefined) ${emitEncodedPropertyWrite(out, name, bindInput(encoded, input, local))}`);
      } else {
        const fallbackLocal = localCode('field', index);
        tailLines.push(
          code`${indentation(indent)}const ${fallbackLocal} = ${read};`,
          code`${indentation(indent)}if (${fallbackLocal} !== undefined) ${emitEncodedPropertyWrite(out, name, bindInput(encoded, input, fallbackLocal))}`,
        );
      }
      continue;
    }
    if (!inTail) {
      if (inputCount(encoded, input) <= 1) {
        leadingRequiredEntries.push(code`[${literal(name)}]: ${bindInput(encoded, input, read)}`);
      } else {
        const allocated = allocateInlineLocal(ctx, 'field');
        if (!allocated) {
          const fallbackLocal = localCode('field', index);
          leadingRequiredEntries.push(code`[${literal(name)}]: ((${fallbackLocal}) => ${bindInput(encoded, input, fallbackLocal)})(${read})`);
        } else {
          leadingRequiredEntries.push(code`[${literal(name)}]: (${allocated} = ${read}, ${bindInput(encoded, input, allocated)})`);
        }
      }
      continue;
    }
    if (inputCount(encoded, input) <= 1) {
      tailLines.push(code`${indentation(indent)}${emitEncodedPropertyWrite(out, name, bindInput(encoded, input, read))}`);
    } else {
      const allocated = allocateInlineLocal(ctx, 'field');
      if (allocated) {
        tailLines.push(
          code`${indentation(indent)}${allocated} = ${read};`,
          code`${indentation(indent)}${emitEncodedPropertyWrite(out, name, bindInput(encoded, input, allocated))}`,
        );
      } else {
        const fallbackLocal = localCode('field', index);
        tailLines.push(
          code`${indentation(indent)}const ${fallbackLocal} = ${read};`,
          code`${indentation(indent)}${emitEncodedPropertyWrite(out, name, bindInput(encoded, input, fallbackLocal))}`,
        );
      }
    }
  }
  const init = leadingRequiredEntries.length === 0 ? code`{}` : code`{ ${join(leadingRequiredEntries, code`, `)} }`;
  const lines: Code[] = [
    code`${indentation(indent)}const ${out}: Record<string, unknown> = ${init};`,
    ...tailLines,
  ];
  // A schema for the other names: they are kept and encoded by it. Without one, a declared `additionalProperties: true`
  // keeps them as they are. Any other object writes its listed names only.
  const additional = extraKeyValues(descriptor);
  const patterns = patternSchemas(descriptor);
  if (additional || patterns.length > 0) {
    const extra = inputSlot('extra', 'name');
    const sourceRecord = bare ? expression : asRecordCode(expression);
    const extraKey = localCode('key');
    lines.push(
      code`${indentation(indent)}for (const ${extraKey} of Object.keys(${sourceRecord})) {`,
      ...(fields.length === 0 ? [] : [code`${indentation(indent + 2)}if (${keyIsListed(extraKey, fields.map(([name]) => name))}) continue;`]),
      ...(additional ? [
        code`${indentation(indent + 2)}const ${EXTRA_VALUE} = ${sourceRecord}[${extraKey}];`,
        code`${indentation(indent + 2)}if (${EXTRA_VALUE} === undefined) continue;`,
      ] : []),
    );
    for (const { pattern, schema } of patterns) {
      const encoded = schema
        ? bindInput(emitEncodeValue(schema, inputOf(extra), ctx), extra, EXTRA_VALUE)
        : code`${rt.serde.withoutInstanceState}(${EXTRA_VALUE})`;
      lines.push(
        code`${indentation(indent + 2)}if (${patternConstant(ctx, pattern)}.test(${extraKey})) {`,
        ...(additional ? [] : [
          code`${indentation(indent + 4)}const ${EXTRA_VALUE} = ${sourceRecord}[${extraKey}];`,
          code`${indentation(indent + 4)}if (${EXTRA_VALUE} === undefined) continue;`,
        ]),
        code`${indentation(indent + 4)}${rt.conversion.defineModelProperty}(${out}, ${extraKey}, ${encoded});`,
        code`${indentation(indent + 4)}continue;`,
        code`${indentation(indent + 2)}}`,
      );
    }
    if (additional) {
      lines.push(
        code`${indentation(indent + 2)}${rt.conversion.defineModelProperty}(${out}, ${extraKey}, ${bindInput(emitEncodeValue(additional, inputOf(extra), ctx), extra, EXTRA_VALUE)});`,
      );
    }
    lines.push(code`${indentation(indent)}}`);
  }
  return lines;
}

function emitEncodedRecord(
  descriptor: Extract<ModelTypeDescriptor, { kind: 'object' }>,
  expression: Code,
  ctx: EmitCtx,
): Code {
  const value = expression;
  const fields = Object.entries(descriptor.properties);
  const required = new Set(descriptor.required);
  const additional = extraKeyValues(descriptor);
  const patterns = patternSchemas(descriptor);
  const hasOptional = fields.some(([name, property]) => !required.has(name) || admitsUndefined(property));
  if (hasOptional || additional !== undefined || patterns.length > 0) {
    const out = localCode('wire');
    const innerCtx: EmitCtx = { ...ctx, inlineLocals: undefined };
    if (isRecordExpression(value) && readShape(value) === 'name') {
      const statements = emitEncodedRecordStatements(descriptor, value, out, innerCtx, 0);
      return code`(() => { ${join(statements, code` `)} return ${out}; })()`;
    }
    const recSlot = inputSlot('record', 'name', true);
    const rec = localCode('record');
    const statements = emitEncodedRecordStatements(descriptor, inputOf(recSlot), out, innerCtx, 0)
      .map((line) => bindInput(line, recSlot, rec));
    return code`((${rec}: Record<string, unknown>) => { ${join(statements, code` `)} return ${out}; })(${asRecordCode(value)})`;
  }
  // The record reads its own input: the expression is read once per field, and bound to a local when that is more than once.
  const bare = isRecordExpression(value);
  const self = inputSlot('record', readShape(value));
  const entries = fields.map(([name, property], index): Code => {
    const { read, shape } = accessRead(inputOf(self), name, bare);
    const input = inputSlot(name, shape);
    const encoded = emitEncodeValue(property, inputOf(input), ctx);
    if (inputCount(encoded, input) <= 1) return code`[${literal(name)}]: ${bindInput(encoded, input, read)}`;
    const allocated = allocateInlineLocal(ctx, 'field');
    if (!allocated) {
      const fallbackLocal = localCode('field', index);
      return code`[${literal(name)}]: ((${fallbackLocal}) => ${bindInput(encoded, input, fallbackLocal)})(${read})`;
    }
    return code`[${literal(name)}]: (${allocated} = ${read}, ${bindInput(encoded, input, allocated)})`;
  });
  const record = entries.length === 0 ? code`{}` : code`{ ${join(entries, code`, `)} }`;
  // Inline nested records can receive a getter expression from their parent.
  // Bind that object only when its expression would otherwise be evaluated
  // more than once; ordinary top-level `value`/`record` paths stay direct.
  if (readShape(value) === 'name' || inputCount(record, self) <= 1) return asObjectLiteral(bindInput(record, self, value));
  const allocated = allocateInlineLocal(ctx, 'record');
  if (!allocated) {
    const fallbackLocal = localCode('record');
    return code`((${fallbackLocal}) => (${bindInput(record, self, fallbackLocal)}))(${value})`;
  }
  return code`(${allocated} = ${value}, ${bindInput(record, self, allocated)})`;
}

function allocateInlineLocal(
  ctx: EmitCtx,
  kind: 'field' | 'record',
): Code | undefined {
  const inlineLocals = ctx.inlineLocals;
  if (!inlineLocals) return undefined;
  const local = localCode(kind, inlineLocals.size);
  inlineLocals.add(local);
  return local;
}

function modelOnlyAssertName(node: SchemaNode): string {
  return `__golemAssertModelOnly_${node.id}`;
}

function wireOnlyAssertName(node: SchemaNode): string {
  return `__golemAssertWireOnly_${node.id}`;
}

/**
 * The level a node's calls run at when the call names none, and the highest level a call may ask for. A node is off when
 * its project or the node is; any other node takes the level of its project, or `'sanity'` when it chose that and the
 * project validates at full.
 */
interface NodeLevels {
  readonly defaultLevel: ValidationLevel;
  readonly cap: ValidationLevel;
}

function nodeLevels(node: SchemaNode, project: ValidationLevel): NodeLevels {
  if (project === false || node.validation === false) return { defaultLevel: false, cap: false };
  return { defaultLevel: node.validation === 'sanity' ? 'sanity' : project, cap: project };
}

/** Whether the module of a project at level `project` writes the wire stringify of `node`: it holds the node, its calls validate and its wire and model schemas differ. */
export function writesWireStringify(node: SchemaNode, project: ValidationLevel): boolean {
  return !isExternalCodecNode(node) && validatesByDefault(nodeLevels(node, project)) && !node.sameSchema;
}

/** How the modules that import `node` write its wire value, or undefined when its wire and model forms are one and the model stringify writes it. */
export function siblingWireWrite(node: SchemaNode, project: ValidationLevel): SiblingWireWrite | undefined {
  if (node.sameSchema) return undefined;
  return writesWireStringify(node, project) ? 'exported' : 'json';
}

/**
 * Whether the wire form of a node differs from its plain form: the node converts something (`descriptorNeedsConversion`), or its wire and
 * model schemas differ (`sameSchema`, which holds for a node only when every node it reaches is the same too).
 */
export function wireDiffers(node: SchemaNode): boolean {
  return descriptorNeedsConversion(node.descriptor) || !node.sameSchema;
}

/**
 * The schema of the values under the other keys of an object, when its JSON writers keep those keys: a schema for them, or a declared
 * `additionalProperties: true` (any value). Another object writes its listed names only, and has none.
 */
export function extraKeyValues(descriptor: ObjectTypeDescriptor): ModelTypeDescriptor | undefined {
  if (typeof descriptor.additionalProperties === 'object') return descriptor.additionalProperties;
  return descriptor.additionalPropertiesDeclared ? { kind: 'unknown' } : undefined;
}

/** The level arguments of `serdeValidates`: the default, and the cap when it is another level. */
function levelArguments({ defaultLevel, cap }: NodeLevels): Code {
  return cap === defaultLevel ? code`, ${literal(defaultLevel)}` : code`, ${literal(defaultLevel)}, ${literal(cap)}`;
}

/**
 * The level arguments of a guard, which resolves the level of its call itself. A full node leaves out what the runtime
 * defaults to. In a sanity project the validators take no flag, so a guard resolves the level only to refuse a request for
 * full, and only an entry of the public API (`publicEntry`) can meet one: the other entries refused it before they got here.
 */
function guardLevelArguments(levels: NodeLevels, publicEntry: boolean): Code {
  if (levels.cap === true) return levels.defaultLevel === true ? code`` : levelArguments(levels);
  return publicEntry ? levelArguments(levels) : code``;
}

/** Whether a node's calls validate by default: its project and the node are not off. */
function validatesByDefault(levels: NodeLevels): boolean {
  return levels.defaultLevel !== false;
}

function emitSerdeValidates(levels: NodeLevels): Code {
  return !validatesByDefault(levels)
    ? code`  ${rt.serde.serdeValidates}(options, false);`
    : code`  const validates = ${rt.serde.serdeValidates}(options${levelArguments(levels)});`;
}

function validatorReference(ctx: EmitCtx, id: string): Code {
  if (ctx.validatorName === undefined) throw new Error(`The codec of ${JSON.stringify(id)} validates, and the module names no validators to import.`);
  return ctx.validatorName(id);
}

/**
 * The validator a site runs for `value`. A root with a structure check and a predicates-only pass runs the pass when
 * the structure is valid and no validation context decides, so each predicate runs once and never before the full
 * validator on a failing structure; any other value, and any other root, runs the full validator.
 */
function validatorFor(ctx: EmitCtx, reference: string, value: Code): Code {
  const full = validatorReference(ctx, reference);
  const pass = ctx.passCheckNames?.(reference);
  return pass === undefined ? full : code`options?.validationContext === undefined && ${pass.structure}(${value}) ? ${pass.predicates} : ${full}`;
}

/**
 * True when the fast check `fast` answers for `value`: no validation context decides instead. The test is
 * written in each model's function, not in a shared runtime helper, so each call of a fast check sees one check only
 * and V8 can inline it. A public entry of a sanity project answers from the fast check unless the call asks for full: that
 * call must throw whatever the value, and the guard behind the fast check refuses it.
 */
function fastPasses(fast: Code, value: Code, levels: NodeLevels, publicEntry: boolean): Code {
  const noDecision = publicEntry && levels.cap === 'sanity' ? code`${rt.serde.fastable}(options)` : code`options?.validationContext === undefined`;
  return code`${noDecision} && ${fast}(${value})`;
}

/** Whether `value` passes the validator of `reference`, from the fast check first when the root has one. */
function validModelValueCall(ctx: EmitCtx, reference: string, levels: NodeLevels): Code {
  const fast = ctx.fastCheckName?.(reference);
  const slow = code`${rt.serde.isValidModelValue}(value, options, ${validatorFor(ctx, reference, code`value`)}, ${literal(reference)}${guardLevelArguments(levels, true)})`;
  return fast === undefined ? slow : code`(${fastPasses(fast, code`value`, levels, true)}) || ${slow}`;
}

function emitModelGuard(
  node: SchemaNode,
  value: Code,
  plane: ValidationPlane,
  ctx: EmitCtx,
  levels: NodeLevels,
  publicEntry: boolean,
  contextReference?: string,
): Code {
  const wire = plane === 'wire' && !node.sameSchema;
  const representation = plane === 'wire' || plane === 'wire-only' ? 'Wire' : 'Model';
  const reference = plane === 'model-only' || plane === 'wire-only'
    ? `${node.codecId}#${plane}`
    : wire ? `${node.codecId}#wire` : node.codecId;
  // A valid value passes the fast check first, unless a validation context decides. `contextReference` is the key a validation
  // context is asked, when it differs from the key of the generated validator.
  const fast = ctx.fastCheckName?.(reference);
  const slow = code`${rt.serde.assertModelValue}(${value}, options, ${validatorFor(ctx, reference, value)}, ${literal(contextReference ?? reference)}, ${rt.serde.IssueRepresentation}.${identifier(representation)}, ${rt.serde.IssueSource}.${identifier(ctx.issueSource)}${guardLevelArguments(levels, publicEntry)});`;
  return fast === undefined ? slow : code`if (!(${fastPasses(fast, value, levels, publicEntry)})) ${slow}`;
}

/** The rows of a block, one to a line. */
function rowsToText(rows: readonly Code[]): Code {
  return join(rows, code`\n`);
}

/** The blocks of a file, one after another. A block that writes nothing leaves no blank line. */
function blocksToText(blocks: readonly Code[]): Code {
  return join(blocks.filter((block) => !isEmpty(block)), code`\n`);
}

interface NodeFields {
  /** The fields type the generator names, when it names one. */
  readonly code: Code | undefined;
  readonly orUnknown: Code;
  readonly modelType: Code;
}

/** What the output sections of one node's runtime share: its function names, its emission context and the facts about its model. */
interface NodeRuntime {
  readonly node: SchemaNode;
  readonly ctx: EmitCtx;
  /** The level of the node's calls and the highest level a call may ask for. */
  readonly levels: NodeLevels;
  readonly names: { readonly fromWire: Code; readonly toWire: Code; readonly parse: Code };
  readonly stringifyId: Code;
  readonly validateId: Code;
  readonly assertId: Code;
  /** The private assert of the model plane, which the exported assert and the checks of stringify and toWireFormat run. */
  readonly modelAssertId: Code;
  readonly wireAssertId: Code;
  readonly modelOnlyAssertId: Code;
  readonly wireOnlyAssertId: Code;
  readonly convertId: Code;
  /** The plan that `strip` follows over the wire of the node; undefined when the node holds no closed object. */
  readonly stripPlan: Code | undefined;
  /** `export ` when the node's functions are exported, else nothing. */
  readonly exported: Code;
  /** The type of the node's fields. Built at its first call: the type it names can declare an import, so the call decides the import order. */
  readonly fields: () => NodeFields;
  /** The merged object of an object or an allOf-style intersection of objects, which converts field by field. */
  readonly objectDescriptor: ObjectTypeDescriptor | undefined;
  /** A validator and an encoder walk a cyclic value under a recursive model until the stack ends. */
  readonly reachesCycle: boolean;
  readonly guardInline: boolean;
}

/** The runtime of a node whose codec another module owns: a stringify function and calls to the registered object codec. */
function emitExternalNodeRuntime(node: SchemaNode, moduleCtx: EmitCtx): Code {
  const imported = node.descriptor.kind === 'generated-model'
    ? importedSerdeOf(node, moduleCtx)
    : undefined;
  if (imported) return code``;
  const id = literal(node.codecId);
  return rowsToText([
    emitStringifyFunction(node, moduleCtx.graph, moduleCtx.serde, { modelBases: moduleCtx.modelBases }),
    code`export function ${identifier(fromWireFunctionName(node.id))}(wire: unknown, options?: ${DECODE_OPTIONS}): unknown {`,
    code`  return ${rt.serde.requireObjectCodec}(${id}).fromWireFormat(wire, options);`,
    code`}`,
    code``,
    code`export function ${identifier(toWireFunctionName(node.id))}(value: unknown, options?: ${ENCODE_OPTIONS}): unknown {`,
    code`  return ${rt.serde.requireObjectCodec}(${id}).toWireFormat(value as never, options);`,
    code`}`,
    code``,
    code`export function ${identifier(parseFunctionName(node.id))}(text: string, options?: ${DECODE_OPTIONS}): unknown {`,
    code`  return ${rt.serde.requireObjectCodec}(${id}).parse(text, options);`,
    code`}`,
  ]);
}

function nodeFields(fieldsType: Code | undefined): NodeFields {
  return { code: fieldsType, orUnknown: fieldsType ?? code`unknown`, modelType: fieldsType ?? code`Record<string, unknown>` };
}

function codecIsExported(node: SchemaNode, ctx: EmitCtx): boolean {
  return !((node.anonymous && !ctx.exportAnonymousCodecs) || ctx.privateCodec?.(node));
}

/** The `value` parameter of the exported functions of a node. */
const VALUE_REF = code`value`;

/** The context of an encoding that writes its locals inline: each section that encodes gets its own set of locals. */
function encodedContext({ ctx, guardInline }: NodeRuntime): EmitCtx {
  return { ...ctx, inlineLocals: new Set(), guardInline };
}

function nodeRuntime(node: SchemaNode, moduleCtx: EmitCtx, levels: NodeLevels): NodeRuntime {
  const ctx: EmitCtx = {
    ...moduleCtx,
    effects: { fallible: 0, keyed: 0 },
    hoisted: { prefix: node.id, bodies: [], sources: [] },
    fillThrows: moduleCtx.fillThrows ?? new Map(),
  };
  let fields: NodeFields | undefined;
  // An allOf-style intersection of objects (including referenced models) converts
  // as the merged object, so inherited fields such as dates are decoded too.
  const objectDescriptor = node.descriptor.kind === 'object'
    ? node.descriptor
    : node.descriptor.kind === 'intersection'
      && node.descriptor.variants.every(variant => resolveObjectDescriptor(variant, ctx) !== undefined)
      ? resolveObjectDescriptor(node.descriptor, ctx)
      : undefined;
  return {
    node,
    ctx,
    levels,
    names: {
      fromWire: identifier(fromWireFunctionName(node.id)),
      toWire: identifier(toWireFunctionName(node.id)),
      parse: identifier(parseFunctionName(node.id)),
    },
    stringifyId: identifier(stringifyFunctionName(node.id)),
    validateId: identifier(validateFunctionName(node.id)),
    assertId: identifier(`assert${node.id}`),
    modelAssertId: identifier(`__golemAssertModel_${node.id}`),
    wireAssertId: identifier(`__golemAssertWire_${node.id}`),
    modelOnlyAssertId: identifier(modelOnlyAssertName(node)),
    wireOnlyAssertId: identifier(wireOnlyAssertName(node)),
    convertId: identifier(`convertFromWire${node.id}`),
    stripPlan: ctx.stripPlans?.ofNode(node),
    exported: codecIsExported(node, ctx) ? code`export ` : code``,
    fields: () => (fields ??= nodeFields(ctx.fieldsType?.(node))),
    objectDescriptor,
    reachesCycle: reachesRecursion(node.descriptor, ctx),
    guardInline: node.descriptor.kind === 'union' && reachesNode(node.descriptor, node.id, ctx),
  };
}

/** Whether a node's wire JSON value is already in exact model form with no conversions, class construction, or residual model-only checks. */
function isIdentityWireDecode(node: SchemaNode, ctx: EmitCtx): boolean {
  if (node.modelOnlyJsonSchema !== undefined || isExternalCodecNode(node)) return false;
  const seen = new Set<ModelTypeDescriptor>();
  const walk = (descriptor: ModelTypeDescriptor): boolean => {
    if (seen.has(descriptor)) return true;
    seen.add(descriptor);
    if (descriptor.serde !== undefined) return false;
    switch (descriptor.kind) {
      case 'generated-model':
      case 'bigint':
      case 'class-value':
        return false;
      case 'reference': {
        if (descriptor.construct === true) return false;
        const refNode = ctx.graph.nodeFor(descriptor) ?? ctx.graph.nodeFor(descriptor, codecShortName(descriptor.name));
        if (!refNode || refNode.emitClass || isExternalCodecNode(refNode) || importedSerdeOf(refNode, ctx) !== undefined || refNode.siblingCodec) return false;
        return walk(refNode.descriptor);
      }
      case 'object':
      case 'array':
      case 'tuple':
      case 'union':
      case 'intersection':
        return heldDescriptors(descriptor).every(walk);
      case 'string':
      case 'number':
      case 'boolean':
      case 'null':
      case 'literal':
      case 'undefined':
      case 'any':
      case 'unknown':
      case 'never':
        return true;
      default:
        return assertNever(descriptor);
    }
  };
  return walk(node.descriptor);
}

/** Whether an encoded wire value still needs a post-encode wire-only validation pass (false when only provably wire-valid built-in Date/Temporal serdes are reached). */
function needsWireCheckAfterEncode(node: SchemaNode, ctx: EmitCtx): boolean {
  if (node.wireOnlyJsonSchema === undefined) return false;
  const seen = new Set<ModelTypeDescriptor>();
  const walk = (descriptor: ModelTypeDescriptor): boolean => {
    if (seen.has(descriptor)) return false;
    seen.add(descriptor);
    if (descriptor.serde !== undefined && !isProvablyValidBuiltinSerde(descriptor.serde)) return true;
    if (descriptor.kind === 'reference' || descriptor.kind === 'generated-model') {
      const refNode = ctx.graph.nodeFor(descriptor)
        ?? (descriptor.kind === 'reference' ? ctx.graph.nodeFor(descriptor, codecShortName(descriptor.name)) : undefined);
      if (!refNode || isExternalCodecNode(refNode) || importedSerdeOf(refNode, ctx) !== undefined || refNode.siblingCodec) {
        return refNode === undefined ? true : refNode.wireOnlyJsonSchema !== undefined;
      }
      return walk(refNode.descriptor);
    }
    return heldDescriptors(descriptor).some(walk);
  };
  return walk(node.descriptor);
}

/** The wire-plane validation lines shared by `convertFromWire*` and the zero-copy `parse*` fast path. */
function emitWireAssertLines(runtime: NodeRuntime): Code[] {
  const { node, ctx, levels, wireAssertId, reachesCycle } = runtime;
  // The wire and model schemas are one validator, which a validation context is asked for as the wire plane.
  const wireAssertCall = node.sameSchema
    ? emitModelGuard(node, code`wire`, 'model', ctx, levels, false, `${node.codecId}#wire`)
    : code`${wireAssertId}(wire, options);`;
  // A validator walks a cyclic value under a recursive model until the stack ends. A valid value pays nothing: the
  // cycle walk runs only after the validator failed, and reports the cycle in place of the failure.
  return reachesCycle
    ? [code`    try {`, code`      ${wireAssertCall}`, code`    } catch (error) {`, code`      ${rt.conversion.assertWireAcyclic}(wire);`, code`      throw error;`, code`    }`]
    : [code`    ${wireAssertCall}`];
}

/** The stringify function of a node, with the lenient and wire copies it needs, and the checked wrapper that calls them. */
function emitStringifySection(runtime: NodeRuntime): Code {
  const { node, ctx, levels, stringifyId, modelAssertId, wireOnlyAssertId, exported, objectDescriptor } = runtime;
  const validationEnabled = validatesByDefault(levels);
  const wireCheckNeeded = needsWireCheckAfterEncode(node, ctx);
  // The validated call of a codec that needs no wire-only check streams directly through Core after model validation,
  // keeping the all-required fast path while `{ validate: false }` runs the lenient copy.
  const checkedCore = validationEnabled && (node.sameSchema || !wireCheckNeeded);
  const stringifyName = stringifyFunctionName(node.id);
  const coreId = identifier(`${stringifyName}Core`);
  const lenientId = identifier(`${stringifyName}Lenient`);
  const wireId = identifier(`${stringifyName}Wire`);
  const stringifySrc = emitStringifyFunction(node, ctx.graph, ctx.serde, { ...ctx, withoutOptions: true, lenientRoot: !checkedCore, functionName: `${stringifyName}Core` });
  const lenientCore = checkedCore ? emitStringifyFunction(node, ctx.graph, ctx.serde, { ...ctx, withoutOptions: true, lenientRoot: true, functionName: `${stringifyName}Core` }) : stringifySrc;
  const lenientStringify = sameCode(lenientCore, stringifySrc)
    ? undefined
    : emitStringifyFunction(node, ctx.graph, ctx.serde, { ...ctx, withoutOptions: true, lenientRoot: true, functionName: `${stringifyName}Lenient` });
  const { modelType } = runtime.fields();
  const emitsWireStringify = ctx.wireStringifyIds?.has(node.id) === true;
  // Allocate and validate an intermediate wire object only when a wire-only schema must check the encoded JSON.
  const emitsValidatedWire = emitsWireStringify && wireCheckNeeded;
  const encoded = encodedContext(runtime);
  const stringifyValue = inputSlot('value', 'name', true);
  // The validated wire write is the only reader of the encoding, and it fills the inline locals that `encoded` declares.
  const encodedExpr = emitsValidatedWire
    ? objectDescriptor
      ? bindInput(emitEncodedRecord(objectDescriptor, inputOf(stringifyValue), encoded), stringifyValue, code`value`)
      : onCastValue((cast) => emitEncodeValue(node.descriptor, cast, encoded))
    : undefined;
  const exportsWire = codecIsExported(node, ctx) && ctx.exportWireStringify?.(node) === true;
  const wireStringifySrc = emitsWireStringify
    ? code`${emitStringifyFunction(node, ctx.graph, ctx.serde, { ...ctx, wireIdentity: true, withoutOptions: true, functionName: `${stringifyName}Wire` })}${exportsWire
      ? code`export { ${wireId} as ${identifier(wireStringifyExportName(node.codecId))} };\n`
      : code``}`
    : code``;

  return rowsToText([
    blocksToText([stringifySrc, lenientStringify ?? code``, wireStringifySrc]),
    code`${exported}function ${stringifyId}(value: ${modelType}, options?: ${ENCODE_OPTIONS}): string {`,
    ...stripModelLines(runtime, modelType),
    emitSerdeValidates(runtime.levels),
    ...(emitsValidatedWire ? inlineLocalLines(encoded) : []),
    ...(validationEnabled ? [
      code`  if (validates) {`,
      ...(runtime.reachesCycle ? [code`    ${rt.conversion.assertAcyclicEncodeInput}(value);`] : []),
      code`    ${modelAssertId}(value, options);`,
      ...(encodedExpr ? [
        code`    const wire = ${encodedExpr};`,
        // The full model check already ran; check only the JSON encoding produced.
        code`    ${wireOnlyAssertId}(wire, options);`,
        code`    return ${wireId}(wire as never);`,
      ] : lenientStringify ? [code`    return ${coreId}(value as never);`] : []),
      code`  }`,
    ] : []),
    lenientStringify
      ? code`  return (options as Record<symbol, unknown> | undefined)?.[${helperName(CHECKED_KEY_HELPER)}] === true ? ${coreId}(value as never) : ${lenientId}(value as never);`
      : code`  return ${coreId}(value as never);`,
    code`}`,
    code``,
  ]);
}

/** The decode section: the fill function of an object model, the conversion from the wire, and the exported fromWireFormat. */
function emitDecodeSection(runtime: NodeRuntime): { readonly fill: Code; readonly convert: Code; readonly fromWire: Code } {
  const {
    node, ctx, levels, names, modelOnlyAssertId, convertId, exported,
    objectDescriptor,
  } = runtime;
  const validationEnabled = validatesByDefault(levels);
  const fillId = identifier(fillFunctionName(node.id));
  const fill = objectDescriptor ? emitFillFunction(node, ctx, objectDescriptor) : undefined;
  const wireRoot = inputSlot('wire', 'name', true);
  const rootScope: EmitCtx = { ...ctx, decodeLocals: [], castWire: wireRoot };
  // The wire of a node that is not an object is `unknown`; a read of the root `wire` casts it where it reads.
  const decodedExpr = objectDescriptor
    ? undefined
    : bindInput(emitDecodeValue(node.descriptor, inputOf(wireRoot), rootScope), wireRoot, code`wire`);

  const convertLines: Code[] = [
    code`function ${convertId}(wire: unknown, options: ${DECODE_OPTIONS} | undefined): unknown {`,
    emitSerdeValidates(runtime.levels),
  ];
  // Strip runs first, so the checks and the decoder below see a wire that holds the declared keys only.
  // A recursive model's codec leaves the bound of a call with `strip` to this line, which bounds the wire that strip keeps.
  if (runtime.stripPlan) convertLines.push(code`  if (options?.strip) wire = ${rt.conversion.stripForDecode}(wire, ${identifier(stripPlanName(node.codecId))}, { maxDepth: options.maxDepth, bound: ${literal(runtime.reachesCycle)} });`);
  if (validationEnabled) {
    convertLines.push(
      code`  if (validates) {`,
      ...emitWireAssertLines(runtime),
      code`  }`,
    );
  }
  if (objectDescriptor) {
    // A constructed model starts from one copy of the input; fill reads each property from that copy.
    // A recursive model also registers the input itself, so a cycle back to it is found at the first repeat.
    const recursive = reachesNode(objectDescriptor, node.id, ctx);
    const wireRecord = asRecordCode(code`wire`);
    const constructed = fill?.needsFill
      ? [
        code`      const copy = { ...${wireRecord} };`,
        ...(recursive ? [code`      ${rt.conversion.beginDecode}(wire);`, code`      try {`] : []),
        code`      result = ${rt.conversion.constructModel}(options.construct, ${fillId}(copy, copy${fill.copyIdentity ? code`, false` : code``}));`,
        ...(recursive ? [code`      } finally {`, code`        ${rt.conversion.endDecode}(wire);`, code`      }`] : []),
      ]
      : [code`      result = ${rt.conversion.constructModel}(options.construct, { ...${wireRecord} });`];
    convertLines.push(
      code`  let result: unknown = wire;`,
      code`  if (wire !== null && typeof wire === 'object' && !Array.isArray(wire)) {`,
      code`    if (options?.construct) {`,
      ...constructed,
      code`    } else {`,
      code`      result = ${fillId}({} as Record<string, unknown>, wire as Record<string, unknown>);`,
      code`    }`,
      code`  }`,
    );
  } else {
    // Values the result shares with the input are checked here; a model's fill checks its own fields.
    if (sharesInput(node.descriptor, ctx)) convertLines.push(code`  ${rt.conversion.assertWireAcyclic}(wire);`);
    if (rootScope.decodeLocals?.length) convertLines.push(code`  let ${join(rootScope.decodeLocals.map((local) => code`${local}: unknown`), code`, `)};`);
    convertLines.push(code`  const result = ${decodedExpr ?? code`wire`};`);
  }
  if (validationEnabled && node.modelOnlyJsonSchema !== undefined) {
    // The full wire check already ran; check only what decoding produced.
    convertLines.push(
      code`  if (validates) {`,
      code`    ${modelOnlyAssertId}(result, options);`,
      code`  }`,
    );
  }
  convertLines.push(code`  return result;`, code`}`, code``);

  const fields = runtime.fields();
  return {
    fill: fill?.source ?? code``,
    convert: rowsToText(convertLines),
    fromWire: rowsToText([
      code`${exported}function ${names.fromWire}(wire: unknown, options?: ${DECODE_OPTIONS}): ${fields.orUnknown} {`,
      code`  return ${rt.conversion.decodeCheckedInput}(${convertId}, wire, options)${fields.code ? code` as ${fields.code}` : code``};`,
      code`}`,
      code``,
    ]),
  };
}

/** The toWireFormat core, which nested trusted calls and the validating wrapper both run, and the exported wrapper. */
function emitToWireSection(runtime: NodeRuntime): Code {
  const { node, ctx, levels, names, modelAssertId, wireOnlyAssertId, exported, objectDescriptor, reachesCycle } = runtime;
  const validationEnabled = validatesByDefault(levels);
  const wireCheckNeeded = needsWireCheckAfterEncode(node, ctx);
  const fieldsOrUnknown = runtime.fields().orUnknown;
  const toWireCoreId = identifier(`${toWireFunctionName(node.id)}Core`);
  const recursiveNode = reachesNode(node.descriptor, node.id, ctx) && !passesValueOn(node.descriptor, objectDescriptor !== undefined);
  const encoded = encodedContext(runtime);
  const toWireValue = inputSlot('value', 'name', true);
  const toWireRecord = inputSlot('record', 'name', true);
  const encodedStatements = objectDescriptor
    ? emitEncodedRecordStatements(objectDescriptor, inputOf(toWireRecord), code`wire`, encoded, 2)
    : undefined;
  const encodedValueExpr = objectDescriptor
    ? undefined
    : onCastValue((cast) => emitEncodeValue(node.descriptor, cast, encoded), inputOf(toWireValue));
  const wireType = ctx.wireType?.(node);
  const wireOrUnknown = wireType ?? code`unknown`;

  // The wire encoding without validation: nested trusted calls and the validating wrapper both run it.
  // A model with no field and no extra names writes `{}` and reads nothing from the value.
  // The function reads `record` only when an entry of the encoded record does, and `value` only when it or the guard does.
  const readsRecord = encodedStatements !== undefined && encodedStatements.some((line) => inputCount(line, toWireRecord) > 0);
  const toWireCoreBody = [
    ...(readsRecord ? [code`  const record = ${inputOf(toWireValue)} as Record<string, unknown>;`] : []),
    ...inlineLocalLines(encoded),
    ...(encodedStatements
      ? encodedStatements.map((line) => bindInput(line, toWireRecord, code`record`))
      : [code`  const wire = ${encodedValueExpr ?? code`undefined`};`]),
    wireType ? code`  return wire as ${wireType};` : code`  return wire;`,
  ];
  // A recursive node registers the value while the body writes it, so a value that holds itself throws at its first repeat.
  const toWireCoreSource = stringifyFunction(
    (parameter) => code`function ${toWireCoreId}(${parameter}: ${fieldsOrUnknown}): ${wireOrUnknown} {`,
    toWireCoreBody,
    recursiveNode,
    toWireValue,
  );
  return rowsToText([
    toWireCoreSource,
    code`${exported}function ${names.toWire}(value: ${fieldsOrUnknown}, options?: ${ENCODE_OPTIONS}): ${wireOrUnknown} {`,
    ...stripModelLines(runtime, fieldsOrUnknown),
    ...(ctx.projectsInstanceState && objectDescriptor?.additionalProperties === false
      ? (() => {
        const patterns = patternSchemas(objectDescriptor);
        const patternArg = patterns.length > 0
          ? code`, [${join(patterns.map(({ pattern }) => patternConstant(ctx, pattern)), code`, `)}]`
          : code``;
        return [code`  value = ${rt.conversion.withDeclaredFields}(value, ${literal(Object.keys(objectDescriptor.properties))}${patternArg}) as ${fieldsOrUnknown};`];
      })()
      : []),
    emitSerdeValidates(runtime.levels),
    ...(validationEnabled ? [
      code`  if (validates) {`,
      ...(reachesCycle ? [code`    ${rt.conversion.assertAcyclicEncodeInput}(value);`] : []),
      code`    ${modelAssertId}(value, options);`,
      code`  }`,
    ] : []),
    ...(validationEnabled && wireCheckNeeded ? [
      code`  const wire = ${toWireCoreId}(value);`,
      code`  if (validates) {`,
      code`    ${wireOnlyAssertId}(wire, options);`,
      code`  }`,
      code`  return wire;`,
    ] : [code`  return ${toWireCoreId}(value);`]),
    code`}`,
    code``,
  ]);
}

function emitParseSection(runtime: NodeRuntime): Code {
  const { node, ctx, levels, names, convertId, exported, objectDescriptor, stripPlan, reachesCycle } = runtime;
  const fields = runtime.fields();
  const cast = fields.code ? code` as ${fields.code}` : code``;
  const identityDecode = objectDescriptor !== undefined && isIdentityWireDecode(node, ctx);
  if (identityDecode && validatesByDefault(levels)) {
    return rowsToText([
      code`${exported}function ${names.parse}(text: string, options?: ${DECODE_OPTIONS}): ${fields.orUnknown} {`,
      code`  if (options?.construct) return ${rt.conversion.decodeDetachedInput}(${convertId}, ${rt.serde.parseJson}(text), options)${cast};`,
      emitSerdeValidates(levels),
      code`  ${stripPlan ? code`let` : code`const`} wire: unknown = ${rt.serde.parseJson}(text);`,
      code`  if (validates) {`,
      ...(stripPlan ? [code`    if (options?.strip) wire = ${rt.conversion.stripForDecode}(wire, ${identifier(stripPlanName(node.codecId))}, { maxDepth: options.maxDepth, bound: ${literal(reachesCycle)} });`] : []),
      ...emitWireAssertLines(runtime),
      code`    return wire${cast};`,
      code`  }`,
      code`  return ${rt.conversion.decodeDetachedInput}(${convertId}, wire, options)${cast};`,
      code`}`,
      code``,
    ]);
  }
  return rowsToText([
    code`${exported}function ${names.parse}(text: string, options?: ${DECODE_OPTIONS}): ${fields.orUnknown} {`,
    code`  return ${rt.conversion.decodeDetachedInput}(${convertId}, ${rt.serde.parseJson}(text), options)${cast};`,
    code`}`,
    code``,
  ]);
}

/** The exported validate and assert functions, which are the runtime stub that fails with `validationUnavailable` when validation is off. */
function emitValidateSection(runtime: NodeRuntime): Code {
  const { node, ctx, levels, validateId, assertId, modelAssertId, exported } = runtime;
  const validationEnabled = validatesByDefault(levels);
  const { modelType } = runtime.fields();
  return rowsToText(validationEnabled
    ? [
      code`${exported}function ${validateId}(value: unknown, options?: ${VALIDATE_OPTIONS}): value is ${modelType} {`,
      code`  return ${validModelValueCall(ctx, node.codecId, levels)};`,
      code`}`,
      code``,
      // One check of the model plane serves the exported assert and the checks of stringify and toWireFormat. It takes the options of a conversion, which may turn validation off.
      code`function ${modelAssertId}(value: unknown, options?: ${SERDE_OPTIONS}): ${modelType} {`,
      code`  ${emitModelGuard(node, VALUE_REF, 'model', ctx, levels, true)}`,
      code`  return value as ${modelType};`,
      code`}`,
      code``,
      code`${exported}function ${assertId}(value: unknown, options?: ${VALIDATE_OPTIONS}): ${modelType} {`,
      code`  return ${modelAssertId}(value, options);`,
      code`}`,
      code``,
    ]
    : [
      code`${exported}const ${validateId}: (value: unknown, options?: ${VALIDATE_OPTIONS}) => value is ${modelType} = ${rt.serde.validationUnavailableStub};`,
      code`${exported}const ${assertId}: (value: unknown) => ${modelType} = ${rt.serde.validationUnavailableStub};`,
      code``,
    ]);
}

/** The private assert functions of the wire plane and of the residual model-only and wire-only planes. */
function emitPlaneAssertSection(runtime: NodeRuntime): Code {
  const { node, ctx, levels, wireAssertId, modelOnlyAssertId, wireOnlyAssertId } = runtime;
  const validationEnabled = validatesByDefault(levels);
  const wireCheckNeeded = needsWireCheckAfterEncode(node, ctx);
  const planeAssert = (name: Code, plane: ValidationPlane): Code[] => [
    code`function ${name}(value: unknown, options?: ${SERDE_OPTIONS}): Record<string, unknown> {`,
    code`  ${emitModelGuard(node, VALUE_REF, plane, ctx, levels, false)}`,
    code`  return value as Record<string, unknown>;`,
    code`}`,
    code``,
  ];
  return rowsToText(validationEnabled && !node.sameSchema
    ? [
      ...planeAssert(wireAssertId, 'wire'),
      ...(node.modelOnlyJsonSchema !== undefined ? planeAssert(modelOnlyAssertId, 'model-only') : []),
      ...(wireCheckNeeded ? planeAssert(wireOnlyAssertId, 'wire-only') : []),
    ]
    : []);
}

/** The first line of an encode entry: `strip` removes the keys that the model does not declare before the value is checked. */
function stripModelLines(runtime: NodeRuntime, valueType: Code): Code[] {
  if (!runtime.stripPlan) return [];
  // A recursive model has no bound on an encode, so a call with `strip` bounds the value that it keeps.
  return [code`  if (options?.strip) value = ${rt.conversion.stripForEncode}(value, ${identifier(stripPlanName(runtime.node.codecId))}, { maxDepth: options.maxDepth, bound: ${literal(runtime.reachesCycle)} }) as ${valueType};`];
}

/** The registration of the node's functions as an object codec, with the data that extensions add to it. */
function emitCodecRegistrationSection(runtime: NodeRuntime): Code {
  const { node, ctx, names, stringifyId, validateId, assertId, objectDescriptor } = runtime;
  const data = ctx.codecData?.(ctx.graph, node);
  return rowsToText([
    code`${rt.serde.createObjectCodec}(${literal(node.codecId)}, {`,
    code`  stringify: ${stringifyId} as (value: never, options?: ${ENCODE_OPTIONS}) => string,`,
    code`  parse: ${names.parse} as (text: string, options?: ${DECODE_OPTIONS}) => never,`,
    code`  validate: ${validateId},`,
    code`  assert: ${assertId},`,
    code`  toWireFormat: ${names.toWire},`,
    ...(objectDescriptor ? [code`  fields: ${literal(Object.keys(objectDescriptor.properties))},`] : []),
    ...(runtime.reachesCycle ? [code`  recursive: true,`] : []),
    ...(runtime.stripPlan ? [code`  stripPlan: ${identifier(stripPlanName(node.codecId))},`] : []),
    code`  fromWireFormat: ${names.fromWire},`,
    ...(data && Object.keys(data).length > 0 ? [code`  data: ${documentLiteral(data)},`] : []),
    code`  issueSource: ${rt.serde.IssueSource}.${identifier(ctx.issueSource)},`,
    code`});`,
  ]);
}

function emitNodeRuntime(
  node: SchemaNode,
  moduleCtx: EmitCtx,
  levels: NodeLevels,
): Code {
  if (node.descriptor.kind === 'generated-model' || node.descriptor.kind === 'reference') return emitExternalNodeRuntime(node, moduleCtx);
  const runtime = nodeRuntime(node, moduleCtx, levels);
  const stringify = emitStringifySection(runtime);
  const decode = emitDecodeSection(runtime);
  const toWire = emitToWireSection(runtime);
  const parse = emitParseSection(runtime);
  const validate = emitValidateSection(runtime);
  const planeAsserts = emitPlaneAssertSection(runtime);
  const codec = moduleCtx.registerCodecs === false ? rowsToText([]) : emitCodecRegistrationSection(runtime);
  // The hoisted converters exist only after the decode section.
  // The plan sits after the stringify function, which is never empty: the text before the first block may end with no line break, and `export` must start a line.
  // The plan is built at its first use, and the call is pure, so a module that never strips pays nothing at load.
  // A module that imports this node's plan finds it by name, also when the node holds nothing to strip.
  const exportsPlan = moduleCtx.exportStripPlans === true || codecIsExported(node, moduleCtx);
  const planName = identifier(stripPlanName(node.codecId));
  const stripPlan = runtime.stripPlan
    ? code`${exportsPlan ? code`export ` : code``}const ${planName}: () => ${STRIP_PLAN} = /*#__PURE__*/ ${rt.conversion.stripPlan}(() => (${runtime.stripPlan}));`
    : exportsPlan ? code`export const ${planName} = undefined;` : rowsToText([]);
  return blocksToText([rowsToText(runtime.ctx.hoisted?.sources ?? []), decode.fill, stringify, stripPlan, decode.convert, decode.fromWire, toWire, parse, validate, planeAsserts, codec]);
}

function isExternalCodecNode(node: SchemaNode): boolean {
  return node.kind === 'reference'
    || node.descriptor.kind === 'generated-model'
    || node.descriptor.kind === 'reference';
}

/** What the strip plans of a module ask of this emitter: the objects its descriptors resolve to, and which codecs are another module's. */
function stripPlanEnv(ctx: EmitCtx): StripPlanEnv {
  return {
    resolveObject: (descriptor) => resolveObjectDescriptor(descriptor, ctx),
    nodeOf: (descriptor) => ctx.graph.nodeFor(descriptor) ?? (descriptor.kind === 'reference' ? ctx.graph.nodeFor(descriptor, codecShortName(descriptor.name)) : undefined),
    extraValues: mapValueDescriptor,
    // The class that the generated writer of the direction tests a value against, when it picks a model.
    classOf: (descriptor, direction) => variantClassName(descriptor, ctx, direction),
    modelIdOf: (descriptor) => variantModelId(descriptor, ctx),
    modelBases: modelBasesOf(ctx),
    external: (node) => isExternalCodecNode(node) || importedSerdeOf(node, ctx) !== undefined,
    holdsSequence: (variant) => holdsSequence(variant, ctx),
    importedPlan: (node) => ctx.importedStripPlan?.(node.codecId),
    planName: (node) => stripPlanName(node.codecId),
  };
}

/** Specialized stringify/parse/validate and codec registration for every graph node. */
export function emitCodecRuntimeCode(
  graph: SchemaGraph,
  options: CodecRuntimeOptions,
): Code {
  const project = options.validationLevel ?? true;
  const validates = (node: SchemaNode): boolean => validatesByDefault(nodeLevels(node, project));
  const nodes = [...graph.topo()];
  const patternConstants = new Map<string, Code>();
  const neededWireIds = new Set<string>();
  const baseCtx: EmitCtx = {
    graph,
    // emitNodeRuntime emits stringify<Id>Wire only for nodes that are needed (exported, wire-only validated, or transitively called by one).
    wireStringifyIds: neededWireIds,
    // emitNodeRuntime emits stringify<Id>Core and toWireFormat<Id>Core for every node that is not external.
    localCoreIds: new Set(nodes.filter((node) => !isExternalCodecNode(node)).map((node) => node.id)),
    trustedOptions: helperName(TRUSTED_HELPER),
    siblingWire: options.siblingWire,
    siblingRecursion: options.siblingRecursion,
    exportWireStringify: options.exportWireStringify,
    validatorName: options.validatorName,
    fastCheckName: options.fastCheckName,
    passCheckNames: options.passCheckNames,
    serde: options.serde,
    nestedConstruct: options.nestedConstruct,
    siblingWireName: options.siblingWireName,
    modelClassName: options.modelClassName,
    nestedBase: options.nestedBase,
    nestedImportedSerde: options.nestedImportedSerde,
    exportedFillFunctionIds: options.exportedFillFunctionIds,
    importedStripPlan: options.importedStripPlan,
    exportStripPlans: options.exportStripPlans,
    issueSource: options.issueSource ?? 'TypeScript',
    wireType: options.wireType,
    fieldsType: options.fieldsType,
    exportAnonymousCodecs: options.exportAnonymousCodecs,
    projectsInstanceState: options.projectsInstanceState,
    registerCodecs: options.registerCodecs,
    privateCodec: options.privateCodec,
    codecData: options.codecData,
    modelBases: options.modelBases,
    fillThrows: new Map(),
    patternConstants,
  };
  let ctx: EmitCtx = {
    ...baseCtx,
    strictCoreIds: new Set(nodes.filter((node) => !isExternalCodecNode(node) && validates(node) && (node.sameSchema || !needsWireCheckAfterEncode(node, baseCtx))).map((node) => node.id)),
  };
  const localNodes = new Map(nodes.filter((node) => !isExternalCodecNode(node)).map((node) => [node.id, node]));
  for (const node of localNodes.values()) {
    if (writesWireStringify(node, project) && (needsWireCheckAfterEncode(node, ctx) || (codecIsExported(node, ctx) && options.exportWireStringify?.(node) === true))) {
      neededWireIds.add(node.id);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    const visitWireDeps = (descriptor: ModelTypeDescriptor, seenDesc: Set<ModelTypeDescriptor>): void => {
      if (seenDesc.has(descriptor)) return;
      seenDesc.add(descriptor);
      const dep = graph.nodeFor(descriptor) ?? (descriptor.kind === 'reference' ? graph.nodeFor(descriptor, codecShortName(descriptor.name)) : undefined);
      const localDep = dep ? localNodes.get(dep.id) : undefined;
      if (localDep && writesWireStringify(localDep, project) && !neededWireIds.has(localDep.id)) {
        neededWireIds.add(localDep.id);
        changed = true;
      }
      for (const held of heldDescriptors(descriptor)) {
        visitWireDeps(held, seenDesc);
      }
    };
    for (const node of localNodes.values()) {
      if (neededWireIds.has(node.id)) {
        visitWireDeps(node.descriptor, new Set());
      }
    }
  }
  ctx = { ...ctx, stripPlans: new StripPlans(stripPlanEnv(ctx)) };
  const runtimes: Code[] = [];
  for (const node of nodes) {
    const runtime = emitNodeRuntime(node, ctx, nodeLevels(node, project));
    if (!isEmpty(runtime)) runtimes.push(runtime);
  }
  // A blank line stands between two functions' runtimes, and none ends the last.
  return withModuleConstants(join(runtimes, code`\n\n`), patternConstants);
}

/** The helpers whose definitions `withModuleConstants` writes into the runtime code, so the file places no definition of them. */
export const MODULE_CONSTANT_HELPERS: readonly Helper[] = [TRUSTED_HELPER, CHECKED_KEY_HELPER, CHECKED_HELPER];

/** One frozen object of each kind serves every nested call that passes options to another module's function; one expression of each pattern serves every fill. */
function withModuleConstants(runtime: Code, patterns: ReadonlyMap<string, Code>): Code {
  const used = new Set(helperSet(runtime).map((found) => found.id));
  const constants = [
    ...MODULE_CONSTANT_HELPERS.filter((found) => used.has(found.id)).map((found) => found.define()),
    ...[...patterns].map(([pattern, name]) => code`const ${name} = /*#__PURE__*/ new RegExp(${literal(pattern)}, 'u');`),
  ];
  return constants.length ? code`${join(constants, code`\n`)}\n\n${runtime}` : runtime;
}
