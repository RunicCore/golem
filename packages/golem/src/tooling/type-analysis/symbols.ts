import { createHash } from 'node:crypto';
import * as ts from '../typescript-ns.js';
import { canonicalPath, displayPath } from '../generator-core.js';
import { inNodeModules, portableRelativeFilename } from '../path-identity.js';
import { canonicalFilename, generatedFilename, isModelFileName, type ModelBoundary } from './project.js';
import type { ModelSpecification } from './models.js';
import { isGolemSourceFile, isGolemTagKey, propertyKey } from './tags.js';
import { hasLocalForm, localFormMessage } from '../names.js';
import { resolveSymbol } from '../resolve-symbol.js';

/** An error with a code: the text is `<where> <code>: <message>`, and `code` is a property of the error. */
export function codedError(code: string, message: string, where?: string): Error & { readonly code: string } {
  return Object.assign(new Error(`${where === undefined ? '' : `${where} `}${code}: ${message}`), { code });
}

/** A located model-analysis error with its code. */
export function namedDiagnostic(
  sourceFile: ts.SourceFile,
  node: ts.Node,
  code: string,
  message: string,
): Error & { readonly code: string } {
  const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return codedError(code, message, `${displayPath(sourceFile.fileName)}:${position.line + 1}:${position.character + 1}`);
}

export function diagnostic(
  sourceFile: ts.SourceFile,
  node: ts.Node,
  code: string,
  message: string,
): Error & { readonly code: string } {
  return namedDiagnostic(sourceFile, node, `RUNM${code}`, message);
}

/** The symbol at a node; a qualified name or a property access resolves to its last segment. */
export function symbolAt(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined {
  const direct = checker.getSymbolAtLocation(node);
  if (direct) return direct;
  if (ts.isQualifiedName(node)) return checker.getSymbolAtLocation(node.right);
  if (ts.isPropertyAccessExpression(node)) return checker.getSymbolAtLocation(node.name);
  return undefined;
}

/** The symbol at a node, with imported aliases resolved to their declarations. */
export function resolvedSymbolAt(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined {
  return resolveSymbol(checker, symbolAt(checker, node));
}

/** The name a serde type argument stands for: a type reference without type arguments or `typeof X`. */
export function serdeTypeName(typeNode: ts.TypeNode): ts.EntityName | undefined {
  let node = typeNode;
  while (ts.isParenthesizedTypeNode(node)) node = node.type;
  if (ts.isTypeReferenceNode(node)) return node.typeArguments?.length ? undefined : node.typeName;
  if (ts.isTypeQueryNode(node)) return node.typeArguments?.length ? undefined : node.exprName;
  return undefined;
}

export function isModelDeclarationReference(checker: ts.TypeChecker, node: ts.TypeNode): boolean {
  return modelDeclarationKind(checker, node) !== undefined;
}

export function modelDeclarationKind(checker: ts.TypeChecker, node: ts.TypeNode): 'IModel' | 'IObject' | undefined {
  if (!ts.isTypeReferenceNode(node)) return undefined;
  const symbol = resolveSymbol(checker, checker.getSymbolAtLocation(node.typeName));
  const name = symbol?.getName();
  if (name !== 'IModel' && name !== 'IObject') return undefined;
  return (symbol?.declarations ?? []).some(isGolemModelSource) ? name : undefined;
}

function isGolemModelSource(declaration: ts.Declaration): boolean {
  return isGolemSourceFile(declaration.getSourceFile().fileName, 'model');
}

/** The unique symbols model.ts declares for the type-only members of a generated model. */
const GENERATED_BRAND_SYMBOLS: ReadonlySet<string> = new Set(['generatedModelWireBrand', 'generatedModelFieldsBrand']);

/**
 * Whether `property` is a type-only brand member of a generated model: a property whose key is one of the unique symbols that
 * model.ts declares. The key is found by its resolved symbol, so a string key spelled like a brand stays a field.
 */
export function isGeneratedBrandKey(checker: ts.TypeChecker, property: ts.Symbol): boolean {
  const key = propertyKey(property);
  if (key === undefined || !ts.isComputedPropertyName(key)) return false;
  const target = resolveSymbol(checker, checker.getSymbolAtLocation(key.expression));
  return target !== undefined && GENERATED_BRAND_SYMBOLS.has(target.getName()) && (target.declarations ?? []).some(isGolemModelSource);
}


/**
 * Why golem cannot generate `declaration`, an IModel or IObject alias that no model of this job declares, or undefined when
 * the declaration has no such reason: a type that is only nested without a name, for one. A model is `file#export`, with the
 * real path of the file. With a boundary the reason is that the file name has no model suffix, so golem does not read the file as a
 * model file. Without a boundary no job of the golem.yaml reads model files (the contract has no provider), so no alias has a codec.
 */
export function foreignModelReason(declaration: ts.TypeAliasDeclaration, boundary: Pick<ModelBoundary, 'suffixes'> | undefined): string | undefined {
  const filename = canonicalPath(declaration.getSourceFile().fileName);
  const name = `${displayPath(filename)}#${declaration.name.text}`;
  if (boundary === undefined) return `${name} is a model alias, but no job of this golem.yaml reads model files, so golem has no codec for it.`;
  if (isModelFileName(boundary, filename)) return undefined;
  return `${name} is declared in a file whose name has no model suffix. Golem reads a model from a file whose name ends in ${boundary.suffixes.join(' or ')}. Move the model into such a file.`;
}

/** The alias that declares the model the type reference names, when it is written as `type Name = IModel<...>` or `IObject<...>`. */
export function declaredModelAlias(reference: ts.TypeReferenceNode): ts.TypeAliasDeclaration | undefined {
  return ts.isTypeAliasDeclaration(reference.parent) && reference.parent.type === reference ? reference.parent : undefined;
}


/** The generated companion of a model: beside its file, or where the job put a shared file's. */
export function companionOfSpecification(specification: ModelSpecification): string {
  return specification.companionFile ?? generatedFilename(specification.sourceFile.fileName);
}

/** The type argument `T` of a `model<T>()` call from `@exprtlabs/golem/model`, or undefined. */
export function modelBaseCall(checker: ts.TypeChecker, expression: ts.Expression): ts.TypeNode | undefined {
  let expr = expression;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isCallExpression(expr) || expr.typeArguments?.length !== 1 || expr.arguments.length !== 0) return undefined;
  const symbol = resolvedSymbolAt(checker, expr.expression);
  if (symbol?.getName() !== 'model') return undefined;
  if (!(symbol.declarations ?? []).some(isGolemModelSource)) return undefined;
  return expr.typeArguments[0];
}

/** Identify a model class through its `extends model<T>()` heritage or superclass chain. */
export function modelSpecificationForClass(
  checker: ts.TypeChecker,
  type: ts.Type,
  specifications: readonly ModelSpecification[],
  seen = new Set<ts.ClassDeclaration>(),
): ModelSpecification | undefined {
  const declaration = resolveSymbol(checker, type.getSymbol())?.declarations?.find(ts.isClassDeclaration);
  if (!declaration || seen.has(declaration)) return undefined;
  seen.add(declaration);
  for (const heritage of declaration.heritageClauses ?? []) {
    if (heritage.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const base of heritage.types) {
      const typeArg = modelBaseCall(checker, base.expression);
      if (typeArg !== undefined) {
        const typeName = serdeTypeName(typeArg);
        const resolved = typeName ? resolvedSymbolAt(checker, typeName) : undefined;
        for (const target of resolved?.declarations ?? []) {
          const specification = specifications.find((candidate) =>
            canonicalFilename(candidate.sourceFile.fileName) === canonicalFilename(target.getSourceFile().fileName)
              && candidate.name === resolved?.name);
          if (specification) return specification;
        }
        continue;
      }
      const inherited = modelSpecificationForClass(checker, checker.getTypeAtLocation(base), specifications, seen);
      if (inherited) return inherited;
    }
  }
  return undefined;
}

/**
 * Every exported class of the model's file that extends the model's generated base, whatever its
 * name. A class that extends another such class is a subclass and does not link.
 */
export interface ModelClassCounts {
  readonly totalForId: number;
  readonly sameNameCount: number;
}

/**
 * Single source of truth for the registration key of a `class C extends model<T>()` declaration.
 * One class for a model registers under `codecId`; multiple classes register under `codecId#className`,
 * or `codecId#<8-char-sha256(portableFile)>:className` when two files declare the same class name for one model.
 */
export function modelClassRegistrationKey(
  codecId: string,
  className: string,
  portableFile: string,
  counts: ModelClassCounts,
): string {
  if (counts.totalForId <= 1) return codecId;
  if (counts.sameNameCount > 1) {
    const hash = createHash('sha256').update(portableFile).digest('hex').slice(0, 8);
    return `${codecId}#${hash}:${className}`;
  }
  return `${codecId}#${className}`;
}

function directModelSpecificationForClass(
  checker: ts.TypeChecker,
  declaration: ts.ClassDeclaration,
  specifications: readonly ModelSpecification[],
): ModelSpecification | undefined {
  for (const heritage of declaration.heritageClauses ?? []) {
    if (heritage.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const base of heritage.types) {
      const typeArg = modelBaseCall(checker, base.expression);
      if (typeArg === undefined) continue;
      const typeName = serdeTypeName(typeArg);
      const resolved = typeName ? resolvedSymbolAt(checker, typeName) : undefined;
      for (const target of resolved?.declarations ?? []) {
        const specification = specifications.find((candidate) =>
          canonicalFilename(candidate.sourceFile.fileName) === canonicalFilename(target.getSourceFile().fileName)
            && candidate.name === resolved?.name);
        if (specification) return specification;
      }
    }
  }
  return undefined;
}

export interface ProgramModelClassCount {
  readonly totalForId: number;
  readonly byName: ReadonlyMap<string, number>;
}

/**
 * Counts direct `extends model<T>()` classes across all project source files in `program` for each `ModelSpecification`.
 */
export function countProgramModelClasses(
  program: ts.Program,
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
): ReadonlyMap<ModelSpecification, ProgramModelClassCount> {
  const counts = new Map<ModelSpecification, { totalForId: number; byName: Map<string, number> }>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name !== undefined) {
      const spec = directModelSpecificationForClass(checker, node, specifications);
      if (spec !== undefined) {
        let entry = counts.get(spec);
        if (entry === undefined) {
          entry = { totalForId: 0, byName: new Map() };
          counts.set(spec, entry);
        }
        entry.totalForId += 1;
        entry.byName.set(node.name.text, (entry.byName.get(node.name.text) ?? 0) + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || program.isSourceFileDefaultLibrary(file) || inNodeModules(file.fileName)) continue;
    if (!file.text.includes('class') || !file.text.includes('extends')) continue;
    visit(file);
  }
  return counts;
}

export function linkedClasses(
  checker: ts.TypeChecker,
  specification: ModelSpecification,
  specifications: readonly ModelSpecification[],
): Array<ts.ClassDeclaration & { readonly name: ts.Identifier }> {
  const candidates = specification.sourceFile.statements.filter((statement): statement is ts.ClassDeclaration & { readonly name: ts.Identifier } =>
    ts.isClassDeclaration(statement)
      && statement.name !== undefined
      && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
      && modelSpecificationForClass(checker, checker.getTypeAtLocation(statement.name), specifications) === specification);
  const extendsCandidate = (candidate: ts.ClassDeclaration): boolean => (candidate.heritageClauses ?? [])
    .filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
    .flatMap((clause) => clause.types)
    .some((base) => {
      const symbol = checker.getSymbolAtLocation(base.expression);
      const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return (resolved?.declarations ?? []).some((declaration) => candidates.some((other) => other === declaration));
    });
  return candidates.filter((candidate) => !extendsCandidate(candidate));
}

/** The names of `linkedClasses`. */
export function linkedClassNames(
  checker: ts.TypeChecker,
  specification: ModelSpecification,
  specifications: readonly ModelSpecification[],
): string[] {
  return linkedClasses(checker, specification, specifications).map((candidate) => candidate.name.text);
}

/** Stops with RUNM1088 at the exported class `name` of the model's file when its name has the form of a local of generated code: a companion that uses the class imports it under that name. */
export function assertImportableClassName(specification: ModelSpecification, name: string): void {
  if (!hasLocalForm(name)) return;
  const declaration = specification.sourceFile.statements.find((statement): statement is ts.ClassDeclaration & { readonly name: ts.Identifier } => ts.isClassDeclaration(statement) && statement.name?.text === name);
  throw diagnostic(specification.sourceFile, declaration?.name ?? specification.declaration, '1088', localFormMessage(name, 'The class'));
}

/** The model's default class: its only linked class. A model with several has none. */
export function exportedConcreteClass(
  checker: ts.TypeChecker,
  specification: ModelSpecification,
  specifications: readonly ModelSpecification[],
): string | undefined {
  const linked = linkedClassNames(checker, specification, specifications);
  return linked.length === 1 ? linked[0] : undefined;
}

/** Whether `property` is a data property keyed by a symbol, such as `[sym]: string` or the `[Symbol.toStringTag]` of a built-in type. */
export function isSymbolKeyedProperty(checker: ts.TypeChecker, property: ts.Symbol): boolean {
  if ((property.flags & ts.SymbolFlags.Method) !== 0) return false;
  const key = propertyKey(property);
  if (key === undefined || !ts.isComputedPropertyName(key)) return false;
  return (checker.getTypeAtLocation(key.expression).flags & ts.TypeFlags.UniqueESSymbol) !== 0;
}

/**
 * Whether a symbol-keyed property is one that the user wrote and JSON cannot carry. A generated-model brand key and a golem tag
 * key are type-only members that no model or parameter carries, so they are not counted.
 */
export function isUnsupportedSymbolKey(checker: ts.TypeChecker, property: ts.Symbol): boolean {
  return isSymbolKeyedProperty(checker, property) && !isGeneratedBrandKey(checker, property) && !isGolemTagKey(checker, property);
}

/** Stops generation when `property` has a symbol key; `owner` names the model or parameter and `node` is where the error points. */
export function assertNoSymbolKey(checker: ts.TypeChecker, property: ts.Symbol, owner: string, sourceFile: ts.SourceFile, node: ts.Node): void {
  const key = propertyKey(property)?.getText();
  if (key === undefined || !isUnsupportedSymbolKey(checker, property)) return;
  throw diagnostic(sourceFile, node, '1070', `${owner} has the property ${key} with a symbol key. JSON cannot carry a symbol key. Use a string key, or remove the property.`);
}
