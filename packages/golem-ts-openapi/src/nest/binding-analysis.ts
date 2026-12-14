// Shared compile-time model/union/query/header binding analysis helpers used by both the `nest` and `runic` rewrite participants.
import type * as ts from '@exprtlabs/golem/internal/ts';
import type { GolemDiagnostic, GolemDiagnosticSeverity, RewriteCore } from '@exprtlabs/golem/generator-api';
import type { RewriteEdit } from '@exprtlabs/golem/rewrite';
import type { DiscriminatorValue } from '@exprtlabs/golem/internal/schema';
import {
  arrayItemNode,
  authoredUnionMembers,
  decoratorIdentity,
  isDiscriminatorTag,
  isGeneratedBrandKey,
  isGolemTagKey,
  isSymbolKeyedProperty,
  modelDeclarationKind,
  NO_FUNCTIONS_KNOWN,
  propertyType,
  readTags,
  resolvedSymbolAt,
  serdeTypeName,
} from '@exprtlabs/golem/internal/type-analysis';

export type TypeScript = typeof ts;

export const CODE_NO_CODEC = 'RUNM1071';
/** A `@Body()` or `@Query()` parameter, whole or one field, whose type is no golem model. An error unless `nonModelInputs: warn` is set. */
export const CODE_NOT_A_MODEL = 'RUNM1081';
/** A field of a `@Headers()` model whose name has an uppercase letter: Node lowercases header names and golem matches field names exactly, so no request carries it. */
export const CODE_HEADER_FIELD_CASE = 'RUNM1092';
/** An anonymous `export default class` controller cannot be registered by name with `registerRunicRouteCodec`. */
export const CODE_ANONYMOUS_CONTROLLER = 'RUNM1094';

/** Type names a controller parameter or return never carries a model codec for. */
const PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  'void', 'undefined', 'null', 'never', 'any', 'unknown', 'object', 'string', 'number', 'boolean', 'bigint', 'symbol',
  'Date', 'Buffer', 'Blob', 'Promise', 'Array', 'Record', 'Map', 'Set',
]);

/** What the helpers of one file share: the TypeScript seam of core, the checker, the helpers core lends and the file in hand. */
export interface RewriteScope {
  readonly ts: TypeScript;
  readonly checker: ts.TypeChecker;
  readonly core: RewriteCore;
  readonly root: string;
  readonly file: ts.SourceFile;
}

export function insertion(at: number, text: string): RewriteEdit {
  return { start: at, end: at, expect: '', text };
}

/** Whether the name is `name` or a qualified spelling of it, such as `globalThis.Array`. */
function isNamed(ts: TypeScript, typeName: ts.EntityName, ...names: readonly string[]): boolean {
  return names.includes(ts.isIdentifier(typeName) ? typeName.text : typeName.right.text);
}

/**
 * The model of a parameter or return type and whether it is an array of it, through parentheses, `readonly`, and one
 * `T[]`, `Array<T>` or `ReadonlyArray<T>`; `Promise<T>` too for a return. Nested arrays have no model. A return union has
 * none either; a parameter union stays one type, which `resolveModelBinding` binds when its members are golem models with a tag.
 */
export function modelTypeNode(ts: TypeScript, typeNode: ts.TypeNode, forReturn: boolean): { readonly model: ts.TypeNode; readonly array: boolean } | undefined {
  let node = typeNode;
  let array = false;
  for (;;) {
    const item = arrayItemNode(node);
    if (item !== undefined) {
      if (array) return undefined;
      array = true;
      node = item;
    } else if (ts.isParenthesizedTypeNode(node)) node = node.type;
    else if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) node = node.type;
    else if (ts.isTypeOperatorNode(node) || ts.isUnionTypeNode(node)) return forReturn ? undefined : { model: node, array };
    else if (forReturn && ts.isTypeReferenceNode(node) && node.typeArguments?.length === 1 && isNamed(ts, node.typeName, 'Promise')) node = node.typeArguments[0];
    else return { model: node, array };
  }
}

/** A parameter decorator matching `names` from `packages`, found by the symbol it resolves to. */
export function parameterDecoratorOf(
  { ts, checker }: RewriteScope,
  parameter: ts.ParameterDeclaration,
  packages: readonly string[],
  names: readonly string[],
): { readonly node: ts.Decorator; readonly name: string } | undefined {
  for (const node of ts.getDecorators(parameter) ?? []) {
    const { name, packageName } = decoratorIdentity(checker, node, packages);
    if (packageName !== undefined && packages.includes(packageName) && name !== undefined && names.includes(name)) {
      return { node, name };
    }
  }
  return undefined;
}

/** The whole `@Headers()` decorator from `packages` that a parameter carries. `@Headers('name')` reads one header and is no model parameter. */
export function wholeHeadersDecoratorOf(
  { ts, checker }: RewriteScope,
  parameter: ts.ParameterDeclaration,
  packages: readonly string[],
): ts.Decorator | undefined {
  return (ts.getDecorators(parameter) ?? []).find((node) => {
    if (!ts.isCallExpression(node.expression) || node.expression.arguments.length !== 0) return false;
    const { name, packageName } = decoratorIdentity(checker, node, packages);
    return packageName !== undefined && packages.includes(packageName) && name === 'Headers';
  });
}

/** The fields of a model type that a header can carry: its data properties, without the type-only brands and tags of golem and the methods of a class. */
export function headerFields({ ts, checker }: RewriteScope, type: ts.Type): readonly string[] {
  return checker.getPropertiesOfType(type)
    .filter((property) => (property.flags & ts.SymbolFlags.Method) === 0
      && !isGeneratedBrandKey(checker, property) && !isGolemTagKey(checker, property) && !isSymbolKeyedProperty(checker, property))
    .map((property) => property.name);
}

/** A union of golem models and the property whose literal value picks the member. */
export interface ModelUnion {
  readonly property: string;
  readonly variants: readonly { readonly values: readonly DiscriminatorValue[]; readonly id: string; readonly name: ts.EntityName }[];
}

export interface ModelBinding {
  readonly id: string;
  readonly primitive: boolean;
  /** The type is a golem model, so one that binds to no id is an error rather than a plain class. */
  readonly golemModel: boolean;
  /** The model type as written, array wrappers removed. */
  readonly label: string;
  /** The type is an array of the model. */
  readonly array: boolean;
  /** The type name of the model, when it has one. */
  readonly name?: ts.EntityName;
  /** The model is a class that is the default export of its file, which golem cannot key. */
  readonly defaultExport?: boolean;
  /** The type is a union of golem models that no declared tag tells apart: it names why, and the fix. */
  readonly unionFault?: readonly [reason: string, advice: string];
  /** The type is a union of golem models that its declared `Discriminator` tag tells apart; its `id` joins the ids of the members. */
  readonly union?: ModelUnion;
}

/** The values of a literal type or a union of literals; undefined for any other type. */
function literalTagValues({ ts, checker }: RewriteScope, type: ts.Type): DiscriminatorValue[] | undefined {
  const isString = (item: ts.Type): item is ts.StringLiteralType => (item.flags & ts.TypeFlags.StringLiteral) !== 0;
  const isNumber = (item: ts.Type): item is ts.NumberLiteralType => (item.flags & ts.TypeFlags.NumberLiteral) !== 0;
  const members = type.isUnion() ? type.types : [type];
  const values: DiscriminatorValue[] = [];
  for (const member of members) {
    if (isString(member)) values.push(member.value);
    else if (isNumber(member)) values.push(member.value);
    else if ((member.flags & ts.TypeFlags.BooleanLiteral) !== 0) values.push(checker.typeToString(member) === 'true');
    else return undefined;
  }
  return values.length === 0 ? undefined : values;
}

/** A `Discriminator` tag golem cannot read, such as a key that is no string literal. */
class TagReadFault extends Error {}

/** A member of a union of golem models that has a codec id. */
interface UnionMember {
  readonly member: ts.TypeNode;
  readonly id: string;
  readonly name: ts.EntityName;
}

/**
 * The tag that tells the members of a union apart: the key of the `Discriminator` tag written on the union type (written out or through an alias),
 * and the literal values that each member requires for that key, in the order of the members. Golem never looks for a key in the members. A query
 * tag is text, so `text` makes `1` and `'1'` one value.
 */
function unionTag(
  scope: RewriteScope,
  model: ts.TypeNode,
  members: readonly UnionMember[],
  text: boolean,
  interceptorName: string,
): ModelUnion | { readonly fault: readonly [reason: string, advice: string] } {
  const { ts, root, checker, file } = scope;
  let declared;
  try {
    declared = readTags({ checker, sourceFile: file, identityRoot: root, functionIndex: NO_FUNCTIONS_KNOWN, diagnostic: (_node, _code, message) => new TagReadFault(message) }, model).metadata;
  } catch (error) {
    if (!(error instanceof TagReadFault)) throw error;
    return { fault: ['has a Discriminator tag that golem cannot read', error.message] };
  }
  const property = declared.discriminator;
  if (property === undefined) {
    return { fault: ['is a union of golem models with no declared tag', "Declare the tag key on the union: (A | B) & Discriminator<'kind'>, and give each model a required literal field kind with a value of its own, such as kind: 'circle'. Or bind one field of a model type."] };
  }
  if (declared.discriminatorDefault !== undefined) {
    return { fault: [`declares a default variant with Discriminator<'${property}', ...>, which ${interceptorName} does not pick`, `Remove the default type from the tag, or bind one model.`] };
  }
  const owners = new Map<DiscriminatorValue | string, string>();
  const variants: ModelUnion['variants'][number][] = [];
  for (const { member, id, name: entity } of members) {
    const name = member.getText(file);
    const symbol = checker.getPropertyOfType(checker.getTypeFromTypeNode(member), property);
    const own = symbol && (symbol.flags & ts.SymbolFlags.Optional) === 0 ? literalTagValues(scope, propertyType(checker, symbol, member)) : undefined;
    if (own === undefined) {
      return { fault: [`has the member ${name} with no required literal property "${property}", the tag key that Discriminator<'${property}'> declares`, `Give ${name} a required "${property}" property with a literal type, such as ${property}: 'a'.`] };
    }
    for (const value of own) {
      const key = text ? String(value) : value;
      const owner = owners.get(key);
      if (owner !== undefined) return { fault: [`has the members ${owner} and ${name} that share the "${property}" value ${JSON.stringify(value)}`, `Give each model its own "${property}" value.`] };
      owners.set(key, name);
    }
    variants.push({ values: own, id, name: entity });
  }
  return { property, variants };
}

/** A parameter type that is a union of golem models (written out, or through an alias of a union): the models, and the tag that picks one when there is one. */
function unionBinding(
  scope: RewriteScope,
  unbound: ModelBinding,
  model: ts.TypeNode,
  members: readonly ts.TypeNode[],
  site: { readonly text: boolean },
  interceptorName: string,
): ModelBinding {
  const { checker, core } = scope;
  const variants = members.map((member) => {
    const name = serdeTypeName(member);
    const symbol = name && resolvedSymbolAt(checker, name);
    if (name) core.readAliasChain(name);
    // A union written in another file is part of this file's rewrite.
    core.readWrittenIn(member);
    return { member, name, id: symbol ? core.codecIdOf(symbol) : '', golemModel: symbol ? core.isGolemModel(symbol) : modelDeclarationKind(checker, member) !== undefined };
  });
  const golemModel = variants.every((variant) => variant.golemModel);
  const withIds = variants.flatMap(({ member, name, id }) => (name !== undefined && id !== '' ? [{ member, name, id }] : []));
  if (!golemModel || withIds.length < variants.length) return { ...unbound, golemModel };
  const union = unionTag(scope, model, withIds, site.text, interceptorName);
  if ('fault' in union) return { ...unbound, golemModel: true, id: '', unionFault: union.fault };
  return { ...unbound, golemModel: true, id: '', union };
}

/**
 * The fault of a union whose `Discriminator` tag is written through an alias of the tag (`(A | B) & Kind`). The binding reads the tag where
 * it is written on the union, on an alias of the whole union or on a generic wrapper of it (`Tagged<A | B>`).
 */
function tagThroughAliasFault({ ts, checker }: RewriteScope, model: ts.TypeNode): readonly [reason: string, advice: string] | undefined {
  let node = model;
  while (ts.isParenthesizedTypeNode(node)) node = node.type;
  const aliasOf = (reference: ts.TypeNode): ts.TypeAliasDeclaration | undefined => ts.isTypeReferenceNode(reference)
    ? resolvedSymbolAt(checker, reference.typeName)?.declarations?.find(ts.isTypeAliasDeclaration)
    : undefined;
  const fix = "Write the tag on the union itself, (A | B) & Discriminator<'kind'>, or give the whole tagged union a type alias: type TShape = (A | B) & Discriminator<'kind'>.";
  if (ts.isIntersectionTypeNode(node) && node.types.some((part) => authoredUnionMembers(checker, part))) {
    const through = node.types.find((part) => {
      const target = aliasOf(part)?.type;
      return !isDiscriminatorTag(checker, part) && target !== undefined && isDiscriminatorTag(checker, target);
    });
    if (through) return [`is a union whose Discriminator tag is written through the alias ${through.getText()}, which golem does not read`, fix];
  }
  // A generic wrapper binds only when it is its type parameter plus the tag; any other part makes it a type golem does not read.
  const wrapper = ts.isTypeReferenceNode(node) && node.typeArguments?.length === 1 && authoredUnionMembers(checker, node.typeArguments[0]) ? aliasOf(node) : undefined;
  if (wrapper !== undefined && ts.isIntersectionTypeNode(wrapper.type) && wrapper.type.types.some((part) => isDiscriminatorTag(checker, part))) {
    return [`is a generic wrapper of a union that holds more than the type parameter and its Discriminator tag, which golem does not read`, "Use a wrapper that is only U & Discriminator<'kind'>, or write the tag on the union itself, (A | B) & Discriminator<'kind'>."];
  }
  return undefined;
}

/** Where a type stands. Only an input parameter can be a union of models; `text` is true for a query, whose tag is text. */
export type BindingTypeSite = { readonly kind: 'input'; readonly text: boolean } | { readonly kind: 'return' } | { readonly kind: 'headers' };

/** What a parameter or return type binds to. */
export function resolveModelBinding(
  scope: RewriteScope,
  typeNode: ts.TypeNode,
  site: BindingTypeSite,
  interceptorName = 'NestModelInterceptor',
): ModelBinding {
  const { ts, checker, core, file } = scope;
  const walked = modelTypeNode(ts, typeNode, false);
  const model = walked?.model;
  const unbound = { id: '', primitive: false, golemModel: false, label: (model ?? typeNode).getText(file), array: walked?.array ?? false };
  if (!model) return unbound;
  // Only an input parameter can be a union: a union return or a union `@Headers()` is left as written.
  if (site.kind === 'input') {
    const members = authoredUnionMembers(checker, model);
    if (members) return unionBinding(scope, unbound, model, members, site, interceptorName);
    const throughAlias = tagThroughAliasFault(scope, model);
    if (throughAlias) return { ...unbound, golemModel: true, unionFault: throughAlias };
  }
  const { label } = unbound;
  const name = serdeTypeName(model);
  const symbol = name && resolvedSymbolAt(checker, name);
  // A golem model may be named like a library type (`Record`, `Map`): the symbol decides before the written name does.
  if (PRIMITIVE_TYPES.has(label.slice(label.lastIndexOf('.') + 1)) && !(symbol && core.isGolemModel(symbol))) return { ...unbound, primitive: true };
  if (name) core.readAliasChain(name);
  if (!symbol) return { ...unbound, golemModel: modelDeclarationKind(checker, model) !== undefined };
  return { ...unbound, id: core.codecIdOf(symbol), golemModel: core.isGolemModel(symbol), name, defaultExport: symbol.name === 'default' };
}

/** Result of analyzing a whole `@Headers()` parameter's model binding and header field casing. */
export type HeadersAnalysisResult =
  | { readonly kind: 'skip' }
  | { readonly kind: 'diagnostic'; readonly diagnostics: readonly GolemDiagnostic[] }
  | { readonly kind: 'bound'; readonly id: string; readonly name?: ts.EntityName; readonly diagnostics: readonly GolemDiagnostic[] };

/** Shared `@Headers()` binding and uppercase-field validation used by both `nest` and `runic` rewrite participants. */
export function analyzeHeadersParameter(
  scope: RewriteScope,
  typeNode: ts.TypeNode,
  interceptorName = 'NestModelInterceptor',
): HeadersAnalysisResult {
  const { checker, core } = scope;
  const { id, golemModel, label, array, name, defaultExport } = resolveModelBinding(scope, typeNode, { kind: 'headers' }, interceptorName);
  if (array) return { kind: 'skip' };
  if (id === '') {
    if (!golemModel) return { kind: 'skip' };
    return {
      kind: 'diagnostic',
      diagnostics: [core.locate(typeNode, CODE_NO_CODEC, defaultExport
        ? `@Headers() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
        : `@Headers() type ${label} has no unique codec id; run golem generate`)],
    };
  }
  const diagnostics = headerFields(scope, checker.getTypeFromTypeNode(typeNode))
    .filter((field) => field !== field.toLowerCase())
    .map((field) => core.locate(typeNode, CODE_HEADER_FIELD_CASE,
      `The field "${field}" of the @Headers() model ${label} has an uppercase letter, so no request carries it: Node lowercases the name of each header, and golem matches field names exactly. Rename the field to "${field.toLowerCase()}".`));
  return { kind: 'bound', id, ...(name === undefined ? {} : { name }), diagnostics };
}

/** Shared non-model / missing-codec diagnostic construction for `@Body()` and `@Query()` inputs. */
export function diagnoseNonModelInput(
  scope: RewriteScope,
  typeNode: ts.TypeNode,
  decorator: string,
  binding: ModelBinding,
  conversion: 'unsupported-union' | 'no-model',
  interceptorName: string,
  nonModelAdvice: string,
  nonModelSeverity: GolemDiagnosticSeverity,
): { readonly diagnostic: GolemDiagnostic; readonly faultReason?: string } {
  const { core } = scope;
  const { golemModel, label, defaultExport, unionFault } = binding;
  const [reason, advice] = unionFault
    ? unionFault
    : conversion === 'unsupported-union'
      ? [`is a union of golem models, which ${interceptorName} converts only as a whole input`, `Declare the parameter as the union itself in a whole @${decorator}(), or as one model.`]
      : ['is not a golem model', 'Declare the input as a golem model (IModel or IObject), or bind one field of a model type.'];
  if (golemModel && !unionFault && conversion === 'no-model') {
    return {
      diagnostic: core.locate(typeNode, CODE_NO_CODEC, defaultExport
        ? `@${decorator}() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
        : `@${decorator}() type ${label} has no unique codec id; run golem generate`),
    };
  }
  return {
    diagnostic: core.locate(typeNode, CODE_NOT_A_MODEL,
      `${label} ${reason}, and ${interceptorName} answers HTTP 500 for a @${decorator}() parameter of that type. ${advice} ${nonModelAdvice}`,
      nonModelSeverity),
    faultReason: `${label} ${reason}`,
  };
}

/** One `@Body()` or `@Query()` parameter of a handler that the interceptor converts to a model. */
export interface HandlerInput {
  readonly parameter: ts.ParameterDeclaration;
  readonly paramIndex: number;
  readonly decorator: string;
  /** The decorator as written, for the message. */
  readonly node: ts.Decorator;
  /** The field a one-field parameter reads; undefined for a whole one. */
  readonly field: string | undefined;
  /** The type is an array of the model. */
  readonly array: boolean;
  /** The model and array form the interceptor compares between two parameters that read the same value. */
  readonly model: string;
}

/**
 * How the interceptor takes a bound input. It converts a model, and a union of models that is a whole input. A union in an array or in one
 * field has no conversion, and a type with no codec id is no model.
 */
export function inputConversion(binding: ModelBinding, field: string | undefined): 'converted' | 'unsupported-union' | 'no-model' {
  if (binding.union !== undefined) return binding.array || field !== undefined ? 'unsupported-union' : 'converted';
  return binding.id === '' ? 'no-model' : 'converted';
}

export function handlerInputModel(binding: ModelBinding): string {
  if (binding.union) return JSON.stringify([binding.union.property, binding.union.variants.map((variant) => [variant.values, variant.id])]);
  return `${binding.id}${binding.array ? '[]' : ''}`;
}

export interface HandlerInputFault {
  readonly parameter: ts.ParameterDeclaration;
  readonly paramIndex: number;
  readonly decorator: string;
  readonly field: string | undefined;
  readonly message: string;
}

/**
 * The limits the interceptor sets on the inputs of one handler together, each with the parameter to report it at, in
 * parameter order.
 */
export function handlerInputFaults(
  file: ts.SourceFile,
  inputs: readonly HandlerInput[],
  interceptorName = 'NestModelInterceptor',
  frameworkLabel = 'Nest',
): readonly HandlerInputFault[] {
  const faults: HandlerInputFault[] = [];
  const expression = ({ node }: HandlerInput): string => `@${node.expression.getText(file)}`;
  const written = (input: HandlerInput): string => `${expression(input)} ${input.parameter.name.getText(file)}`;
  inputs.forEach((input, index) => {
    const { parameter, paramIndex, decorator, field } = input;
    const lowered = decorator.toLowerCase();
    const earlier = inputs.slice(0, index).filter((other) => other.decorator === decorator);
    const fault = (message: string): void => { faults.push({ parameter, paramIndex, decorator, field, message }); };
    const optional = parameter.questionToken !== undefined || parameter.initializer !== undefined;
    if (optional && field !== undefined) {
      fault(`${written(input)} is an optional one-field model, and ${interceptorName} answers HTTP 400 for a request that omits the field. Make the parameter required, or declare the field optional in a whole @${decorator}() model.`);
    } else if (optional && decorator === 'Body') {
      fault(`${written(input)} is an optional whole body, and ${interceptorName} answers HTTP 400 for a request without a body. Make the parameter required.`);
    }
    if (field === undefined && decorator === 'Query' && input.array) {
      fault(`${written(input)} is an array of models, and ${interceptorName} throws a TypeError for a whole @Query() array, and ${frameworkLabel} answers HTTP 500: a query is an object. Declare the query as one model.`);
    }
    const mixed = earlier.find((other) => (other.field === undefined) !== (field === undefined));
    if (mixed) {
      fault(`${written(input)} cannot share a handler with ${written(mixed)}: ${interceptorName} throws a TypeError for a whole and a one-field @${decorator}() together, and ${frameworkLabel} answers HTTP 500. Declare the whole ${lowered} as one model, or use one-field parameters only.`);
    }
    const reads = earlier.find((other) => other.field === field);
    if (reads && reads.model !== input.model) {
      fault(`${written(input)} takes another model than ${written(reads)}: ${interceptorName} throws a TypeError for ${field === undefined ? `whole @${decorator}() parameters` : `${expression(input)} parameters`} of different types, and ${frameworkLabel} answers HTTP 500. Give them one model type, or declare one ${field === undefined ? `whole ${lowered}` : 'parameter'}.`);
    }
  });
  return faults;
}
