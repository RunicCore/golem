import path from 'node:path';
import { assertNever } from '../../assert-never.js';
import { fieldProvenance, isPropertyMapping, isReadonlySequenceType, readonlyPropertyNames, instantiatedTypeSource, substituteTypeNode, authoredPropertyTypeNode, type TypeSubstitutions } from './projections.js';
import * as ts from '../typescript-ns.js';
import { assertNoSymbolKey, declaredModelAlias, isSymbolKeyedProperty, diagnostic, namedDiagnostic, foreignModelReason, isGeneratedBrandKey, modelSpecificationForClass } from './symbols.js';
import { resolveSymbol } from '../resolve-symbol.js';
import { projectionIdentity } from './graph.js';
import { aliasProjectionName, isProjectionName, pascalIdentifier, policySuffix, headQualifiers, projectionBaseName, keysReadAlike, safeNameHint, unionVariantNaming } from './projection-names.js';
import { commonDirectory, canonicalFilename, companionFilename, portableRelativeFilename, type ModelBoundary } from './project.js';
import { packageSpecifier } from '../package-specifier.js';
import { builtinClassDescriptor, type BuiltinClass } from '../builtin-classes.js';
import { enclosureOf, findBuiltinClass, isGlobalDeclaration } from './builtin-class.js';
import { compareText } from '../generator-core.js';
import type { GolemProfile } from '../generator-core.js';
import { assertSupportedModelFieldName, canonicalDescriptorKey, isBrandPropertyName } from '../schema.js';
import type {
  ModelConversionDescriptor,
  TupleConversionDescriptor,
} from '../model-source-emitter.js';
import type { ConstraintSchemaValue, DiscriminatorValue, UnionDiscriminator } from '../../model-registry.js';
import type { ManifestIndex } from './provenance.js';
import type { ModelSpecification, TypeAnalysisContext } from './models.js';
import {
  analyzeNode,
  checkerDiscriminator,
  untaggedTypeText,
  withoutDiscriminator,
  carriesSerdeTag,
  isDeclaredByDefaultLibrary,
  isAmbientOrGlobalSymbol,
  isGolemTagKey,
  hasDescriptorTags,
  hasTagMetadata,
  propertyTagSources,
  propertyType,
  propertyTypeNode,
  publicExportName,
  functionIndexOf,
  type FunctionIndex,
  type ModelConstraint,
  type SerdeBinding,
  type TagMetadata,
  type ValidationBinding,
  sourceLocation,
  taggedTemplateHole,
} from './tags.js';

export type { ModelConversionDescriptor, TupleConversionDescriptor } from '../model-source-emitter.js';

type InternalSerdeBinding = SerdeBinding & {
  /** Filled after recursively describing the inferred wire parameter. */
  readonly wireDescriptor?: ModelConversionDescriptor;
};

type InternalTagMetadata = Omit<TagMetadata, 'serde'> & {
  readonly serde?: InternalSerdeBinding;
};

function primitiveConstructorDescriptor(type: ts.Type): ModelConversionDescriptor | undefined {
  const symbol = type.getSymbol() ?? type.aliasSymbol;
  if (!isAmbientOrGlobalSymbol(symbol)) return undefined;
  switch (symbol?.getName()) {
    case 'String':
      return { kind: 'string' };
    case 'Number':
      return { kind: 'number' };
    case 'Boolean':
      return { kind: 'boolean' };
    case 'BigInt':
      return { kind: 'bigint' };
    default:
      return undefined;
  }
}

/** The name of a global `Map`, `Set`, `ReadonlyMap` or `ReadonlySet`; JSON writes each as `{}`. Undefined for any other type. */
function mapOrSetName(type: ts.Type): string | undefined {
  const symbol = type.getSymbol();
  if (!isAmbientOrGlobalSymbol(symbol)) return undefined;
  const name = symbol?.getName();
  return name === 'Map' || name === 'Set' || name === 'ReadonlyMap' || name === 'ReadonlySet' ? name : undefined;
}

/** True when the property is declared as a class field, which a decorator can reach; a type literal or interface member has none. */
function isClassProperty(property: ts.Symbol): boolean {
  return (property.declarations ?? []).some(declaration => ts.isPropertyDeclaration(declaration));
}

/** `bigint` itself, not a bigint literal or a union containing one. */
function isBigIntValueType(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.BigInt) !== 0;
}

/** An instance type with behavior: call/construct signatures or methods. Arrays and tuples are data. */
function isClassValueType(checker: ts.TypeChecker, type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0 || checker.isArrayType(type) || checker.isTupleType(type)) return false;
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return true;
  return checker.getPropertiesOfType(type).some((property) =>
    (property.flags & ts.SymbolFlags.Method) !== 0
    || property.declarations?.some((d) => ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) === true);
}

/** The name generated code writes for the class, and the import it needs, if any. */
function classValueReference(
  checker: ts.TypeChecker,
  type: ts.Type,
  context: TypeAnalysisContext,
  node: ts.Node,
  identityRoot: string,
  /** The generated file that imports the class: the companion of the model's file. */
  importer: string,
  /** Whether a file is a model source: the validators module imports the class for its instance check, and from a model file that would close a cycle with the file's companion. */
  isModelSource: ((filename: string) => boolean) | undefined,
): { typeName: string; typeImport?: { exportName: string; module: string; specifier?: string }; classRef?: { id?: string; path: readonly string[] } } {
  // The class's own symbol, never a local alias such as `type Bytes = Uint8Array & TSerde<…>`,
  // which the model file need not export.
  const symbol = type.getSymbol();
  const declaration = symbol?.declarations?.[0];
  if (!symbol || !declaration) throw diagnostic(context.sourceFile, context.declaration, '1004', `A TSerde class type in ${context.name} has no declaration.`);
  const declaredName = declaration.name;
  // A class expression or type literal carries an internal `__class` / `__type` name; `export default class {}` is named `default`.
  if (!declaredName && symbol.getName().startsWith('__')) {
    throw diagnostic(context.sourceFile, node, '1063', `The class of a TSerde field in ${context.name} has no name, so generated code cannot import it. Name the class and export it.`);
  }
  // TS 7's API has no getFullyQualifiedName: qualify by the enclosing namespaces instead.
  const enclosure = enclosureOf(declaration);
  const { outermost, quotedModule } = enclosure;
  const names = [...enclosure.namespaces, declaredName && ts.isIdentifier(declaredName) ? declaredName.text : symbol.getName()];
  if (quotedModule !== undefined) {
    throw diagnostic(context.sourceFile, node, '1063', `Class ${names.join('.')} is declared inside declare module ${JSON.stringify(quotedModule)}, which generated code cannot import from. Move it into a module file and export it.`);
  }
  const typeName = names.join('.');
  if (hasRequiredTypeParameter(symbol)) {
    throw diagnostic(context.sourceFile, node, '1063', `Class ${typeName} has type parameters, so generated code cannot write its type. Use a non-generic class, such as one declared as \`class Named extends ${typeName}<string> {}\`.`);
  }
  // A script file (a TypeScript lib, an ambient .d.ts) or a `declare global` block declares a global name.
  // A type with no runtime class (an interface) has no `instanceof` check, and its TSerde pair is its only check.
  const runtimeClass = hasRuntimeClass(checker, symbol, node);
  if (isGlobalDeclaration(declaration, enclosure)) return { typeName, ...(runtimeClass ? { classRef: { path: names } } : {}) };
  const sourceFile = declaration.getSourceFile();
  // `Temporal` for `Temporal.Instant` imported from a module: the outermost namespace is what the module exports.
  const exportName = publicExportName(checker, outermost ?? declaration, (outermost && checker.getSymbolAtLocation(outermost.name)) || symbol, true);
  if (!exportName) {
    throw diagnostic(context.sourceFile, node, '1063', `Class ${typeName} is not exported from ${path.relative(path.dirname(context.sourceFile.fileName), sourceFile.fileName)}, so generated code cannot import it. Export it.`);
  }
  const module = canonicalFilename(sourceFile.fileName);
  const resolved = packageSpecifier(module, importer, identityRoot);
  if (resolved.kind === 'unexported') {
    throw diagnostic(context.sourceFile, node, '1060', `Class ${typeName} is in package ${resolved.packageName}, but no "exports" entry reaches ${module}. Export that file from the package.`);
  }
  const typeImport = { exportName, module, ...(resolved.kind === 'package' ? { specifier: resolved.specifier } : {}) };
  if (!runtimeClass) return { typeName, typeImport };
  if (resolved.kind !== 'package' && isModelSource?.(module)) {
    throw diagnostic(context.sourceFile, node, '1065', `Class ${typeName} is declared in the model file ${path.basename(sourceFile.fileName)}. Move it to its own module and import it from there.`);
  }
  // The id is the identity of the imported class, as for a validation function: a project path or a package import with the export name.
  const id = `${resolved.kind === 'package' ? resolved.specifier : portableRelativeFilename(sourceFile.fileName, identityRoot)}#${exportName}`;
  return { typeName, typeImport, classRef: { id, path: outermost ? names.slice(1) : [] } };
}

/** Whether the symbol of a class type has a value that `instanceof` can test: a class, or a constructing variable (`declare var URL: URLConstructor`). */
function hasRuntimeClass(checker: ts.TypeChecker, symbol: ts.Symbol, node: ts.Node): boolean {
  return (symbol.flags & ts.SymbolFlags.Value) !== 0 && checker.getTypeOfSymbolAtLocation(symbol, node).getConstructSignatures().length > 0;
}

/** Whether writing the class's bare name would omit a type argument: some type parameter has no default in any merged declaration. */
function hasRequiredTypeParameter(symbol: ts.Symbol): boolean {
  const lists = (symbol.declarations ?? [])
    .filter((item): item is ts.ClassLikeDeclaration | ts.InterfaceDeclaration => ts.isClassLike(item) || ts.isInterfaceDeclaration(item))
    .map((item) => item.typeParameters ?? []);
  const count = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: count }, (_, index) => lists.some((list) => { const parameter = list[index]; return parameter !== undefined && ts.typeParameterDefault(parameter) !== undefined; })).some((defaulted) => !defaulted);
}

function rejectAmbiguousGeneratedModelUnion(
  descriptor: Extract<ModelConversionDescriptor, { readonly kind: 'union' }>,
  context: TypeAnalysisContext,
): void {
  const generated = descriptor.variants.filter((item) => item.kind === 'generated-model');
  if (generated.length > 1) {
    throw diagnostic(
      context.sourceFile,
      context.declaration,
      '1030',
      `Generated model union in ${context.name} has multiple generated model alternatives. Add a single generated branch with a uniquely tagged object alternative.`,
    );
  }
  if (generated.length !== 1) return;
  const alternatives = descriptor.variants.filter((item) => item.kind !== 'generated-model');
  // A declared tag table leaves the array to its JSON type: only an object value reaches the model.
  if (alternatives.some((item) =>
    item.kind === 'any'
      || item.kind === 'unknown'
      || (item.kind === 'array' && descriptor.discriminator === undefined)
      || item.kind === 'intersection'
  )) {
    throw diagnostic(
      context.sourceFile,
      context.declaration,
      '1030',
      `Generated model union in ${context.name} has an ambiguous object alternative. Use a primitive or a uniquely tagged object branch.`,
    );
  }
}

/** A type that holds other types: an object, an array, a tuple, a union or an intersection. */
function isStructured(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.Object) !== 0 || type.isUnion() || type.isIntersection();
}

/** An intersection of plain object types, which `describe` reads as one merged object. */
function isObjectLikeIntersection(checker: ts.TypeChecker, type: ts.Type): boolean {
  return type.isIntersection()
    && type.types.length > 0
    && type.types.every((member) =>
      (member.flags & ts.TypeFlags.Object) !== 0
      && !checker.isArrayType(member)
      && !checker.isTupleType(member)
      && member.getCallSignatures().length === 0
      && member.getConstructSignatures().length === 0,
    );
}

/** A plain object type whose every property is a brand (`{ readonly __brand: 'Timestamp' }`, `{ __brand?: never }`): a type-only mark, no data. */
function isBrandMember(checker: ts.TypeChecker, type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0 || checker.isArrayType(type) || checker.isTupleType(type)) return false;
  const properties = checker.getPropertiesOfType(type);
  return properties.length > 0 && type.getCallSignatures().length === 0 && type.getConstructSignatures().length === 0
    && properties.every((property) => isBrandPropertyName(property.getName()));
}

/** The members of an intersection that carry data: the brand members drop out. */
function dataMembers(checker: ts.TypeChecker, type: ts.Type): readonly ts.Type[] {
  return type.isIntersection() ? type.types.filter((member) => !isBrandMember(checker, member)) : [type];
}

/** The built-in class that `type` is, with only brands beside it (`Date & { readonly __brand: 'Timestamp' }`), or undefined. */
function builtinClassOf(checker: ts.TypeChecker, type: ts.Type): BuiltinClass | undefined {
  const members = dataMembers(checker, type);
  const [only] = members;
  return members.length === 1 ? findBuiltinClass(only) : undefined;
}

/**
 * The built-in class or bigint that golem converts by its own rule in an intersection with an object type, such as `Date & TModel`.
 * An intersection is AND, and no value is both a class instance and an object, so the field has no valid value. A brand is no object.
 */
function scalarIntersectedWithObject(checker: ts.TypeChecker, type: ts.Type): string | undefined {
  if (!type.isIntersection()) return undefined;
  const members = dataMembers(checker, type);
  const scalar = members.map((member) => isBigIntValueType(member) ? 'bigint' : findBuiltinClass(member)?.qualifiedName).find((name) => name !== undefined);
  const object = members.some((member) => (member.flags & ts.TypeFlags.Object) !== 0 && findBuiltinClass(member) === undefined);
  return object ? scalar : undefined;
}

/**
 * The name of the type alias that the user wrote for a type: a concrete alias with no type parameters, declared outside
 * a declaration file (`Record` and `Partial` never name). A generic alias or no alias has none.
 */
function userAliasName(type: ts.Type): string | undefined {
  const declaration = type.aliasSymbol?.declarations?.find(ts.isTypeAliasDeclaration);
  return declaration ? aliasProjectionName(declaration) : undefined;
}

/**
 * How many different instances of one generic declaration a walk may hold at once. A type that makes a new type argument on each
 * level never repeats, so the walk stops when the next instance would be one more than this. It is golem's own bound; the
 * `maxExpansionDepth` option of `descriptorBuilder` sets another.
 */
const DEFAULT_MAX_EXPANSION_DEPTH = 100;

/**
 * The name of the interface, class or generic type alias that declares a type. A recursive type with no concrete alias takes it,
 * so every lap of the cycle names the projection the same and the second lap ends in a reference.
 */
function declaredTypeName(type: ts.Type): string | undefined {
  const name = (type.aliasSymbol ?? type.getSymbol())?.getName();
  return name === undefined || name.startsWith('__') ? undefined : name;
}

/** The `any` of a type that did not resolve, such as a failed import. */
export function isErrorAny(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.Any) !== 0
    && type.aliasSymbol !== undefined
    && (type.aliasSymbol.flags & ts.SymbolFlags.Transient) !== 0;
}

/**
 * The single model whose fields are mutually assignable with a type.  This
 * compares against every specification, so callers evaluate it only on the
 * branches that consume it and memoize it per builder.
 */
function uniqueStructuralModel(
  checker: ts.TypeChecker,
  type: ts.Type,
  specifications: readonly ModelSpecification[],
): ModelSpecification | undefined {
  const matches = specifications.filter((specification) => (
    checker.isTypeAssignableTo(type, specification.fieldsType)
    && checker.isTypeAssignableTo(specification.fieldsType, type)
  ));
  return matches.length === 1 ? matches[0] : undefined;
}

function modelSpecificationForType(
  checker: ts.TypeChecker,
  type: ts.Type,
  specifications: readonly ModelSpecification[],
): ModelSpecification | undefined {
  const symbol = resolveSymbol(checker, type.aliasSymbol ?? type.getSymbol?.());
  const declaration = symbol?.declarations?.find(ts.isTypeAliasDeclaration);
  if (!declaration) return undefined;
  return specifications.find((specification) => specification.declaration === declaration);
}

function isPhantomTagType(checker: ts.TypeChecker, type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  return checker.getPropertiesOfType(type).some((property) => isGolemTagKey(checker, property));
}

/** Whether a type node names a type parameter anywhere inside: the node is then the uninstantiated declaration, not the type of the use. */
function holdsTypeParameter(checker: ts.TypeChecker, node: ts.Node): boolean {
  if (ts.isTypeReferenceNode(node) && (checker.getTypeFromTypeNode(node).flags & ts.TypeFlags.TypeParameter) !== 0) return true;
  return ts.forEachChild(node, (child) => holdsTypeParameter(checker, child) ? true : undefined) === true;
}

/**
 * The members of an intersection that carry data: the tag and brand members drop out. A scalar beside an object keeps only the scalar,
 * since the object is a brand that is not spelled `__brand` (`string & { _brand: 'Id' }`).
 */
function taggedDataMembers(checker: ts.TypeChecker, type: ts.Type): readonly ts.Type[] {
  if (!type.isIntersection()) return [type];
  const members = type.types.filter((member) => !isPhantomTagType(checker, member) && !isBrandMember(checker, member));
  const scalars = members.filter((member) => (member.flags & ts.TypeFlags.Object) === 0);
  return scalars.length > 0 ? scalars : members;
}

/** The value type of the index signature of an object: its JSON keys are strings, so a `number` signature describes the values like a `string` one. */
function indexValueType(checker: ts.TypeChecker, type: ts.Type): ts.Type | undefined {
  return checker.getIndexTypeOfType(type, ts.IndexKind.String) ?? checker.getIndexTypeOfType(type, ts.IndexKind.Number);
}

function stripPhantomIntersection(
  checker: ts.TypeChecker,
  type: ts.Type,
  metadata: TagMetadata,
): ts.Type {
  if (!hasTagMetadata(metadata)) return type;
  if (!type.isIntersection()) return type;
  const members = taggedDataMembers(checker, type);
  return members.length === 1 ? members[0] : type;
}

function assertSerdeCompatibility(
  checker: ts.TypeChecker,
  serde: InternalSerdeBinding,
  modelType: ts.Type,
  context: TypeAnalysisContext,
): void {
  const checks: readonly [ts.Type, ts.Type, string][] = [
    [modelType, serde.modelType, 'serialize parameter'],
    [serde.serializeType, serde.wireType, 'serialize result'],
    [serde.deserializeType, modelType, 'deserialize result'],
  ];
  for (const [source, target, role] of checks) {
    if (!checker.isTypeAssignableTo(source, target)) {
      throw diagnostic(
        context.sourceFile,
        context.declaration,
        '1049',
        `Serde ${role} is incompatible with ${context.name}: ${checker.typeToString(source)} is not assignable to ${checker.typeToString(target)}.`,
      );
    }
  }
}

function assertValidationCompatibility(
  checker: ts.TypeChecker,
  validations: readonly ValidationBinding[],
  modelType: ts.Type,
  context: TypeAnalysisContext,
): void {
  for (const validation of validations) {
    if (!checker.isTypeAssignableTo(modelType, validation.parameterType)) {
      throw diagnostic(
        context.sourceFile,
        context.declaration,
        '1050',
        `Validation parameter is incompatible with ${context.name}: ${checker.typeToString(modelType)} is not assignable to ${checker.typeToString(validation.parameterType)}.`,
      );
    }
  }
}

type ConstraintFamily = 'number' | 'string' | 'array' | 'object';

/** The `Format` names that validate a number. `validation-formats.ts` checks them; every other name checks a string. */
const NUMBER_FORMATS: ReadonlySet<string> = new Set(['int32', 'int64', 'float', 'double']);

function constraintFamily(constraint: ModelConstraint): ConstraintFamily | undefined {
  switch (constraint.kind) {
    case 'integer':
    case 'minimum':
    case 'maximum':
    case 'exclusiveMinimum':
    case 'exclusiveMaximum':
    case 'multipleOf':
      return 'number';
    case 'format':
      return NUMBER_FORMATS.has(constraint.value) ? 'number' : 'string';
    case 'minLength':
    case 'maxLength':
    case 'pattern':
      return 'string';
    case 'minItems':
    case 'maxItems':
    case 'items':
    case 'unevaluatedItems':
    case 'contains':
    case 'minContains':
    case 'maxContains':
    case 'uniqueItems':
      return 'array';
    case 'minProperties':
    case 'maxProperties':
    case 'propertyNames':
    case 'patternProperties':
    case 'additionalProperties':
    case 'unevaluatedProperties':
    case 'dependentRequired':
    case 'dependentSchemas':
      return 'object';
    // A value or composition keyword holds for a value of any type, so it names no family.
    case 'enum':
    case 'not':
    case 'oneOf':
    case 'allOf':
    case 'ifThenElse':
      return undefined;
    default: return assertNever(constraint);
  }
}

function supportsConstraintFamily(
  checker: ts.TypeChecker,
  type: ts.Type,
  family: ConstraintFamily,
  seen = new Set<ts.Type>(),
): boolean {
  if (seen.has(type)) return true;
  seen.add(type);

  // A tag on any/unknown is an explicit constraint.  It must be retained in
  // the descriptor without pretending that the value has the tag's schema
  // family.  JSON Schema will then apply the constraint only where it has a
  // meaningful keyword, while other values remain admitted by any/unknown.
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0) return true;
  if ((type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return true;
  if (type.isUnion()) return type.types.every((member) => supportsConstraintFamily(checker, member, family, seen));
  if (type.isIntersection()) return taggedDataMembers(checker, type).every((member) => supportsConstraintFamily(checker, member, family, seen));

  switch (family) {
    case 'number': return (type.flags & ts.TypeFlags.NumberLike) !== 0;
    case 'string': return (type.flags & ts.TypeFlags.StringLike) !== 0;
    case 'array': return checker.isArrayType(type) || checker.isTupleType(type);
    case 'object': return (type.flags & ts.TypeFlags.Object) !== 0
      && !checker.isArrayType(type)
      && !checker.isTupleType(type)
      && type.getCallSignatures().length === 0
      && type.getConstructSignatures().length === 0;
  }
}

function assertConstraintCompatibility(
  checker: ts.TypeChecker,
  constraints: readonly ModelConstraint[],
  valueType: ts.Type,
  context: TypeAnalysisContext,
  representation: 'model' | 'wire',
): void {
  const hasContains = constraints.some((constraint) => constraint.kind === 'contains');
  for (const constraint of constraints) {
    if ((constraint.kind === 'minContains' || constraint.kind === 'maxContains') && !hasContains) {
      throw diagnostic(
        context.sourceFile,
        context.declaration,
        '1051',
        `${constraint.kind === 'minContains' ? 'MinContains' : 'MaxContains'} requires a Contains constraint on the same ${representation} value.`,
      );
    }
  }
  const families = new Set<ConstraintFamily>();
  for (const constraint of constraints) {
    const family = constraintFamily(constraint);
    if (family) families.add(family);
  }
  for (const family of families) {
    if (supportsConstraintFamily(checker, valueType, family)) continue;
    throw diagnostic(
      context.sourceFile,
      context.declaration,
      '1051',
      `Constraint on the ${representation} value requires ${family === 'array' || family === 'object' ? 'an' : 'a'} ${family} type, but ${context.name} resolves to ${checker.typeToString(valueType)}.`,
    );
  }
}

function typeArgumentNode(node: ts.TypeNode | undefined, index: number): ts.TypeNode | undefined {
  while (node && ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) node = node.type;
  return node && ts.isTypeReferenceNode(node) ? node.typeArguments?.[index] : undefined;
}

function arrayItemNameNode(node: ts.TypeNode | undefined): ts.TypeNode | undefined {
  while (node && ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) node = node.type;
  return node && ts.isArrayTypeNode(node) ? node.elementType : typeArgumentNode(node, 0);
}

function tupleElementNode(node: ts.TypeNode | undefined, index: number): ts.TypeNode | undefined {
  while (node && ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) node = node.type;
  if (!node || !ts.isTupleTypeNode(node)) return typeArgumentNode(node, index);
  let item = node.elements[index];
  if (!item) return undefined;
  if (ts.isNamedTupleMember(item)) item = item.dotDotDotToken && ts.isArrayTypeNode(item.type) ? item.type.elementType : item.type;
  if (ts.isOptionalTypeNode(item)) item = item.type;
  if (ts.isRestTypeNode(item)) item = ts.isArrayTypeNode(item.type) ? item.type.elementType : item.type;
  return item;
}

function indexValueNode(node: ts.TypeNode | undefined): ts.TypeNode | undefined {
  if (node && ts.isMappedTypeNode(node)) return node.type;
  if (node && ts.isTypeLiteralNode(node)) return node.members.find(ts.isIndexSignatureDeclaration)?.type;
  return undefined;
}

/** The text of a name as a regular expression that matches that text only. */
function escapedKeyText(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

/** Whether `type` is a template literal type (`id_${string}`), which holds its holes in `types`. */
function isTemplateLiteralType(type: ts.Type): type is ts.TemplateLiteralType {
  return (type.flags & ts.TypeFlags.TemplateLiteral) !== 0;
}

/**
 * The expression for one template literal type (`id_${string}`), a key type or a field type, or undefined for a shape it cannot state exactly: only `string` holes can.
 * The one place that decides which holes a pattern states, so a key and a field read a template alike.
 */
function templateExpression(type: ts.TemplateLiteralType): string | undefined {
  if (!type.types.every((hole) => (hole.flags & ts.TypeFlags.String) !== 0)) return undefined;
  return type.texts.map(escapedKeyText).join('[\\s\\S]*');
}

/** The name of a field for a message: `Field "id" of TItem`, or the model alone when no field is being described. */
function fieldLabel(context: TypeAnalysisContext): string {
  return context.field ? `Field "${context.field}" of ${context.name}` : context.name;
}

/** The text of a key that a `number` index signature admits: a JSON number written as a property name. */
const NUMBER_KEY_EXPRESSION = '-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?';

/**
 * The pattern every key of `type` must match, from its index signatures that are keyed by template literal types: undefined when
 * the keys are unrestricted (a `string` key, or no signature), null when a key type cannot be stated as one exact pattern. Declared
 * property names are keys too, so a pattern lets them through.
 */
function indexKeyPattern(checker: ts.TypeChecker, type: ts.Type, declaredNames: readonly string[]): string | null | undefined {
  const expressions: string[] = [];
  let numbered = false;
  for (const { keyType } of checker.getIndexInfosOfType(type)) {
    if ((keyType.flags & ts.TypeFlags.String) !== 0) return undefined;
    if ((keyType.flags & ts.TypeFlags.Number) !== 0) numbered = true;
    if ((keyType.flags & ts.TypeFlags.StringLike) === 0) continue;
    const expression = isTemplateLiteralType(keyType) ? templateExpression(keyType) : undefined;
    if (expression === undefined) return null;
    expressions.push(expression);
  }
  if (expressions.length === 0 && !numbered) return undefined;
  return `^(?:${[...expressions, ...(numbered ? [NUMBER_KEY_EXPRESSION] : []), ...declaredNames.map(escapedKeyText)].join('|')})$`;
}

/**
 * What an `AdditionalProperties<V>` tag says about the other keys: `false` when none is allowed, the descriptor of V
 * when they are values of type V (converted like the values of an index signature), `true` when V is `unknown` or `any`
 * (the values are copied as they are), and `undefined` when the object has no such tag.
 */
function additionalPropertiesFromTags(
  constraints: readonly ModelConstraint[],
): boolean | ModelConversionDescriptor | undefined {
  const additional = constraints.find((constraint) => constraint.kind === 'additionalProperties');
  if (!additional || additional.kind !== 'additionalProperties') return undefined;
  const schema = additional.schema;
  if (schema === false) return false;
  if (isDescriptor(schema)) {
    if (schema.kind === 'never' || schema.kind === 'undefined') return false;
    if (schema.kind !== 'unknown' && schema.kind !== 'any') return schema;
  }
  return true;
}

/** Whether a constraint's schema value is a model descriptor (an object with a `kind`) and no JSON schema. */
function isDescriptor(schema: ConstraintSchemaValue): schema is ModelConversionDescriptor {
  return typeof schema === 'object' && schema !== null && 'kind' in schema && typeof schema.kind === 'string';
}

function withMetadata(
  descriptor: ModelConversionDescriptor,
  metadata: TagMetadata,
): ModelConversionDescriptor {
  if (!hasDescriptorTags(metadata)) return descriptor;
  return {
    ...descriptor,
    ...(metadata.validations.length ? { validations: metadata.validations } : {}),
    ...(metadata.serde ? { serde: metadata.serde } : {}),
    ...(metadata.constraints.length ? { constraints: metadata.constraints } : {}),
  };
}

/** The one tag key a union declares: on the union itself, or on its variants when `| null` keeps the tag inside a member. */
function unionTag(
  context: TypeAnalysisContext,
  at: ts.Node,
  onUnion: { readonly key: string; readonly defaultType?: ts.Type } | undefined,
  onVariants: readonly ({ readonly key: string; readonly defaultType?: ts.Type } | undefined)[],
): { readonly key: string; readonly defaultType?: ts.Type } | undefined {
  const tags = [...(onUnion === undefined ? [] : [onUnion]), ...onVariants.filter((tag): tag is NonNullable<typeof tag> => tag !== undefined)];
  const keys = new Set(tags.map((tag) => tag.key));
  if (keys.size > 1) throw diagnostic(context.sourceFile, at, '1051', `Conflicting Discriminator tags: ${[...keys].map((key) => `'${key}'`).join(' and ')}. A union has one tag key.`);
  const defaultType = tags.find((tag) => tag.defaultType !== undefined)?.defaultType;
  return tags[0] === undefined ? undefined : { key: tags[0].key, ...(defaultType ? { defaultType } : {}) };
}

function discriminatorPlacementMessage(context: TypeAnalysisContext, resolved: string): string {
  return `Discriminator on the model value requires a union of two or more object types, but ${context.name} resolves to ${resolved}.`;
}

function isObjectLikeVariant(descriptor: ModelConversionDescriptor): boolean {
  return descriptor.kind === 'object' || descriptor.kind === 'reference' || descriptor.kind === 'generated-model';
}

/** The value of a string, number or boolean literal type, or undefined for another type. */
function literalTypeValue(checker: ts.TypeChecker, type: ts.Type): DiscriminatorValue | undefined {
  if (ts.isStringLiteralType(type) || ts.isNumberLiteralType(type)) return type.value;
  if (type.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(type) === 'true';
  return undefined;
}

/** The required literal values of `key` on a variant type: its tag values, or undefined when the key is missing, optional or not a literal. */
function requiredLiteralValues(checker: ts.TypeChecker, variant: ts.Type, key: string, at: ts.Node): DiscriminatorValue[] | undefined {
  const property = checker.getPropertyOfType(variant, key);
  if (!property || (property.flags & ts.SymbolFlags.Optional) !== 0) return undefined;
  const type = checker.getTypeOfSymbolAtLocation(property, at);
  const members = type.isUnion() ? type.types : [type];
  const values: DiscriminatorValue[] = [];
  for (const member of members) {
    const value = literalTypeValue(checker, member);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

/**
 * The tag table of a union that declares its key: each variant's required literal values at `key`, in the variant order of the
 * descriptor. A variant that is no object (`null`, a scalar, an array or a tuple) carries no values: the JSON type selects it. An
 * object-like variant without a required literal, or a value two variants share, stops with RUNM1087.
 */
function declaredTagTable(
  checker: ts.TypeChecker,
  { key, defaultType }: { readonly key: string; readonly defaultType?: ts.Type },
  entries: readonly { readonly type: ts.Type; readonly descriptor: ModelConversionDescriptor }[],
  context: TypeAnalysisContext,
  at: ts.Node,
): UnionDiscriminator {
  if (entries.filter((entry) => isObjectLikeVariant(entry.descriptor)).length < 2) {
    throw diagnostic(context.sourceFile, at, '1051', discriminatorPlacementMessage(context, entries.map((entry) => untaggedTypeText(checker, entry.type)).join(' | ')));
  }
  const nameOf = ({ type, descriptor }: (typeof entries)[number]): string => descriptor.kind === 'reference' ? descriptor.name : untaggedTypeText(checker, type);
  // The declared default is the variant that is the `Default` type; it alone may lack the key, and it must not carry it.
  const defaultIndex = defaultType === undefined ? undefined : entries.findIndex(({ type }) => type === defaultType
    || (checker.isTypeAssignableTo(type, defaultType) && checker.isTypeAssignableTo(defaultType, type)));
  if (defaultType !== undefined && (defaultIndex === undefined || defaultIndex < 0)) {
    throw diagnostic(context.sourceFile, at, '1051', `Discriminator<'${key}', ${checker.typeToString(defaultType)}> in ${context.name} names a default that is not a variant of the union. Name one of its variants: ${entries.map(nameOf).join(', ')}.`);
  }
  if (defaultType !== undefined && defaultIndex !== undefined && !isObjectLikeVariant(entries[defaultIndex].descriptor)) {
    throw diagnostic(context.sourceFile, at, '1051', `Discriminator<'${key}', ${checker.typeToString(defaultType)}> in ${context.name} names a default that is no object. The default is the object variant that has no tag; a scalar, array or null variant is chosen by its JSON type, so name an object variant or remove the default.`);
  }
  if (defaultIndex !== undefined && checker.getPropertyOfType(entries[defaultIndex].type, key)) {
    throw diagnostic(context.sourceFile, at, '1051', `The default variant ${nameOf(entries[defaultIndex])} of Discriminator<'${key}'> in ${context.name} has a "${key}" property itself. The default is the variant that has no tag, so name another variant or rename the property.`);
  }
  const owners = new Map<DiscriminatorValue, string>();
  const variants = entries.map((entry, position) => {
    const { type, descriptor } = entry;
    // A scalar, array or tuple beside the objects converts by its JSON type, as the default does; only an object-like variant needs the key.
    if (descriptor.kind === 'null' || descriptor.kind === 'undefined' || position === defaultIndex || !isObjectLikeVariant(descriptor)) return { values: [] };
    const name = nameOf(entry);
    const values = requiredLiteralValues(checker, type, key, at);
    if (!values) {
      throw diagnostic(context.sourceFile, at, '1087', `Union variant ${name} in ${context.name} has no required literal property "${key}", the tag key that Discriminator<'${key}'> declares. Give ${name} a required "${key}" property with a literal type, such as \`${key}: 'a'\`.`);
    }
    for (const value of values) {
      const owner = owners.get(value);
      if (owner !== undefined) {
        throw diagnostic(context.sourceFile, at, '1087', `Union variants ${owner} and ${name} in ${context.name} share the "${key}" value ${JSON.stringify(value)}. Give each variant its own "${key}" value.`);
      }
      owners.set(value, name);
    }
    return { values };
  });
  return { propertyName: key, variants, ...(defaultIndex === undefined ? {} : { defaultVariant: defaultIndex }) };
}

/**
 * Rule: a union of two or more object-like variants declares its tag key. Golem never finds the key in the variants, so an
 * untagged union stops here with RUNM1080, at every position, whatever the variants convert. A variant with its own serde pair is no object,
 * a union of types that only default library files declare (`ArrayBuffer | SharedArrayBuffer`) is not the user's union, and a union in
 * a controller DTO class field (`context.dto`) is the controller framework's own to document: no model converts it.
 */
function rejectUntaggedObjectUnion(
  checker: ts.TypeChecker,
  entries: readonly { readonly type: ts.Type; readonly descriptor: ModelConversionDescriptor }[],
  context: TypeAnalysisContext,
  at: ts.Node,
  isDefaultLibraryFile: (file: ts.SourceFile) => boolean,
): void {
  if (context.dto || entries.every(({ type }) => isDeclaredByDefaultLibrary(type.getSymbol(), isDefaultLibraryFile))) return;
  const objects = entries.filter(({ descriptor }) => isObjectLikeVariant(descriptor) && descriptor.serde === undefined);
  if (objects.length < 2) return;
  const names = objects.map(({ type, descriptor }) => descriptor.kind === 'reference' ? descriptor.name
    : descriptor.kind === 'generated-model' ? descriptor.id : checker.typeToString(type));
  const sdkModels = objects.flatMap(({ descriptor }) => descriptor.kind === 'generated-model' ? [descriptor.id] : []);
  const defaultHint = sdkModels.length > 0 ? ` For an SDK model that has no such property, name it as the default: \`Discriminator<'kind', ${sdkModels[0]}>\`.` : '';
  throw diagnostic(context.sourceFile, at, '1080', `Union in ${context.name} has ${objects.length} object variants (${names.join(' | ')}) and does not declare its tag key. Give each variant a required literal property such as \`kind: 'a'\`, and add \`& Discriminator<'kind'>\` to the union.${defaultHint}`);
}

/** The type a mapped projection reads its members from: `Customer` in `Pick<Customer, 'name'>` or in `{ [K in 'name']: Customer[K] }`. */
function projectedSourceType(checker: ts.TypeChecker, type: ts.Type): ts.Type | undefined {
  const aliased = type.aliasTypeArguments?.[0];
  if (aliased) return aliased;
  const template = type.getSymbol()?.declarations?.find(ts.isMappedTypeNode)?.type;
  return template && ts.isIndexedAccessTypeNode(template) ? checker.getTypeFromTypeNode(template.objectType) : undefined;
}

const SHOWN_TEXT_LENGTH = 60;

/** The source text of `node` on one line, cut after SHOWN_TEXT_LENGTH characters. */
function shortenedText(node: ts.Node): string {
  const text = node.getText(node.getSourceFile()).replace(/\s+/g, ' ');
  return text.length > SHOWN_TEXT_LENGTH ? `${text.slice(0, SHOWN_TEXT_LENGTH - 1)}…` : text;
}

/** What every `describeType` call shares: the checker, the job's settings, and the projection and cycle names minted so far. */
interface DescribeScope {
  readonly checker: ts.TypeChecker;
  readonly specifications: readonly ModelSpecification[];
  readonly manifestIndex: ManifestIndex;
  readonly allowAny: boolean;
  readonly allowUnresolved: boolean;
  readonly boundary: ModelBoundary | undefined;
  readonly typeErrorAt: ((node: ts.Node) => string | undefined) | undefined;
  readonly isDefaultLibraryFile: (file: ts.SourceFile) => boolean;
  /** The functions that the tags of the program write, read on the first tag that needs them. */
  readonly functionIndex: () => FunctionIndex;
  readonly modelSources: ReadonlySet<string> | undefined;
  readonly stableIdentityRoot: string;
  readonly modelNames: ReadonlyMap<ModelSpecification['declaration'], string>;
  readonly modelLocations: ReadonlyMap<string, string>;
  readonly projections: Map<string, ModelConversionDescriptor>;
  readonly projectionCache: Map<ts.Type, Map<string, string>>;
  readonly projectionOwners: Map<string, ts.Type>;
  readonly projectionSources: Map<string, string>;
  readonly cycleStems: Map<ts.Type, string>;
  readonly declaredVariants: Set<ts.Type>;
  readonly companionOf: (sourceFile: string) => string;
  readonly modelNameOf: (declaration: ts.TypeAliasDeclaration) => string | undefined;
  readonly sourceLocation: (at: ts.Node) => string;
  readonly claimHeadName: (type: ts.Type, stem: string, suffix: string) => string;
  readonly isCycleHead: (type: ts.Type, location: ts.Node) => boolean;
  readonly rejectUnlessAllowAny: (context: TypeAnalysisContext, kind: 'any' | 'unknown') => void;
  readonly modelOf: (type: ts.Type, request: ModelRequest) => ModelLookup;
  readonly modelValidates: (context: TypeAnalysisContext) => boolean;
  /** The `describe` of the builder: every child type is described through it. */
  readonly describe: (
    type: ts.Type,
    context: TypeAnalysisContext,
    seen?: ReadonlySet<ts.Type>,
    node?: ts.TypeNode,
    representation?: 'model' | 'wire',
    provenanceNode?: ts.TypeNode,
    substitutions?: TypeSubstitutions,
    nameHint?: string,
    nameNode?: ts.TypeNode,
    tagSources?: readonly ts.Node[],
  ) => ModelConversionDescriptor;
}

/** What `modelOf` is told about the type it looks up. */
interface ModelRequest {
  /** The authored type node, when the type has one. */
  readonly node: ts.TypeNode | undefined;
  /** The type is the fields type of the model being described, which is no model of its own. */
  readonly isRoot: boolean;
  /** A `TSerde` tag is on the type, so a bigint or class value converts by its codec. */
  readonly serde: boolean;
}

/** The model a type stands for, with the evidence `modelOf` read. */
interface ModelLookup {
  readonly provenance: ReturnType<typeof fieldProvenance>;
  readonly projection: boolean;
  readonly candidates: readonly ModelSpecification[];
  readonly classMatch: ModelSpecification | undefined;
  readonly model: ModelSpecification | undefined;
}

/** The arguments of one `describeType` call. */
interface DescribeInput {
  readonly originalType: ts.Type;
  readonly context: TypeAnalysisContext;
  readonly seen: ReadonlySet<ts.Type>;
  readonly node: ts.TypeNode | undefined;
  readonly representation: 'model' | 'wire';
  readonly provenanceNode: ts.TypeNode | undefined;
  readonly substitutions: TypeSubstitutions;
  readonly nameHint: string;
  readonly nameNode: ts.TypeNode | undefined;
  /** Nodes beside `node` that write the functions of the tags on the type: the declarations that a mapped type copied, the wire parameter of a serde. */
  readonly tagSources: readonly ts.Node[];
}

/** One `describeType` call after its tags are read: the substituted nodes, the tag metadata, and `type`, the type the walk describes. */
interface DescribeCall extends DescribeInput {
  readonly childNode: ts.TypeNode | undefined;
  readonly childSubstitutions: TypeSubstitutions;
  readonly tagContext: Parameters<typeof analyzeNode>[0];
  readonly analysis: ReturnType<typeof analyzeNode>;
  readonly metadata: InternalTagMetadata;
  readonly type: ts.Type;
}

/** What the steps before the shape settle: whether the type is a projection of a model, the name of a projection or cycle head, and the intersection kind. */
interface ShapeFacts {
  readonly projection: boolean;
  readonly projectionName: string | undefined;
  readonly objectLikeIntersection: boolean;
}

/** A field of an object type. `absent`: a projection picked it from a source type that has no such member. */
type ObjectMember =
  | { readonly kind: 'declared'; readonly name: string; readonly property: ts.Symbol }
  | { readonly kind: 'absent'; readonly name: string; readonly property: ts.Symbol; readonly source: ts.Type };

function projectionReference(name: string): ModelConversionDescriptor {
  return { kind: 'reference', name, projection: true };
}

function isUnionOrParenUnion(node: ts.TypeNode | undefined): boolean {
  while (node && ts.isParenthesizedTypeNode(node)) node = node.type;
  return node !== undefined && ts.isUnionTypeNode(node);
}

function isStringType(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.String) !== 0
    || (type.isIntersection() && type.types.some((member) => (member.flags & ts.TypeFlags.String) !== 0));
}

function collectSyntacticUnionArms(
  checker: ts.TypeChecker,
  root: ts.TypeNode,
  substitutions: TypeSubstitutions,
): readonly ts.TypeNode[] {
  const arms: ts.TypeNode[] = [];
  const visit = (
    current: ts.TypeNode,
    currentSubstitutions: TypeSubstitutions,
    seenAliases: ReadonlySet<ts.TypeAliasDeclaration>,
  ): void => {
    const substituted = substituteTypeNode(checker, current, currentSubstitutions) ?? current;
    if (ts.isParenthesizedTypeNode(substituted)) {
      visit(substituted.type, currentSubstitutions, seenAliases);
      return;
    }
    if (ts.isUnionTypeNode(substituted)) {
      for (const member of substituted.types) {
        visit(member, currentSubstitutions, seenAliases);
      }
      return;
    }
    if (ts.isTypeReferenceNode(substituted)) {
      const symbol = resolveSymbol(checker, checker.getSymbolAtLocation(substituted.typeName));
      const declaration = symbol?.declarations?.find(ts.isTypeAliasDeclaration);
      if (declaration && !seenAliases.has(declaration)) {
        const resolved = instantiatedTypeSource(checker, substituted, currentSubstitutions);
        if (resolved.node && isUnionOrParenUnion(resolved.node)) {
          const nextSeen = new Set(seenAliases);
          nextSeen.add(declaration);
          visit(resolved.node, resolved.substitutions, nextSeen);
          return;
        }
      }
    }
    arms.push(substituted);
  };
  visit(root, substitutions, new Set());
  return arms;
}

function assertNoCollapsedStringSerdeUnion(
  checker: ts.TypeChecker,
  context: TypeAnalysisContext,
  node: ts.TypeNode | undefined,
  inspectNode: ts.TypeNode | undefined,
  substitutions: TypeSubstitutions,
): void {
  if (!inspectNode) return;
  const arms = collectSyntacticUnionArms(checker, inspectNode, substitutions);
  if (arms.length < 2) return;
  let hasPlainString = false;
  let taggedArm: ts.TypeNode | undefined;
  for (const arm of arms) {
    const armType = checker.getTypeFromTypeNode(arm);
    const hasSerde = carriesSerdeTag(checker, armType);
    if (!hasSerde && (armType.flags & ts.TypeFlags.String) !== 0) {
      hasPlainString = true;
    } else if (hasSerde && isStringType(armType)) {
      taggedArm ??= arm;
    }
    if (hasPlainString && taggedArm) {
      const at = node && node.getSourceFile() === context.sourceFile ? node : context.declaration;
      const taggedName = taggedArm.getText(taggedArm.getSourceFile()).trim();
      throw diagnostic(
        context.sourceFile,
        at,
        '1095',
        `Union string | ${taggedName} collapses to string and erases TSerde; use ${taggedName} directly or ${taggedName} | null.`,
      );
    }
  }
}

/** Read the tags of the type once: the nodes and substitutions the children use, the tag metadata, and the type to describe. */
function openDescribeCall(scope: DescribeScope, input: DescribeInput): DescribeCall {
  const { checker, modelSources, stableIdentityRoot, companionOf, describe, isDefaultLibraryFile, functionIndex } = scope;
  const { originalType, context, seen, representation, provenanceNode, substitutions, nameHint, nameNode, tagSources } = input;
  const node = substituteTypeNode(checker, input.node, substitutions);
  const instantiated = instantiatedTypeSource(checker, node ?? provenanceNode, substitutions);
  const childNode = instantiated.node;
  const childSubstitutions = instantiated.substitutions;
  const inspectNode = childNode ?? node ?? provenanceNode;
  if (inspectNode !== undefined) {
    assertNoCollapsedStringSerdeUnion(checker, context, node, inspectNode, childSubstitutions);
  }
  const tagContext = {
    checker,
    sourceFile: context.sourceFile,
    identityRoot: stableIdentityRoot,
    isDefaultLibraryFile,
    importer: companionOf(context.sourceFile.fileName),
    ...(modelSources ? { isModelSource: (filename: string) => modelSources.has(filename) } : {}),
    functionIndex,
    diagnostic: (tagNode: ts.Node, code: string, message: string) =>
      diagnostic(context.sourceFile, tagNode, code, message),
    describeSchema: (schemaType: ts.Type, schemaNode: ts.TypeNode | undefined) =>
      describe(schemaType, { ...context, exact: false, schemaData: true }, seen, schemaNode, representation, undefined, undefined, nameHint),
  };
  // Analyze checker types even when a child has no corresponding AST node
  // (for example the Date branch of `Date | undefined`). A union variant reads the authored member that names it.
  const analysis = analyzeNode(tagContext, originalType, node ?? nameNode, tagSources);
  let metadata: InternalTagMetadata = analysis.metadata;
  if (metadata.serde && !metadata.serde.wireDescriptor) {
    const wireDescriptor = describe(metadata.serde.wireType, context, seen, undefined, 'wire', undefined, undefined, nameHint, undefined, metadata.serde.wireNodes);
    metadata = {
      ...metadata,
      serde: { ...metadata.serde, wireDescriptor },
    };
  }
  // A Discriminator tag alone leaves the checker's own type: the union keeps its alias, which names a recursive union once.
  const type = stripPhantomIntersection(
    checker,
    hasDescriptorTags(metadata) && analysis.baseNode && !holdsTypeParameter(checker, analysis.baseNode)
      ? checker.getTypeFromTypeNode(analysis.baseNode)
      : originalType,
    metadata,
  );
  return { ...input, context, node, childNode, childSubstitutions, tagContext, analysis, metadata, type };
}

/** Stop on a tag that does not fit the type it sits on, before the type is described. */
function assertTagsFit(scope: DescribeScope, call: DescribeCall): void {
  const { checker, declaredVariants } = scope;
  const { originalType, context, representation, node, metadata, type } = call;
  if (metadata.constraints.length > 0 && (type.flags & ts.TypeFlags.TypeParameter) === 0) {
    assertConstraintCompatibility(checker, metadata.constraints, type, context, representation);
  }

  if (metadata.validations.length > 0 && (type.flags & ts.TypeFlags.TypeParameter) === 0) {
    assertValidationCompatibility(checker, metadata.validations, type, context);
  }

  // A Discriminator tag names the tag key of a union; a variant of such a union carries the tag only in its type.
  if (metadata.discriminator !== undefined && !type.isUnion() && !declaredVariants.has(originalType)) {
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1051', discriminatorPlacementMessage(context, checker.typeToString(type)));
  }

  // Validate the codec against the projected model type before handling
  // Date as a terminal descriptor.  A tagged Date still has a concrete
  // model-side type, so an incompatible serializer/deserializer must be
  // rejected rather than hidden by the Date shortcut below.
  if (metadata.serde && (type.flags & ts.TypeFlags.TypeParameter) === 0) {
    assertSerdeCompatibility(checker, metadata.serde, type, context);
  }
}

/** The descriptor of a type that a TSerde codec or the registry converts whole, or undefined. */
function describeTaggedValue(scope: DescribeScope, call: DescribeCall): ModelConversionDescriptor | undefined {
  const { checker, modelSources, stableIdentityRoot, companionOf } = scope;
  const { context, node, metadata, type } = call;
  // A TSerde codec converts the whole value, so only an intersection that no codec converts is cut here, before the object merge reads it.
  const scalar = metadata.serde ? undefined : scalarIntersectedWithObject(checker, type);
  if (scalar) {
    const where = fieldLabel(context);
    throw diagnostic(
      context.sourceFile,
      node ?? context.declaration,
      '1085',
      `${where} combines ${scalar} with an object type, and no value is both. Keep one of the two types, or move the object into its own field${scalar === 'bigint' ? ', or declare the bigint with a TSerde pair and no object' : ''}.`,
    );
  }

  // A built-in class has the conversion of its registry entry, as if it carried the golem tag of the class.
  const builtin = metadata.serde ? undefined : builtinClassOf(checker, type);
  if (builtin !== undefined) return withMetadata(builtinClassDescriptor(builtin), metadata);
  // A class instance or bigint has no JSON shape of its own; its TSerde codec is its only conversion.
  if (metadata.serde && isBigIntValueType(type)) {
    return withMetadata({ kind: 'class-value', typeName: 'bigint' } as ModelConversionDescriptor, metadata);
  }
  if (metadata.serde && isClassValueType(checker, type)) {
    return withMetadata({ kind: 'class-value', ...classValueReference(checker, type, context, node ?? context.declaration, stableIdentityRoot, companionOf(context.sourceFile.fileName), modelSources && ((filename: string) => modelSources.has(filename))) } as ModelConversionDescriptor, metadata);
  }
  return undefined;
}

/** The reference to the model a type stands for, or undefined. A type that names a model badly stops here. */
function describeModelReference(scope: DescribeScope, call: DescribeCall, found: ModelLookup): ModelConversionDescriptor | undefined {
  const { boundary, modelNames } = scope;
  const { context, node, tagContext, metadata, type } = call;
  const { provenance, projection, candidates, classMatch, model: localModel } = found;
  if (provenance.anonymous) {
    const alias = declaredModelAlias(provenance.anonymous);
    const foreign = alias ? foreignModelReason(alias, boundary) : undefined;
    if (foreign !== undefined) throw diagnostic(context.sourceFile, node ?? context.declaration, '1074', foreign);
    const nested = provenance.anonymous;
    throw diagnostic(nested.getSourceFile(), nested, '1053', `Nested IModel definitions need a named, exported declaration: ${shortenedText(nested)}. Give it its own exported type alias.`);
  }
  if (projection) {
    for (const original of provenance.models) {
      const whole = analyzeNode({ ...tagContext, sourceFile: original.sourceFile }, original.fieldsType, original.fieldsNode, []).metadata;
      if (hasDescriptorTags(whole)) {
        throw diagnostic(context.sourceFile, node ?? context.declaration, '1055', `Projection of ${original.name} would discard whole-object constraints or serialization. Declare an explicit projected contract.`);
      }
    }
  }
  if (!projection && candidates.length > 1 && !type.isUnion()) {
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1054', 'Model identity is ambiguous after type composition. Use an explicit named model reference.');
  }
  const generatedName = localModel ? modelNames.get(localModel.declaration) : undefined;
  if (generatedName) {
    const className = type.getSymbol()?.getName();
    const classDecl = classMatch ? resolveSymbol(scope.checker, type.getSymbol())?.declarations?.find(ts.isClassDeclaration) : undefined;
    return withMetadata({
      kind: 'reference',
      name: generatedName,
      ...(!localModel?.emitClass ? { projection: true as const } : {}),
      ...(classMatch ? { construct: true as const, ...(className ? { className } : {}), ...(classDecl ? { classFile: canonicalFilename(classDecl.getSourceFile().fileName) } : {}) } : {}),
    }, metadata);
  }
  return undefined;
}

/** The descriptor of a golem-mode SDK type, or undefined. */
function describeSdkType(scope: DescribeScope, call: DescribeCall, isRoot: boolean): ModelConversionDescriptor | undefined {
  const { checker, manifestIndex } = scope;
  const { context, nameNode, node, analysis, metadata, type } = call;
  // A type of a golem-mode SDK keeps the SDK's limits and conversions: the root of a model takes the SDK's descriptor, and a field
  // refers to the SDK node. The validators compile once for both, since the compiler writes one function for equal schemas.
  // An alias of the SDK that is no model (`type Currency = string`, `type Tags = number[]`) is the plain type to the checker, so the node names it.
  const aliasNode = hasDescriptorTags(metadata) && analysis.baseNode ? analysis.baseNode : node ?? nameNode;
  // Several data parts make the whole intersection the base node (`Currency & { __brand: 'C' } & MinLength<3>`): the alias is one of its parts.
  // Only tags and brands may stand beside it: another data part (`Contact & { extra: string }`) is a type of its own, not the alias.
  const isTagOrBrand = (part: ts.TypeNode): boolean => {
    const partType = checker.getTypeFromTypeNode(part);
    return isPhantomTagType(checker, partType) || isBrandMember(checker, partType);
  };
  const sdkAliasOf = (candidate: ts.TypeNode): ReturnType<typeof manifestIndex.sdkAliasForNode> => {
    if (ts.isParenthesizedTypeNode(candidate)) return sdkAliasOf(candidate.type);
    if (!ts.isIntersectionTypeNode(candidate)) return manifestIndex.sdkAliasForNode(checker, candidate);
    const found = candidate.types.map((part) => ({ part, alias: sdkAliasOf(part) })).find((entry) => entry.alias !== undefined);
    return found !== undefined && candidate.types.every((part) => part === found.part || isTagOrBrand(part)) ? found.alias : undefined;
  };
  const sdkAlias = aliasNode === undefined ? undefined : sdkAliasOf(aliasNode);
  const uncarried = manifestIndex.sdkUncarriedForType(type) ?? sdkAlias?.uncarried;
  if (uncarried !== undefined) {
    const at = node ?? context.declaration;
    throw namedDiagnostic(context.sourceFile, at, 'OPENAPI_KEYWORD_NOT_CARRIED', `The SDK schema of this type uses ${uncarried.map((keyword) => JSON.stringify(keyword)).join(', ')}, which its model descriptors do not carry, and the model of the app checks only through them. The SDK itself checks the schema in full. Use the SDK type in the client or handler code, or change the schema so that the descriptors carry the keyword.`);
  }
  const sdkDescriptor = manifestIndex.sdkDescriptorForType(type, isRoot);
  if (sdkDescriptor) return withMetadata(sdkDescriptor, metadata);
  // The limits of the alias come first, then the field's own.
  if (sdkAlias) {
    return withMetadata({ ...sdkAlias.descriptor }, { ...metadata, constraints: [...(sdkAlias.descriptor.constraints ?? []), ...metadata.constraints] });
  }
  return undefined;
}

/** The descriptor of a scalar, any, unknown or never type, or undefined. */
function describeScalar(scope: DescribeScope, call: DescribeCall): ModelConversionDescriptor | undefined {
  const { checker, allowUnresolved, typeErrorAt, rejectUnlessAllowAny, modelValidates } = scope;
  const { context, node, metadata, type } = call;
  if (type.flags & ts.TypeFlags.Any) {
    if (!allowUnresolved && isErrorAny(type)) {
      const at = node ?? context.declaration;
      const cause = typeErrorAt?.(at);
      throw diagnostic(context.sourceFile, at, '1058', `A contract type could not be resolved${cause ? ` (${cause})` : ''}. Fix its declaration or import before generating OpenAPI.`);
    }
    if (!isErrorAny(type)) rejectUnlessAllowAny(context, 'any');
    return withMetadata(isErrorAny(type) ? { kind: 'unknown' } : { kind: 'any' }, metadata);
  }
  if (type.flags & ts.TypeFlags.Unknown) {
    // A tag argument is schema data, not a field type, so `Not<unknown>` stays valid.
    if (!context.schemaData) rejectUnlessAllowAny(context, 'unknown');
    return withMetadata({ kind: 'unknown' }, metadata);
  }
  if (type.flags & ts.TypeFlags.Never) return withMetadata({ kind: 'never' }, metadata);
  if (type.flags & ts.TypeFlags.String) return withMetadata({ kind: 'string' }, metadata);
  if (type.flags & ts.TypeFlags.Number) return withMetadata({ kind: 'number' }, metadata);
  if (type.flags & ts.TypeFlags.Boolean) return withMetadata({ kind: 'boolean' }, metadata);
  if (type.flags & ts.TypeFlags.BigInt) return withMetadata({ kind: 'bigint' }, metadata);
  if (type.flags & ts.TypeFlags.Null) return withMetadata({ kind: 'null' }, metadata);
  if (type.flags & ts.TypeFlags.Undefined) return withMetadata({ kind: 'undefined' }, metadata);
  const literal = literalTypeValue(checker, type);
  if (literal !== undefined) return withMetadata({ kind: 'literal', value: literal }, metadata);
  if (isTemplateLiteralType(type)) {
    if (taggedTemplateHole(call.tagContext, type)) {
      const at = node ?? call.provenanceNode ?? context.declaration;
      throw diagnostic(context.sourceFile, at, '1045', `A tag inside the template literal type ${checker.typeToString(type)} checks no value: a tag applies to the field, and a hole is a part of its value. Intersect the tag with the field's type, as in \`id-\${string}\` & <tag>.`);
    }
    const expression = templateExpression(type);
    if (expression === undefined) {
      // The pattern is a validation rule: with validation off nothing states it, so no hole stops generation.
      if (modelValidates(context)) {
        throw diagnostic(context.sourceFile, node ?? call.provenanceNode ?? context.declaration, '1004',
          `${fieldLabel(context)} is typed by the template literal type ${checker.typeToString(type)}, which golem cannot state as a pattern. Use string-only holes, such as \`id-\${string}\`, or a plain string.`);
      }
      return withMetadata({ kind: 'string' }, metadata);
    }
    const pattern: ModelConstraint = { kind: 'pattern', value: `^${expression}$` };
    return withMetadata({ kind: 'string' }, { ...metadata, constraints: [pattern, ...metadata.constraints] });
  }
  return undefined;
}

/** What `nameProjection` is told about the type: its place, and what `modelOf` and the shape test found. */
interface ProjectionRequest {
  readonly isRoot: boolean;
  /** `modelOf` read the type as a projection of a model, or as a property mapping. */
  readonly projection: boolean;
  /** The type is a plain object shape, not a union, sequence, callable or primitive wrapper. */
  readonly objectShape: boolean;
}

/**
 * The name of the projection a type becomes (a projected object of a model, or a type that reaches itself), or none. `reused` says an equal projection holds the name already.
 */
function nameProjection(scope: DescribeScope, call: DescribeCall, { isRoot, projection, objectShape }: ProjectionRequest): { readonly name: string | undefined; readonly reused: boolean } {
  const { checker, allowAny, modelLocations, projectionCache, projectionOwners, projectionSources, cycleStems, modelNameOf, sourceLocation, claimHeadName, isCycleHead } = scope;
  const { context, representation, nameHint, nameNode, node, type } = call;
  const recursive = !isRoot && isCycleHead(type, context.declaration);
  if (!((projection && objectShape && !isRoot) || recursive)) return { name: undefined, reused: false };
  const nameAt = node ?? nameNode;
  // A cycle head keeps the name its first lap gave it, so a declared name that is not a plain identifier (non-ASCII) still ends the cycle,
  // and a projection that holds itself, such as `Partial<Cfg>` inside `Cfg`, does not take a longer owner-and-field name on each lap.
  const declaredHead = recursive && !projection;
  let stem = recursive ? cycleStems.get(type) : undefined;
  if (stem === undefined) {
    stem = safeNameHint((declaredHead ? userAliasName(type) ?? declaredTypeName(type) : undefined) ?? projectionBaseName(checker, nameAt, modelNameOf, nameHint), nameHint);
    if (recursive) cycleStems.set(type, stem);
  }
  const suffix = policySuffix({ exact: context.exact, allowAny: context.allowAny ?? allowAny, representation });
  // A projection whose keys read like the keys of the plain name's holder (`first-name` and `firstName`) takes the first free number.
  const readsAlike = (name: string): boolean => {
    const holder = projectionOwners.get(name);
    return holder !== undefined && holder !== type && keysReadAlike(checker, holder, type, context.declaration);
  };
  let candidate = recursive ? claimHeadName(type, stem, suffix) : `${stem}${suffix}`;
  if (!recursive && readsAlike(candidate)) {
    let number = 2;
    while (readsAlike(`${stem}${number}${suffix}`)) number += 1;
    candidate = `${stem}${number}${suffix}`;
  }
  if (!isProjectionName(candidate)) throw new Error(`Internal error: projection name "${candidate}" is not a plain identifier.`);
  const here = sourceLocation(nameAt ?? context.declaration);
  const modelLocation = modelLocations.get(candidate);
  if (modelLocation) {
    throw diagnostic(context.sourceFile, nameAt ?? context.declaration, '1059',
      `Projection name ${candidate} is used by a projection and a model: ${here} and ${modelLocation}. Rename one of them, or declare a named type alias for the projection.`);
  }
  const policy = `${context.exact}:${context.allowAny ?? allowAny}:${representation}:${candidate}`;
  const cached = projectionCache.get(type) ?? new Map<string, string>();
  const reused = cached.get(policy);
  if (reused) return { name: reused, reused: true };
  cached.set(policy, candidate);
  projectionCache.set(type, cached);
  if (!projectionOwners.has(candidate)) projectionOwners.set(candidate, type);
  if (!projectionSources.has(candidate)) projectionSources.set(candidate, here);
  return { name: candidate, reused: false };
}

/** The descriptor of a union: its variants in canonical order, and the tag table its Discriminator tag declares. */
function describeUnion(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>): ModelConversionDescriptor {
  const { checker, isDefaultLibraryFile, declaredVariants, describe } = scope;
  const { context, representation, provenanceNode, nameHint, node, childSubstitutions, tagContext, metadata, type } = call;
  const declaredTag = unionTag(
    context,
    node ?? context.declaration,
    metadata.discriminator === undefined ? undefined : { key: metadata.discriminator, ...(metadata.discriminatorDefault ? { defaultType: metadata.discriminatorDefault } : {}) },
    type.types.map((variant) => checkerDiscriminator(tagContext, variant)),
  );
  if (declaredTag !== undefined) for (const variant of type.types) declaredVariants.add(variant);
  const variantNaming = unionVariantNaming(checker, node, type.types, context.declaration, declaredTag?.key);
  const entries = type.types.map((variant) => ({
    type: variant,
    descriptor: describe(variant, context, seen, undefined, representation, node ?? provenanceNode, childSubstitutions, `${nameHint}${variantNaming.get(variant)?.part ?? ''}`, variantNaming.get(variant)?.node),
  }));
  // Checker member order differs between TypeScript backends and runs; output must not.
  entries.sort((left, right) => compareText(canonicalDescriptorKey(left.descriptor), canonicalDescriptorKey(right.descriptor)));
  if (declaredTag === undefined) rejectUntaggedObjectUnion(checker, entries, context, node ?? context.declaration, isDefaultLibraryFile);
  const variants = entries.map((entry) => entry.descriptor);
  const descriptor: Extract<ModelConversionDescriptor, { readonly kind: 'union' }> = {
    kind: 'union',
    variants,
    ...(declaredTag === undefined ? {} : { discriminator: declaredTagTable(checker, declaredTag, entries, context, node ?? context.declaration) }),
  };
  rejectAmbiguousGeneratedModelUnion(descriptor, context);
  return withMetadata(descriptor, metadata);
}

/** The descriptor of an intersection: the member the whole equals, or the variants. */
function describeIntersection(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>): ModelConversionDescriptor {
  const { checker, describe } = scope;
  const { context, representation, provenanceNode, substitutions, nameHint, nameNode, node, metadata, type } = call;
  // A member that the whole intersection equals is the type, as `TCat[]` in `TPet[] & TCat[]` when a derived model narrows a base field;
  // it is described with the authored node that names it, so its items keep their model.
  const authored = node ? checker.getTypeFromTypeNode(node) : undefined;
  const whole = type.types.find(member => member === authored && checker.isTypeAssignableTo(member, type))
    ?? type.types.find(member => checker.isTypeAssignableTo(member, type));
  if (whole) {
    const named = whole === authored;
    return withMetadata(describe(whole, context, seen, named ? node : undefined, representation, named ? provenanceNode : undefined, substitutions, nameHint, nameNode), metadata);
  }
  return withMetadata({
    kind: 'intersection',
    variants: type.types.map((variant) => describe(variant, context, seen, undefined, representation, undefined, undefined, nameHint)),
  }, metadata);
}

/** The descriptor of a tuple type. */
function describeTuple(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>): ModelConversionDescriptor {
  const { checker, modelValidates, describe } = scope;
  const { context, representation, nameHint, nameNode, node, childNode, childSubstitutions, metadata, type } = call;
  const sequenceSeen = new Set(seen).add(type);
  const arguments_ = checker.getTypeArguments(type);
  const flags: readonly ts.ElementFlags[] = ts.typeReferenceTarget(type)?.elementFlags ?? [];
  const allowsUndefined = (itemNode: ts.TypeNode): boolean => {
    const substituted = substituteTypeNode(checker, itemNode, childSubstitutions) ?? itemNode;
    if (ts.isParenthesizedTypeNode(substituted)) return allowsUndefined(substituted.type);
    if (ts.isUnionTypeNode(substituted)) return substituted.types.some(allowsUndefined);
    const declared = checker.getTypeFromTypeNode(substituted);
    const containsUndefined = (candidate: ts.Type): boolean =>
      (candidate.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0
      || (candidate.isUnion() && candidate.types.some(containsUndefined));
    return containsUndefined(declared);
  };
  const describeItem = (item: ts.Type, index: number): ModelConversionDescriptor => {
    const itemNode = tupleElementNode(childNode, index);
    const descriptor = describe(item, context, sequenceSeen, itemNode, representation, undefined, childSubstitutions, nameHint, tupleElementNode(nameNode, index));
    // A checker's indexed access type adds undefined for an optional tuple
    // slot. Preserve it only when the authored element admits undefined;
    // the optional marker already represents an absent slot.
    if ((flags[index] ?? 0) & ts.ElementFlags.Optional
      && itemNode && !allowsUndefined(itemNode) && descriptor.kind === 'union') {
      const variants = descriptor.variants.filter(variant => variant.kind !== 'undefined');
      if (variants.length === 1 && variants[0]) return variants[0];
      return { ...descriptor, variants };
    }
    return descriptor;
  };
  const restIndex = flags.findIndex((flag) =>
    (flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0,
  );
  if (restIndex >= 0) {
    const restType = arguments_[restIndex];
    if (!restType) {
      throw diagnostic(context.sourceFile, context.declaration, '1021', `Tuple rest element in ${context.name} must be a concrete array type.`);
    }
    if ((restType.flags & ts.TypeFlags.TypeParameter) !== 0) {
      throw diagnostic(context.sourceFile, context.declaration, '1021', `Tuple rest element in ${context.name} cannot be an unresolved generic variadic.`);
    }
    // The schema of a tuple states a fixed element after its rest element as one `anyOf` of the rest and the fixed types, which accepts them out of order.
    if (modelValidates(context) && restIndex < arguments_.length - 1) {
      const where = fieldLabel(context);
      throw diagnostic(context.sourceFile, node ?? context.declaration, '1021',
        `${where} has fixed elements after its rest element, which a JSON Schema cannot validate in order. Move the fixed elements before the rest element, or set \`{ validation: false }\` on the model.`);
    }
    const items = arguments_.flatMap((item, index) => index === restIndex
      ? []
      : [describeItem(item, index)]);
    const optionalIndex = flags
      .map((flag, index) => ({ flag, index }))
      .filter(({ index }) => index !== restIndex)
      .find(({ flag }) => (flag & ts.ElementFlags.Optional) !== 0);
    const optionalFrom = optionalIndex
      ? (optionalIndex.index > restIndex ? optionalIndex.index - 1 : optionalIndex.index)
      : undefined;
    return withMetadata({
      kind: 'tuple',
      ...(isReadonlySequenceType(checker, type) ? { isReadonly: true as const } : {}),
      items,
      rest: { index: restIndex, item: describe(restType, context, sequenceSeen, tupleElementNode(childNode, restIndex), representation, undefined, childSubstitutions, nameHint, tupleElementNode(nameNode, restIndex)) },
      ...(optionalFrom === undefined ? {} : { optionalFrom }),
    } as TupleConversionDescriptor, metadata);
  }
  const optionalIndex = flags.findIndex((flag) => (flag & ts.ElementFlags.Optional) !== 0);
  return withMetadata({
    kind: 'tuple',
    ...(isReadonlySequenceType(checker, type) ? { isReadonly: true as const } : {}),
    items: arguments_.map(describeItem),
    ...(optionalIndex < 0 ? {} : { optionalFrom: optionalIndex }),
  }, metadata);
}

/** The descriptor of an array type. */
function describeArray(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>): ModelConversionDescriptor {
  const { checker, describe } = scope;
  const { context, representation, nameHint, nameNode, childNode, childSubstitutions, metadata, type } = call;
  const sequenceSeen = new Set(seen).add(type);
  const [item] = checker.getTypeArguments(type);
  const arrayNode = childNode && ts.isTypeOperatorNode(childNode)
    && childNode.operator === ts.SyntaxKind.ReadonlyKeyword
    ? childNode.type
    : childNode;
  return withMetadata({
    kind: 'array',
    ...(isReadonlySequenceType(checker, type) ? { isReadonly: true as const } : {}),
    item: describe(item ?? checker.getAnyType(), context, sequenceSeen, arrayNode && ts.isArrayTypeNode(arrayNode) ? arrayNode.elementType : typeArgumentNode(arrayNode, 0), representation, undefined, childSubstitutions, nameHint, arrayItemNameNode(nameNode)),
  }, metadata);
}

/** The members of an object type that are fields. */
function objectMembers(scope: DescribeScope, call: DescribeCall, facts: ShapeFacts): readonly ObjectMember[] {
  const { checker, specifications, isDefaultLibraryFile } = scope;
  const { context, node, type } = call;
  const { projection } = facts;
  // The generated base of an app class is a stub of its model in the analysis program, so a projection of the class reads
  // the members of the model. An SDK base is real and also declares type-only brand members, which no projection takes.
  const projectedSource = projection && isPropertyMapping(type) ? projectedSourceType(checker, type) : undefined;
  const sourceObject = projectedSource && (projectedSource.flags & ts.TypeFlags.Object) !== 0 ? projectedSource : undefined;
  const members: ObjectMember[] = [];
  for (const mapped of checker.getPropertiesOfType(type)) {
    const name = mapped.getName();
    if (sourceObject && isGeneratedBrandKey(checker, mapped)) continue;
    // A tag is type-only: a variant `A & B & Discriminator<'k'>` has the tag key beside its fields, and the key is no field.
    if (isGolemTagKey(checker, mapped)) continue;
    if (isSymbolKeyedProperty(checker, mapped) && isDeclaredByDefaultLibrary(mapped, isDefaultLibraryFile)) continue;
    members.push(sourceObject !== undefined && !sourceObject.getProperty(name) ? { kind: 'absent', name, property: mapped, source: sourceObject } : { kind: 'declared', name, property: mapped });
  }
  // A model defined by a mapped type over its own class has no members: the base of the class is a stub of this very model.
  if (sourceObject && modelSpecificationForClass(checker, sourceObject, specifications)?.declaration === context.declaration && !context.schemaData && members.length === 0) {
    throw diagnostic(
      context.sourceFile,
      node ?? context.declaration,
      '1058',
      `${context.name} maps over its own class ${checker.typeToString(sourceObject)}, whose members are generated from ${context.name}, so golem finds no members in it. Declare the fields in ${context.name}.`,
    );
  }
  return members;
}

/** The descriptors of the fields of an object, and which are required. */
function describeProperties(scope: DescribeScope, call: DescribeCall, nextSeen: ReadonlySet<ts.Type>, facts: ShapeFacts, members: readonly ObjectMember[]): { readonly properties: Record<string, ModelConversionDescriptor>; readonly required: string[] } {
  const { checker, allowAny, describe } = scope;
  const { context, representation, provenanceNode, nameHint, node, childNode, childSubstitutions, type } = call;
  const { projectionName } = facts;
  // Keep discovered field names as data until the generation diagnostic
  // rejects unsupported Object.prototype collisions; a normal object
  // would invoke the legacy setter for an own `__proto__` key.
  const properties: Record<string, ModelConversionDescriptor> = Object.create(null);
  const required: string[] = [];
  for (const field of members) {
    const { name, property } = field;
    const optional = (property.flags & ts.SymbolFlags.Optional) !== 0;
    const isMethod = (property.flags & ts.SymbolFlags.Method) !== 0
      || property.declarations?.some(declaration => ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration)) === true;
    if (!context.schemaData && !isMethod) {
      assertNoSymbolKey(checker, property, `Model ${context.name}`, context.sourceFile, node ?? context.declaration);
      assertSupportedModelFieldName(name);
    }
    if (context.dto && isMethod) continue;
    const valueType = propertyType(checker, property, context.declaration);
    // A member the source type lacks makes the checker's picked type `unknown`; the field is not typed unknown, so `allowAny` is no fix.
    // A string index signature holds the member, and then the field is really typed by it.
    if (field.kind === 'absent' && !indexValueType(checker, field.source) && !context.schemaData && (valueType.flags & ts.TypeFlags.Unknown) !== 0 && !(context.allowAny ?? allowAny)) {
      throw diagnostic(
        context.sourceFile,
        node ?? context.declaration,
        '1058',
        `Field "${name}" is picked from ${checker.typeToString(field.source)}, which has no member "${name}". Fix the key, or the import of the type that declares it.`,
      );
    }
    if (valueType.getCallSignatures().length > 0) {
      properties[name] = unknownUnlessValidating(scope, context, () => diagnostic(
        context.sourceFile,
        property.valueDeclaration ?? context.declaration,
        '1004',
        `Field "${name}" is callable and cannot be represented by ${context.name}.`,
      ));
      if (!optional) required.push(name);
      continue;
    }
    // A DTO field whose metadata states a schema is an open object: the schema is the overlay's to state, and a Map has no field of its own.
    const nonNullish = valueType.isUnion()
      ? valueType.types.filter(member => (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0)
      : [valueType];
    const hasNull = valueType.isUnion() && valueType.types.some(member => (member.flags & ts.TypeFlags.Null) !== 0);
    const single = nonNullish.length === 1 ? nonNullish[0] : undefined;
    if (context.dto && single !== undefined && mapOrSetName(single) && context.dtoRule?.statesSchema(checker, property)) {
      const openObject: ModelConversionDescriptor = { kind: 'object', properties: {}, required: [], additionalProperties: true };
      properties[name] = hasNull ? { kind: 'union', variants: [{ kind: 'null' }, openObject] } : openObject;
      if (!optional) required.push(name);
      continue;
    }
    const propertyNode = authoredPropertyTypeNode(childNode, name) ?? propertyTypeNode(checker, property, valueType);
    if (context.dtoRule && single !== undefined && isClassProperty(property)) {
      const collection = mapOrSetName(single);
      if (collection) {
        throw context.dtoRule.mapOrSetError(context.sourceFile, propertyNode ?? context.declaration, `Field "${name}"`, collection, true);
      }
    }
    const described = describe(
      valueType,
      { ...context, field: name },
      nextSeen,
      propertyNode,
      representation,
      propertyNode
        ?? (isPropertyMapping(type) ? node ?? provenanceNode : undefined),
      childSubstitutions,
      `${projectionName ?? nameHint}${pascalIdentifier(name) ?? 'Field'}`,
      undefined,
      propertyNode ? [] : propertyTagSources(checker, property),
    );
    properties[name] = described;
    if (!optional) required.push(name);
  }
  return { properties, required };
}

/** The descriptor of an object type: its fields, its index signature and its key pattern. */
function describeObject(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>, facts: ShapeFacts): ModelConversionDescriptor {
  const { checker, modelValidates, describe } = scope;
  const { context, representation, nameHint, node, childNode, childSubstitutions, metadata, type } = call;
  const { projection, projectionName } = facts;
  const primitiveConstructor = primitiveConstructorDescriptor(type);
  if (primitiveConstructor) return withMetadata(primitiveConstructor, metadata);
  const collection = mapOrSetName(type);
  if (collection) {
    const where = context.field ? `Field "${context.field}"${context.dto ? '' : ` of ${context.name}`}` : `Type ${context.name}`;
    // A DTO field whose metadata states its own schema never reaches here, and the property loop below stops an undecorated one
    // with the advice of the rule; any other Map or Set in a DTO is out of a decorator's reach and has no schema to write.
    if (context.dtoRule) throw context.dtoRule.mapOrSetError(context.sourceFile, node ?? context.declaration, where, collection, false);
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1004',
      `${where} is a ${collection}, which golem cannot represent. Use a Record or an array.`);
  }
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) {
    return withMetadata(unknownUnlessValidating(scope, context, () => diagnostic(context.sourceFile, context.declaration, '1004', `Callable or constructible types cannot be represented by ${context.name}.`)), metadata);
  }
  // An object breaks any sequence cycle through it: its own revisit is a projection reference or the 1056 diagnostic.
  const nextSeen = new Set([...seen].filter((entry) => !checker.isArrayType(entry) && !checker.isTupleType(entry)));
  nextSeen.add(type);
  const members = objectMembers(scope, call, facts);
  const { properties, required } = describeProperties(scope, call, nextSeen, facts, members);
  // The members kept above exclude the brand keys of an SDK base; a readonly modifier counts only for a kept member.
  const memberNames = new Set(members.map(member => member.name));
  const readonlyProperties = readonlyPropertyNames(checker, type).filter(name => memberNames.has(name));
  const indexType = indexValueType(checker, type);
  // One `additionalProperties` value describes every extra key, so signatures keyed by templates need one value type.
  // Two value types are one when each is assignable to the other: `{ x: number }` written twice is two type objects.
  // A plain `string` signature beside a template one also describes the template's keys, so its value type joins the comparison.
  const templateValueTypes = checker.getIndexInfosOfType(type)
    .filter(({ keyType }) => isTemplateLiteralType(keyType)).map(({ valueType }) => valueType);
  if (templateValueTypes.length > 0 && indexType) templateValueTypes.push(indexType);
  const [firstValueType] = templateValueTypes;
  if (firstValueType !== undefined && templateValueTypes.some((valueType) => !checker.isTypeAssignableTo(valueType, firstValueType) || !checker.isTypeAssignableTo(firstValueType, valueType))) {
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1004',
      `${fieldLabel(context)} has index signatures of different value types, which golem cannot state as one value type. Give them one value type, or use one index signature.`);
  }
  const taggedAdditional = indexType ? undefined : additionalPropertiesFromTags(metadata.constraints);
  const taggedKey = checker.getIndexInfosOfType(type).map(({ keyType }) => keyType)
    .find((keyType): keyType is ts.TemplateLiteralType => isTemplateLiteralType(keyType) && taggedTemplateHole(call.tagContext, keyType) !== undefined);
  // A tag in a hole of a key checks no key, with validation off too: the tag would be dropped without a message (R-55).
  if (taggedKey) {
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1045',
      `${fieldLabel(context)} is keyed by the template literal type ${checker.typeToString(taggedKey)}, which holds a tag in a hole. A tag checks a value, not a key. Remove the tag, or use string-only holes, such as \`id_\${string}\`.`);
  }
  // The key pattern is a validation rule: with validation off nothing states it, so no key type stops generation for it.
  const keyPattern = indexType && modelValidates(context) ? indexKeyPattern(checker, type, [...memberNames]) : undefined;
  if (keyPattern === null) {
    throw diagnostic(context.sourceFile, node ?? context.declaration, '1004',
      `${fieldLabel(context)} is keyed by a template literal type that golem cannot state as a key pattern. Use string-only holes, such as \`id_\${string}\`, or a plain string key.`);
  }
  const keyConstraint: ModelConstraint[] = keyPattern === undefined ? [] : [{
    kind: 'propertyNames',
    schema: { kind: 'string', constraints: [{ kind: 'pattern', value: keyPattern }] },
  }];
  const descriptor = withMetadata({
    kind: 'object',
    ...(projection ? { projection: true as const } : {}),
    ...(readonlyProperties.length ? { readonlyProperties } : {}),
    properties,
    required,
    additionalProperties: indexType
      ? describe(indexType, context, nextSeen, indexValueNode(childNode), representation, undefined, childSubstitutions, `${projectionName ?? nameHint}Value`)
      : taggedAdditional !== undefined
        ? taggedAdditional
        : !context.exact,
    // Only an explicit tag that admits extra keys declares them as data; `exact: false` leaves an object open by default.
    ...(taggedAdditional !== undefined && taggedAdditional !== false ? { additionalPropertiesDeclared: true as const } : {}),
  }, keyConstraint.length ? { ...metadata, constraints: [...metadata.constraints, ...keyConstraint] } : metadata);
  return descriptor;
}

/** A type golem cannot state: `unknown` when the model being described has validation off, else generation stops with the error that `failure` makes. */
function unknownUnlessValidating(scope: DescribeScope, context: TypeAnalysisContext, failure: () => Error): { readonly kind: 'unknown' } {
  if (!scope.modelValidates(context)) return { kind: 'unknown' };
  throw failure();
}

/** A type with no descriptor: unknown when validation is off, else a diagnostic. */
function describeUnsupported(scope: DescribeScope, call: DescribeCall): ModelConversionDescriptor {
  const { checker } = scope;
  const { context, metadata, type } = call;
  return withMetadata(unknownUnlessValidating(scope, context, () => diagnostic(
    context.sourceFile,
    context.declaration,
    '1003',
    `Unsupported TypeScript type in ${context.name}: ${checker.typeToString(type)}`,
  )), metadata);
}

/** The descriptor of the shape of a type, in the order of the checks: union, intersection, tuple, array, object. */
function describeShape(scope: DescribeScope, call: DescribeCall, seen: ReadonlySet<ts.Type>, facts: ShapeFacts): ModelConversionDescriptor {
  const { checker } = scope;
  const { type } = call;
  if (type.isUnion()) return describeUnion(scope, call, seen);
  if (type.isIntersection() && !facts.objectLikeIntersection) return describeIntersection(scope, call, seen);
  if (checker.isTupleType(type)) return describeTuple(scope, call, seen);
  if (checker.isArrayType(type)) return describeArray(scope, call, seen);
  if ((type.flags & ts.TypeFlags.Object) || facts.objectLikeIntersection) return describeObject(scope, call, seen, facts);
  return describeUnsupported(scope, call);
}

/** Name the shape once: a second description of a named projection must equal the first. Returns the reference. */
function registerProjection(scope: DescribeScope, call: DescribeCall, projectionName: string, described: ModelConversionDescriptor): ModelConversionDescriptor {
  const { projections, projectionSources, sourceLocation } = scope;
  const { context, nameNode, node, type } = call;
  const existing = projections.get(projectionName);
  if (existing) {
    const lookup = (name: string): ModelConversionDescriptor | undefined => projections.get(name);
    if (projectionIdentity(lookup, projectionName, existing) !== projectionIdentity(lookup, projectionName, described)) {
      const nameAt = node ?? nameNode ?? context.declaration;
      throw diagnostic(context.sourceFile, nameAt, '1059',
        `Projection name ${projectionName} is used by two different types: ${projectionSources.get(projectionName)} and ${sourceLocation(nameAt)}. Rename one of the two types; a distinct type alias name also works.`);
    }
    return projectionReference(projectionName);
  }
  projections.set(projectionName, described);
  return projectionReference(projectionName);
}

/** What `descriptorBuilder` is given besides the checker, the specifications and the manifest index. Each field is required: a caller states each one, `undefined` where the job has none. */
export interface DescriptorBuilderOptions {
  readonly validationLevel: GolemProfile['validation'];
  readonly allowAny: boolean;
  readonly identityRoot: string | undefined;
  /** Whether a type that did not resolve is described as `unknown` (true) or stops with RUNM1058, which names the first TypeScript error inside it (false). */
  readonly allowUnresolved: boolean;
  /** Name that references to a model and its derived projections use; the model's own name when undefined. */
  readonly nameFor: ((specification: ModelSpecification) => string) | undefined;
  /** Canonical model source files of the job, which have a generated companion; undefined when the analysis emits none. */
  readonly modelSources: ReadonlySet<string> | undefined;
  /** The models-job boundary, for the diagnostic of a field that nests a model this job does not own. */
  readonly boundary: ModelBoundary | undefined;
  /** The first TypeScript error that starts inside a node, for the diagnostic of a type that did not resolve. */
  readonly typeErrorAt: ((node: ts.Node) => string | undefined) | undefined;
  /** Whether a source file is a default library file: a symbol key it declares is the built-in type's own metadata, not a field. */
  readonly isDefaultLibraryFile: (file: ts.SourceFile) => boolean;
  /** Every source file of the program except the default library files: the tag references in them make the index of the functions that tags write. */
  readonly programFiles: () => readonly ts.SourceFile[];
  /** How many instances of one generic declaration may be open at once before the walk stops with RUNM1083; `DEFAULT_MAX_EXPANSION_DEPTH` when omitted. */
  readonly maxExpansionDepth?: number;
}

export function descriptorBuilder(
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
  manifestIndex: ManifestIndex,
  {
    validationLevel, allowAny, identityRoot, allowUnresolved, nameFor, modelSources, boundary, typeErrorAt, isDefaultLibraryFile, programFiles,
    maxExpansionDepth = DEFAULT_MAX_EXPANSION_DEPTH,
  }: DescriptorBuilderOptions,
): {
  (type: ts.Type, context: TypeAnalysisContext, seen?: ReadonlySet<ts.Type>, node?: ts.TypeNode): ModelConversionDescriptor;
  readonly projections: ReadonlyMap<string, ModelConversionDescriptor>;
  /**
   * The model a type with no authored type node stands for, or undefined. It reads the checker and the specifications only, so asking
   * leaves no projection name behind. A phantom tag around a single other member does not hide the model.
   */
  readonly modelOf: (type: ts.Type) => ModelSpecification | undefined;
} {
  const projections = new Map<string, ModelConversionDescriptor>();
  const projectionCache = new Map<ts.Type, Map<string, string>>();
  // Where each projection name was first minted, for the clash diagnostic.
  const projectionSources = new Map<string, string>();
  // The type that minted each projection name. A recursive type that asks for a name another type holds takes a qualified name before its body is read.
  const projectionOwners = new Map<string, ts.Type>();
  const headNames = new Map<ts.Type, Map<string, string>>();
  // Whether a recursive type reads the same as the holder of a plain name, by that name. Kept across `snapshotNames`, so each type is read once for it.
  // The verdicts belong to the holder they were read against: another holder of the name (after a rollback) starts with none.
  const sharesPlainName = new Map<string, { holder: ts.Type; verdicts: Map<ts.Type, boolean> }>();
  // The arguments of the `describe` calls that are open, so a name claim can read the type once under another name.
  const openCalls: Parameters<typeof describeType>[] = [];
  const snapshotNames = (): (() => void) => {
    const copy = <K, V>(source: Map<K, V>, inner: (value: V) => V = (value) => value): Map<K, V> =>
      new Map([...source].map(([key, value]) => [key, inner(value)] as const));
    const saved = {
      projections: copy(projections), cache: copy(projectionCache, (value) => new Map(value)), owners: copy(projectionOwners),
      heads: copy(headNames, (value) => new Map(value)), sources: copy(projectionSources), stems: copy(cycleStems),
    };
    const restore = <K, V>(target: Map<K, V>, source: Map<K, V>): void => { target.clear(); source.forEach((value, key) => target.set(key, value)); };
    return () => {
      restore(projections, saved.projections); restore(projectionCache, saved.cache); restore(projectionOwners, saved.owners);
      restore(headNames, saved.heads); restore(projectionSources, saved.sources); restore(cycleStems, saved.stems);
    };
  };
  const claimHeadName = (type: ts.Type, stem: string, suffix: string): string => {
    const known = headNames.get(type)?.get(suffix);
    if (known !== undefined) return known;
    const free = (name: string): boolean => !modelLocations.has(name) && (projectionOwners.get(name) ?? type) === type;
    const qualifiers = headQualifiers(checker, type, boundary?.suffixes ?? []);
    const options = [stem, ...qualifiers.map((part) => `${stem}${part}`)];
    let name = options.map((option) => `${option}${suffix}`).find(free);
    // Names that stay equal after qualifying get a number, so every valid program generates.
    for (let number = 2; name === undefined; number += 1) {
      const numbered = `${options[options.length - 1]}${number}${suffix}`;
      if (free(numbered)) name = numbered;
    }
    const plain = `${stem}${suffix}`;
    const setName = (value: string): void => {
      headNames.set(type, (headNames.get(type) ?? new Map<string, string>()).set(suffix, value));
    };
    setName(name);
    // A finished projection of another type holds the plain name: when this type reads the same under its own name, the two share the plain name.
    const owner = projectionOwners.get(plain);
    if (name !== plain && owner !== undefined && owner !== type && projections.has(plain) && !modelLocations.has(plain)) {
      let known = sharesPlainName.get(plain);
      if (known?.holder !== owner) {
        known = { holder: owner, verdicts: new Map<ts.Type, boolean>() };
        sharesPlainName.set(plain, known);
      }
      const { verdicts } = known;
      let shares = verdicts.get(type);
      if (shares === undefined) {
        const restore = snapshotNames();
        const innermost = openCalls.at(-1);
        if (innermost === undefined) throw new Error('A projection name was read while no type was being described.');
        describeType(...innermost);
        const lookup = (projection: string): ModelConversionDescriptor | undefined => projections.get(projection);
        const read = (projection: string): string | undefined => {
          const descriptor = projections.get(projection);
          return descriptor && projectionIdentity(lookup, projection, descriptor);
        };
        shares = read(name) === read(plain);
        verdicts.set(type, shares);
        if (shares) restore();
      }
      if (shares) {
        setName(plain);
        return plain;
      }
    }
    return name;
  };
  const modelNames = new Map(
    specifications.map((specification) => [specification.declaration, nameFor?.(specification) ?? specification.name] as const),
  );
  const modelLocations = new Map(specifications.map((specification) =>
    [specification.name, sourceLocation(specification.declaration)] as const));
  const modelNameOf = (declaration: ts.TypeAliasDeclaration): string | undefined => {
    const name = modelNames.get(declaration);
    return name === undefined ? undefined : safeNameHint(name, name);
  };
  const stableIdentityRoot = canonicalFilename(identityRoot ?? commonDirectory(
    specifications.map((specification) => specification.sourceFile.fileName),
  ));
  // The companion of a source file reads the filesystem, so each source file's is computed once.
  // A model's companion is where its imports are written, so every job names a TSerde or TValidation function from the same file.
  const companions = new Map<string, string>(specifications.flatMap((specification) =>
    specification.companionFile === undefined ? [] : [[specification.sourceFile.fileName, specification.companionFile] as const]));
  const companionOf = (sourceFile: string): string => {
    let companion = companions.get(sourceFile);
    if (companion === undefined) {
      companion = companionFilename(boundary, sourceFile);
      companions.set(sourceFile, companion);
    }
    return companion;
  };
  const structuralModels = new Map<ts.Type, ModelSpecification | undefined>();
  const structuralModel = (type: ts.Type): ModelSpecification | undefined => {
    if (structuralModels.has(type)) return structuralModels.get(type);
    const match = uniqueStructuralModel(checker, type, specifications);
    structuralModels.set(type, match);
    return match;
  };

  // A model and a class model end a walk: `describe` returns a reference for each before it reads the body.
  const isModelBoundary = (type: ts.Type): boolean =>
    modelSpecificationForType(checker, type, specifications) !== undefined
    || ((type.flags & ts.TypeFlags.Object) !== 0 && modelSpecificationForClass(checker, type, specifications) !== undefined);
  // The types a type holds that `describe` descends into. It stops where `describe` stops, so a type that reaches
  // itself only through a model is not a cycle: the model is a reference.
  // A variant `A & Discriminator<'k'>` is described as `A`, so the cycle walk holds `A`.
  const heldTypes = (type: ts.Type, location: ts.Node): readonly ts.Type[] => heldWithTags(type, location).map((held) => withoutDiscriminator(checker, held));
  const heldWithTags = (type: ts.Type, location: ts.Node): readonly ts.Type[] => {
    if (type.isUnion()) return type.types;
    if (!isStructured(type) || isModelBoundary(type)) return [];
    if (type.isIntersection() && !isObjectLikeIntersection(checker, type)) {
      return type.types.filter((member) => !isPhantomTagType(checker, member));
    }
    if ((type.flags & ts.TypeFlags.Object) === 0 && !type.isIntersection()) return [];
    if (checker.isTupleType(type) || checker.isArrayType(type)) return checker.getTypeArguments(type);
    if (builtinClassOf(checker, type) !== undefined || primitiveConstructorDescriptor(type) || isPhantomTagType(checker, type)
      || type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return [];
    const held: ts.Type[] = [];
    for (const property of checker.getPropertiesOfType(type)) {
      const valueType = propertyType(checker, property, location);
      if (valueType.getCallSignatures().length === 0) held.push(valueType);
    }
    const indexType = indexValueType(checker, type);
    if (indexType) held.push(indexType);
    return held;
  };
  // The types that reach themselves and carry a name to give: a type from a type alias that the user wrote, else
  // (an interface or a class has no alias) an object type. The walk keeps the alias types of a cycle, so one name per
  // alias gives the same projection from any entry type.
  const cycleHeads = new Map<ts.Type, boolean>();
  // A generic type that holds itself with a new type argument on each level, such as `interface Box<T> { next?: Box<Box<T>> }`, makes a
  // new type on each level, so no cycle head repeats. The walks count the instances of each generic declaration they are in and stop at the bound.
  // Only an interface, class or type alias of the project with type parameters counts: arrays, tuples, library types and anonymous types do not.
  const activeInstances = new Map<ts.Symbol, ts.Type[]>();
  const enterExpansion = (type: ts.Type, location: ts.Node): (() => void) => {
    const symbol = isStructured(type) ? type.aliasSymbol ?? type.getSymbol() : undefined;
    const declaration = symbol?.declarations?.find((candidate) =>
      (ts.isInterfaceDeclaration(candidate) || ts.isClassDeclaration(candidate) || ts.isTypeAliasDeclaration(candidate))
      && (candidate.typeParameters?.length ?? 0) > 0);
    if (symbol === undefined || declaration === undefined || isDefaultLibraryFile(declaration.getSourceFile())) return () => undefined;
    const instances = activeInstances.get(symbol) ?? [];
    if (instances.includes(type)) return () => undefined;
    if (instances.length >= maxExpansionDepth) {
      const name = symbol.getName();
      throw diagnostic(location.getSourceFile(), location, '1083',
        `The generic type ${name} expands without end: each level holds ${name} with other type arguments, and more than ${maxExpansionDepth} levels are open, so no finite schema describes it. `
        + `Pass the same type arguments back, for example ${name}<T> inside ${name}<T>.`);
    }
    activeInstances.set(symbol, [...instances, type]);
    return () => { activeInstances.set(symbol, instances); };
  };
  // The name each cycle head was given on its first lap.
  const cycleStems = new Map<ts.Type, string>();
  /** The variant types of unions that declare a Discriminator key: the tag in their type is the union's, not a misplaced one. */
  const declaredVariants = new Set<ts.Type>();
  const probeCycles = (root: ts.Type, location: ts.Node): void => {
    const index = new Map<ts.Type, number>();
    const stack: ts.Type[] = [];
    const onStack = new Set<ts.Type>();
    /** Tarjan's walk from `type`: the lowest index that a type of its component reaches. */
    const visitType = (type: ts.Type): number => {
      const own = index.size;
      let lowest = own;
      index.set(type, own);
      stack.push(type);
      onStack.add(type);
      let selfLoop = false;
      for (const held of heldTypes(type, location)) {
        if (held === type) selfLoop = true;
        if (cycleHeads.has(held)) continue;
        const heldIndex = index.get(held);
        if (heldIndex === undefined) lowest = Math.min(lowest, visit(held));
        else if (onStack.has(held)) lowest = Math.min(lowest, heldIndex);
      }
      if (lowest !== own) return lowest;
      const component = stack.splice(stack.lastIndexOf(type)).reverse();
      for (const member of component) onStack.delete(member);
      const cyclic = component.length > 1 || selfLoop;
      const aliased = component.filter((member) => userAliasName(member) !== undefined);
      const heads = new Set(!cyclic ? [] : aliased.length > 0 ? aliased : component.filter((member) =>
        (member.flags & ts.TypeFlags.Object) !== 0 && !checker.isArrayType(member) && !checker.isTupleType(member)));
      for (const member of component) cycleHeads.set(member, heads.has(member));
      return lowest;
    };
    const visit = (type: ts.Type): number => {
      const leave = enterExpansion(type, location);
      try { return visitType(type); } finally { leave(); }
    };
    visit(root);
  };
  const isCycleHead = (type: ts.Type, location: ts.Node): boolean => {
    if (!isStructured(type)) return false;
    if (!cycleHeads.has(type)) probeCycles(type, location);
    return cycleHeads.get(type) === true;
  };

  const rejectUnlessAllowAny = (context: TypeAnalysisContext, kind: 'any' | 'unknown'): void => {
    if (context.allowAny ?? allowAny) return;
    throw diagnostic(
      context.sourceFile,
      context.declaration,
      '1011',
      `Model ${context.name} contains ${kind}. Replace it with a concrete type, or allow it with `
        + `{ allowAny: true } as the model's second type argument (IModel<Fields, { allowAny: true }>) `
        + 'or allowAny: true in golem.yaml.',
    );
  };

  /**
   * The model a type stands for, from the authored type node (`node`), the class that extends a generated base, the alias that declares
   * the model, or the fields it shares. It is the ladder `describeType` climbs and the answer to "is this a model?" for every caller:
   * it reads only the checker and the specifications, so it writes no projection name, owner or cache entry.
   */
  const modelOf = (type: ts.Type, { node, isRoot, serde }: ModelRequest): ModelLookup => {
    const provenance = fieldProvenance(checker, node, specifications);
    const projection = provenance.projection || isPropertyMapping(type);
    const candidates = provenance.models.filter(specification => checker.isTypeAssignableTo(type, specification.fieldsType)
      && checker.isTypeAssignableTo(specification.fieldsType, type));
    const classMatch = isRoot || type.isUnion() || isPropertyMapping(type) || projection
      ? undefined
      : modelSpecificationForClass(checker, type, specifications);
    const projectedStructural = (): ModelSpecification | undefined => {
      const structural = structuralModel(type);
      return structural && !provenance.models.includes(structural) ? structural : undefined;
    };
    // A TSerde over a bigint or a class value converts the whole value by its codec, so the type is no model whatever class it is.
    const serdeValue = serde && (isBigIntValueType(type) || isClassValueType(checker, type));
    const model = serdeValue ? undefined : classMatch ?? (isRoot || type.isUnion() || isPropertyMapping(type) ? undefined
      : projection
        ? projectedStructural()
        : (candidates[0]
          ?? modelSpecificationForType(checker, type, specifications)
          ?? (provenance.models.length > 0 ? structuralModel(type) : undefined)));
    return { provenance, projection, candidates, classMatch, model };
  };

  /** Whether the model being described validates: its own `{ validation }` setting, else the job's. A check golem cannot state stops generation only then. */
  const modelValidates = (context: TypeAnalysisContext): boolean =>
    (specifications.find(specification => specification.declaration === context.declaration)?.validation ?? validationLevel) !== false;

  const functionIndex = (): FunctionIndex => functionIndexOf(checker, programFiles);
  const scope: DescribeScope = {
    checker, specifications, manifestIndex, allowAny, allowUnresolved, boundary, typeErrorAt, isDefaultLibraryFile, functionIndex,
    modelSources, stableIdentityRoot, modelNames, modelLocations, projections, projectionCache, projectionOwners, projectionSources,
    cycleStems, declaredVariants, companionOf, modelNameOf, sourceLocation, claimHeadName, isCycleHead, rejectUnlessAllowAny, modelOf,
    modelValidates,
    describe: (...args) => describe(...args),
  };
  const describeType = (
    originalType: ts.Type,
    context: TypeAnalysisContext,
    seen: ReadonlySet<ts.Type> = new Set<ts.Type>(),
    node?: ts.TypeNode,
    representation: 'model' | 'wire' = 'model',
    provenanceNode?: ts.TypeNode,
    substitutions: TypeSubstitutions = new Map(),
    nameHint: string = safeNameHint(context.ownerName ?? context.name, 'Model'),
    nameNode?: ts.TypeNode,
    tagSources: readonly ts.Node[] = [],
  ): ModelConversionDescriptor => {
    const call = openDescribeCall(scope, { originalType, context, seen, node, representation, provenanceNode, substitutions, nameHint, nameNode, tagSources });
    assertTagsFit(scope, call);
    const tagged = describeTaggedValue(scope, call);
    if (tagged) return tagged;
    const { type } = call;
    const isRoot = call.node === context.fieldsNode;
    const found = modelOf(type, { node: call.node ?? provenanceNode ?? call.analysis.baseNode, isRoot, serde: call.metadata.serde !== undefined });
    const modelReference = describeModelReference(scope, call, found);
    if (modelReference) return modelReference;
    const sdkType = describeSdkType(scope, call, isRoot);
    if (sdkType) return sdkType;
    const scalar = describeScalar(scope, call);
    if (scalar) return scalar;
    const objectLikeIntersection = isObjectLikeIntersection(checker, type);
    const sequence = checker.isTupleType(type) || checker.isArrayType(type);
    const objectShape = !type.isUnion() && !(type.isIntersection() && !objectLikeIntersection) && !sequence
      && ((type.flags & ts.TypeFlags.Object) !== 0 || objectLikeIntersection)
      && !primitiveConstructorDescriptor(type) && type.getCallSignatures().length === 0 && type.getConstructSignatures().length === 0;
    const { name: projectionName, reused } = nameProjection(scope, call, { isRoot, projection: found.projection, objectShape });
    if (projectionName && reused) return projectionReference(projectionName);
    if ((sequence || objectShape) && seen.has(type) && !projectionName) {
      throw diagnostic(context.sourceFile, call.node ?? context.declaration, '1056', 'Recursive anonymous object conversion needs a named model or projected type.');
    }
    // A named recursive type is described once, apart from the type that reached it, so its body is the same from any entry.
    const described = describeShape(scope, call, projectionName && !found.projection ? new Set<ts.Type>() : seen, { projection: found.projection, projectionName, objectLikeIntersection });
    return projectionName ? registerProjection(scope, call, projectionName, described) : described;
  };
  const describe: typeof describeType = (originalType, context, ...rest) => {
    const leave = enterExpansion(originalType, context.declaration);
    openCalls.push([originalType, context, ...rest]);
    try { return describeType(originalType, context, ...rest); } finally { openCalls.pop(); leave(); }
  };
  const modelOfType = (type: ts.Type): ModelSpecification | undefined => {
    const members = type.isIntersection() ? type.types.filter((member) => !isPhantomTagType(checker, member)) : [];
    const [only] = members;
    return modelOf(members.length === 1 ? only : type, { node: undefined, isRoot: false, serde: carriesSerdeTag(checker, type) }).model;
  };
  return Object.assign(describe, { projections, modelOf: modelOfType });
}
